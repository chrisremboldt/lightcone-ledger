import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/index.js';
import { inventedCodeVersions, inventedRegisterDocuments } from '../../apps/emulators/src/published-text.js';
import { processNoticeSchedule } from '../../apps/workers/src/index.js';
import {
  parsePublications,
  publishedCodeAmendmentsAdapter,
  publishedRegisterDocumentsAdapter,
  type ObservationAdapter,
  type PublicationsBinding,
} from '../../packages/adapters/src/index.js';
import { completeObservations } from '../../packages/adapters/src/adapter-contract.js';
import { READ_ATTEMPT_CONTENT_TYPE } from '../../packages/adapters/src/source-transports.js';
import type {
  AdoptionRuleCoverageResponse,
  NoticeListResponse,
  OrganizationCoverageResponse,
  RulePackVersionResponse,
} from '../../packages/contracts/src/index.js';
import { getRulePackVersion } from '../../packages/domain/src/rule-pack-registry.js';
import { sha256 } from '../../packages/integrity/src/index.js';
import { createPool, MemoryObjectStore, type AuthContext } from '../../packages/persistence/src/index.js';
import { coverageTenant, type CoverageTenant } from './coverage-tenant.js';
import { settleOwnedWork } from './worker-queue.js';

/**
 * What a publisher has listed since the text a pack quotes, end to end in one fictional organization
 * (docs/design/published-text-changes.md): each adapter's own translation of an answer is submitted through the
 * public API as its process would submit it, the coverage read says what a person sees, and the periodic pass writes
 * the notices. The later versions and documents are the emulators' invented ones; nobody published them.
 */
describe('published text a pack quotes', () => {
  let tenant: CoverageTenant;
  let other: CoverageTenant;
  let app: Awaited<ReturnType<typeof createApp>>;
  let adoption107: string;
  let adoption108: string;
  let otherAdoption: string;
  let colleague: AuthContext;
  let quiet: AuthContext;
  const pool = createPool();
  const workers = createPool(process.env.WORKER_DATABASE_URL);
  const retained = new Map<string, string>();
  const SOURCE = 'regulation-publishers';
  const PUBLICATIONS = '14CFR107@2026-01-01;14CFR108@2025-08-07;RIN:2120-AL82;DOCKET:FAA-2025-1908';

  const binding = (): PublicationsBinding => ({
    ...parsePublications(PUBLICATIONS),
    organizationId: `organization:${tenant.tenantId}`,
  });

  /** Translates one message with the adapter and submits what it gives, original first, as the adapter process does. */
  async function submit(
    adapter: ObservationAdapter<PublicationsBinding>,
    body: string,
    contentType = 'application/json',
    to: CoverageTenant = tenant,
  ) {
    const bytes = Buffer.from(body, 'utf8');
    const { drafts, rejections } = adapter.translate(
      { bytes, contentType, transport: { method: 'GET', path: '/recorded' }, capturedAt: new Date().toISOString() },
      { subjects: { scope: 'source' }, binding: { ...binding(), organizationId: `organization:${to.tenantId}` } },
    );
    expect(rejections).toEqual([]);
    if (!drafts.length) return [];
    // The adapter process retains the same bytes once, by their digest; so does this.
    const held = `${to.tenantId}\n${sha256(bytes)}`;
    const artifactId = retained.get(held) ?? (await to.upload(bytes));
    retained.set(held, artifactId);
    const responses = [];
    for (const observation of completeObservations(adapter.descriptor, drafts, artifactId)) {
      const response = await to.call(
        to.operator,
        'POST',
        '/v1/inputs',
        { sourceId: SOURCE, kind: 'observation', occurredAt: observation.occurredAt, payload: observation },
        { 'idempotency-key': `published:${sha256(JSON.stringify(observation))}` },
      );
      expect(response.statusCode, response.body).toBe(201);
      responses.push(response.json() as { receipt: { id: string } });
    }
    return responses;
  }
  const code = (part: string, identifier: string) =>
    inventedCodeVersions[part]!.find((text) => (JSON.parse(text) as { identifier: string }).identifier === identifier)!;
  const registerDocument = (number: string) =>
    inventedRegisterDocuments.find(
      (text) => (JSON.parse(text) as { document_number: string }).document_number === number,
    )!;
  /** A read as the transport records it, at the database's present time unless one is given. */
  const readOf = (adapter: ObservationAdapter<PublicationsBinding>, outcome: 'answered' | 'failed', at?: string) =>
    submit(
      adapter,
      JSON.stringify({
        readAttempt: 1,
        at: at ?? new Date().toISOString(),
        outcome,
        ...(outcome === 'failed' ? { reason: 'the service answered 503' } : {}),
      }),
      READ_ATTEMPT_CONTENT_TYPE,
    );

  async function coverage(adoptionId: string, of: CoverageTenant = tenant): Promise<AdoptionRuleCoverageResponse> {
    const read = await of.call(of.actor, 'GET', `/v1/organization/coverage/adoptions/${adoptionId}`);
    expect(read.statusCode, read.body).toBe(200);
    return read.json() as AdoptionRuleCoverageResponse;
  }
  async function adoptionOf(of: CoverageTenant, packId: string): Promise<string> {
    const shown = (await of.call(of.actor, 'GET', '/v1/organization/coverage')).json() as OrganizationCoverageResponse;
    return shown.adoptions.find((adoption) => adoption.pack.packId === packId)!.id;
  }

  async function person(id: string, name: string, capabilities: string[]): Promise<AuthContext> {
    const principal: AuthContext = {
      id: `${tenant.tenantId}:${id}`,
      tenantId: tenant.tenantId,
      name,
      kind: 'human',
      capabilities,
      revision: 1,
    };
    await tenant.admin.query('INSERT INTO principals(id,tenant_id,name,kind,capabilities) VALUES($1,$2,$3,$4,$5)', [
      principal.id,
      tenant.tenantId,
      name,
      'human',
      capabilities,
    ]);
    await tenant.admin.query('INSERT INTO api_credentials(token_hash,principal_id) VALUES($1,$2)', [
      sha256(`ledger-dev-${principal.id}`),
      principal.id,
    ]);
    return principal;
  }
  const local = (principal: AuthContext, method: 'GET' | 'PUT', url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ledger-dev-${principal.id}`, 'idempotency-key': randomUUID() },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  async function notices(of: CoverageTenant = tenant) {
    return (
      await of.admin.query<{ channel: string; kind: string; recipient_id: string; key: string; content: any }>(
        `SELECT channel,kind,recipient_id,key,content FROM notices WHERE tenant_id=$1 AND kind='published_text'
         ORDER BY created_at,id`,
        [of.tenantId],
      )
    ).rows;
  }
  /** One periodic pass over the organization, as the worker makes it. */
  async function pass(of: CoverageTenant = tenant): Promise<number> {
    await of.admin.query('INSERT INTO notice_schedules(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [of.tenantId]);
    const leased = await of.admin.query(
      `UPDATE notice_schedules SET lease_owner='test-owner',lease_until=clock_timestamp()+interval '1 minute',
         generation=generation+1 WHERE tenant_id=$1 RETURNING generation`,
      [of.tenantId],
    );
    return (await processNoticeSchedule(
      workers,
      {
        tenant_id: of.tenantId,
        generation: String(leased.rows[0].generation),
        lease_owner: 'test-owner',
        worker_id: `${of.tenantId}:worker`,
      },
      { digestHour: 24 },
    ))!;
  }
  const counted = async (table: string) =>
    Number(
      (await tenant.admin.query(`SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id=$1`, [tenant.tenantId])).rows[0]
        .count,
    );

  beforeAll(async () => {
    tenant = await coverageTenant('published-text');
    other = await coverageTenant('published-text-other');
    for (const of of [tenant, other]) {
      const current = await of.call(of.actor, 'GET', `/v1/authority/principals/${encodeURIComponent(of.operator.id)}`);
      const granted = await of.call(of.actor, 'POST', '/v1/commands', {
        kind: 'authority.update',
        principalId: of.operator.id,
        expectedRevision: current.json().principal.revision,
        capabilities: current.json().principal.capabilities,
        observationGrants: [
          { sourceId: of.sourceId, observationType: 'operator.record' },
          ...['amendment', 'document', 'read'].map((noun) => ({
            sourceId: SOURCE,
            observationType: `published-text.${noun}`,
          })),
        ],
      });
      expect(granted.statusCode, granted.body).toBe(201);
    }
    await tenant.adopt(getRulePackVersion('ledger.part107', 2)!, 'active');
    await tenant.adopt(getRulePackVersion('ledger.part108-nprm', 3)!, 'shadow');
    await other.adopt(getRulePackVersion('ledger.part107', 2)!, 'active');
    await tenant.settle();
    await other.settle();
    adoption107 = await adoptionOf(tenant, 'ledger.part107');
    adoption108 = await adoptionOf(tenant, 'ledger.part108-nprm');
    otherAdoption = await adoptionOf(other, 'ledger.part107');
    colleague = await person('reader', 'Blake Example', ['evidence:read', 'flight:read']);
    quiet = await person('adopter', 'Avery Example', ['evidence:read', 'flight:read', 'pack:adopt']);
    // Created after the organizations' own apps, so this one decides that email notices are written.
    app = await createApp({ pool, env: 'local', noticeEmail: true, objectStore: new MemoryObjectStore() });
    await app.ready();
    for (const [principal, update] of [
      [tenant.actor, { email: 'adopter@example.org' }],
      [colleague, { email: 'reader@example.org' }],
      [quiet, { email: 'avery@example.org', choices: { published_text: false } }],
    ] as const)
      expect((await local(principal, 'PUT', '/v1/notices/settings', update)).statusCode).toBe(200);
    const webhook = await local(tenant.actor, 'PUT', '/v1/notices/webhook', { url: 'http://127.0.0.1:9/notices' });
    expect(webhook.statusCode, webhook.body).toBe(200);
  });
  afterAll(async () => {
    if (tenant)
      await tenant.admin.query(
        `UPDATE notice_deliveries SET state='done',lease_owner=NULL,lease_until=NULL WHERE tenant_id=ANY($1::text[])`,
        [[tenant.tenantId, other?.tenantId].filter(Boolean)],
      );
    if (tenant) await settleOwnedWork([tenant.prefix, ...(other ? [other.prefix] : [])]);
    await app?.close();
    await tenant?.close();
    await other?.close();
    await pool.end();
    await workers.end();
  });

  it('says where each built-in pack’s text is published, beside the pack and outside its digest', async () => {
    const part107 = (
      await tenant.call(tenant.actor, 'GET', '/v1/rule-packs/ledger.part107/versions/2')
    ).json() as RulePackVersionResponse;
    expect(part107.publishedAs).toEqual([
      {
        sourceId: 'govinfo.cfr.2026.title14.vol2.part107',
        publication: { kind: 'code', title: 14, part: '107', editionDate: '2026-01-01' },
      },
    ]);
    expect(part107.pack.digest).toBe('701c04fe1e9c8ad0e330b9826fe864391d0583cb706387f248d24c40e4b0a1c8');
    expect(JSON.stringify(part107.pack)).not.toContain('publishedAs');
    const waiver = (
      await tenant.call(tenant.actor, 'GET', '/v1/rule-packs/ledger.example-waiver/versions/1')
    ).json() as RulePackVersionResponse;
    expect(waiver.pack).toBeDefined();
    expect(waiver.publishedAs).toBeUndefined();
  });

  it('says no read is on file before the publisher has been read, and nothing about the text', async () => {
    const read = await coverage(adoption107);
    expect(read.publishedText).toHaveLength(1);
    expect(read.publishedText![0]!.lines).toEqual([
      'Published text: 14 CFR Part 107, edition of 1 January 2026. No read of the publisher is on file, so nothing here says whether that text has changed since.',
    ]);
    expect(read.publishedText![0]!.follow).toEqual({ code: '14CFR107@2026-01-01' });
    expect(read.rules.some((rule) => rule.textChanges)).toBe(false);
    expect(read.sections.some((section) => section.withChangedText)).toBe(false);
  });

  it('records a failed read, and says the publisher was asked and did not answer', async () => {
    await readOf(publishedCodeAmendmentsAdapter, 'failed', '2026-11-20T12:00:00.000Z');
    const [entry] = (await coverage(adoption107)).publishedText!;
    expect(entry!.lines[0]).toContain(
      'The publisher has been asked and has not answered: the last read, on 20 November 2026',
    );
    expect(entry!.lines[0]).toContain(
      'failed (the service answered 503). Nothing here says whether that text has changed since.',
    );
  });

  it('records each version of a section once, shows the line beside each rule quoting it, and evaluates nothing', async () => {
    await tenant.settle();
    const before = { evaluations: await counted('rule_evaluations'), work: await counted('rule_evaluation_work') };
    const findingsBefore = await counted('finding_views');
    const first = await submit(publishedCodeAmendmentsAdapter, code('107', '107.51'));
    await submit(publishedCodeAmendmentsAdapter, code('107', '107.36'));
    await submit(publishedCodeAmendmentsAdapter, code('107', '107.3'));
    // The same content issued again is not an amendment: the adapter gives nothing to submit.
    expect(await submit(publishedCodeAmendmentsAdapter, code('107', '107.65'))).toEqual([]);
    // The same amendment read a second time: the first receipt, and one record.
    const again = await submit(publishedCodeAmendmentsAdapter, code('107', '107.51'));
    expect(again[0]!.receipt.id).toBe(first[0]!.receipt.id);
    const onFile = await tenant.admin.query(
      `SELECT observation->'values'->>'identifier' AS identifier FROM observations
       WHERE tenant_id=$1 AND observation_type='published-text.amendment' ORDER BY 1`,
      [tenant.tenantId],
    );
    expect(onFile.rows.map((row) => row.identifier)).toEqual(['107.3', '107.36', '107.51']);

    const read = await coverage(adoption107);
    const lines = Object.fromEntries(
      read.rules.filter((rule) => rule.textChanges).map((rule) => [rule.leafId, rule.textChanges!]),
    );
    const quoting = (section: string) =>
      getRulePackVersion('ledger.part107', 2)!
        .leaves.filter((leaf) => leaf.section === section)
        .map((leaf) => leaf.id);
    expect(Object.keys(lines).sort()).toEqual([...quoting('107.36'), ...quoting('107.51')].sort());
    expect(lines[quoting('107.51')[0]!]).toEqual([
      {
        section: '107.51',
        effectiveOn: '2026-03-16',
        issuedOn: '2026-03-16',
        removed: false,
        sentence: 'The published text of § 107.51 was amended on 16 March 2026, after the edition this pack quotes.',
        readAt: 'https://www.ecfr.gov/on/2026-03-16/title-14/section-107.51',
      },
    ]);
    expect(lines[quoting('107.36')[0]!]![0]!.sentence).toBe(
      '§ 107.36 was removed from the published text on 16 March 2026, after the edition this pack quotes. The publisher’s interface does not say whether its words moved to another section.',
    );
    expect(read.sections.find((section) => section.id === '107.51')!.withChangedText).toBe(quoting('107.51').length);
    expect(read.sections.find((section) => section.id === '107.3')).toBeUndefined();
    // The counts of every rule are what they were: the line is beside the rule, not in its results.
    expect(read.rules.every((rule) => rule.counts === null || Object.values(rule.counts).every(Number.isInteger))).toBe(
      true,
    );

    await tenant.settle();
    expect({ evaluations: await counted('rule_evaluations'), work: await counted('rule_evaluation_work') }).toEqual(
      before,
    );
    expect(await counted('finding_views')).toBe(findingsBefore);
  });

  it('holds the notice until an answered read is on file after the amendment, then tells each adopter once', async () => {
    // Only a failed read is on file: the answer that held these versions may not all be here.
    expect(await pass()).toBe(0);
    expect(await notices()).toEqual([]);
    await readOf(publishedCodeAmendmentsAdapter, 'answered');
    const written = await pass();
    const rows = await notices();
    expect(written).toBe(rows.length);
    const key = 'published-text.amended:14:107:2026-03-16:2026-03-16';
    expect(rows.map((row) => `${row.channel} ${row.recipient_id.split(':').at(-1)} ${row.key}`).sort()).toEqual([
      // A person who may adopt packs and has an address; one who turned the kind off gets no email.
      `email actor ${key}`,
      // The organization's webhook hears of it for each person who may adopt packs.
      `webhook actor ${key}`,
      `webhook adopter ${key}`,
    ]);
    // A person who may not adopt packs gets none, whatever their address.
    expect(rows.some((row) => row.recipient_id === colleague.id)).toBe(false);
    expect(rows[0]!.content).toMatchObject({
      kind: 'published_text',
      event: 'published-text.amended',
      record: { label: 'Rule pack', id: 'ledger.part107', path: '/rules/coverage/ledger.part107' },
      publishedText: {
        subject: 'The published text of 14 CFR Part 107 changed on 16 March 2026',
        sentence:
          'The published text of 14 CFR § 107.51 was amended on 16 March 2026, and § 107.36 was removed from it that day, after the edition “Part 107 checks (14 CFR as of 2026-01-01)” version 2 quotes (1 January 2026).',
      },
    });
    // A second pass, and a second read, write nothing new.
    expect(await pass()).toBe(0);
    await readOf(publishedCodeAmendmentsAdapter, 'answered');
    expect(await pass()).toBe(0);
    expect(await notices()).toHaveLength(rows.length);

    const [entry] = (await coverage(adoption107)).publishedText!;
    expect(entry!.lines[0]).toMatch(
      /^Published text: 14 CFR Part 107, edition of 1 January 2026\. The publisher was last read on .+ and lists changes after that edition to 2 sections this pack quotes, marked below\.$/,
    );
    expect(entry!.changedSections).toBe(2);
    const listed = (await local(tenant.actor, 'GET', '/v1/notices')).json() as NoticeListResponse;
    expect(listed.notices.find((notice) => notice.kind === 'published_text')).toMatchObject({
      sentence: expect.stringContaining('was amended on 16 March 2026'),
      reference: 'Rule pack ledger.part107 · Part 107 checks (14 CFR as of 2026-01-01)',
      path: '/rules/coverage/ledger.part107',
    });
  });

  it('tells nobody of a reopening published before the rulemaking was first read, and lists it', async () => {
    const earlier = registerDocument('2027-90001').replace(
      '"publication_date":"2027-01-20"',
      '"publication_date":"2026-01-28"',
    );
    await submit(publishedRegisterDocumentsAdapter, earlier);
    await readOf(publishedRegisterDocumentsAdapter, 'answered');
    expect(await pass()).toBe(0);
    const [entry] = (await coverage(adoption108)).publishedText!;
    expect(entry!.documents).toEqual([
      expect.objectContaining({
        documentNumber: '2027-90001',
        documentType: 'proposed_rule',
        line: '28 January 2026 · Proposed Rule · “Notice of proposed rulemaking; reopening of comment period.”',
      }),
    ]);
    expect(entry!.documents[0]!.notice).toBeUndefined();
    expect(entry!.lines[0]).toMatch(
      /^Published text: a proposed rule, Federal Register document 2025-14992 of 7 August 2025 \(RIN 2120-AL82, docket FAA-2025-1908\)\. The Federal Register was last read on .+ and lists 1 later document for this rulemaking, below\.$/,
    );
    expect(entry!.follow).toEqual({
      register: 'RIN:2120-AL82;DOCKET:FAA-2025-1908;14CFR108@2025-08-07',
      code: '14CFR108@2025-08-07',
    });
  });

  it('tells of a correction as a document of the type Proposed Rule, and of a Rule document by its type and action line', async () => {
    await submit(publishedRegisterDocumentsAdapter, registerDocument('2027-90002'));
    await submit(publishedRegisterDocumentsAdapter, registerDocument('2027-90003'));
    await submit(publishedRegisterDocumentsAdapter, registerDocument('2027-90004'));
    // Held until the read that found them is on file.
    expect(await pass()).toBe(0);
    await readOf(publishedRegisterDocumentsAdapter, 'answered');
    await pass();
    const told = (await notices()).filter(
      (row) => row.channel === 'email' && row.key.startsWith('published-text.document'),
    );
    expect(told.map((row) => row.key)).toEqual([
      'published-text.document:2027-90004',
      'published-text.document:2027-90003',
      'published-text.document:2027-90002',
    ]);
    const byKey = Object.fromEntries(told.map((row) => [row.key.split(':')[1], row.content.publishedText]));
    expect(byKey['2027-90002']).toMatchObject({
      subject:
        'A document of type Proposed Rule was published in rulemaking RIN 2120-AL82 (Part 108 NPRM checks (shadow only))',
      sentence:
        'The Federal Register published a document of type Proposed Rule on 3 February 2027 in the rulemaking “Part 108 NPRM checks (shadow only)” version 3 quotes (RIN 2120-AL82). Its action line reads “Notice of proposed rulemaking (NPRM); correction.” It is published as a correction of document 2025-14992.',
    });
    expect(byKey['2027-90003']).toMatchObject({
      subject: 'A document of type Rule was published in rulemaking RIN 2120-AL82 (Part 108 NPRM checks (shadow only))',
      sentence:
        'The Federal Register published a document of type Rule on 14 May 2027 in the rulemaking “Part 108 NPRM checks (shadow only)” version 3 quotes (RIN 2120-AL82). Its action line reads “Final rule.”',
      addresses: ['https://www.federalregister.gov/documents/2027/05/14/2027-90003/invented-for-a-test'],
      facts: { documentType: 'rule', sourceType: 'Rule', action: 'Final rule.', effectiveOn: '2027-07-13' },
    });
    // A notification of the type Rule that only cites the proposed part is said to cite it, not to be of the rulemaking.
    expect(byKey['2027-90004'].sentence).toBe(
      'The Federal Register published a document of type Rule on 1 June 2027 that cites 14 CFR Part 108, the part the rulemaking “Part 108 NPRM checks (shadow only)” version 3 quotes (RIN 2120-AL82) proposes. Its action line reads “Notification of availability.”',
    );
    // Nothing Ledger wrote calls any of them a final rule: the words are the publisher's, in quotation marks.
    for (const text of Object.values(byKey) as { subject: string; sentence: string }[])
      expect(`${text.subject} ${text.sentence.replace(/“[^”]*”/g, '')}`).not.toMatch(/final rule/i);

    const [entry] = (await coverage(adoption108)).publishedText!;
    expect(
      entry!.documents.map(
        (item) => `${item.documentNumber} ${item.documentType} ${item.notice ? 'raised' : 'listed'}`,
      ),
    ).toEqual([
      '2027-90004 rule raised',
      '2027-90003 rule raised',
      '2027-90002 proposed_rule listed',
      '2027-90001 proposed_rule listed',
    ]);
    expect(entry!.documents[1]!.notice).toBe(
      'On 14 May 2027 the Federal Register published a document of type Rule in this rulemaking. Its action line reads “Final rule.” It states an effective date of 13 July 2027. This pack quotes the proposal of 7 August 2025.',
    );
    expect(await pass()).toBe(0);
  });

  it('tells of a reopening published after the rulemaking was first read, still as a proposed rule', async () => {
    const later = registerDocument('2027-90001')
      .replace('"document_number":"2027-90001"', '"document_number":"2027-90005"')
      .replace('/2027-90001/', '/2027-90005/');
    await submit(publishedRegisterDocumentsAdapter, later);
    await readOf(publishedRegisterDocumentsAdapter, 'answered');
    await pass();
    const told = (await notices()).find(
      (row) => row.channel === 'email' && row.key === 'published-text.document:2027-90005',
    );
    expect(told!.content.publishedText).toMatchObject({
      subject:
        'A document of type Proposed Rule was published in rulemaking RIN 2120-AL82 (Part 108 NPRM checks (shadow only))',
      facts: { documentType: 'proposed_rule' },
    });
    expect((await notices()).some((row) => row.key === 'published-text.document:2027-90001')).toBe(false);
  });

  it('says the proposed part is in the Code beside each rule quoting a section of it, and tells of it once', async () => {
    let read = await coverage(adoption108);
    expect(read.publishedText![0]!.lines[1]).toMatch(
      /^The Code of Federal Regulations was last read on .+ and lists no section of 14 CFR Part 108 that this pack quotes from the proposal\.$/,
    );
    for (const identifier of ['108.40', '108.45', '108.999'])
      await submit(publishedCodeAmendmentsAdapter, code('108', identifier));
    expect(await pass()).toBe(0);
    await readOf(publishedCodeAmendmentsAdapter, 'answered');
    await pass();
    read = await coverage(adoption108);
    const beside = read.rules.filter((rule) => rule.textChanges);
    expect(new Set(beside.map((rule) => rule.section))).toEqual(new Set(['108.40', '108.45']));
    expect(beside[0]!.textChanges![0]!.sentence).toMatch(
      /^§ 108\.4[05] is now published in the Code of Federal Regulations, with text dated 13 July 2027\. This pack quotes the proposal of 7 August 2025, not that text\.$/,
    );
    expect(read.publishedText![0]!.lines[1]).toContain(
      'lists 2 sections of 14 CFR Part 108 that this pack quotes from the proposal, marked below.',
    );
    const told = (await notices()).filter((row) => row.key.startsWith('published-text.in-code'));
    expect(told.map((row) => `${row.channel} ${row.key}`).sort()).toEqual([
      'email published-text.in-code:14:108:2027-07-13:2027-07-13',
      'webhook published-text.in-code:14:108:2027-07-13:2027-07-13',
      'webhook published-text.in-code:14:108:2027-07-13:2027-07-13',
    ]);
    expect(told[0]!.content.publishedText.sentence).toBe(
      '14 CFR Part 108 is now published in the Code of Federal Regulations, with text dated 13 July 2027. “Part 108 NPRM checks (shadow only)” version 3 quotes the proposal of 7 August 2025.',
    );
    // The pack is what it was: the same version, in the mode it was adopted in.
    expect(read).toMatchObject({ packId: 'ledger.part108-nprm', version: 3, mode: 'shadow' });
  });

  it('shows another organization nothing of this one’s, and tells it nothing', async () => {
    const read = await coverage(otherAdoption, other);
    expect(read.publishedText![0]!.lines[0]).toContain('No read of the publisher is on file');
    expect(read.rules.some((rule) => rule.textChanges)).toBe(false);
    expect(await pass(other)).toBe(0);
    expect(await notices(other)).toEqual([]);
    // Its own read is its own: it then says its publisher answered, and still lists nothing of the other's.
    await submit(
      publishedCodeAmendmentsAdapter,
      JSON.stringify({ readAttempt: 1, at: new Date().toISOString(), outcome: 'answered' }),
      READ_ATTEMPT_CONTENT_TYPE,
      other,
    );
    expect((await coverage(otherAdoption, other)).publishedText![0]!.lines[0]).toContain(
      'lists no change after that edition to a section this pack quotes.',
    );
  });

  it('refuses a published-text observation about anything but the organization', async () => {
    const artifactId = await tenant.upload(Buffer.from('{}'));
    const refused = await tenant.call(tenant.operator, 'POST', '/v1/inputs', {
      sourceId: SOURCE,
      kind: 'observation',
      occurredAt: '2026-03-16T00:00:00Z',
      payload: {
        type: 'published-text.amendment',
        version: 1,
        subject: { kind: 'aircraft', id: 'RIDGE-AC-1', scope: 'source' },
        occurredAt: '2026-03-16T00:00:00Z',
        fidelity: 'captured_source_replay',
        limitations: [],
        originalArtifactId: artifactId,
        values: {
          codeTitle: '14',
          part: '107',
          unit: 'section',
          identifier: '107.51',
          heading: '§ 107.51 Invented.',
          effectiveOn: '2026-03-16',
          issuedOn: '2026-03-16',
          removed: false,
        },
      },
    });
    expect(refused.statusCode).toBe(400);
  });
});
