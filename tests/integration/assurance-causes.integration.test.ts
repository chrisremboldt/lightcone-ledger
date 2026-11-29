import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AssuranceBody,
  SmsActionCloseOutcome,
  SmsBasis,
  SmsDecisionInput,
  SmsRecordDetailResponse,
} from '../../packages/contracts/src/index.js';
import { sha256 } from '../../packages/integrity/src/index.js';
import type { AuthContext } from '../../packages/persistence/src/index.js';
import { coverageTenant, type CoverageTenant } from './coverage-tenant.js';
import { databaseNow, settleOwnedWork } from './worker-queue.js';

// Causes on an investigation (docs/design/assurance-records.md): drafted, revised and signed with the record, named
// by a finding and by an action, and kept with the action when it is closed.
type Role = 'safety' | 'executive' | 'crew';
const capabilities: Record<Role, string[]> = {
  safety: ['sms:read', 'sms:write', 'decision:write'],
  executive: ['sms:read', 'sms:adopt', 'decision:write'],
  crew: ['sms:read', 'sms:write', 'decision:write'],
};

describe.runIf(process.env.LEDGER_ENV !== 'staging')('causes on a safety assurance record', () => {
  let tenant: CoverageTenant;
  const people = {} as Record<Role, AuthContext>;
  let investigationId: string;
  let investigation: AssuranceBody;
  let yesterday: string;
  let nextWeek: string;

  beforeAll(async () => {
    tenant = await coverageTenant('assurance-causes');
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
    [yesterday, nextWeek] = [day(-1), day(7)];
    investigation = {
      assuranceType: 'occurrence_investigation',
      performedOn: yesterday,
      occurredOn: yesterday,
      scope: 'The hard landing of RIDGE-AC-1 at the fictional north pad.',
      examined: 'The flight record, the battery log and the preflight checklist of the flight.',
      causes: [
        { id: 'C1', kind: 'cause', statement: 'The battery was below the minimum the procedure states at takeoff.' },
        {
          id: 'C2',
          kind: 'contributing_factor',
          statement: 'The preflight checklist has no line for the battery level.',
        },
      ],
      findings: [{ id: 'F1', text: 'The aircraft took off with a battery at 31 percent.', causeIds: ['C1', 'C2'] }],
      actions: [
        {
          id: 'A1',
          what: 'Add the battery level to the preflight checklist.',
          ownerId: `${tenant.tenantId}:crew`,
          dueOn: nextWeek,
          findingId: 'F1',
          causeId: 'C2',
        },
      ],
    };
  });
  afterAll(async () => {
    await settleOwnedWork([tenant.prefix]);
    await tenant?.close();
  });

  async function post(principal: AuthContext, payload: unknown, headers: Record<string, string> = {}) {
    return tenant.call(principal, 'POST', '/v1/commands', payload, headers);
  }
  async function command(principal: AuthContext, payload: unknown, headers: Record<string, string> = {}) {
    const response = await post(principal, payload, headers);
    expect(response.statusCode, response.body).toBe(201);
    return response.json().command as { id: string; subject: { id: string } };
  }
  async function detail(id: string, principal = people.safety): Promise<SmsRecordDetailResponse> {
    const response = await tenant.call(principal, 'GET', `/v1/sms/records/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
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
  async function revise(id: string, body: AssuranceBody) {
    return post(people.safety, {
      kind: 'sms.record.revise',
      recordId: id,
      expectedRevision: (await detail(id)).basis.revision,
      record: record('Hard landing of RIDGE-AC-1', body),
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
    expect(grant.statusCode, grant.body).toBe(201);
    await command(
      people.executive,
      decision(id, shown.basis, {
        kind: 'assurance.sign',
        versionNumber: (await detail(id)).record.versionNumber,
        note: 'Signed as the record of the investigation.',
        signature: { intent: shown.intent, contentDigest: shown.contentDigest, reviewed: true },
      }),
      { 'x-ledger-reauthentication': grant.json().grant },
    );
    return shown;
  }

  it('refuses causes on a type that lists none, a cause named twice and a mention of a cause the record does not hold', async () => {
    const refusals: [AssuranceBody, string][] = [
      [
        {
          assuranceType: 'audit',
          performedOn: yesterday,
          scope: 'Preflight records.',
          examined: 'Ten flight records.',
          causes: investigation.causes,
          findings: [],
          actions: [],
        },
        'An audit of operational processes and systems does not record causes.',
      ],
      [
        { ...investigation, causes: [...investigation.causes!, investigation.causes![0]!] },
        'Two causes are numbered C1.',
      ],
      [
        { ...investigation, findings: [{ id: 'F1', text: 'A finding.', causeIds: ['C9'] }] },
        'Finding F1 names cause C9, which this record does not hold.',
      ],
      [
        { ...investigation, actions: [{ ...investigation.actions[0]!, causeId: 'C9' }] },
        'Action A1 addresses cause C9, which this record does not hold.',
      ],
    ];
    for (const [body, problem] of refusals) {
      const refused = await post(people.safety, { kind: 'sms.record.open', record: record('Refused', body) });
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json().error).toMatchObject({ code: 'invalid_assurance_record', message: problem });
    }
  });

  it('keeps causes on a draft, in a revision and under the signature', async () => {
    investigationId = (
      await command(people.safety, {
        kind: 'sms.record.open',
        record: record('Hard landing of RIDGE-AC-1', investigation),
      })
    ).subject.id;
    const drafted = await detail(investigationId);
    expect(drafted.record.status).toBe('draft');
    expect((drafted.current.body as AssuranceBody).causes).toEqual(investigation.causes);
    expect(drafted.assurance!.actions).toMatchObject([{ id: 'A1', state: 'proposed', findingId: 'F1', causeId: 'C2' }]);

    // A revision rewords a cause and adds one; the earlier version keeps what it said.
    investigation = {
      ...investigation,
      causes: [
        investigation.causes![0]!,
        { ...investigation.causes![1]!, statement: 'Neither checklist in use has a line for the battery level.' },
        { id: 'C3', kind: 'contributing_factor', statement: 'The spare battery was at the other site.' },
      ],
    };
    const revised = await revise(investigationId, investigation);
    expect(revised.statusCode, revised.body).toBe(201);
    const second = await detail(investigationId);
    expect(second.record.versionNumber).toBe(2);
    expect((second.current.body as AssuranceBody).causes!.map((cause) => [cause.id, cause.kind])).toEqual([
      ['C1', 'cause'],
      ['C2', 'contributing_factor'],
      ['C3', 'contributing_factor'],
    ]);
    const first = second.versions.find((version) => version.versionNumber === 1)!;
    expect((first.body as AssuranceBody).causes).toHaveLength(2);

    // The signature binds the version's body, causes included, and the person signing is shown them.
    const shown = await sign(investigationId);
    expect(shown.content.statement.assurance.causes).toEqual(investigation.causes);
    expect(shown.content.bindings[0]).toMatchObject({
      kind: 'record_version',
      versionNumber: 2,
      bodyDigest: second.current.bodyDigest,
    });
    const signed = await detail(investigationId);
    expect(signed.record.status).toBe('signed');
    expect(signed.assurance!.actions).toMatchObject([{ id: 'A1', state: 'open', causeId: 'C2' }]);
  });

  it('keeps the cause a closed action addressed, and refuses a revision that changes it', async () => {
    const closing = await command(
      people.crew,
      decision(investigationId, (await detail(investigationId, people.crew)).basis, {
        kind: 'action.close',
        actionId: 'A1',
        note: 'Both checklists now have a line for the battery level.',
      }),
    );
    const closed = await detail(investigationId);
    const outcome = closed.decisions.find((entry) => entry.id === closing.id)!.outcome as SmsActionCloseOutcome;
    expect(outcome.action).toEqual({
      what: 'Add the battery level to the preflight checklist.',
      ownerId: people.crew.id,
      dueOn: nextWeek,
      findingId: 'F1',
      causeId: 'C2',
      checkBy: null,
      checkOwnerId: null,
      followsActionId: null,
    });
    expect(closed.assurance!.actions).toMatchObject([{ id: 'A1', state: 'closed', causeId: 'C2' }]);

    const moved = await revise(investigationId, {
      ...investigation,
      actions: [{ ...investigation.actions[0]!, causeId: 'C1' }],
    });
    expect(moved.statusCode, moved.body).toBe(400);
    expect(moved.json().error.code).toBe('closed_action_changed');
    // The cause a closed action addresses cannot be taken out of the record either.
    const removed = await revise(investigationId, {
      ...investigation,
      causes: investigation.causes!.filter((cause) => cause.id !== 'C2'),
      findings: [{ ...investigation.findings[0]!, causeIds: ['C1'] }],
    });
    expect(removed.statusCode, removed.body).toBe(400);
    expect(removed.json().error.code).toBe('invalid_assurance_record');
    // A further action against another cause is a revision like any other; the closed action stays as closed.
    const further = await revise(investigationId, {
      ...investigation,
      actions: [
        ...investigation.actions,
        {
          id: 'A2',
          what: 'Keep a charged spare at each site.',
          ownerId: people.safety.id,
          dueOn: nextWeek,
          causeId: 'C3',
        },
      ],
    });
    expect(further.statusCode, further.body).toBe(201);
    const third = await detail(investigationId);
    expect(third.record).toMatchObject({ status: 'draft', versionNumber: 3 });
    expect(third.assurance!.actions.map((action) => [action.id, action.state, action.causeId])).toEqual([
      ['A1', 'closed', 'C2'],
      ['A2', 'proposed', 'C3'],
    ]);
  });
});
