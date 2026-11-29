import 'dotenv/config';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assuranceQuestions,
  questionListForRecord,
  questionListOfRecord,
  questionsNotLookedAt,
  type AssuranceAnswer,
  type AssuranceBody,
  type AssuranceQuestionList,
  type QuestionListsResponse,
  type RulePackVersion,
  type SmsBasis,
  type SmsDecisionInput,
  type SmsRecordDetailResponse,
} from '../../packages/contracts/src/index.js';
import { readSafetyFile } from '../../packages/cli/src/index.js';
import { canonicalDigest, sha256 } from '../../packages/integrity/src/index.js';
import type { AuthContext } from '../../packages/persistence/src/index.js';
import {
  buildPackFolder,
  packFileVersion,
  registerPackFolder,
  registerStandardPacks,
} from '../../packages/standard-packs/src/index.js';
import { coverageTenant, type CoverageTenant } from './coverage-tenant.js';
import { databaseNow, settleOwnedWork } from './worker-queue.js';

// An audit run from a question list (docs/design/audit-question-lists.md): the example list of
// examples/audit-question-list is built, loaded from a pack folder and adopted; an audit is opened from it, saved part
// way, revised and signed; the list gains a newer version and the record keeps the one it used; a second audit is
// compared with the first. If this test and those documents disagree, this test is right.
const example = new URL('../../examples/audit-question-list/', import.meta.url);
const LIST = 'example-ridge-audits.operations-audit';

type Role = 'safety' | 'executive';
const capabilities: Record<Role, string[]> = {
  safety: ['sms:read', 'sms:write', 'decision:write'],
  executive: ['sms:read', 'sms:adopt', 'decision:write'],
};

describe.runIf(process.env.LEDGER_ENV !== 'staging')('an audit run from a question list', () => {
  let tenant: CoverageTenant;
  let folder: string;
  let pack: RulePackVersion;
  let nextPack: RulePackVersion;
  let adoptionId: string;
  const people = {} as Record<Role, AuthContext>;
  let yesterday: string;
  let today: string;
  let nextWeek: string;
  let firstId: string;
  let carried: AssuranceQuestionList;

  beforeAll(async () => {
    registerStandardPacks();
    folder = mkdtempSync(join(process.cwd(), '.local', 'audit-question-list-'));
    const built = buildPackFolder(new URL('.', example).pathname);
    writeFileSync(join(folder, 'example-ridge-audits-v1.pack.json'), JSON.stringify(built.file));
    // The next version of the pack, loaded with the first as a folder holds them: the same file with a question of
    // the list reworded and one question more. The organization adopts it later.
    const { digest, ...content } = structuredClone(built.file);
    void digest;
    const next = { ...content, version: 2, questionLists: [{ ...content.questionLists![0]!, version: 2 }] };
    next.questionLists[0]!.sections[1]!.questions[0]!.text =
      'Is every battery, in use or spare, entered in the battery log?';
    next.questionLists[0]!.sections[2]!.questions.push({
      id: 'Q7',
      text: 'Is each visual observer briefed before the flight?',
    });
    writeFileSync(
      join(folder, 'example-ridge-audits-v2.pack.json'),
      JSON.stringify({ ...next, digest: packFileVersion(next).digest }),
    );
    const loaded = registerPackFolder(folder).map((entry) => entry.version);
    pack = loaded.find((version) => version.version === 1)!;
    nextPack = loaded.find((version) => version.version === 2)!;
    tenant = await coverageTenant('audit-question-list');
    for (const role of Object.keys(capabilities) as Role[]) {
      people[role] = {
        tenantId: tenant.tenantId,
        id: `${tenant.tenantId}:${role}`,
        revision: 1,
        kind: 'human',
        name: `Avery Example ${role}`,
        capabilities: capabilities[role],
      };
      await tenant.admin.query(
        "INSERT INTO principals(id,tenant_id,name,kind,capabilities) VALUES($1,$2,$3,'human',$4)",
        [people[role].id, tenant.tenantId, people[role].name, capabilities[role]],
      );
      await tenant.admin.query('INSERT INTO api_credentials(token_hash,principal_id) VALUES($1,$2)', [
        sha256(`ledger-dev-${people[role].id}`),
        people[role].id,
      ]);
    }
    const now = Date.parse(await databaseNow(tenant.admin));
    const day = (offset: number) => new Date(now + offset * 86_400_000).toISOString().slice(0, 10);
    [yesterday, today, nextWeek] = [day(-1), day(0), day(7)];
  });
  afterAll(async () => {
    if (tenant) await settleOwnedWork([tenant.prefix]);
    await tenant?.close();
  });

  async function post(principal: AuthContext, payload: unknown, headers: Record<string, string> = {}) {
    return tenant.call(principal, 'POST', '/v1/commands', payload, headers);
  }
  async function detail(id: string): Promise<SmsRecordDetailResponse> {
    const response = await tenant.call(people.safety, 'GET', `/v1/sms/records/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }
  async function lists(): Promise<QuestionListsResponse['lists']> {
    const response = await tenant.call(people.safety, 'GET', '/v1/sms/question-lists');
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as QuestionListsResponse).lists;
  }
  const decision = (id: string, basis: SmsBasis, input: SmsDecisionInput) => ({
    kind: 'decision.record' as const,
    subject: { kind: 'sms' as const, id },
    expectedRevision: basis.revision,
    expectedDependencyBasis: basis.dependencyBasis,
    decision: input,
  });
  const record = (title: string, body: AssuranceBody) => ({
    kind: 'assurance' as const,
    schema: 'sms.assurance.1' as const,
    title,
    ownerId: people.safety.id,
    body,
  });
  const audit = (
    questionList: AssuranceQuestionList | undefined,
    extra: Partial<AssuranceBody> = {},
  ): AssuranceBody => ({
    assuranceType: 'audit',
    performedOn: yesterday,
    scope: 'The survey operation, the last six months.',
    examined: 'Ten flight records, the battery log and the training records.',
    ...(questionList ? { questionList } : {}),
    findings: [],
    actions: [],
    ...extra,
  });
  /** The list with these answers; a question not named keeps the answer it has. */
  const answered = (
    list: AssuranceQuestionList,
    answers: Record<string, AssuranceAnswer | [AssuranceAnswer, string]>,
  ): AssuranceQuestionList => ({
    ...list,
    sections: list.sections.map((section) => ({
      ...section,
      questions: section.questions.map((question) => {
        const given = answers[question.id];
        if (!given) return question;
        return typeof given === 'string'
          ? { ...question, answer: given }
          : { ...question, answer: given[0], note: given[1] };
      }),
    })),
  });
  async function open(title: string, body: AssuranceBody) {
    return post(people.safety, { kind: 'sms.record.open', record: record(title, body) });
  }
  async function revise(id: string, title: string, body: AssuranceBody) {
    return post(people.safety, {
      kind: 'sms.record.revise',
      recordId: id,
      expectedRevision: (await detail(id)).basis.revision,
      record: record(title, body),
    });
  }
  async function signingPreview(id: string) {
    const preview = await tenant.call(people.executive, 'GET', `/v1/sms/records/${id}/signing?meaning=assurance.sign`);
    expect(preview.statusCode, preview.body).toBe(200);
    return preview.json();
  }
  async function sign(id: string) {
    const shown = await signingPreview(id);
    expect(shown.available, shown.reason).toBe(true);
    const grant = await tenant.call(people.executive, 'POST', '/v1/local/reauthentications', {
      credential: `ledger-dev-${people.executive.id}`,
    });
    const signed = await post(
      people.executive,
      decision(id, shown.basis, {
        kind: 'assurance.sign',
        versionNumber: (await detail(id)).record.versionNumber,
        note: 'Signed as the record of the audit.',
        signature: { intent: shown.intent, contentDigest: shown.contentDigest, reviewed: true },
      }),
      { 'x-ledger-reauthentication': grant.json().grant },
    );
    expect(signed.statusCode, signed.body).toBe(201);
    return shown;
  }

  it('offers a list only once its pack is adopted, read from the file the example keeps it in', async () => {
    expect(await lists()).toEqual([]);
    expect(pack.leaves).toEqual([]);
    expect(pack.questionLists!.map((list) => [list.id, list.version])).toEqual([[LIST, 1]]);
    adoptionId = await tenant.adopt(pack, 'active');
    const offered = await lists();
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({
      id: LIST,
      version: 1,
      title: 'Operations audit question list (an invented example)',
      digest: pack.questionLists![0]!.digest,
      pack: { id: 'example-ridge-audits', version: 1 },
    });
    expect(
      offered[0]!.sections.map((section) => [section.title, section.questions.map((question) => question.id)]),
    ).toEqual([
      ['Before the flight', ['Q1', 'Q2']],
      ['Aircraft and batteries', ['Q3', 'Q4']],
      ['People', ['Q5', 'Q6']],
    ]);
    carried = questionListForRecord(offered[0]!);
  });

  it('refuses a list on a type not run from one, a list no adopted pack declares, and a list with a word changed', async () => {
    const investigation = await open('Refused', {
      ...audit(carried),
      assuranceType: 'occurrence_investigation',
      occurredOn: yesterday,
    });
    expect(investigation.json().error).toMatchObject({
      code: 'invalid_assurance_record',
      message: 'An investigation of an incident or accident is not run from a question list.',
    });
    const undeclared = { ...carried, version: 7 };
    const unknown = await open(
      'Refused',
      audit({ ...undeclared, digest: canonicalDigest(questionListOfRecord(undeclared)) }),
    );
    expect(unknown.json().error.code).toBe('question_list_unavailable');
    const reworded = structuredClone(carried);
    reworded.sections[0]!.questions[0]!.text = 'Was a checklist completed?';
    const changed = await open('Refused', audit(reworded));
    expect(changed.statusCode, changed.body).toBe(400);
    expect(changed.json().error.code).toBe('question_list_changed');
    const stray = await open(
      'Refused',
      audit(undefined, { findings: [{ id: 'F1', text: 'A finding.', questionId: 'Q1' }] }),
    );
    expect(stray.json().error.message).toBe('Finding F1 names question Q1, and this record was not run from a list.');
  });

  it('saves an audit part way, and does not offer it for signature until every question is answered', async () => {
    const opened = await open(
      'Operations audit, first half',
      audit(answered(carried, { Q1: 'nothing_found', Q3: ['something_found', 'Two batteries are not in the log.'] })),
    );
    expect(opened.statusCode, opened.body).toBe(201);
    firstId = opened.json().command.subject.id;
    const drafted = await detail(firstId);
    const body = drafted.current.body as AssuranceBody;
    expect(body.questionList).toMatchObject({ id: LIST, version: 1, digest: carried.digest });
    expect(body.questionList!.sections[1]!.questions[0]).toEqual({
      id: 'Q3',
      text: 'Is every battery in use entered in the battery log with its cycles?',
      reference: 'Operations Manual 6.1',
      answer: 'something_found',
      note: 'Two batteries are not in the log.',
    });
    expect(await signingPreview(firstId)).toMatchObject({
      available: false,
      reason: expect.stringContaining('Questions Q2, Q4, Q5, Q6 have no answer.'),
    });

    // Every question answered, but the one that found something has no finding yet.
    const all = answered(body.questionList!, {
      Q2: 'nothing_found',
      Q4: ['not_looked_at', 'The inspection records were at the other site.'],
      Q5: 'nothing_found',
      Q6: 'does_not_apply',
    });
    expect((await revise(firstId, 'Operations audit, first half', audit(all))).statusCode).toBe(201);
    expect((await signingPreview(firstId)).reason).toContain(
      'Question Q3 says something was found. Record the finding and link it to the question',
    );
    // A finding from the question, an action answering it, and one finding from no question at all.
    const complete = audit(all, {
      findings: [
        { id: 'F1', text: 'Two batteries in use are not in the battery log.', questionId: 'Q3' },
        { id: 'F2', text: 'The spare propellers are stored unlabelled.' },
      ],
      actions: [
        { id: 'A1', what: 'Enter both batteries.', ownerId: people.safety.id, dueOn: nextWeek, findingId: 'F1' },
      ],
    });
    expect((await revise(firstId, 'Operations audit, first half', complete)).statusCode).toBe(201);
    const wrong = await revise(firstId, 'Operations audit, first half', {
      ...complete,
      findings: [{ id: 'F1', text: 'A finding.', questionId: 'Q9' }],
      actions: [],
    });
    expect(wrong.json().error.message).toBe('Finding F1 comes from question Q9, which the list does not hold.');

    const shown = await sign(firstId);
    // The signature binds the list as the record carries it, with every answer; what was not looked at is in it.
    expect(shown.content.statement.assurance.questionList.digest).toBe(carried.digest);
    expect(questionsNotLookedAt(shown.content.statement.assurance).map((question) => question.id)).toEqual(['Q4']);
    const signed = await detail(firstId);
    expect(signed.record).toMatchObject({ status: 'signed', versionNumber: 3 });
    expect((signed.current.body as AssuranceBody).findings[0]).toMatchObject({ id: 'F1', questionId: 'Q3' });
    expect(signed.assurance!.earlierFromList).toEqual([]);
  });

  it('keeps the version of the list a record used after the list has a newer one, and never lets it go', async () => {
    // The organization moves to the pack's next version; its adoption of the first ends where the next starts.
    await tenant.adopt(nextPack, 'active', { succeeds: adoptionId });
    const offered = await lists();
    expect(offered.map((list) => [list.id, list.version, list.pack.version])).toEqual([[LIST, 2, 2]]);
    expect(offered[0]!.digest).not.toBe(carried.digest);

    // The record still shows the list it used, word for word, and a revision of it carries that list.
    const before = await detail(firstId);
    const body = before.current.body as AssuranceBody;
    expect(body.questionList).toMatchObject({ version: 1, digest: carried.digest, pack: { version: 1 } });
    expect(body.questionList!.sections[1]!.questions[0]!.text).toBe(
      'Is every battery in use entered in the battery log with its cycles?',
    );
    const moved = await revise(firstId, 'Operations audit, first half', {
      ...body,
      questionList: questionListForRecord(offered[0]!),
    });
    expect(moved.statusCode, moved.body).toBe(400);
    expect(moved.json().error.code).toBe('question_list_fixed');
    const { questionList, ...without } = body;
    void questionList;
    const dropped = await revise(firstId, 'Operations audit, first half', {
      ...without,
      findings: without.findings.map(({ id, text }) => ({ id, text })),
    });
    expect(dropped.json().error.code).toBe('question_list_fixed');
    const noted = await revise(firstId, 'Operations audit, first half', {
      ...body,
      questionList: answered(body.questionList!, { Q5: ['nothing_found', 'Four certificates read.'] }),
    });
    expect(noted.statusCode, noted.body).toBe(201);
    expect(((await detail(firstId)).current.body as AssuranceBody).questionList!.version).toBe(1);
    await sign(firstId);
  });

  it('compares a second audit from the same list with the first, question by question', async () => {
    const [latest] = await lists();
    const second = await open(
      'Operations audit, second half',
      audit(
        answered(questionListForRecord(latest!), {
          Q1: 'nothing_found',
          Q2: 'nothing_found',
          Q3: 'nothing_found',
          Q4: 'nothing_found',
          Q5: 'nothing_found',
          Q6: 'nothing_found',
          Q7: 'not_looked_at',
        }),
        { performedOn: today },
      ),
    );
    expect(second.statusCode, second.body).toBe(201);
    const shown = await detail(second.json().command.subject.id);
    expect(shown.assurance!.earlierFromList).toEqual([
      {
        record: { id: firstId, title: 'Operations audit, first half', status: 'signed' },
        performedOn: yesterday,
        listVersion: 1,
        answers: {
          Q1: 'nothing_found',
          Q2: 'nothing_found',
          Q3: 'something_found',
          Q4: 'not_looked_at',
          Q5: 'nothing_found',
          Q6: 'does_not_apply',
        },
      },
    ]);
    // The first is not compared with a later one, and an audit without a list is compared with nothing.
    expect((await detail(firstId)).assurance!.earlierFromList).toEqual([]);
    const plain = await open('Audit without a list', audit(undefined));
    expect(plain.statusCode, plain.body).toBe(201);
    const plainDetail = await detail(plain.json().command.subject.id);
    expect(plainDetail.current.body).not.toHaveProperty('questionList');
    expect(plainDetail.assurance).not.toHaveProperty('earlierFromList');
  });
  it('drafts an audit from a file that names the list and gives its answers', async () => {
    const drafted = readSafetyFile(
      'assurance',
      `id: RIDGE-IA-9
title: Operations audit from a file
owner: ${people.safety.name}
type: audit
performedOn: ${yesterday}
scope: The survey operation.
examined: Ten flight records and the battery log.
questionList: { id: ${LIST}, version: 2 }
answers:
  - { question: Q1, answer: nothing_found }
  - { question: Q3, answer: something_found, note: One spare battery is not in the log. }
  - { question: Q7, answer: not_looked_at }
findings:
  - { id: F1, text: One spare battery is not in the battery log., question: Q3 }
actions: []
`,
      'audit.yaml',
      {
        people: [{ id: people.safety.id, name: people.safety.name }],
        zone: 'UTC',
        today,
        questionLists: await lists(),
      },
    ).items[0]!;
    expect(drafted.problems).toEqual([]);
    const opened = await post(people.safety, {
      kind: 'sms.record.open',
      reference: 'RIDGE-IA-9',
      record: drafted.draft,
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const body = (await detail(opened.json().command.subject.id)).current.body as AssuranceBody;
    expect(body.questionList).toMatchObject({ id: LIST, version: 2, pack: { id: 'example-ridge-audits', version: 2 } });
    expect(assuranceQuestions(body).map((question) => [question.id, question.answer])).toEqual([
      ['Q1', 'nothing_found'],
      ['Q2', undefined],
      ['Q3', 'something_found'],
      ['Q4', undefined],
      ['Q5', undefined],
      ['Q6', undefined],
      ['Q7', 'not_looked_at'],
    ]);
    expect(body.findings).toEqual([
      { id: 'F1', text: 'One spare battery is not in the battery log.', questionId: 'Q3' },
    ]);
  });
});
