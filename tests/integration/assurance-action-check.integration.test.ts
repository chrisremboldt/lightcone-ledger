import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AssuranceBody,
  SmsActionCheckOutcome,
  SmsActionCloseOutcome,
  SmsHomeResponse,
  SmsBasis,
  SmsDecisionInput,
  SmsRecordDetailResponse,
} from '../../packages/contracts/src/index.js';
import { sha256 } from '../../packages/integrity/src/index.js';
import type { PeriodSummary } from '../../packages/contracts/src/index.js';
import type { AuthContext } from '../../packages/persistence/src/index.js';
import { coverageTenant, type CoverageTenant } from './coverage-tenant.js';
import { databaseNow, settleOwnedWork } from './worker-queue.js';

// A check that an action worked (docs/design/assurance-records.md): recorded after the action is closed, by a person
// who may close it, without changing the closed action or the signed version; listed on the Safety home while it is
// due, counted by the summary of a period, and followed by a further action when it found no effect.
type Role = 'safety' | 'executive' | 'crew' | 'other';
const capabilities: Record<Role, string[]> = {
  safety: ['sms:read', 'sms:write', 'decision:write'],
  executive: ['sms:read', 'sms:adopt', 'decision:write'],
  crew: ['sms:read', 'sms:write', 'decision:write'],
  other: ['sms:read', 'sms:write', 'decision:write'],
};

describe.runIf(process.env.LEDGER_ENV !== 'staging')('a check that an action worked', () => {
  let tenant: CoverageTenant;
  const people = {} as Record<Role, AuthContext>;
  let investigationId: string;
  let investigation: AssuranceBody;
  let yesterday: string;
  let today: string;
  let nextWeek: string;

  beforeAll(async () => {
    tenant = await coverageTenant('assurance-action-check');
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
          dueOn: yesterday,
          causeId: 'C2',
          checkBy: yesterday,
        },
        {
          id: 'A2',
          what: 'Brief the crews on the minimum battery level.',
          ownerId: `${tenant.tenantId}:safety`,
          dueOn: nextWeek,
          checkOwnerId: `${tenant.tenantId}:crew`,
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

  const check = async (principal: AuthContext, actionId: string, input: Record<string, unknown>) =>
    post(
      principal,
      decision(investigationId, (await detail(investigationId, principal)).basis, {
        kind: 'action.check',
        actionId,
        note: 'Ten preflight checklists of the last month.',
        checkedOn: today,
        ...input,
      } as SmsDecisionInput),
    );
  const close = async (principal: AuthContext, actionId: string) =>
    command(
      principal,
      decision(investigationId, (await detail(investigationId, principal)).basis, {
        kind: 'action.close',
        actionId,
        note: 'Done as set.',
      }),
    );
  async function checksDue() {
    const home = await tenant.call(people.safety, 'GET', '/v1/sms/home');
    expect(home.statusCode, home.body).toBe(200);
    return (home.json() as SmsHomeResponse).assuranceChecks.map((group) => [
      group.owner.id,
      group.actions.map((action) => [action.actionId, action.dueOn, action.overdue]),
    ]);
  }
  async function counted() {
    const read = await tenant.call(people.safety, 'GET', `/v1/reports/summary?from=${yesterday}&until=${today}`);
    expect(read.statusCode, read.body).toBe(200);
    const part = (read.json() as PeriodSummary).assuranceActions;
    if (!part.readable) throw new Error('The part should be readable');
    const ids = (list: { actionId: string }[]) => list.map((action) => action.actionId);
    return [ids(part.closedChecked), ids(part.closedUnchecked), ids(part.closedNotEffective)];
  }

  it('is recorded only after the action is closed, by a person who may close it', async () => {
    investigationId = (
      await command(people.safety, {
        kind: 'sms.record.open',
        record: record('Hard landing of RIDGE-AC-1', investigation),
      })
    ).subject.id;
    await sign(investigationId);
    const open = (await detail(investigationId)).assurance!.actions;
    expect(open.map((action) => [action.id, action.checkBy, action.checkOwner.id, action.checkDue])).toEqual([
      ['A1', yesterday, people.crew.id, null],
      ['A2', null, people.crew.id, null],
    ]);
    expect(open[0]!.check).toMatchObject({
      available: false,
      reason: 'An action’s effect is checked after it is closed.',
    });
    const early = await check(people.crew, 'A1', { result: 'effective' });
    expect(early.statusCode, early.body).toBe(409);
    expect(early.json().error.code).toBe('action_not_closed');
    expect(await checksDue()).toEqual([]);
    expect(await counted()).toEqual([[], [], []]);

    await close(people.crew, 'A1');
    // Closed, with the day its effect is to be checked already past: the check is listed under the action's owner.
    expect(await checksDue()).toEqual([[people.crew.id, [['A1', yesterday, true]]]]);
    expect(await counted()).toEqual([[], ['A1'], []]);
    const stranger = await check(people.other, 'A1', { result: 'effective' });
    expect(stranger.statusCode, stranger.body).toBe(403);
    expect(stranger.json().error.code).toBe('owner_required');
    for (const input of [
      { result: 'not_yet' },
      { result: 'not_yet', lookAgainOn: today },
      { result: 'effective', lookAgainOn: nextWeek },
      { result: 'effective', checkedOn: nextWeek },
    ]) {
      const refused = await check(people.crew, 'A1', input);
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json().error.code).toBe('invalid_action_check');
    }
  });

  it('may say it could not be told yet, then that the action had its effect, and changes neither action nor signature', async () => {
    const before = await detail(investigationId);
    const later = await check(people.crew, 'A1', { result: 'not_yet', lookAgainOn: nextWeek });
    expect(later.statusCode, later.body).toBe(201);
    expect(await checksDue()).toEqual([[people.crew.id, [['A1', nextWeek, false]]]]);
    expect(await counted()).toEqual([['A1'], [], []]);
    // The record's owner may record it too, and may be anyone who could have closed the action.
    const worked = await check(people.safety, 'A1', {
      result: 'effective',
      note: 'Every checklist read had the line.',
    });
    expect(worked.statusCode, worked.body).toBe(201);
    const after = await detail(investigationId);
    const action = after.assurance!.actions[0]!;
    expect(action).toMatchObject({ id: 'A1', state: 'closed', checkDue: null, closed: { note: 'Done as set.' } });
    expect(action.checks.map((entry) => [entry.result, entry.lookAgainOn, entry.by.id, entry.note])).toEqual([
      ['not_yet', nextWeek, people.crew.id, 'Ten preflight checklists of the last month.'],
      ['effective', null, people.safety.id, 'Every checklist read had the line.'],
    ]);
    expect(action.check).toMatchObject({ available: false });
    const outcome = after.decisions.find((entry) => entry.id === worked.json().command.id)!.outcome;
    expect(outcome as SmsActionCheckOutcome).toEqual({
      actionId: 'A1',
      closingId: action.closed!.decisionId,
      checkedOn: today,
      result: 'effective',
      lookAgainOn: null,
    });
    // No version was recorded and the signature stays current.
    expect(after.record).toMatchObject({ status: 'signed', versionNumber: before.record.versionNumber });
    expect(after.signatures).toHaveLength(before.signatures.length);
    expect(await checksDue()).toEqual([]);
    const again = await check(people.crew, 'A1', { result: 'not_effective' });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error.code).toBe('action_checked');
  });

  it('may say the action did not have its effect, which is followed by a further action linked to the first', async () => {
    await close(people.safety, 'A2');
    // A2 states no day, so no check is listed as due; the person it names to check may still record one.
    expect(await checksDue()).toEqual([]);
    expect(await counted()).toEqual([['A1'], ['A2'], []]);
    const failed = await check(people.crew, 'A2', {
      result: 'not_effective',
      note: 'Two of five crews had not heard.',
    });
    expect(failed.statusCode, failed.body).toBe(201);
    expect(await counted()).toEqual([['A1', 'A2'], [], ['A2']]);
    const shown = (await detail(investigationId)).assurance!.actions[1]!;
    expect(shown).toMatchObject({ id: 'A2', state: 'closed', closed: { note: 'Done as set.' } });
    expect(shown.checks).toMatchObject([{ result: 'not_effective' }]);

    // The closed action is never reopened or edited; the further action is a revision, signed like any other.
    const unknown = await revise(investigationId, {
      ...investigation,
      actions: [
        ...investigation.actions,
        { id: 'A3', what: 'Brief again.', ownerId: people.safety.id, dueOn: nextWeek, followsActionId: 'A9' },
      ],
    });
    expect(unknown.json().error.message).toBe('Action A3 follows action A9, which this record does not hold.');
    const further = await revise(investigationId, {
      ...investigation,
      actions: [
        ...investigation.actions,
        {
          id: 'A3',
          what: 'Brief each crew in person and record who attended.',
          ownerId: people.safety.id,
          dueOn: nextWeek,
          checkBy: nextWeek,
          followsActionId: 'A2',
        },
      ],
    });
    expect(further.statusCode, further.body).toBe(201);
    await sign(investigationId);
    const actions = (await detail(investigationId)).assurance!.actions;
    expect(actions.map((action) => [action.id, action.state, action.followsActionId, action.checks.length])).toEqual([
      ['A1', 'closed', null, 2],
      ['A2', 'closed', null, 1],
      ['A3', 'open', 'A2', 0],
    ]);
  });
});
