import { expect } from 'vitest';
import type {
  ReportFormBody,
  ReportFormQuestions,
  SigningMeaning,
  SmsRecordDetailResponse,
  SmsRegisterResponse,
  SmsSigningPreviewResponse,
} from '../../packages/contracts/src/index.js';

/** One person's requests: the method, the address, a body and headers, answered as the test app answers. */
export type Send = (
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
  headers?: Record<string, string>,
) => Promise<{ statusCode: number; body: string; json: () => any; headers: Record<string, unknown> }>;

/**
 * Words that appear nowhere else in a test database: a classification, a second one, a choice, an answer's text and a
 * classification note. A test searches for them where they must not be.
 */
export function distinctWords(run: string) {
  return {
    classificationId: `kestrelvane_${run}`,
    classificationLabel: `Kestrelvane ${run}`,
    secondId: `ploverreach_${run}`,
    secondLabel: `Ploverreach ${run}`,
    choiceQuestion: `phase_${run}`,
    choiceQuestionLabel: `Phase of flight ${run}`,
    textQuestionLabel: `Anything else we should know ${run}`,
    choiceId: `heronmast_${run}`,
    choiceLabel: `Heronmast ${run}`,
    textQuestion: `detail_${run}`,
    answerText: `Ospreyquill ${run} on the downwind leg`,
    note: `Curlewdrift ${run} agreed at the review`,
  };
}
export type DistinctWords = ReturnType<typeof distinctWords>;

/** A report form with two classifications, one choice question and one text question, in those words. */
export function exampleForm(words: DistinctWords): ReportFormBody {
  return {
    classifications: [
      { id: words.classificationId, label: words.classificationLabel, meaning: 'The link to the aircraft was lost.' },
      { id: words.secondId, label: words.secondLabel },
    ],
    questions: [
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
    ],
  };
}

async function read<T>(send: Send, url: string): Promise<T> {
  const response = await send('GET', url);
  expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
  return response.json() as T;
}

/** Signs a decision as the signing screen does: the exact content shown, after confirming it is them. */
export async function signAdoption(send: Send, token: string, id: string, meaning: SigningMeaning, note: string) {
  const shown = await read<SmsSigningPreviewResponse>(send, `/v1/sms/records/${id}/signing?meaning=${meaning}`);
  expect(shown.available, shown.reason).toBe(true);
  const confirmed = await send('POST', '/v1/local/reauthentications', { credential: token });
  expect(confirmed.statusCode, confirmed.body).toBe(201);
  const current = await read<SmsRecordDetailResponse>(send, `/v1/sms/records/${id}`);
  const response = await send(
    'POST',
    '/v1/commands',
    {
      kind: 'decision.record',
      subject: { kind: 'sms', id },
      expectedRevision: shown.basis.revision,
      expectedDependencyBasis: shown.basis.dependencyBasis,
      decision: {
        kind: meaning,
        note,
        versionNumber: current.record.versionNumber,
        signature: { intent: shown.intent!, contentDigest: shown.contentDigest!, reviewed: true },
      },
    },
    { 'x-ledger-reauthentication': confirmed.json().grant },
  );
  expect(response.statusCode, response.body).toBe(201);
  return { command: response.json().command, shown };
}

/** Drafts a report form and adopts it by signature. The person configures and adopts safety records. */
export async function adoptForm(send: Send, token: string, ownerId: string, body: ReportFormBody, title: string) {
  const opened = await send('POST', '/v1/commands', {
    kind: 'sms.record.open',
    record: { kind: 'report_form', schema: 'sms.report-form.1', title, ownerId, body },
  });
  expect(opened.statusCode, opened.body).toBe(201);
  const id = opened.json().command.subject.id as string;
  await signAdoption(send, token, id, 'report-form.adopt', 'Adopted as our report form.');
  return id;
}

/** Records a new version of a report form and adopts it. */
export async function reviseForm(send: Send, token: string, id: string, body: ReportFormBody) {
  const current = await read<SmsRecordDetailResponse>(send, `/v1/sms/records/${id}`);
  const revised = await send('POST', '/v1/commands', {
    kind: 'sms.record.revise',
    recordId: id,
    expectedRevision: current.basis.revision,
    record: {
      kind: 'report_form',
      schema: 'sms.report-form.1',
      title: current.record.title,
      ownerId: current.record.owner.id,
      body,
    },
  });
  expect(revised.statusCode, revised.body).toBe(201);
  await signAdoption(send, token, id, 'report-form.adopt', 'Adopted the revised report form.');
}

/** The answers a reporter gives to both questions of the example form. */
export const exampleAnswers = (words: DistinctWords) => [
  { questionId: words.choiceQuestion, choice: words.choiceId },
  { questionId: words.textQuestion, text: words.answerText },
];

export const newestReportId = async (send: Send) =>
  (await read<SmsRegisterResponse>(send, '/v1/sms/records?kind=report&limit=1')).records[0]!.id;

export async function classify(
  send: Send,
  reportId: string,
  classifications: string[],
  expectedSequence: number,
  note?: string,
) {
  return send('POST', `/v1/sms/records/${reportId}/classifications`, {
    classifications,
    expectedSequence,
    ...(note ? { note } : {}),
  });
}

/**
 * Puts everything this feature keeps on file for one organization: an adopted form, a report submitted signed in with
 * every question answered, and a classification with a note. The person holds sms:read, sms:write, sms:configure,
 * sms:adopt, decision:write and sms:report:read.
 */
export async function fileClassifiedReport(send: Send, token: string, ownerId: string, words: DistinctWords) {
  const formId = await adoptForm(send, token, ownerId, exampleForm(words), 'Report form');
  const form = await read<ReportFormQuestions>(send, '/v1/safety-reports/form');
  const submitted = await send('POST', '/v1/safety-reports', {
    whatWasSeen: 'A fictional aircraft lost its link for a few seconds on the ridge line.',
    named: false,
    answers: exampleAnswers(words),
    questionsDigest: form.questionsDigest,
  });
  expect(submitted.statusCode, submitted.body).toBe(201);
  const reportId = await newestReportId(send);
  const classified = await classify(send, reportId, [words.classificationId], 0, words.note);
  expect(classified.statusCode, classified.body).toBe(201);
  return { formId, reportId, questionsDigest: form.questionsDigest, code: submitted.json().receipt.code as string };
}

/** Every word of the feature that must not appear where restricted content does not belong. */
export const restrictedWords = (words: DistinctWords) => [words.answerText, words.note];

/**
 * Everything of the feature a packet, a proof or a checkpoint is searched for: what a report answered and how it is
 * classified, and the words of the form itself, its classifications and its questions.
 */
export const packetWords = (words: DistinctWords) => [
  words.answerText,
  words.note,
  words.classificationId,
  words.classificationLabel,
  words.secondId,
  words.secondLabel,
  words.choiceId,
  words.choiceLabel,
  words.choiceQuestionLabel,
  words.textQuestionLabel,
];

/** What a person holds who drafts and adopts the form, reads reports, classifies them and raises hazards. */
export const classifierCapabilities = [
  'sms:read',
  'sms:write',
  'sms:configure',
  'sms:adopt',
  'sms:report:read',
  'decision:write',
  'evidence:read',
];

/** Opens a hazard from a safety report, so that the hazard cites it: its origin pins the report's version and digest. */
export async function hazardFromReport(send: Send, ownerId: string, reportId: string, title: string) {
  const opened = await send('POST', '/v1/commands', {
    kind: 'sms.record.open',
    record: {
      kind: 'hazard',
      schema: 'sms.hazard.1',
      title,
      ownerId,
      body: {
        description: 'A fictional hazard raised from a safety report.',
        consequence: 'A fictional consequence.',
        source: { kind: 'report' },
      },
    },
    origin: { kind: 'report', recordId: reportId, versionNumber: 1 },
  });
  expect(opened.statusCode, opened.body).toBe(201);
  return opened.json().command.subject.id as string;
}

/** Adds links to an ordinary safety record, keeping the ones it has. */
export async function addLinks(send: Send, recordId: string, links: unknown[]) {
  const current = await read<SmsRecordDetailResponse>(send, `/v1/sms/records/${recordId}`);
  const changed = await send('POST', '/v1/commands', {
    kind: 'sms.record.links',
    recordId,
    expectedRevision: current.basis.revision,
    links: [...current.links.map(({ relation, target }) => ({ relation, target })), ...links],
  });
  expect(changed.statusCode, changed.body).toBe(201);
}

/** Every distinctive word found in some bytes, with where it was looked for. None is expected. */
export function wordsFound(words: DistinctWords, searched: Record<string, string>): string[] {
  return Object.entries(searched).flatMap(([where, text]) =>
    packetWords(words)
      .filter((word) => text.includes(word))
      .map((word) => `${where} holds ${word}`),
  );
}
