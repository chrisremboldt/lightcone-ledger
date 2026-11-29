import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import {
  offeredClassifications,
  offeredQuestions,
  ReportBodySchema,
  ReportFormBodySchema,
  reportFormIdsDropped,
  reportFormProblems,
  REPORT_FORM_LIMITS,
  SignedInSafetyReportSchema,
  type ReportFormBody,
} from '../../packages/contracts/src/index.js';
import { mcpTools, readSafetyFile, safetyTemplates, usage } from '../../packages/cli/src/index.js';
import { UNATTRIBUTED_PATHS, UNAUTHENTICATED_REPORT_PATHS } from '../../apps/api/src/safety-report-submission.js';

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const valid = ajv.compile(ReportFormBodySchema);

const form = (): ReportFormBody => ({
  classifications: [
    { id: 'lost_link', label: 'Lost link' },
    { id: 'battery', label: 'Battery', retired: true },
  ],
  questions: [
    {
      id: 'phase',
      label: 'Phase of flight',
      kind: 'choice',
      choices: [
        { id: 'before', label: 'Before flight' },
        { id: 'during', label: 'In flight' },
        { id: 'taxi', label: 'Taxi', retired: true },
      ],
    },
    { id: 'more', label: 'Anything else', help: 'A sentence or two.', kind: 'text' },
    { id: 'old', label: 'An old question', kind: 'text', retired: true },
  ],
});

describe('an organization’s report form', () => {
  it('bounds what a form lists, and has no way to make a question required', () => {
    expect(valid(form())).toBe(true);
    const required = form();
    (required.questions[1] as Record<string, unknown>).required = true;
    expect(valid(required)).toBe(false);
    const many = form();
    many.questions = Array.from({ length: REPORT_FORM_LIMITS.questions + 1 }, (_unused, at) => ({
      id: `q${at}`,
      label: 'A question',
      kind: 'text' as const,
    }));
    expect(valid(many)).toBe(false);
    const crowded = form();
    crowded.classifications = Array.from({ length: REPORT_FORM_LIMITS.classifications + 1 }, (_unused, at) => ({
      id: `c${at}`,
      label: 'A classification',
    }));
    expect(valid(crowded)).toBe(false);
    const oneChoice = form();
    (oneChoice.questions[0] as { choices: unknown[] }).choices.length = 1;
    expect(valid(oneChoice)).toBe(false);
    expect(valid({ ...form(), classifications: [{ id: 'Lost Link', label: 'Lost link' }] })).toBe(false);
    expect(REPORT_FORM_LIMITS).toMatchObject({
      questions: 8,
      classifications: 60,
      choices: 12,
      text: 500,
      perReport: 5,
    });
  });

  it('needs something in it, each id once, and two choices on a question it offers', () => {
    expect(reportFormProblems(form())).toEqual([]);
    expect(reportFormProblems({ classifications: [], questions: [] })).toEqual([
      'A report form has at least one classification or one question.',
    ]);
    const twice = form();
    twice.classifications.push({ id: 'lost_link', label: 'Again' });
    twice.questions.push({ id: 'more', label: 'Again', kind: 'text' });
    expect(reportFormProblems(twice)).toEqual([
      'Two classifications have the id lost_link.',
      'Two questions have the id more.',
    ]);
    const thin = form();
    (thin.questions[0] as { choices: { retired?: true }[] }).choices[1]!.retired = true;
    expect(reportFormProblems(thin)).toEqual([
      'The question phase offers fewer than two choices; offer two, or retire the question.',
    ]);
  });

  it('never drops an id the form in force lists: it is retired', () => {
    const next = form();
    expect(reportFormIdsDropped(form(), next)).toEqual([]);
    next.classifications.shift();
    next.questions = [
      { id: 'phase', label: 'Phase', kind: 'choice', choices: (form().questions[0] as any).choices.slice(1) },
      {
        id: 'more',
        label: 'Anything else',
        kind: 'choice',
        choices: [
          { id: 'a', label: 'A' },
          { id: 'b', label: 'B' },
        ],
      },
    ];
    expect(reportFormIdsDropped(form(), next)).toEqual([
      'the classification lost_link',
      'the choice before of the question phase',
      'the question more, which was a text question',
      'the question old',
    ]);
    // A label may be reworded and anything retired; an id added is nothing dropped.
    const reworded = form();
    reworded.classifications[0] = { id: 'lost_link', label: 'Link lost or degraded', retired: true };
    reworded.classifications.push({ id: 'airspace', label: 'Airspace' });
    expect(reportFormIdsDropped(form(), reworded)).toEqual([]);
  });

  it('offers only what is not retired, and shows a form nothing about what is', () => {
    expect(offeredClassifications(form()).map((entry) => entry.id)).toEqual(['lost_link']);
    expect(offeredQuestions(form())).toEqual([
      {
        id: 'phase',
        label: 'Phase of flight',
        kind: 'choice',
        choices: [
          { id: 'before', label: 'Before flight' },
          { id: 'during', label: 'In flight' },
        ],
      },
      { id: 'more', label: 'Anything else', help: 'A sentence or two.', kind: 'text' },
    ]);
    expect(JSON.stringify(offeredQuestions(form()))).not.toContain('retired');
  });

  it('keeps answers in a report’s body and takes them from both forms, at most one per question', () => {
    const report = ajv.compile(SignedInSafetyReportSchema);
    const sent = { whatWasSeen: 'A fictional gust.', named: false };
    expect(
      report({ ...sent, answers: [{ questionId: 'phase', choice: 'during' }], questionsDigest: 'a'.repeat(64) }),
    ).toBe(true);
    expect(report({ ...sent, answers: [{ questionId: 'more', text: 'x'.repeat(501) }] })).toBe(false);
    expect(report({ ...sent, answers: Array.from({ length: 9 }, () => ({ questionId: 'more', text: 'x' })) })).toBe(
      false,
    );
    expect(report({ ...sent, classifications: ['lost_link'] })).toBe(false);
    const body = ajv.compile(ReportBodySchema);
    const kept = { narrative: 'A fictional gust.', received: { channel: 'submitted_link' } };
    expect(body(kept)).toBe(true);
    expect(
      body({
        ...kept,
        form: { recordId: 'form-1', versionNumber: 2, bodyDigest: 'b'.repeat(64) },
        answers: [{ questionId: 'phase', question: 'Phase of flight', choice: { id: 'during', label: 'In flight' } }],
      }),
    ).toBe(true);
    expect(body({ ...kept, classification: 'lost_link' })).toBe(false);
  });
});

describe('the routes that read the questions', () => {
  it('log a link’s read of them like its submission: no address, port or user agent', () => {
    expect(UNAUTHENTICATED_REPORT_PATHS).toContain('/v1/safety-report-links/form');
    expect(UNATTRIBUTED_PATHS.has('/v1/safety-report-links/form')).toBe(true);
    // The signed-in read is made once after sign-in by everyone, so it says nothing about who reports.
    expect(UNATTRIBUTED_PATHS.has('/v1/safety-reports/form')).toBe(false);
    expect(UNATTRIBUTED_PATHS.has('/v1/safety-reports')).toBe(true);
  });
});

describe('the report form from a file', () => {
  const context = {
    people: [{ id: 'person-avery', name: 'Avery Example' }],
    zone: 'America/Denver',
    today: '2026-11-23',
  };
  const read = (text: string) => readSafetyFile('report-form', text, 'report-form.yaml', context).items[0]!;

  it('reads its own template into a form the schema accepts', () => {
    const item = read(safetyTemplates['report-form'].text);
    expect(item.problems).toEqual([]);
    expect(item).toMatchObject({ kind: 'report_form', reference: 'RF-1', name: 'Report form RF-1' });
    const draft = item.draft!;
    if (draft.kind !== 'report_form') throw new Error('a report form');
    expect(valid(draft.body)).toBe(true);
    expect(draft.body.classifications.map((entry) => entry.id)).toEqual([
      'lost_link',
      'battery',
      'airspace',
      'fatigue',
    ]);
    expect(draft.body.questions.map((question) => [question.id, question.kind])).toEqual([
      ['phase', 'choice'],
      ['anything_else', 'text'],
    ]);
    expect(draft).toMatchObject({ title: 'Safety report form', ownerId: 'person-avery' });
  });

  it('says what is wrong in plain words, and refuses a question marked required', () => {
    const item = read(
      [
        'id: RF-2',
        'owner: Avery Example',
        'classifications:',
        '  - { id: Lost Link, label: Lost link }',
        'questions:',
        '  - { id: role, label: Your role, kind: text, required: true }',
        '  - { id: phase, label: Phase, kind: choice, choices: [{ id: only, label: Only }] }',
        '  - { id: when, label: When, kind: date }',
      ].join('\n'),
    );
    expect(item.draft).toBeUndefined();
    expect(item.problems.join('\n')).toContain('"required" is not read');
    expect(item.problems.join('\n')).toContain('A classification has the id "Lost Link"');
    expect(item.problems.join('\n')).toContain('The question phase lists 1 choices: give 2 to 12.');
    expect(item.problems.join('\n')).toContain('The question when is of kind "date"');
  });

  it('retires by a word, and the client names the kind and the adoption', () => {
    const item = read(
      'id: RF-3\nowner: Avery Example\nclassifications:\n  - { id: battery, label: Battery, retired: true }\n  - { id: airspace, label: Airspace }\n',
    );
    const draft = item.draft!;
    if (draft.kind !== 'report_form') throw new Error('a report form');
    expect(draft.body.classifications).toEqual([
      { id: 'battery', label: 'Battery', retired: true },
      { id: 'airspace', label: 'Airspace' },
    ]);
    expect(usage).toContain('safety template matrix|hazards|document|assurance|report|report-form');
    expect(usage).toContain('safety adopt matrix|document|report-form <id>');
  });

  it('offers no command and no tool that reads counts of reports or what a report is classified as', () => {
    expect(usage).not.toMatch(/classif/i);
    expect(usage).not.toContain('safety-reports');
    for (const tool of mcpTools) {
      expect(`${tool.name} ${tool.title} ${tool.description}`, tool.name).not.toMatch(/classif/i);
      expect(tool.name).not.toMatch(/report.*count|count.*report/);
    }
  });
});
