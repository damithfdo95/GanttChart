import { describe, expect, it } from 'vitest';
import type { TestRailResultRow, TestRailStatusRow, TestRailTestRow, TestRailUser } from '../../shared/testrail';
import { detectNotApplicableStatusId, isNotApplicableStatusName } from '../../shared/testrail';
import type { ExternalIdentity, RcsMember, TesterTestRailCaseSnapshot } from '../types';
import {
  backfillSnapshotDays,
  buildCaseSnapshotDay,
  countAssignedCasesByTester,
  dailyCaptureDecision,
  mergeBackfilledCaseSnapshots,
  mergeTesterCaseSnapshots,
  nextEndOfDayMs,
  snapshotStatusClassifier,
} from '../domain/testrail/caseSnapshot';
import { tokyoDayStartUnix } from '../domain/testrail';
import { isTesterTestRailCaseSnapshot } from '../lib/storage/storage';

// ---- fixtures ----------------------------------------------------------------

const test = (over: Partial<TestRailTestRow> = {}): TestRailTestRow => ({ testId: 1, assignedToId: 7, statusId: 3, ...over });

const USERS: TestRailUser[] = [
  { id: 5, name: 'Hana Sato', email: 'hana@example.com' },
  { id: 7, name: 'Ken Ito', email: 'ken@example.com' },
];

const MEMBERS: RcsMember[] = [
  { id: 'USER0001', name: 'Hana', team: 'PrV', role: 'Tester', startDate: '2026-01-01', active: true, email: 'hana@example.com' },
  { id: 'USER0002', name: 'Ken', team: 'RCS', role: 'Tester', startDate: '2026-01-01', active: true },
];

const IDENTITIES: ExternalIdentity[] = [{ id: 'ei-1', provider: 'testrail', externalId: '7', memberId: 'USER0002', active: true, linkedAt: '2026-01-02T00:00:00Z' }];

const STATUS_NA: TestRailStatusRow[] = [
  { id: 1, name: 'Passed', isSystem: true, isFinal: true },
  { id: 2, name: 'Blocked', isSystem: true },
  { id: 3, name: 'Untested', isSystem: true, isUntested: true },
  { id: 4, name: 'Retest', isSystem: true },
  { id: 5, name: 'Failed', isSystem: true, isFinal: true },
  { id: 6, name: 'N/A', isFinal: true },
  { id: 7, name: 'Custom Status 1' },
];

const snapshot = (over: Partial<TesterTestRailCaseSnapshot> = {}): TesterTestRailCaseSnapshot => ({
  id: 's-1',
  date: '2026-11-30',
  projectId: 'PRJ-001',
  testerName: 'Hana Sato',
  testrailUserId: 5,
  casesTotal: 3,
  casesPassed: 1,
  casesFailed: 1,
  casesNotApplicable: 1,
  casesRetest: 0,
  casesUntested: 0,
  casesBlocked: 0,
  casesCustom: 0,
  runIds: [9001],
  capturedAt: '2026-11-30T01:00:00Z',
  ...over,
});

// ---- N/A status detection (shared) ----------------------------------------------

describe('N/A status detection', () => {
  it('recognizes N/A status labels in the shapes TestRail uses', () => {
    for (const name of ['N/A', 'n/a', 'N.A.', 'NA', 'na', 'Not Applicable', 'not applicable', 'not-applicable']) {
      expect(isNotApplicableStatusName(name)).toBe(true);
    }
    for (const name of ['Passed', 'Custom 1', 'Nap', 'Anna', 'Failed (retry)', '']) {
      expect(isNotApplicableStatusName(name)).toBe(false);
    }
  });

  it('detects the first custom status named N/A and never a built-in', () => {
    expect(detectNotApplicableStatusId(STATUS_NA)).toBe(6);
    expect(detectNotApplicableStatusId(STATUS_NA.slice(0, 5))).toBeNull();
    expect(detectNotApplicableStatusId([])).toBeNull();
  });
});

// ---- status classifier -----------------------------------------------------------

describe('snapshotStatusClassifier', () => {
  it('maps built-ins and splits the custom N/A status out of custom', () => {
    const classify = snapshotStatusClassifier(STATUS_NA);
    expect(classify(1)).toBe('passed');
    expect(classify(2)).toBe('blocked');
    expect(classify(3)).toBe('untested');
    expect(classify(4)).toBe('retest');
    expect(classify(5)).toBe('failed');
    expect(classify(6)).toBe('notApplicable');
    expect(classify(7)).toBe('custom');
  });

  it('the SV override wins over auto-detection (and covers restricted instances)', () => {
    const classify = snapshotStatusClassifier([], 9);
    expect(classify(9)).toBe('notApplicable');
    // Auto-detection still applies to the statuses the override does not cover.
    expect(detectNotApplicableStatusId(STATUS_NA)).toBe(6);
    const mixed = snapshotStatusClassifier(STATUS_NA, 9);
    expect(mixed(6)).toBe('notApplicable');
    expect(mixed(9)).toBe('notApplicable');
  });

  it('a nonsensical override (built-in id) is ignored, detection still applies', () => {
    const classify = snapshotStatusClassifier(STATUS_NA, 5);
    expect(classify(5)).toBe('failed');
    expect(classify(6)).toBe('notApplicable');
  });

  it('custom statuses flagged is_untested count as untested; unknown ids fall back safely', () => {
    const statuses: TestRailStatusRow[] = [{ id: 8, name: 'Pending Fix', isUntested: true }];
    const classify = snapshotStatusClassifier(statuses);
    expect(classify(8)).toBe('untested');
    expect(classify(42)).toBe('custom'); // unseen custom id (restricted get_statuses)
    expect(classify(null)).toBe('untested');
    expect(classify(0)).toBe('untested');
    expect(classify(-3)).toBe('untested');
  });
});

// ---- per-tester counting ----------------------------------------------------------

describe('countAssignedCasesByTester', () => {
  it('groups by assignedToId with per-status counts and a total each row sums to', () => {
    const rows = [
      test({ testId: 1, assignedToId: 5, statusId: 1 }),
      test({ testId: 2, assignedToId: 5, statusId: 1 }),
      test({ testId: 3, assignedToId: 5, statusId: 5 }),
      test({ testId: 4, assignedToId: 5, statusId: 3 }),
      test({ testId: 5, assignedToId: 7, statusId: 4 }),
      test({ testId: 6, assignedToId: null, statusId: 1 }),
    ];
    const out = countAssignedCasesByTester(rows, USERS, snapshotStatusClassifier(STATUS_NA));
    expect(out).toHaveLength(3);
    const hana = out.find((r) => r.testrailUserId === 5);
    expect(hana).toEqual({ testerName: 'Hana Sato', testrailUserId: 5, total: 4, passed: 2, failed: 1, notApplicable: 0, retest: 0, untested: 1, blocked: 0, custom: 0 });
    const ken = out.find((r) => r.testrailUserId === 7);
    expect(ken).toEqual({ testerName: 'Ken Ito', testrailUserId: 7, total: 1, passed: 0, failed: 0, notApplicable: 0, retest: 1, untested: 0, blocked: 0, custom: 0 });
    const unassigned = out.find((r) => r.testrailUserId === null);
    expect(unassigned).toEqual({ testerName: '', testrailUserId: null, total: 1, passed: 1, failed: 0, notApplicable: 0, retest: 0, untested: 0, blocked: 0, custom: 0 });
    // Sorted by name, unassigned last.
    expect(out.map((r) => r.testrailUserId)).toEqual([5, 7, null]);
  });

  it('falls back to "User #id" when the user list is restricted', () => {
    const out = countAssignedCasesByTester([test({ assignedToId: 99 })], [], snapshotStatusClassifier([]));
    expect(out[0]?.testerName).toBe('User #99');
  });
});

// ---- one day's capture -----------------------------------------------------------

describe('buildCaseSnapshotDay', () => {
  const testsByRun = new Map<number, TestRailTestRow[]>([
    [9001, [test({ testId: 1, assignedToId: 5, statusId: 1 }), test({ testId: 2, assignedToId: 5, statusId: 6 })]],
    [9002, [test({ testId: 3, assignedToId: 7, statusId: 3 }), test({ testId: 4, assignedToId: null, statusId: 5 })]],
  ]);

  it('links testers to Team Members with the import lane identity rule (identity link, then email)', () => {
    const day = buildCaseSnapshotDay('2026-11-30', testsByRun, USERS, STATUS_NA, undefined, MEMBERS, IDENTITIES);
    const ken = day.rows.find((r) => r.testrailUserId === 7);
    expect(ken?.memberId).toBe('USER0002'); // external identity wins (no email needed)
    expect(ken?.team).toBe('RCS');
    const hana = day.rows.find((r) => r.testrailUserId === 5);
    expect(hana?.memberId).toBe('USER0001'); // email match
    expect(hana?.notApplicable).toBe(1); // custom status 6 = N/A
  });

  it('flags unlinked testers instead of dropping them, and reports the unassigned bucket', () => {
    const day = buildCaseSnapshotDay('2026-11-30', testsByRun, USERS, STATUS_NA, undefined, [], []);
    expect(day.rows.find((r) => r.testrailUserId === 7)?.memberId).toBeUndefined();
    expect(day.unlinked).toEqual(['Hana Sato', 'Ken Ito']);
    expect(day.rows.some((r) => r.testrailUserId === null)).toBe(true);
  });

  it('partitions exactly: per-tester rows and totals both sum to the run totals', () => {
    const day = buildCaseSnapshotDay('2026-11-30', testsByRun, USERS, STATUS_NA, undefined, MEMBERS, IDENTITIES);
    expect(day.totals).toEqual({ total: 4, passed: 1, failed: 1, notApplicable: 1, retest: 0, untested: 1, blocked: 0, custom: 0 });
    const summed = day.rows.reduce(
      (acc, r) => ({
        total: acc.total + r.total,
        passed: acc.passed + r.passed,
        failed: acc.failed + r.failed,
        notApplicable: acc.notApplicable + r.notApplicable,
        retest: acc.retest + r.retest,
        untested: acc.untested + r.untested,
        blocked: acc.blocked + r.blocked,
        custom: acc.custom + r.custom,
      }),
      { total: 0, passed: 0, failed: 0, notApplicable: 0, retest: 0, untested: 0, blocked: 0, custom: 0 },
    );
    expect(summed).toEqual(day.totals);
    expect(day.runIds).toEqual([9001, 9002]);
    expect(day.notApplicableStatusIds).toEqual([6]);
  });

  it('merges two TestRail accounts of the same person into one row (one person = one row)', () => {
    // Ken's identity link covers TestRail user 7 (external identity) AND a
    // second account (user 9) whose email matches the same member.
    const users: TestRailUser[] = [...USERS, { id: 9, name: 'Ken Ito (alt)', email: 'ken.alt@example.com' }];
    const members: RcsMember[] = [
      MEMBERS[0],
      { ...MEMBERS[1], email: 'ken.alt@example.com' },
    ];
    const byRun = new Map<number, TestRailTestRow[]>([
      [9001, [test({ testId: 1, assignedToId: 7, statusId: 1 }), test({ testId: 2, assignedToId: 9, statusId: 5 })]],
    ]);
    const day = buildCaseSnapshotDay('2026-11-30', byRun, users, STATUS_NA, undefined, members, IDENTITIES);
    const kenRows = day.rows.filter((r) => r.memberId === 'USER0002');
    expect(kenRows).toHaveLength(1);
    expect(kenRows[0]).toMatchObject({ total: 2, passed: 1, failed: 1, testrailUserId: 7 });
  });
});

// ---- merge into the project records -------------------------------------------------

describe('mergeTesterCaseSnapshots', () => {
  const day = buildCaseSnapshotDay(
    '2026-11-30',
    new Map<number, TestRailTestRow[]>([[9001, [test({ testId: 1, assignedToId: 5, statusId: 1 })]]]),
    USERS,
    STATUS_NA,
    undefined,
    MEMBERS,
    IDENTITIES,
  );

  it('appends a new day and is idempotent on re-merge (stable ids)', () => {
    const first = mergeTesterCaseSnapshots([], 'PRJ-001', day, '2026-11-30T01:00:00Z');
    expect(first).toHaveLength(day.rows.length);
    const again = mergeTesterCaseSnapshots(first, 'PRJ-001', day, '2026-11-30T02:00:00Z');
    expect(again).toHaveLength(day.rows.length);
    expect(again.map((r) => r.id)).toEqual(first.map((r) => r.id));
    expect(again.every((r) => r.capturedAt === '2026-11-30T02:00:00Z')).toBe(true);
  });

  it('re-capturing the same day REPLACES it: a tester with no assignments left drops out', () => {
    const emptyDay = buildCaseSnapshotDay('2026-11-30', new Map([[9001, []]]), USERS, STATUS_NA, undefined, MEMBERS, IDENTITIES);
    const first = mergeTesterCaseSnapshots([], 'PRJ-001', day, '2026-11-30T01:00:00Z');
    const recaptured = mergeTesterCaseSnapshots(first, 'PRJ-001', emptyDay, '2026-11-30T02:00:00Z');
    expect(recaptured.filter((r) => r.date === '2026-11-30')).toHaveLength(0);
  });

  it('never touches other dates or other projects', () => {
    const existing = [
      snapshot({ id: 'old-1', date: '2026-11-29', testrailUserId: 5 }),
      snapshot({ id: 'old-2', date: '2026-11-30', projectId: 'PRJ-002', testrailUserId: 5 }),
    ];
    const merged = mergeTesterCaseSnapshots(existing, 'PRJ-001', day, '2026-11-30T01:00:00Z');
    expect(merged.some((r) => r.id === 'old-1')).toBe(true);
    expect(merged.some((r) => r.id === 'old-2')).toBe(true);
  });
});

// ---- Daily capture policy (the 21:00 end-of-day refresh) -------------------------------

describe('dailyCaptureDecision', () => {
  const clock = (date: string, minutes: number): { date: string; minutes: number } => ({ date, minutes });

  it('captures when today has no snapshot, whatever the time', () => {
    expect(dailyCaptureDecision(clock('2026-12-01', 9 * 60), false, false)).toBe('capture');
    expect(dailyCaptureDecision(clock('2026-12-01', 22 * 60), false, false)).toBe('capture');
    expect(dailyCaptureDecision(clock('2026-12-01', 22 * 60), false, true)).toBe('capture');
  });

  it('never auto-refreshes an existing snapshot before 21:00, and refreshes it once at/after 21:00', () => {
    expect(dailyCaptureDecision(clock('2026-12-01', 20 * 60 + 59), true, false)).toBe('skip');
    expect(dailyCaptureDecision(clock('2026-12-01', 21 * 60), true, false)).toBe('endOfDayRefresh');
    expect(dailyCaptureDecision(clock('2026-12-01', 23 * 60), true, false)).toBe('endOfDayRefresh');
    // Once per session per date: a second check the same evening stays idle.
    expect(dailyCaptureDecision(clock('2026-12-01', 23 * 60), true, true)).toBe('skip');
  });
});

describe('nextEndOfDayMs', () => {
  it('targets today 21:00 Tokyo before it, tomorrow 21:00 after it', () => {
    // 2026-12-01 10:00 JST = 01:00 UTC → next is today 21:00 JST = 12:00 UTC.
    expect(nextEndOfDayMs(Date.parse('2026-12-01T01:00:00Z'))).toBe(Date.parse('2026-12-01T12:00:00Z'));
    // 2026-12-01 22:30 JST = 13:30 UTC → next is tomorrow 21:00 JST.
    expect(nextEndOfDayMs(Date.parse('2026-12-01T13:30:00Z'))).toBe(Date.parse('2026-12-02T12:00:00Z'));
    // Exactly 21:00 JST has passed the moment: the next target is tomorrow's.
    expect(nextEndOfDayMs(Date.parse('2026-12-01T12:00:00Z'))).toBe(Date.parse('2026-12-02T12:00:00Z'));
  });
});

// ---- History backfill (Phase 4: past days from result history) --------------------------

const DAY1 = '2026-11-10';
const DAY2 = '2026-11-11';
const DAY1_START = tokyoDayStartUnix(DAY1) as number;

const result = (over: Partial<TestRailResultRow> = {}): TestRailResultRow => ({
  id: 1,
  testId: 100,
  runId: 9001,
  statusId: 1,
  createdOn: DAY1_START + 3_600, // 01:00 Tokyo on DAY1
  createdBy: 5,
  assignedToId: 5,
  ...over,
});

describe('backfillSnapshotDays', () => {
  it('reconstructs per-day executed counts per assigned tester (latest result per test, N/A custom included, untested skipped)', () => {
    const results = [
      result({ id: 1, testId: 100, assignedToId: 5, statusId: 1, createdOn: DAY1_START + 3_600 }),
      // Same test re-run later the same day: only the LATEST counts.
      result({ id: 2, testId: 100, assignedToId: 5, statusId: 5, createdOn: DAY1_START + 7_200 }),
      result({ id: 3, testId: 101, assignedToId: 5, statusId: 6, createdOn: DAY1_START + 8_600 }),
      result({ id: 4, testId: 102, assignedToId: 7, statusId: 4, createdOn: DAY1_START + 9_000 }),
      // An untested "result" is not an execution: skipped.
      result({ id: 5, testId: 103, assignedToId: 5, statusId: 3, createdOn: DAY1_START + 9_600 }),
      // Next day: grouped separately.
      result({ id: 6, testId: 104, assignedToId: 5, statusId: 1, createdOn: DAY1_START + 86_400 + 3_600 }),
    ];
    const days = backfillSnapshotDays(results, USERS, STATUS_NA, undefined, DAY1, DAY2, MEMBERS, IDENTITIES);
    expect(days.map((d) => d.date)).toEqual([DAY1, DAY2]);
    const day1 = days[0]?.rows.find((r) => r.testrailUserId === 5);
    expect(day1).toMatchObject({ total: 2, failed: 1, notApplicable: 1, passed: 0, untested: 0, memberId: 'USER0001' });
    expect(days[0]?.rows.find((r) => r.testrailUserId === 7)).toMatchObject({ total: 1, retest: 1, memberId: 'USER0002' });
    const day2 = days[1]?.rows.find((r) => r.testrailUserId === 5);
    expect(day2).toMatchObject({ total: 1, passed: 1 });
  });

  it('produces no day without results, and rejects invalid ranges', () => {
    expect(backfillSnapshotDays([], USERS, STATUS_NA, undefined, DAY1, DAY2)).toEqual([]);
    const one = backfillSnapshotDays([result()], USERS, STATUS_NA, undefined, DAY1, DAY2);
    expect(one.map((d) => d.date)).toEqual([DAY1]);
    expect(backfillSnapshotDays([result()], USERS, STATUS_NA, undefined, DAY2, DAY1)).toEqual([]); // reversed
    expect(backfillSnapshotDays([result()], USERS, STATUS_NA, undefined, '2026-13-99', DAY2)).toEqual([]); // malformed
  });

  it('attributes to the assignee at result time and keeps the unassigned bucket', () => {
    const results = [
      result({ id: 1, testId: 100, assignedToId: null, statusId: 5, createdOn: DAY1_START + 3_600 }),
    ];
    const [day] = backfillSnapshotDays(results, USERS, STATUS_NA, undefined, DAY1, DAY1, MEMBERS, IDENTITIES);
    expect(day?.rows).toHaveLength(1);
    expect(day?.rows[0]).toMatchObject({ testrailUserId: null, total: 1, failed: 1 });
  });
});

describe('mergeBackfilledCaseSnapshots', () => {
  it('fills only dates with no REAL snapshot, is idempotent, and marks rows backfilled', () => {
    const results = [
      result({ id: 1, testId: 100, assignedToId: 5, statusId: 1, createdOn: DAY1_START + 3_600 }),
      result({ id: 2, testId: 104, assignedToId: 5, statusId: 5, createdOn: DAY1_START + 86_400 + 3_600 }),
    ];
    const days = backfillSnapshotDays(results, USERS, STATUS_NA, undefined, DAY1, DAY2, MEMBERS, IDENTITIES);
    expect(days.map((d) => d.date)).toEqual([DAY1, DAY2]);
    // DAY2 has a real (live-captured) row: it must never be touched.
    const real = snapshot({ id: 'real-1', date: DAY2, testrailUserId: 5, casesTotal: 42 });
    const first = mergeBackfilledCaseSnapshots([real], 'PRJ-001', days, [9001], '2026-12-01T00:00:00Z');
    expect(first.skippedDays).toBe(1);
    expect(first.records.find((r) => r.id === 'real-1')?.casesTotal).toBe(42);
    const backfilled = first.records.filter((r) => r.backfilled === true);
    expect(backfilled.map((r) => r.date)).toEqual([DAY1]);
    expect(backfilled[0]).toMatchObject({ testrailUserId: 5, casesTotal: 1, casesPassed: 1, casesUntested: 0, memberId: 'USER0001' });
    // Re-running the same backfill replaces the reconstructed day, keeps ids stable.
    const again = mergeBackfilledCaseSnapshots(first.records, 'PRJ-001', days, [9001], '2026-12-02T00:00:00Z');
    expect(again.records.filter((r) => r.backfilled === true).map((r) => r.id)).toEqual(backfilled.map((r) => r.id));
    expect(again.records.find((r) => r.id === 'real-1')).toBeDefined();
  });

  it('keeps the storage guard happy: a backfilled record passes the persisted-shape check', () => {
    const days = backfillSnapshotDays([result()], USERS, STATUS_NA, undefined, DAY1, DAY1, MEMBERS, IDENTITIES);
    const { records } = mergeBackfilledCaseSnapshots([], 'PRJ-001', days, [9001], '2026-12-01T00:00:00Z');
    for (const record of records) expect(isTesterTestRailCaseSnapshot(record)).toBe(true);
  });
});
