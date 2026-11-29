import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/index.js';
import { parseOrganizationSetup, setUpOrganization } from '../../apps/api/src/organization-setup.js';
import {
  capabilityValues,
  REPORT_FORM_ADOPTION_NOTICE,
  type CommandResponse,
  type PrincipalAuthorityEntry,
  type ReportBody,
  type ReportFormBody,
  type ReportFormInForceResponse,
  type ReportFormQuestions,
  type SafetyReportCounts,
  type SafetyReportLinkIssued,
  type SmsHomeResponse,
  type SmsRecordContentResponse,
  type SmsRecordDetailResponse,
  type SmsSigningPreviewResponse,
} from '../../packages/contracts/src/index.js';
import { isProgramViewDocument } from '../../packages/contracts/src/program-view-check.js';
import { SMS_EXPORT_FORMAT } from '../../packages/evidence/src/sms.js';
import { readZip } from '../../packages/evidence/src/zip.js';
import { sha256 } from '../../packages/integrity/src/index.js';
import { createPool, MemoryObjectStore } from '../../packages/persistence/src/index.js';
import {
  adoptForm,
  classify,
  distinctWords,
  exampleAnswers,
  exampleForm,
  fileClassifiedReport,
  newestReportId,
  reviseForm,
  type Send,
} from './report-classification-fixtures.js';
import { caller } from './reader-fixtures.js';
import { databaseNow, settleOwnedWork } from './worker-queue.js';

const run = randomUUID().slice(0, 8);

/**
 * An organization's report form, the classifications of its safety reports and the counts of them
 * (docs/design/report-classification.md). The tests numbered 1 to 15 are the ones that note lists: each shows a place
 * where nothing restricted may appear.
 */
describe.runIf(process.env.LEDGER_ENV !== 'staging')(
  'Classifying safety reports and the organization’s questions',
  () => {
    const pool = createPool();
    const admin = createPool(process.env.DATABASE_ADMIN_URL);
    const workers = createPool(process.env.WORKER_DATABASE_URL);
    const store = new MemoryObjectStore();
    const routes: { method: string; url: string }[] = [];
    const logged: string[] = [];
    const zone = 'America/Denver';
    const organization = (label: string) =>
      parseOrganizationSetup([
        '--',
        '--name',
        `Example Ridge Survey ${label} ${run}`,
        '--time-zone',
        zone,
        '--admin',
        'Avery Example',
        '--id',
        `report-classification-${label}-${run}`,
      ]);
    const setup = organization('one');
    const otherSetup = organization('two');
    const channelId = `safety-reports-${setup.tenantId}`;
    const words = distinctWords(run);
    let app: Awaited<ReturnType<typeof createApp>>;
    let administrator: string;
    let administratorId: string;
    let me: Send;
    let filed: Awaited<ReturnType<typeof fileClassifiedReport>>;

    const call = (
      token: string | null,
      method: 'GET' | 'POST',
      url: string,
      payload?: unknown,
      headers: Record<string, string> = {},
    ) =>
      app.inject({
        method,
        url,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'idempotency-key': randomUUID(),
          ...headers,
        },
        ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      });
    const as =
      (token: string): Send =>
      (method, url, payload, headers) =>
        call(token, method, url, payload, headers);
    async function read<T>(token: string, url: string): Promise<T> {
      const response = await call(token, 'GET', url);
      expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
      return response.json() as T;
    }
    async function command(token: string, payload: unknown): Promise<CommandResponse['command']> {
      const response = await call(token, 'POST', '/v1/commands', payload);
      expect(response.statusCode, response.body).toBe(201);
      return response.json().command;
    }
    async function changeAuthority(token: string, id: string, add: string[]) {
      const people = await read<{ principals: PrincipalAuthorityEntry[] }>(token, '/v1/authority/principals');
      const person = people.principals.find((entry) => entry.id === id)!;
      await command(token, {
        kind: 'authority.update',
        principalId: id,
        expectedRevision: person.revision,
        capabilities: [...new Set([...person.capabilities, ...add])],
        active: person.active,
        observationGrants: person.observationGrants ?? [],
      });
    }
    /** A person as the People screen adds one, given a test credential. */
    async function addPerson(name: string, capabilities: string[], principalKind: 'human' | 'service' = 'human') {
      const added = await command(administrator, { kind: 'person.add', name, principalKind, capabilities });
      const id = String(added.payload.principalId);
      const token = `ledger-dev-${run}-${randomUUID().slice(0, 8)}`;
      await admin.query('INSERT INTO api_credentials(token_hash,principal_id) VALUES($1,$2)', [sha256(token), id]);
      await settle();
      return { id, name, token };
    }
    const settle = () => settleOwnedWork([setup.tenantId, otherSetup.tenantId], { objectStore: store });
    const tables = async () =>
      (
        await admin.query<{ name: string }>(
          `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='public' AND c.relkind='r' ORDER BY c.relname`,
        )
      ).rows.map((row) => row.name);
    /** How many rows of each table hold the text anywhere, read as the database owner. */
    async function rowsHolding(text: string): Promise<Record<string, number>> {
      const found: Record<string, number> = {};
      for (const name of await tables()) {
        const count = (
          await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${name}" t WHERE strpos(t::text,$1)>0`, [
            text,
          ])
        ).rows[0]!.n;
        if (count) found[name] = count;
      }
      return found;
    }
    /** How many rows each table has. */
    async function rowCounts(): Promise<Record<string, number>> {
      const counts: Record<string, number> = {};
      for (const name of await tables())
        counts[name] = (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${name}"`)).rows[0]!.n;
      return counts;
    }
    const questions = () => read<ReportFormQuestions>(administrator, '/v1/safety-reports/form');
    /** Submits a report signed in as a person and returns its record id, read by the administrator. */
    async function submit(token: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
      const submitted = await call(
        token,
        'POST',
        '/v1/safety-reports',
        { whatWasSeen: `A fictional observation at the Ridge pad ${randomUUID()}`, named: false, ...body },
        headers,
      );
      expect(submitted.statusCode, submitted.body).toBe(201);
      return { id: await newestReportId(me), code: submitted.json().receipt.code as string };
    }
    const content = (token: string, id: string) =>
      read<SmsRecordContentResponse>(token, `/v1/sms/records/${id}/content`);
    const openingOf = async (recordId: string) =>
      (
        await admin.query<{ id: string; principal_id: string; payload: Record<string, unknown> }>(
          `SELECT id,principal_id,payload FROM journal_events WHERE tenant_id=$1 AND event_type='sms.record.open'
         AND payload->>'recordId'=$2`,
          [setup.tenantId, recordId],
        )
      ).rows[0]!;
    /** The keys of a value, all the way down, without any of its values. */
    const shape = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(shape)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, shape((value as Record<string, unknown>)[key])]),
            )
          : typeof value;
    const month = async (back = 0) =>
      (
        await admin.query<{ month: string }>(
          `SELECT to_char((clock_timestamp() AT TIME ZONE $1)-make_interval(months=>$2),'YYYY-MM') AS month`,
          [zone, back],
        )
      ).rows[0]!.month;
    const counts = async (token = administrator) =>
      read<SafetyReportCounts>(token, `/v1/reports/safety-reports?from=${await month(1)}&until=${await month()}`);
    /** One month's numbers of a count, with each classification's by id. */
    function monthOf(counted: SafetyReportCounts, at: number) {
      return {
        reports: counted.reports[at]!,
        unclassified: counted.unclassified[at]!,
        ...Object.fromEntries(counted.classifications.map((entry) => [entry.id, entry.reports[at]!])),
      } as Record<string, number>;
    }

    beforeAll(async () => {
      app = await createApp({
        pool,
        env: 'test',
        objectStore: store,
        logger: { level: 'info', stream: { write: (line: string) => logged.push(line) } },
        onRoute: (route) => {
          for (const method of [route.method].flat()) routes.push({ method, url: route.url });
        },
      });
      await app.ready();
      const created = await setUpOrganization(admin, setup, 'local', []);
      if (!created.created) throw new Error('The organization should be new');
      administrator = created.developmentToken!;
      administratorId = created.administratorId;
      me = as(administrator);
      await changeAuthority(administrator, administratorId, ['sms:report:read']);
      filed = await fileClassifiedReport(me, administrator, administratorId, words);
      await settle();
    });
    afterAll(async () => {
      await settle();
      await app?.close();
      await pool.end();
      await admin.end();
      await workers.end();
    });

    it('keeps a report form as a safety record a person adopts by signature, whose ids are never removed', async () => {
      const pilot = await addPerson(`Blake Example ${run}`, ['sms:read', 'sms:write', 'decision:write']);
      const draft = (body: ReportFormBody) => ({
        kind: 'sms.record.open',
        record: {
          kind: 'report_form',
          schema: 'sms.report-form.1',
          title: 'Second form',
          ownerId: administratorId,
          body,
        },
      });
      // Whoever configures safety records drafts it; a form with nothing in it, or the same id twice, is refused.
      expect((await call(pilot.token, 'POST', '/v1/commands', draft(exampleForm(words)))).statusCode).toBe(403);
      const nothing = await call(administrator, 'POST', '/v1/commands', draft({ classifications: [], questions: [] }));
      expect(nothing.json().error).toMatchObject({ code: 'invalid_report_form' });
      const twice = exampleForm(words);
      twice.classifications.push({ ...twice.classifications[0]! });
      expect((await call(administrator, 'POST', '/v1/commands', draft(twice))).json().error.code).toBe(
        'invalid_report_form',
      );
      // No question can be made required: the schema has no such field.
      const required = exampleForm(words);
      (required.questions[1] as Record<string, unknown>).required = true;
      expect((await call(administrator, 'POST', '/v1/commands', draft(required))).statusCode).toBe(400);

      // The form in force is the version the latest adoption names, with who signed it.
      const inForce = await read<ReportFormInForceResponse>(administrator, '/v1/sms/report-form');
      expect(inForce.form).toMatchObject({
        recordId: filed.formId,
        versionNumber: 1,
        body: exampleForm(words),
        adoptedBy: { id: administratorId, name: 'Avery Example' },
      });
      expect(inForce.records.map((record) => record.id)).toContain(filed.formId);
      const detail = await read<SmsRecordDetailResponse>(administrator, `/v1/sms/records/${filed.formId}`);
      expect(detail.record).toMatchObject({ kind: 'report_form', status: 'adopted', confidentiality: 'ordinary' });
      // What was signed says in words that people who open a reporting link will see the questions.
      const signature = detail.signatures[0]!;
      expect(signature.meaning).toBe('report-form.adopt');
      expect(signature.intent).toContain(REPORT_FORM_ADOPTION_NOTICE);
      expect(signature.content.statement).toMatchObject({
        reportForm: { notice: REPORT_FORM_ADOPTION_NOTICE, questions: exampleForm(words).questions },
      });

      // A version that leaves out an id the form in force lists is drafted, and cannot be adopted.
      const without = exampleForm(words);
      without.classifications.pop();
      await command(administrator, {
        kind: 'sms.record.revise',
        recordId: filed.formId,
        expectedRevision: detail.basis.revision,
        record: { ...draft(without).record, title: 'Report form' },
      });
      const preview = await read<SmsSigningPreviewResponse>(
        administrator,
        `/v1/sms/records/${filed.formId}/signing?meaning=report-form.adopt`,
      );
      expect(preview.available).toBe(false);
      expect(preview.reason).toContain(`the classification ${words.secondId}`);
      // The version in force stays in force while a draft waits; a pilot cannot adopt it.
      expect((await read<ReportFormInForceResponse>(administrator, '/v1/sms/report-form')).form!.versionNumber).toBe(1);
      expect(
        (
          await read<SmsSigningPreviewResponse>(
            pilot.token,
            `/v1/sms/records/${filed.formId}/signing?meaning=report-form.adopt`,
          )
        ).available,
      ).toBe(false);
      // Put back, with a third classification, it is adopted as version 3.
      const more = exampleForm(words);
      more.classifications.push({ id: `ternwatch_${run}`, label: 'Ternwatch' });
      await reviseForm(me, administrator, filed.formId, more);
      expect((await read<ReportFormInForceResponse>(administrator, '/v1/sms/report-form')).form).toMatchObject({
        versionNumber: 3,
        body: more,
      });
      await settle();
    });

    it('1. keeps no row that names the sender, with every question answered, signed in and through a link', async () => {
      const person = await addPerson(`Quinn Example ${run}`, ['flight:read']);
      const before = { id: await rowsHolding(person.id), name: await rowsHolding(person.name) };
      const form = await read<ReportFormQuestions>(person.token, '/v1/safety-reports/form');
      expect(form.questions.map((question) => question.id)).toEqual([words.choiceQuestion, words.textQuestion]);
      const submitted = await submit(person.token, {
        answers: exampleAnswers(words),
        questionsDigest: form.questionsDigest,
      });
      await settle();
      expect(await rowsHolding(person.id)).toEqual(before.id);
      expect(await rowsHolding(person.name)).toEqual(before.name);
      const opening = await openingOf(submitted.id);
      expect(opening.principal_id).toBe(channelId);
      const body = (await content(administrator, submitted.id)).versions[0]!.body as ReportBody;
      expect(body.reporter).toBeUndefined();
      expect(body.form).toMatchObject({ recordId: filed.formId, versionNumber: 3 });
      expect(body.answers).toEqual([
        {
          questionId: words.choiceQuestion,
          question: words.choiceQuestionLabel,
          choice: { id: words.choiceId, label: words.choiceLabel },
        },
        { questionId: words.textQuestion, question: words.textQuestionLabel, text: words.answerText },
      ]);

      // Through a link: the page reads the questions with the token in the body, and nothing kept holds the sender.
      const issued = (
        await call(administrator, 'POST', '/v1/sms/report-links', { label: `Ridge trailer poster ${run}` })
      ).json() as SafetyReportLinkIssued;
      const browser = `ReporterBrowser/${run}`;
      const address = '203.0.113.91';
      const from = { remoteAddress: address, headers: { 'user-agent': browser } };
      const shown = await app.inject({
        method: 'POST',
        url: '/v1/safety-report-links/form',
        ...from,
        payload: { token: issued.token },
      });
      expect(shown.statusCode, shown.body).toBe(200);
      // The request log of the read: the method and the path, and nothing about who asked.
      const lines = logged
        .map((line) => JSON.parse(line) as Record<string, any>)
        .filter((line) => line.reqId === shown.headers['x-request-id']);
      expect(lines.find((line) => line.req)?.req).toEqual({ method: 'POST', url: '/v1/safety-report-links/form' });
      for (const line of lines)
        for (const kept of [address, browser, issued.token]) expect(JSON.stringify(line)).not.toContain(kept);
      const sent = await app.inject({
        method: 'POST',
        url: '/v1/safety-report-links/submissions',
        ...from,
        payload: {
          token: issued.token,
          whatWasSeen: `A fictional gust on short final ${run}`,
          answers: exampleAnswers(words),
          questionsDigest: shown.json().questionsDigest,
        },
      });
      expect(sent.statusCode, sent.body).toBe(201);
      await settle();
      for (const kept of [address, browser, issued.token]) expect(await rowsHolding(kept), kept).toEqual({});
      const linked = (await content(administrator, await newestReportId(me))).versions[0]!.body as ReportBody;
      expect(linked).toMatchObject({ received: { channel: 'submitted_link' }, answers: body.answers });
      expect(JSON.stringify(linked)).not.toContain(issued.link.id);
    });

    it('2. writes outside the protected body exactly what a report without answers writes', async () => {
      const person = await addPerson(`Rowan Example ${run}`, ['flight:read']);
      const form = await questions();
      const plain = await submit(person.token);
      const answered = await submit(person.token, {
        answers: exampleAnswers(words),
        questionsDigest: form.questionsDigest,
      });
      await settle();
      const kept = async (recordId: string) => {
        const event = await openingOf(recordId);
        const commanded = await admin.query<{ payload: Record<string, unknown> }>(
          'SELECT payload FROM command_records WHERE tenant_id=$1 AND id=$2',
          [setup.tenantId, event.id],
        );
        return { event: event.payload, command: commanded.rows[0]!.payload };
      };
      const [without, withAnswers] = [await kept(plain.id), await kept(answered.id)];
      expect(shape(withAnswers)).toEqual(shape(without));
      for (const forbidden of [words.answerText, words.choiceId, words.choiceLabel, form.questionsDigest, filed.formId])
        expect(JSON.stringify(withAnswers), forbidden).not.toContain(forbidden);
      // The register entry and the receipt say nothing of answers either.
      const [first, second] = await Promise.all(
        [plain.id, answered.id].map((id) => read<SmsRecordDetailResponse>(administrator, `/v1/sms/records/${id}`)),
      );
      expect(shape(second!.record)).toEqual(shape(first!.record));
      expect(shape(second!.current)).toEqual(shape(first!.current));
      // The answer's text is in the protected content of the reports that gave it, and nowhere else.
      expect(Object.keys(await rowsHolding(words.answerText))).toEqual(['sms_restricted_record_versions']);
    });

    it('3. lets the API’s database role read no classification content, and no role change a row', async () => {
      for (const column of ['content', 'salt', 'content_canonical', '*'])
        await expect(pool.query(`SELECT ${column} FROM safety_report_classifications LIMIT 1`), column).rejects.toThrow(
          /permission denied/,
        );
      // As for a report's own protected content.
      await expect(pool.query('SELECT body FROM sms_restricted_record_versions LIMIT 1')).rejects.toThrow(
        /permission denied/,
      );
      // What it may read says that a report was classified, by whom and when: never as what.
      const scoped = await pool.connect();
      try {
        await scoped.query('BEGIN');
        await scoped.query("SELECT set_config('ledger.tenant_id',$1,true),set_config('ledger.principal_id',$2,true)", [
          setup.tenantId,
          administratorId,
        ]);
        const readable = await scoped.query(
          `SELECT id,record_id,sequence,names_any,content_digest,actor_id,recorded_at FROM safety_report_classifications
         WHERE record_id=$1`,
          [filed.reportId],
        );
        expect(readable.rows).toHaveLength(1);
        expect(JSON.stringify(readable.rows)).not.toContain(words.classificationId);
      } finally {
        await scoped.query('ROLLBACK');
        scoped.release();
      }
      for (const role of [pool, workers]) {
        await expect(role.query('UPDATE safety_report_classifications SET names_any=false')).rejects.toThrow(
          /permission denied/,
        );
        await expect(role.query('DELETE FROM safety_report_classifications')).rejects.toThrow(/permission denied/);
        await expect(role.query('SELECT * FROM safety_report_count_reads')).rejects.toThrow(/permission denied/);
        await expect(
          role.query(
            `INSERT INTO safety_report_count_reads(id,tenant_id,principal_id,capability,first_month,last_month)
           VALUES('x',$1,$2,'sms:report:read','2026-01-01','2026-01-01')`,
            [setup.tenantId, administratorId],
          ),
        ).rejects.toThrow(/permission denied/);
      }
      await expect(workers.query('SELECT content FROM safety_report_classifications LIMIT 1')).rejects.toThrow(
        /permission denied/,
      );
      // A reading of the counts is on file, so both tables hold a row to change.
      await counts();
      for (const table of ['safety_report_classifications', 'safety_report_count_reads']) {
        await expect(admin.query(`UPDATE ${table} SET tenant_id=tenant_id`)).rejects.toThrow(/append-only history/);
        await expect(admin.query(`DELETE FROM ${table}`)).rejects.toThrow(/append-only history/);
      }
    });

    it('4. writes what a report is classified as in one place', async () => {
      const report = await submit(administrator);
      const note = `Dunlinshore ${run} noted by the safety lead`;
      await settle();
      const before = await rowsHolding(words.secondId);
      const classified = await classify(me, report.id, [words.secondId], 0, note);
      expect(classified.statusCode, classified.body).toBe(201);
      expect(Object.keys(classified.json().classification).sort()).toEqual([
        'contentDigest',
        'id',
        'recordId',
        'recordedAt',
        'sequence',
      ]);
      await settle();
      const after = await rowsHolding(words.secondId);
      expect({ ...after, safety_report_classifications: undefined }).toEqual({
        ...before,
        safety_report_classifications: undefined,
      });
      expect((after.safety_report_classifications ?? 0) - (before.safety_report_classifications ?? 0)).toBe(1);
      expect(await rowsHolding(note)).toEqual({ safety_report_classifications: 1 });
      // The journal event and the command record: the report, the sequence and a salted digest.
      const id = classified.json().classification.id as string;
      const event = await admin.query<{ event_type: string; payload: Record<string, unknown>; stream: string }>(
        `SELECT e.event_type,e.payload,s.name AS stream FROM journal_events e JOIN streams s ON s.id=e.stream_id
       WHERE e.tenant_id=$1 AND e.id=$2`,
        [setup.tenantId, id],
      );
      expect(event.rows[0]).toEqual({
        event_type: 'sms.report.classify',
        stream: `sms-report-classification:${report.id}`,
        payload: { recordId: report.id, sequence: 1, contentDigest: classified.json().classification.contentDigest },
      });
      const commanded = await admin.query<{ payload: Record<string, unknown> }>(
        'SELECT payload FROM command_records WHERE tenant_id=$1 AND id=$2',
        [setup.tenantId, id],
      );
      expect(commanded.rows[0]!.payload).toEqual({ kind: 'sms.report.classify', ...event.rows[0]!.payload });
      // The digest is salted: the content alone does not give it.
      const row = (
        await admin.query<{ salt: string; content_canonical: string; content_digest: string }>(
          'SELECT salt,content_canonical,content_digest FROM safety_report_classifications WHERE id=$1',
          [id],
        )
      ).rows[0]!;
      expect(sha256(row.content_canonical)).toBe(row.content_digest);
      expect(row.content_canonical).toContain(row.salt);
      // The report itself is untouched: its revision, version and status are what they were.
      const detail = await read<SmsRecordDetailResponse>(administrator, `/v1/sms/records/${report.id}`);
      expect(detail.record).toMatchObject({ revision: 1, versionNumber: 1, status: 'received' });
      expect(JSON.stringify(detail)).not.toContain(words.secondId);
    });

    it('classifies only by a person cleared to read reports, pins what they were shown, and keeps every record', async () => {
      const report = await submit(administrator);
      const unread = await addPerson(`Casey Example ${run}`, ['sms:read', 'sms:write', 'decision:write']);
      expect((await classify(as(unread.token), report.id, [words.classificationId], 0)).statusCode).toBe(403);
      const reader = await addPerson(`Drew Example ${run}`, ['sms:read', 'sms:report:read']);
      const noWrite = await classify(as(reader.token), report.id, [words.classificationId], 0);
      // A person who holds only reads changes nothing.
      expect(noWrite.statusCode).toBe(403);
      // The first record names at least one; an id the form does not offer, and more than five, are refused.
      expect((await classify(me, report.id, [], 0)).json().error.code).toBe('classification_required');
      expect((await classify(me, report.id, ['not_in_the_form'], 0)).json().error.code).toBe(
        'classification_not_offered',
      );
      expect((await classify(me, filed.formId, [words.classificationId], 0)).json().error.code).toBe(
        'not_a_safety_report',
      );
      const key = randomUUID();
      const first = await classify(me, report.id, [words.classificationId], 0, words.note);
      expect(first.statusCode, first.body).toBe(201);
      // The person was shown no classification; another was recorded meanwhile.
      const stale = await classify(me, report.id, [words.secondId], 0);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error).toMatchObject({ code: 'stale_basis', details: { currentSequence: 1 } });
      // Changing it is another record; sent twice under one key it is one record.
      const body = { classifications: [words.secondId, words.classificationId], expectedSequence: 1 };
      const changed = await call(administrator, 'POST', `/v1/sms/records/${report.id}/classifications`, body, {
        'idempotency-key': key,
      });
      const again = await call(administrator, 'POST', `/v1/sms/records/${report.id}/classifications`, body, {
        'idempotency-key': key,
      });
      expect(again.json()).toEqual(changed.json());
      // A later record may name none, which withdraws the classification.
      expect((await classify(me, report.id, [], 2)).statusCode).toBe(201);
      const shown = (await content(administrator, report.id)).classifications!;
      expect(
        shown.map((entry) => [entry.sequence, entry.classifications.map((named) => named.id), entry.note]),
      ).toEqual([
        [3, [], null],
        [2, [words.secondId, words.classificationId], null],
        [1, [words.classificationId], words.note],
      ]);
      expect(shown[1]).toMatchObject({
        classifications: [
          { id: words.secondId, label: words.secondLabel, offered: true },
          { id: words.classificationId, label: words.classificationLabel, offered: true },
        ],
        recordedBy: { id: administratorId, name: 'Avery Example' },
        form: { recordId: filed.formId },
      });
      await settle();
    });

    it('5. shows a person who holds every permission but reading reports none of it, on any read', async () => {
      const everything = capabilityValues.filter((capability) => capability !== 'sms:report:read');
      const person = await addPerson(`Emery Example ${run}`, [...everything]);
      const unsigned = new Set(['/healthz', '/readyz', '/openapi.json', '/v1/sign-in', '/v1/journal/keys']);
      const gets = routes.filter((route) => route.method === 'GET' && !unsigned.has(route.url));
      expect(gets.length).toBeGreaterThan(60);
      const query: Record<string, string> = {
        '/v1/sms/records': '?kind=report',
        '/v1/sms/records/:id/signing': '?meaning=report-form.adopt',
        '/v1/reports/summary': `?from=${await month()}-01&until=${await month()}-28`,
      };
      for (const route of gets) {
        const url =
          route.url.replace(/:(\w+)/g, (_whole, name: string) =>
            name === 'id' ? filed.reportId : ['version', 'revision'].includes(name) ? '1' : `unknown-${name}`,
          ) + (query[route.url] ?? '');
        const response = await call(person.token, 'GET', url);
        for (const forbidden of [words.answerText, words.note])
          expect(response.body, `${url} holds ${forbidden}`).not.toContain(forbidden);
        // Nothing puts the report beside what it is classified as.
        expect(
          response.body.includes(filed.reportId) && response.body.includes(words.classificationId),
          `${url} names the report and its classification`,
        ).toBe(false);
      }
      const refused = await call(person.token, 'GET', '/v1/reports/safety-reports');
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error).toMatchObject({ code: 'capability_required' });
      expect((await call(person.token, 'GET', `/v1/sms/records/${filed.reportId}/content`)).statusCode).toBe(403);
      const home = await read<SmsHomeResponse>(person.token, '/v1/sms/home');
      expect(home.attention.reportsToClassify).toEqual({ readable: false, capability: 'sms:report:read' });
      // They read that the report exists and its status, as before, and the form, which is configuration.
      const detail = await read<SmsRecordDetailResponse>(person.token, `/v1/sms/records/${filed.reportId}`);
      expect(detail.current.body).toBeNull();
      expect(detail.actions.readContent.available).toBe(false);
      expect((await read<ReportFormInForceResponse>(person.token, '/v1/sms/report-form')).form).not.toBeNull();
      // They may not classify either, though they hold sms:write.
      expect((await classify(as(person.token), filed.reportId, [words.secondId], 1)).statusCode).toBe(403);
    });

    it('6. counts reports by classification and month for a person cleared, and keeps each reading', async () => {
      const before = await counts();
      const [last, now] = [monthOf(before, 0), monthOf(before, 1)];
      await submit(administrator);
      const one = await submit(administrator);
      await classify(me, one.id, [words.classificationId], 0);
      const two = await submit(administrator);
      await classify(me, two.id, [words.classificationId, words.secondId], 0);
      const changed = await submit(administrator);
      await classify(me, changed.id, [words.classificationId], 0);
      await classify(me, changed.id, [words.secondId], 1);
      const withdrawn = await submit(administrator);
      await classify(me, withdrawn.id, [words.classificationId], 0);
      await classify(me, withdrawn.id, [], 1);
      const earlier = await submit(administrator);
      await classify(me, earlier.id, [words.secondId], 0);
      // Received in the month before, in the organization's time zone.
      await admin.query(
        `UPDATE sms_records SET opened_at=((date_trunc('month',clock_timestamp() AT TIME ZONE $2)-interval '10 days')
        AT TIME ZONE $2) WHERE id=$1`,
        [earlier.id, zone],
      );
      const reads = async () =>
        (
          await admin.query<{ principal_id: string; capability: string; first_month: string; last_month: string }>(
            `SELECT principal_id,capability,to_char(first_month,'YYYY-MM-DD') AS first_month,
            to_char(last_month,'YYYY-MM-DD') AS last_month FROM safety_report_count_reads WHERE tenant_id=$1
           ORDER BY read_at`,
            [setup.tenantId],
          )
        ).rows;
      const readsBefore = await reads();
      const after = await counts();
      const delta = (at: number, was: Record<string, number>) => {
        const is = monthOf(after, at);
        return Object.fromEntries(
          Object.keys(is)
            .map((key) => [key, is[key]! - (was[key] ?? 0)] as const)
            .filter(([, change]) => change !== 0),
        );
      };
      expect(delta(1, now)).toEqual({
        reports: 5,
        unclassified: 2,
        [words.classificationId]: 2,
        [words.secondId]: 2,
      });
      expect(delta(0, last)).toEqual({ reports: 1, [words.secondId]: 1 });
      expect(after.period).toEqual({ from: await month(1), until: await month(), timeZone: zone });
      expect(after.total.reports).toBe(after.reports[0]! + after.reports[1]!);
      expect(after.classifications.find((entry) => entry.id === words.secondId)).toMatchObject({
        label: words.secondLabel,
        offered: true,
      });
      // The reading is kept: who, and the months read.
      const readsAfter = await reads();
      expect(readsAfter).toHaveLength(readsBefore.length + 1);
      expect(readsAfter.at(-1)).toEqual({
        principal_id: administratorId,
        capability: 'sms:report:read',
        first_month: `${await month(1)}-01`,
        last_month: `${await month()}-01`,
      });

      // A retired classification is no longer offered to the person classifying; the counts go on naming it.
      const form = (await read<ReportFormInForceResponse>(administrator, '/v1/sms/report-form')).form!;
      const retired: ReportFormBody = {
        ...form.body,
        classifications: form.body.classifications.map((entry) =>
          entry.id === words.secondId ? { ...entry, retired: true as const } : entry,
        ),
      };
      await reviseForm(me, administrator, filed.formId, retired);
      expect((await classify(me, one.id, [words.secondId], 1)).json().error.code).toBe('classification_not_offered');
      const named = await counts();
      expect(monthOf(named, 1)[words.secondId]).toBe(monthOf(after, 1)[words.secondId]);
      expect(named.classifications.find((entry) => entry.id === words.secondId)).toMatchObject({
        label: words.secondLabel,
        offered: false,
      });
      expect((await content(administrator, two.id)).classifications![0]!.classifications).toEqual([
        { id: words.classificationId, label: words.classificationLabel, offered: true },
        { id: words.secondId, label: words.secondLabel, offered: false },
      ]);
      // Put back for the tests that follow.
      await reviseForm(me, administrator, filed.formId, form.body);

      // A service that holds the capability is refused; a period that is no period, and one too long, too.
      const service = await addPerson(`Reporting integration ${run}`, ['sms:read', 'sms:report:read'], 'service');
      const keptBefore = (await reads()).length;
      const asService = await call(service.token, 'GET', '/v1/reports/safety-reports');
      expect(asService.statusCode, asService.body).toBe(403);
      expect((await reads()).length).toBe(keptBefore);
      // Nor does the Safety home tell a service how many reports wait: only a person reads safety reports.
      expect((await read<SmsHomeResponse>(service.token, '/v1/sms/home')).attention.reportsToClassify).toEqual({
        readable: false,
        capability: 'sms:report:read',
      });
      expect((await call(administrator, 'GET', '/v1/reports/safety-reports?from=2026-01')).statusCode).toBe(400);
      expect(
        (await call(administrator, 'GET', '/v1/reports/safety-reports?from=2020-01&until=2026-01')).json().error.code,
      ).toBe('period_too_long');
      // The Safety home tells a person cleared how many reports wait, and never a count by classification.
      const home = await read<SmsHomeResponse>(administrator, '/v1/sms/home');
      expect(home.attention.reportsToClassify).toMatchObject({ readable: true, listInForce: true });
      expect(Object.keys(home.attention.reportsToClassify).sort()).toEqual(['listInForce', 'readable', 'unclassified']);
      expect(JSON.stringify(home)).not.toContain(words.classificationId);
    });

    it('7. keeps each reading of a report’s classification', async () => {
      const report = await submit(administrator);
      await classify(me, report.id, [words.classificationId], 0);
      await classify(me, report.id, [words.secondId], 1, 'Reconsidered after the debrief.');
      const disclosures = async () =>
        (
          await admin.query<{ classifications: number; versions: number }>(
            `SELECT count(classification_id)::int AS classifications,count(record_version_id)::int AS versions
           FROM sms_restricted_disclosures WHERE tenant_id=$1 AND principal_id=$2`,
            [setup.tenantId, administratorId],
          )
        ).rows[0]!;
      const before = await disclosures();
      const shown = await content(administrator, report.id);
      expect(shown.classifications).toHaveLength(2);
      const after = await disclosures();
      expect(after.classifications - before.classifications).toBe(2);
      expect(after.versions - before.versions).toBe(1);
      const kept = await admin.query(
        `SELECT d.capability,c.record_id FROM sms_restricted_disclosures d
       JOIN safety_report_classifications c ON c.id=d.classification_id
       WHERE d.tenant_id=$1 AND c.record_id=$2`,
        [setup.tenantId, report.id],
      );
      expect(kept.rows).toEqual([
        { capability: 'sms:report:read', record_id: report.id },
        { capability: 'sms:report:read', record_id: report.id },
      ]);
    });

    // The packets of test 8 are searched where their fixtures are: a finding packet, a safety export of a hazard raised
    // from the report, their journal proofs and the checkpoints in journal-checkpoints.integration.test.ts; a flight
    // evidence bundle and a decision packet in decision-packets.integration.test.ts.
    it('8. puts none of it in a safety records export of the report or of the period, or in a production of records', async () => {
      const exported = async (body: unknown) => {
        const created = await call(administrator, 'POST', '/v1/sms/exports', body);
        expect(created.statusCode, created.body).toBe(201);
        const record = created.json().export as { id: string; format: string };
        const bundle = await call(administrator, 'GET', `/v1/sms/exports/${record.id}/content`);
        const packet = await call(administrator, 'GET', `/v1/sms/exports/${record.id}/packet`);
        expect(bundle.statusCode, bundle.body).toBe(200);
        expect(packet.statusCode).toBe(200);
        return { record, bundle: bundle.json() as Record<string, any>, text: bundle.body + packet.body };
      };
      const one = await exported({ recordId: filed.reportId });
      // The format an export has had: the classification adds nothing to it.
      expect(one.record.format).toBe(SMS_EXPORT_FORMAT);
      expect(Object.keys(one.bundle).sort()).toEqual(
        [
          'artifacts',
          'decisions',
          'format',
          'manifest',
          'manifestDigest',
          'people',
          'records',
          'signatures',
          'withheld',
        ].sort(),
      );
      const report = one.bundle.records.find((record: { id: string }) => record.id === filed.reportId);
      expect(Object.keys(report).sort()).toEqual(
        [
          'attachments',
          'confidentiality',
          'id',
          'kind',
          'linkChanges',
          'links',
          'recordClass',
          'revision',
          'status',
          'versions',
        ].sort(),
      );
      expect(report.versions).toMatchObject([{ title: null, body: null, links: null }]);
      expect(one.bundle.withheld).toMatchObject([{ kind: 'record_body', recordId: filed.reportId }]);
      for (const forbidden of [words.answerText, words.note, words.classificationId, words.choiceId, words.choiceLabel])
        expect(one.text, forbidden).not.toContain(forbidden);
      // The classification's own commitment is the journal event, not the export.
      const event = await admin.query<{ digest: string }>(
        `SELECT payload->>'contentDigest' AS digest FROM journal_events WHERE tenant_id=$1
       AND event_type='sms.report.classify' AND payload->>'recordId'=$2`,
        [setup.tenantId, filed.reportId],
      );
      expect(event.rows).toHaveLength(1);
      expect(one.text).not.toContain(event.rows[0]!.digest);

      const from = new Date(Date.parse(await databaseNow(pool)) - 86_400_000).toISOString();
      const period = await exported({ period: { from, to: await databaseNow(pool) } });
      for (const forbidden of [words.answerText, words.note]) expect(period.text, forbidden).not.toContain(forbidden);
      // The form is the organization's configuration and is exported as any ordinary record; no report is beside it.
      const records = period.bundle.records as { id: string; kind: string; versions: { body: unknown }[] }[];
      expect(records.find((record) => record.id === filed.formId)?.kind).toBe('report_form');
      for (const record of records.filter((entry) => entry.kind === 'report')) {
        expect(JSON.stringify(record)).not.toContain(words.classificationId);
        expect(record.versions.every((version) => version.body === null)).toBe(true);
      }

      // A production of records never includes a safety report: every file of it, unpacked, holds none of the words.
      const { importRecords, produce } = caller(() => app);
      await importRecords(administrator, 'aircraft.identity', run);
      const production = await produce(administrator, `${run}-RIDGE-AC-1`);
      const download = await call(administrator, 'GET', `/v1/record-productions/${production.id}/content`);
      expect(download.statusCode, download.body.slice(0, 200)).toBe(200);
      const files = readZip(download.rawPayload);
      expect(files.size).toBeGreaterThan(1);
      const produced = [...files].map(([name, bytes]) => `${name}\n${bytes.toString('utf8')}`).join('\n');
      expect(produced).toContain(`${run}-RIDGE-AC-1`);
      for (const forbidden of [
        words.answerText,
        words.note,
        words.classificationId,
        words.classificationLabel,
        words.choiceLabel,
        words.secondId,
        filed.reportId,
        filed.formId,
      ])
        expect(produced, forbidden).not.toContain(forbidden);
    });

    it('9. writes no notice when a form is adopted, a report is answered or a report is classified', async () => {
      const notices = async () =>
        (
          await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM notices WHERE tenant_id=$1', [
            setup.tenantId,
          ])
        ).rows[0]!.n;
      await settle();
      const before = await notices();
      const form = (await read<ReportFormInForceResponse>(administrator, '/v1/sms/report-form')).form!;
      await reviseForm(me, administrator, filed.formId, {
        ...form.body,
        classifications: [...form.body.classifications, { id: `gullmark_${run}`, label: 'Gullmark' }],
      });
      const report = await submit(administrator, {
        answers: exampleAnswers(words),
        questionsDigest: (await questions()).questionsDigest,
      });
      expect((await classify(me, report.id, [`gullmark_${run}`], 0, words.note)).statusCode).toBe(201);
      await settle();
      expect(await notices()).toBe(before);
      for (const forbidden of [words.answerText, words.note]) {
        const held = await rowsHolding(forbidden);
        // No table of notices, sent or waiting to be sent by email or webhook, holds a word of it.
        expect(Object.keys(held).filter((name) => name.includes('notice') || name.includes('webhook'))).toEqual([]);
      }
      expect(Object.keys(await rowsHolding(words.note))).toEqual(['safety_report_classifications']);
    });

    it('10. leaves a program owner’s document holding nothing but what its contract lists', async () => {
      const granted = await call(administrator, 'POST', '/v1/program-grants', {
        programOwner: 'Fictional Valley Power',
        packs: [],
        openFindings: true,
        productions: [],
      });
      expect(granted.statusCode, granted.body).toBe(201);
      const response = await app.inject({
        method: 'POST',
        url: '/v1/program-view',
        payload: { secret: granted.json().secret },
      });
      expect(response.statusCode, response.body).toBe(200);
      const document = response.json();
      expect(isProgramViewDocument(document)).toBe(true);
      const listed = ['grantExpiresAt', 'madeAt', 'openFindings', 'operator', 'packs', 'records', 'version'];
      expect(Object.keys(document).filter((key) => !listed.includes(key))).toEqual([]);
      for (const forbidden of [
        words.answerText,
        words.note,
        words.classificationId,
        words.classificationLabel,
        words.choiceLabel,
        filed.reportId,
        filed.formId,
        'classif',
      ])
        expect(response.body, forbidden).not.toContain(forbidden);
    });

    it('11. puts no count by classification and none of its words in any other report', async () => {
      const first = `${await month()}-01`;
      const today = (await databaseNow(pool)).slice(0, 10);
      for (const url of [
        `/v1/reports/summary?from=${first}&until=${today}`,
        '/v1/reports/findings-by-month',
        '/v1/reports/indicators',
        `/v1/reports/flight-time?month=${await month()}`,
        `/v1/reports/occurrences?month=${await month()}`,
      ]) {
        const response = await call(administrator, 'GET', url);
        expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
        for (const forbidden of [
          words.answerText,
          words.note,
          words.classificationId,
          words.classificationLabel,
          words.secondId,
          words.choiceLabel,
          'classif',
        ])
          expect(response.body, `${url} holds ${forbidden}`).not.toContain(forbidden);
      }
    });

    it('12. answers a link’s page with its questions and nothing else, alike for every link not in use, and writes nothing', async () => {
      const label = `Hangar door poster ${run}`;
      const issued = (
        await call(administrator, 'POST', '/v1/sms/report-links', { label })
      ).json() as SafetyReportLinkIssued;
      const form = (token: string) => call(null, 'POST', '/v1/safety-report-links/form', { token });
      await settle();
      const before = await rowCounts();
      const link = async () =>
        (await admin.query('SELECT to_jsonb(l) AS row FROM safety_report_links l WHERE id=$1', [issued.link.id]))
          .rows[0].row;
      const linkBefore = await link();
      const shown = await form(issued.token);
      expect(shown.statusCode, shown.body).toBe(200);
      expect(shown.headers['cache-control']).toBe('private, no-store');
      expect(Object.keys(shown.json()).sort()).toEqual(['questions', 'questionsDigest']);
      expect(shown.json()).toEqual(await questions());
      expect(shown.json().questions).toEqual([
        {
          id: words.choiceQuestion,
          label: words.choiceQuestionLabel,
          kind: 'choice',
          choices: [
            { id: words.choiceId, label: words.choiceLabel },
            { id: 'on_the_ground', label: 'On the ground' },
          ],
        },
        { id: words.textQuestion, label: words.textQuestionLabel, help: 'A sentence or two.', kind: 'text' },
      ]);
      for (const forbidden of [
        'Example Ridge Survey',
        setup.tenantId,
        label,
        issued.link.id,
        words.classificationId,
        words.classificationLabel,
        words.secondId,
        'classif',
        filed.formId,
      ])
        expect(shown.body, forbidden).not.toContain(forbidden);
      // Nothing was written: no row in any table, the link's hourly count included.
      expect(await rowCounts()).toEqual(before);
      expect(await link()).toEqual(linkBefore);

      // An unknown, a revoked and an expired link get the submission's own answer.
      const now = Date.parse(await databaseNow(pool));
      const expiring = (
        await call(administrator, 'POST', '/v1/sms/report-links', {
          label: 'Ridge open day',
          expiresAt: new Date(now + 1500).toISOString(),
        })
      ).json() as SafetyReportLinkIssued;
      expect((await form(expiring.token)).statusCode).toBe(200);
      expect((await call(administrator, 'POST', `/v1/sms/report-links/${issued.link.id}/revoke`)).statusCode).toBe(200);
      while (Date.parse(await databaseNow(pool)) <= now + 1500)
        await new Promise((resolve) => setTimeout(resolve, 100));
      const bytes = (response: { statusCode: number; body: string; json: () => any }) => {
        const { requestId: _requestId, ...rest } = response.json();
        return `${response.statusCode} ${JSON.stringify(rest)}`;
      };
      const answers = [];
      for (const token of [`ledger-report-${'A'.repeat(43)}`, issued.token, expiring.token]) {
        const refused = await form(token);
        const submission = await call(null, 'POST', '/v1/safety-report-links/submissions', {
          token,
          whatWasSeen: 'A fictional report through a link that is not in use.',
        });
        expect(refused.statusCode).toBe(404);
        expect(bytes(refused)).toBe(bytes(submission));
        answers.push(bytes(refused));
      }
      expect(new Set(answers).size).toBe(1);
      expect(answers[0]).toBe(
        '404 {"error":{"code":"report_link_not_in_use","message":"This reporting link is not in use"}}',
      );
      await settle();
    });

    it('13. takes the same key with the same report and answers once, and refuses it with another answer', async () => {
      const person = await addPerson(`Sage Example ${run}`, ['flight:read']);
      const form = await questions();
      const key = `device-report-${randomUUID()}`;
      const report = {
        whatWasSeen: `A fictional prop strike on a marker ${run}`,
        named: false,
        writtenAt: '2026-11-25T14:03:00.000Z',
        answers: exampleAnswers(words),
        questionsDigest: form.questionsDigest,
      };
      const send = (body: unknown) =>
        call(person.token, 'POST', '/v1/safety-reports', body, { 'idempotency-key': key });
      expect((await send(report)).statusCode).toBe(201);
      const again = await send(report);
      expect(again.statusCode).toBe(409);
      expect(again.json().error.code).toBe('safety_report_already_received');
      const other = await send({
        ...report,
        answers: [report.answers[0], { questionId: words.textQuestion, text: 'Another answer' }],
      });
      expect(other.statusCode).toBe(409);
      expect(other.json().error.code).toBe('idempotency_conflict');
      const fewer = await send({ ...report, answers: [report.answers[0]] });
      expect(fewer.json().error.code).toBe('idempotency_conflict');
      // The key is kept under the reporting channel with a digest, never an answer.
      const kept = await admin.query<{ principal_id: string; digest: string }>(
        'SELECT principal_id,digest FROM idempotency_keys WHERE tenant_id=$1 AND producer_key=$2',
        [setup.tenantId, key],
      );
      expect(kept.rows).toMatchObject([{ principal_id: channelId }]);
      expect(await rowsHolding('Another answer')).toEqual({});
    });

    it('takes answers to any version of the form that was adopted, and refuses what no version asked', async () => {
      const person = await addPerson(`Tatum Example ${run}`, ['flight:read']);
      const shownBefore = await questions();
      // The form changes while a report written against it waits on a phone: a question is retired, a choice reworded.
      const form = (await read<ReportFormInForceResponse>(administrator, '/v1/sms/report-form')).form!;
      const changed: ReportFormBody = {
        ...form.body,
        questions: form.body.questions.map((question) =>
          question.id === words.textQuestion ? { ...question, retired: true as const } : question,
        ),
      };
      await reviseForm(me, administrator, filed.formId, changed);
      const shownNow = await questions();
      expect(shownNow.questionsDigest).not.toBe(shownBefore.questionsDigest);
      expect(shownNow.questions.map((question) => question.id)).toEqual([words.choiceQuestion]);
      const late = await submit(person.token, {
        answers: exampleAnswers(words),
        questionsDigest: shownBefore.questionsDigest,
      });
      const body = (await content(administrator, late.id)).versions[0]!.body as ReportBody;
      expect(body.form!.versionNumber).toBe(form.versionNumber);
      expect(body.answers).toHaveLength(2);
      // Against the form as it is now, the retired question is not one it asks.
      const refuse = async (payload: Record<string, unknown>, code: string) => {
        const response = await call(person.token, 'POST', '/v1/safety-reports', {
          whatWasSeen: 'A fictional report that is refused.',
          named: false,
          ...payload,
        });
        expect(response.statusCode, response.body).toBe(400);
        expect(response.json().error.code).toBe(code);
      };
      await refuse(
        { answers: exampleAnswers(words), questionsDigest: shownNow.questionsDigest },
        'report_answer_not_offered',
      );
      await refuse({ answers: exampleAnswers(words), questionsDigest: 'f'.repeat(64) }, 'report_questions_unknown');
      await refuse({ answers: exampleAnswers(words) }, 'questions_digest_required');
      await refuse(
        {
          answers: [{ questionId: words.choiceQuestion, choice: 'not_a_choice' }],
          questionsDigest: shownNow.questionsDigest,
        },
        'report_answer_not_offered',
      );
      await refuse(
        {
          answers: [
            { questionId: words.choiceQuestion, choice: words.choiceId },
            { questionId: words.choiceQuestion, choice: 'on_the_ground' },
          ],
          questionsDigest: shownNow.questionsDigest,
        },
        'report_answer_not_offered',
      );
      // A text that is too long is refused before the form is read.
      const long = await call(person.token, 'POST', '/v1/safety-reports', {
        whatWasSeen: 'A fictional report that is refused.',
        named: false,
        answers: [{ questionId: words.textQuestion, text: 'x'.repeat(501) }],
        questionsDigest: shownBefore.questionsDigest,
      });
      expect(long.statusCode).toBe(400);
      // A report with no answers needs no digest and is stored as before.
      const plain = await submit(person.token, { questionsDigest: shownNow.questionsDigest });
      const stored = (await content(administrator, plain.id)).versions[0]!.body as ReportBody;
      expect(stored.form).toBeUndefined();
      expect(stored.answers).toBeUndefined();

      // A person who records a report received on paper enters its answers in the adopted version's own words.
      const adopted = { recordId: filed.formId, versionNumber: form.versionNumber, bodyDigest: form.bodyDigest };
      const received = (answers: unknown, formRef: unknown = adopted) =>
        call(administrator, 'POST', '/v1/commands', {
          kind: 'sms.record.open',
          confidentiality: 'safety_report',
          record: {
            kind: 'report',
            schema: 'sms.report.1',
            title: 'Paper form from the crew room',
            ownerId: administratorId,
            body: { narrative: 'Written on the paper form.', received: { channel: 'paper' }, form: formRef, answers },
          },
        });
      const answer = {
        questionId: words.choiceQuestion,
        question: words.choiceQuestionLabel,
        choice: { id: words.choiceId, label: words.choiceLabel },
      };
      expect((await received([answer])).statusCode).toBe(201);
      expect((await received([{ ...answer, question: 'Another question' }])).json().error.code).toBe(
        'report_answer_not_offered',
      );
      expect((await received([answer], { ...adopted, versionNumber: 99 })).json().error.code).toBe(
        'report_form_not_adopted',
      );
      await reviseForm(me, administrator, filed.formId, form.body);
      await settle();
    });

    it('14. shows another organization none of it', async () => {
      const created = await setUpOrganization(admin, otherSetup, 'local', []);
      if (!created.created) throw new Error('The organization should be new');
      const theirs = created.developmentToken!;
      await changeAuthority(theirs, created.administratorId, ['sms:report:read']);
      // Its form, its questions and its counts are its own.
      expect((await read<ReportFormInForceResponse>(theirs, '/v1/sms/report-form')).form).toBeNull();
      expect((await read<ReportFormQuestions>(theirs, '/v1/safety-reports/form')).questions).toEqual([]);
      const counted = await read<SafetyReportCounts>(theirs, '/v1/reports/safety-reports');
      expect(counted.classifications).toEqual([]);
      expect(counted.total).toEqual({ reports: 0, unclassified: 0 });
      expect((await read<SmsHomeResponse>(theirs, '/v1/sms/home')).attention.reportsToClassify).toEqual({
        readable: true,
        listInForce: false,
        unclassified: 0,
      });
      for (const url of [`/v1/sms/records/${filed.reportId}`, `/v1/sms/records/${filed.reportId}/content`])
        expect((await call(theirs, 'GET', url)).statusCode, url).toBe(404);
      expect((await classify(as(theirs), filed.reportId, [words.classificationId], 1)).statusCode).toBe(404);
      // With no form of its own, an answer to the first organization's questions is to questions it never asked.
      const answered = await call(theirs, 'POST', '/v1/safety-reports', {
        whatWasSeen: 'A fictional report in the second organization.',
        named: false,
        answers: exampleAnswers(words),
        questionsDigest: filed.questionsDigest,
      });
      expect(answered.json().error.code).toBe('report_questions_unknown');
      // The functions that disclose return nothing of another organization's report, and keep no reading of it.
      const disclosures = async () =>
        (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM sms_restricted_disclosures')).rows[0]!.n;
      const before = await disclosures();
      const scoped = await pool.connect();
      try {
        await scoped.query('BEGIN');
        await scoped.query("SELECT set_config('ledger.tenant_id',$1,true),set_config('ledger.principal_id',$2,true)", [
          otherSetup.tenantId,
          created.administratorId,
        ]);
        expect((await scoped.query('SELECT * FROM ledger_report_classifications($1)', [filed.reportId])).rows).toEqual(
          [],
        );
        const theirCounts = await scoped.query(
          "SELECT * FROM ledger_safety_report_counts(date '2020-01-01',date '2030-01-01',$1)",
          [zone],
        );
        expect(theirCounts.rows).toEqual([]);
        // Asked as nobody, or as a person of the first organization under the second's scope, both refuse.
        await scoped.query("SELECT set_config('ledger.principal_id',$1,true)", [administratorId]);
        await expect(scoped.query('SELECT * FROM ledger_report_classifications($1)', [filed.reportId])).rejects.toThrow(
          /sms:report:read/,
        );
      } finally {
        await scoped.query('ROLLBACK');
        scoped.release();
      }
      expect(await disclosures()).toBe(before);
    });

    it('15. still tells a receipt code only whether its report is received or closed', async () => {
      const status = () => call(null, 'POST', '/v1/safety-reports/receipt', { code: filed.code });
      const received = await status();
      expect(received.statusCode, received.body).toBe(200);
      expect(received.json()).toEqual({ status: 'received' });
      const detail = await read<SmsRecordDetailResponse>(administrator, `/v1/sms/records/${filed.reportId}`);
      // Classifying left the report's basis as it was, so a person closing it is not made to start again.
      expect(detail.record.revision).toBe(1);
      await command(administrator, {
        kind: 'decision.record',
        subject: { kind: 'sms', id: filed.reportId },
        expectedRevision: detail.basis.revision,
        expectedDependencyBasis: detail.basis.dependencyBasis,
        decision: { kind: 'record.close', note: 'Link antenna replaced and the crew briefed.' },
      });
      expect((await status()).json()).toEqual({ status: 'closed' });
      // A closed report keeps its classification and may still be classified.
      expect((await content(administrator, filed.reportId)).classifications).toHaveLength(1);
      expect((await classify(me, filed.reportId, [words.secondId], 1)).statusCode).toBe(201);
      expect((await status()).json()).toEqual({ status: 'closed' });
    });
  },
);
