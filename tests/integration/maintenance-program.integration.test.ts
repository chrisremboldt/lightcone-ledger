import 'dotenv/config';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ComingDue,
  OperatorRecordPreviewResponse,
  RuleCoverageSubjectsResponse,
  RulePackVersion,
} from '../../packages/contracts/src/index.js';
import { sha256 } from '../../packages/integrity/src/index.js';
import type { AuthContext } from '../../packages/persistence/src/index.js';
import { buildPackFolder, registerPackFolder, registerStandardPacks } from '../../packages/standard-packs/src/index.js';
import { coverageTenant, type CoverageTenant } from './coverage-tenant.js';
import { settleOwnedWork } from './worker-queue.js';

// The worked example of a maintenance program (examples/maintenance-program, and "Your maintenance schedule" in
// docs/guides/set-up-your-organization.md), and the list of what comes due (docs/design/coming-due.md): the pack is
// built, loaded from a pack folder and adopted with the battery's cycles set to 295; aircraft, propeller sets and a
// battery are recorded inside and past what the schedule states; and the list is read whole, filtered, for one
// aircraft, and by people who may not read records. If this test and those documents disagree, this test is right.
const example = new URL('../../examples/maintenance-program/', import.meta.url);
const BATTERY = 'example-ridge-maintenance.battery-cycles';
const INSPECTION = 'example-ridge-maintenance.airframe-inspection';
const PROPELLER = 'example-ridge-maintenance.propeller-life';
const CYCLES = 'example-ridge-maintenance.battery-cycles';
const RETURNED = 'example-ridge-maintenance.returned-to-service';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const csv = (name: string) => readFileSync(new URL(`records/${name}`, example));

type Due = Extract<ComingDue['due'], { readable: true }>;

describe('A maintenance program as a pack, and the list of what comes due', () => {
  let tenant: CoverageTenant;
  let pack: RulePackVersion;
  let adoptionId: string;
  const started = Date.now();
  const at = (days: number, hours = 0) => new Date(started + days * DAY + hours * HOUR).toISOString();

  async function behind(ruleId: string, result: string) {
    const read = await tenant.call(
      tenant.actor,
      'GET',
      `/v1/organization/coverage/adoptions/${adoptionId}/rules/${ruleId}/subjects?result=${result}`,
    );
    expect(read.statusCode, read.body).toBe(200);
    return Object.fromEntries(
      (read.json() as RuleCoverageSubjectsResponse).subjects.map((item) => [item.subject.id, item.evaluation]),
    );
  }

  async function comingDue(query = '', principal: AuthContext = tenant.actor): Promise<ComingDue> {
    const read = await tenant.call(principal, 'GET', `/v1/coming-due${query}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.headers['cache-control']).toBe('private, no-store');
    return read.json() as ComingDue;
  }
  const listOf = (answer: ComingDue): Due => {
    expect(answer.due.readable).toBe(true);
    return answer.due as Due;
  };
  const named = (due: Due) => due.items.map((item) => `${item.subject.id} ${item.rule.ruleId.split('.')[1]}`);

  /** A person of the organization with the capabilities given, who signs in as the others do. */
  async function person(label: string, capabilities: string[]): Promise<AuthContext> {
    const principal: AuthContext = {
      ...tenant.actor,
      id: `${tenant.tenantId}:${label}`,
      name: `Fictional ${label}`,
      capabilities,
    };
    await tenant.admin.query('INSERT INTO principals(id,tenant_id,name,kind,capabilities) VALUES($1,$2,$3,$4,$5)', [
      principal.id,
      tenant.tenantId,
      principal.name,
      principal.kind,
      capabilities,
    ]);
    await tenant.admin.query('INSERT INTO api_credentials(token_hash,principal_id) VALUES($1,$2)', [
      sha256(`ledger-dev-${principal.id}`),
      principal.id,
    ]);
    return principal;
  }

  beforeAll(async () => {
    registerStandardPacks();
    const folder = mkdtempSync(join(process.cwd(), '.local', 'maintenance-program-'));
    const built = buildPackFolder(new URL('.', example).pathname);
    writeFileSync(join(folder, 'example-ridge-maintenance-v1.pack.json'), JSON.stringify(built.file));
    pack = registerPackFolder(folder)[0]!.version;
    tenant = await coverageTenant('maintenance-program');
  });
  afterAll(async () => {
    if (tenant) await settleOwnedWork([tenant.prefix]);
    await tenant?.close();
  });

  it('lists nothing, and says no adopted rule states what comes due, before the pack is adopted', async () => {
    const due = listOf(await comingDue());
    expect(due).toEqual({ readable: true, rules: [], items: [], notWorkedOut: [], leftOut: 0, truncated: false });
  });

  it('is adopted with the battery’s cycles set, and takes the example’s own files', async () => {
    adoptionId = await tenant.adopt(pack, 'active', {
      effectiveInterval: { start: at(-40), end: at(30) },
      parameters: { [CYCLES]: { limit: 295 } },
    });
    await tenant.settle();
    const template = await tenant.call(
      tenant.operator,
      'GET',
      `/v1/operator-records/types/${BATTERY}/versions/1/template`,
    );
    expect(template.statusCode, template.body).toBe(200);
    expect(template.body.trim()).toBe(csv(`${BATTERY}.csv`).toString().split(/\r?\n/)[0]);
    for (const [recordType, rows] of [
      ['aircraft.inspection', 3],
      ['aircraft.time-in-service', 3],
      ['flight.record', 3],
      ['component.life-limit', 2],
      ['maintenance.action', 2],
      [BATTERY, 2],
    ] as const) {
      const artifactId = await tenant.upload(csv(`${recordType}.csv`), 'text/csv');
      const preview = await tenant.call(tenant.operator, 'POST', '/v1/operator-records/imports/preview', {
        artifactId,
        recordType,
        recordVersion: 1,
      });
      expect(preview.statusCode, preview.body).toBe(200);
      expect((preview.json() as OperatorRecordPreviewResponse).summary, preview.body).toMatchObject({
        rows,
        acceptable: rows,
        refused: 0,
      });
    }
    // The three rules that state what comes due are named before anything is evaluated; the fourth is not one.
    const due = listOf(await comingDue());
    expect(due.rules.map((rule) => [rule.ruleId, rule.subjectKind, rule.mode])).toEqual([
      [INSPECTION, 'aircraft', 'active'],
      [PROPELLER, 'component', 'active'],
      [CYCLES, 'component', 'active'],
    ]);
    expect(due.rules[0]).toMatchObject({
      packTitle: 'Example Ridge Survey operations manual, maintenance (invented)',
      title: 'Airframe within the next due date and hours in service of its latest inspection',
      text: expect.stringContaining('not more than 100 flight hours or 12 calendar months, whichever comes first'),
    });
  });

  it('reads each aircraft, propeller set, battery and flight against the schedule', async () => {
    const inspection = (subjectId: string, due: { nextDueAt?: string; nextDueTimeInServiceHours?: number }) => ({
      subjectId,
      inspectionKind: 'manufacturer_interval',
      inspectedAt: at(-30),
      recordedResult: 'serviceable',
      inspectorName: 'Sam Example',
      ...due,
    });
    const total = (subjectId: string, totalTimeHours: number) => ({
      subjectId,
      entryKind: 'running_total',
      totalTimeHours,
      coveredThroughAt: at(-20),
      sourceReference: `Aircraft logbook ${subjectId}`,
      coverage: 'complete',
      coverageNotes: 'Every flight is in the logbook.',
    });
    const flight = (subjectId: string, aircraft: string, day: number, hours: number) => ({
      subjectId,
      secondarySubjectId: aircraft,
      takeoffAt: at(day),
      landingAt: at(day, hours),
      takeoffLocation: 'Pad',
      landingLocations: 'Pad',
      maxHeightFlownAboveGroundMeters: 90,
    });
    await tenant.importRecords('aircraft.inspection', [
      // Inside every interval: 60 days and 58 h to go.
      inspection('RIDGE-AC-1', { nextDueAt: at(60), nextDueTimeInServiceHours: 160 }),
      // Past its hours: 201 h against 200 h.
      inspection('RIDGE-AC-2', { nextDueAt: at(90), nextDueTimeInServiceHours: 200 }),
      // Past its months: due three days ago.
      inspection('RIDGE-AC-3', { nextDueAt: at(-3), nextDueTimeInServiceHours: 500 }),
      // States no next due date and no next due hours.
      inspection('RIDGE-AC-4', {}),
      // Due by hours alone, with no time in service on file.
      inspection('RIDGE-AC-5', { nextDueTimeInServiceHours: 150 }),
      // Inside every interval: the soonest by date, with the most hours to go.
      inspection('RIDGE-AC-7', { nextDueAt: at(10), nextDueTimeInServiceHours: 400 }),
    ]);
    await tenant.importRecords('aircraft.time-in-service', [
      total('RIDGE-AC-1', 100),
      total('RIDGE-AC-2', 199),
      total('RIDGE-AC-3', 100),
      total('RIDGE-AC-4', 100),
      total('RIDGE-AC-7', 100),
    ]);
    await tenant.importRecords('flight.record', [
      flight('RIDGE-F-1', 'RIDGE-AC-1', -5, 2),
      flight('RIDGE-F-2', 'RIDGE-AC-2', -5, 2),
      flight('RIDGE-F-3', 'RIDGE-AC-3', -1, 1),
      // On record with no inspection at all.
      flight('RIDGE-F-6', 'RIDGE-AC-6', -4, 1),
    ]);
    const propellers = (subjectId: string, aircraftId: string, partTimeAtInstallHours: number) => ({
      subjectId,
      partName: 'FR-8 propeller set',
      aircraftId,
      installedAt: at(-10),
      lifeLimitHours: 200,
      partTimeAtInstallHours,
    });
    await tenant.importRecords('component.life-limit', [
      propellers('RIDGE-PROP-1', 'RIDGE-AC-1', 150),
      // At its limit: 198 h at installation and a flight of 2 h since.
      propellers('RIDGE-PROP-2', 'RIDGE-AC-2', 198),
    ]);
    await tenant.importRecords(BATTERY, [
      { subjectId: 'RIDGE-BAT-1', countedAt: at(-5), entryKind: 'count', cycleCount: 290 },
      { subjectId: 'RIDGE-BAT-1', countedAt: at(-2), entryKind: 'charges', cycleCount: 1 },
    ]);
    const maintenance = (subjectId: string, day: number, returned: Record<string, unknown>) => ({
      subjectId,
      subjectKind: 'aircraft',
      actionDescription: 'Rear left motor replaced',
      performedAt: at(day),
      performedByName: 'Sam Example',
      ...returned,
    });
    await tenant.importRecords('maintenance.action', [
      maintenance('RIDGE-AC-1', -8, { returnedToService: true, returnToServiceByName: 'Sam Example' }),
      // A flight after maintenance with no return to service: RIDGE-F-3 took off the day after.
      maintenance('RIDGE-AC-3', -2, {}),
    ]);
    await tenant.settle();

    expect(Object.keys(await behind(INSPECTION, 'supported')).sort()).toEqual(['RIDGE-AC-1', 'RIDGE-AC-7']);
    const attention = await behind(INSPECTION, 'attention');
    expect(Object.keys(attention).sort()).toEqual(['RIDGE-AC-2', 'RIDGE-AC-3', 'RIDGE-AC-4', 'RIDGE-AC-5']);
    expect(attention['RIDGE-AC-2']).toMatchObject({ reasonCode: 'due_passed' });
    expect(attention['RIDGE-AC-2']!.summary).toMatch(
      / RIDGE-AC-2 had 201 h in service now; the airframe inspection recorded at .+ was due at 200 h\.$/,
    );
    expect(attention['RIDGE-AC-3']).toMatchObject({ reasonCode: 'due_passed' });
    expect(attention['RIDGE-AC-3']!.summary).toMatch(
      /^The airframe inspection recorded at .+ was due by .+, before now\./,
    );
    expect(attention['RIDGE-AC-4']).toMatchObject({ reasonCode: 'due_not_stated' });
    expect(attention['RIDGE-AC-5']).toMatchObject({ reasonCode: 'opening_balance_missing' });
    expect(Object.keys(await behind(INSPECTION, 'no_record'))).toEqual(['RIDGE-AC-6']);
    // A part at its limit has reached it: "before its time in service reaches its life limit".
    expect(Object.keys(await behind(PROPELLER, 'supported'))).toEqual(['RIDGE-PROP-1']);
    const atLimit = (await behind(PROPELLER, 'attention'))['RIDGE-PROP-2']!;
    expect(atLimit).toMatchObject({ reasonCode: 'total_outside_limit' });
    expect(atLimit.summary).toMatch(/ is 200 h; the limit is below 200 h; the margin is 0 h\.$/);
    expect(Object.keys(await behind(CYCLES, 'supported'))).toEqual(['RIDGE-BAT-1']);
    // 9.3: a flight after maintenance with no return to service on record.
    expect(Object.keys(await behind(RETURNED, 'attention'))).toEqual(['RIDGE-F-3']);
    expect(Object.keys(await behind(RETURNED, 'supported'))).toEqual(['RIDGE-F-1']);
    expect(Object.keys(await behind(RETURNED, 'not_applicable')).sort()).toEqual(['RIDGE-F-2', 'RIDGE-F-6']);
  });

  it('lists what comes due: past due first, then by how soon, with what each total rests on', async () => {
    const answer = await comingDue();
    expect(answer).toMatchObject({ timeZone: 'UTC', filters: { withinDays: null, withinHours: null, subject: null } });
    expect(answer.today).toBe(answer.asOf.slice(0, 10));
    const due = listOf(answer);
    expect(named(due)).toEqual([
      // Past due: by date, then by hours with a date still to come, then by a total alone.
      'RIDGE-AC-3 airframe-inspection',
      'RIDGE-AC-2 airframe-inspection',
      'RIDGE-PROP-2 propeller-life',
      // First on a scale: the soonest date, the fewest cycles left, the fewest hours left.
      'RIDGE-AC-7 airframe-inspection',
      'RIDGE-BAT-1 battery-cycles',
      'RIDGE-PROP-1 propeller-life',
      // Second by date and by hours.
      'RIDGE-AC-1 airframe-inspection',
    ]);
    expect(due.leftOut).toBe(0);
    expect(due.truncated).toBe(false);
    const item = (id: string) => due.items.find((entry) => entry.subject.id === id)!;

    const inside = item('RIDGE-AC-1');
    expect(inside).toMatchObject({
      subject: { kind: 'aircraft', id: 'RIDGE-AC-1', scope: 'source' },
      readFor: [],
      rule: { adoptionId, packId: 'example-ridge-maintenance', ruleId: INSPECTION },
      passed: false,
      byDate: { dueAt: at(60), dueOn: at(60).slice(0, 10), passed: false },
      byTotal: { due: 160, now: 102, left: 58, passed: false, unit: 'h', describes: 'in service' },
    });
    expect([59, 60]).toContain(inside.byDate!.days);
    // Hours remaining rest on time in service on file: the total through 20 days ago, and the flight read since.
    expect(inside.byTotal!.restsOn).toEqual({ openingAt: at(-20), added: null, latestAddedAt: at(-5) });
    expect(inside.reading).toMatch(/ RIDGE-AC-1 had 102 h in service now; .+ is next due at 160 h, 58 h later\./);
    // No flight since the total: the figure is as of that total.
    expect(item('RIDGE-AC-7').byTotal).toMatchObject({
      now: 100,
      left: 300,
      restsOn: { openingAt: at(-20), added: null, latestAddedAt: null },
    });

    expect(item('RIDGE-AC-3')).toMatchObject({ passed: true, byDate: { passed: true }, byTotal: { left: 399 } });
    expect([-4, -3]).toContain(item('RIDGE-AC-3').byDate!.days);
    expect(item('RIDGE-AC-2')).toMatchObject({
      passed: true,
      byDate: { passed: false },
      byTotal: { due: 200, now: 201, left: -1, passed: true },
    });
    // A part's item names the aircraft its rule read for it, and counts that aircraft's flights since installation.
    expect(item('RIDGE-PROP-2')).toMatchObject({
      subject: { kind: 'component' },
      readFor: [{ kind: 'aircraft', id: 'RIDGE-AC-2' }],
      passed: true,
      byDate: null,
      byTotal: { due: 200, now: 200, left: 0, passed: true, unit: 'h', restsOn: { openingAt: at(-10), added: 1 } },
    });
    expect(item('RIDGE-PROP-1').byTotal).toMatchObject({ now: 152, left: 48, passed: false });
    expect(item('RIDGE-BAT-1')).toMatchObject({
      readFor: [],
      byDate: null,
      byTotal: {
        due: 295,
        now: 291,
        left: 4,
        unit: 'cycles',
        restsOn: { openingAt: at(-5), added: 1, latestAddedAt: at(-2) },
      },
    });

    // What could not be worked out, each with why in the result's own words.
    expect(due.notWorkedOut.map((entry) => [entry.subject.id, entry.reasonCode])).toEqual([
      ['RIDGE-AC-4', 'due_not_stated'],
      ['RIDGE-AC-5', 'opening_balance_missing'],
      ['RIDGE-AC-6', 'record_not_on_file'],
    ]);
    const [unstated, noTotal, noRecord] = due.notWorkedOut;
    expect(unstated!.reading).toMatch(
      /states no next due time and no next due in service; the record is incomplete\.$/,
    );
    expect(noTotal!.reading).toMatch(/^No opening total in service is recorded for RIDGE-AC-5 up to that time/);
    expect(noRecord!.reading).toBe('No airframe inspection record on file.');
    // Nothing here is a finding or a verdict.
    expect(JSON.stringify(answer)).not.toMatch(/\b(compliant|authori[sz]ed|no-go|airworth\w*|overdue)\b/i);
  });

  it('narrows by days, by hours in service and to one aircraft with the parts read for it', async () => {
    const days = listOf(await comingDue('?withinDays=30'));
    expect(named(days)).toEqual([
      'RIDGE-AC-3 airframe-inspection',
      'RIDGE-AC-2 airframe-inspection',
      'RIDGE-PROP-2 propeller-life',
      'RIDGE-AC-7 airframe-inspection',
    ]);
    expect(days.leftOut).toBe(3);
    // What could not be worked out is listed whatever the distance.
    expect(days.notWorkedOut).toHaveLength(3);

    const hours = listOf(await comingDue('?withinHours=50'));
    // The battery counts cycles, which a filter in hours does not speak of.
    expect(named(hours).slice(3)).toEqual(['RIDGE-PROP-1 propeller-life']);
    expect(hours.leftOut).toBe(3);
    expect(named(listOf(await comingDue('?withinDays=30&withinHours=58'))).slice(3)).toEqual([
      'RIDGE-AC-7 airframe-inspection',
      'RIDGE-PROP-1 propeller-life',
      'RIDGE-AC-1 airframe-inspection',
    ]);

    const one = await comingDue('?subject=RIDGE-AC-2');
    expect(one.filters.subject).toBe('RIDGE-AC-2');
    expect(named(listOf(one))).toEqual(['RIDGE-AC-2 airframe-inspection', 'RIDGE-PROP-2 propeller-life']);
    expect(listOf(one).notWorkedOut).toEqual([]);
    expect(named(listOf(await comingDue('?subject=RIDGE-PROP-1')))).toEqual(['RIDGE-PROP-1 propeller-life']);
    const none = listOf(await comingDue('?subject=RIDGE-AC-5'));
    expect(none.items).toEqual([]);
    expect(none.notWorkedOut.map((entry) => entry.subject.id)).toEqual(['RIDGE-AC-5']);

    for (const query of ['?withinDays=-1', '?withinDays=1.5', '?withinHours=x', '?within=3']) {
      const refused = await tenant.call(tenant.actor, 'GET', `/v1/coming-due${query}`);
      expect(refused.statusCode, query).toBe(400);
    }
  });

  it('follows the records: a later total and a new inspection move an item', async () => {
    await tenant.importRecords('aircraft.inspection', [
      {
        subjectId: 'RIDGE-AC-2',
        inspectionKind: 'manufacturer_interval',
        inspectedAt: at(0, -1),
        nextDueAt: at(365),
        nextDueTimeInServiceHours: 301,
        recordedResult: 'serviceable',
        inspectorName: 'Sam Example',
      },
    ]);
    await tenant.settle();
    const due = listOf(await comingDue('?subject=RIDGE-AC-2'));
    expect(due.items.find((entry) => entry.rule.ruleId === INSPECTION)).toMatchObject({
      passed: false,
      byTotal: { due: 301, now: 201, left: 100 },
    });
  });

  it('tells a person who may not read records so, and never shows them an empty list', async () => {
    const safety = await person('safety-reader', ['sms:read']);
    const answer = await comingDue('', safety);
    expect(answer.due).toEqual({ readable: false, capability: 'evidence:read' });
    expect(JSON.stringify(answer)).not.toContain('RIDGE-');
    const neither = await person('flight-reader', ['flight:read']);
    const refused = await tenant.call(neither, 'GET', '/v1/coming-due');
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.body).not.toContain('RIDGE-');
  });

  it('shows another organization none of it', async () => {
    const other = await coverageTenant('maintenance-program-other');
    try {
      const due = listOf(await comingDue('', other.actor));
      expect(due).toEqual({ readable: true, rules: [], items: [], notWorkedOut: [], leftOut: 0, truncated: false });
    } finally {
      await settleOwnedWork([other.prefix]);
      await other.close();
    }
  });
});
