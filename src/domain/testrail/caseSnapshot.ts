import type { TestRailResultRow, TestRailStatusRow, TestRailTestRow, TestRailUser } from '../../../shared/testrail';
import { detectNotApplicableStatusId } from '../../../shared/testrail';
import { businessClock, businessMomentMs } from '../../../shared/businessTime';
import type { ExternalIdentity, RcsMember, TesterTestRailCaseSnapshot } from '../../types';
import { generateId } from '../../lib/id';
import { formatDate, parseDate } from '../../lib/dates/dates';
import { testrailMemberResolver, tokyoDayStartUnix } from './index';

/**
 * TestRail ASSIGNED-CASE snapshot domain — pure, no network, no Date.now(),
 * no DOM. The fetch lane (`src/lib/testrail/client.ts`) delivers a run's
 * test rows; this module decides what they MEAN for TestPulse:
 *
 * - a test row is the CURRENT state of one run × case instance, so a
 *   snapshot is the state of the run(s) AT CAPTURE TIME (not executions
 *   of the day — that is the testerDailyPerformance lane)
 * - grouping is by `assignedToId`: only that tester's assigned cases are
 *   counted; unassigned tests form ONE separate bucket row (never a
 *   silent drop, never a tester row)
 * - built-in statuses map to Pass/Blocked/Retest/Fail/Untested; the
 *   instance's custom "N/A" status (auto-detected via get_statuses, or the
 *   SV's explicit override) maps to NotApplicable; other custom statuses
 *   stay in `custom`; anything unusable counts as untested — every test
 *   lands in exactly one bucket, so per-tester rows always sum to the
 *   totals and to TestRail's own plan counts
 * - multi-config plans have one test row per config: the snapshot mirrors
 *   TestRail's plan page (per test instance), the same convention the
 *   scope-progress breakdown uses
 * - merging a day's capture REPLACES that (project, date)'s rows — a
 *   snapshot is TestRail's current fact, so a re-capture is a correction,
 *   and a tester whose assignments went to zero drops out of that day
 */

// ---- Daily capture policy (when is a snapshot saved?) ---------------------------------------

/**
 * The business-time (Asia/Tokyo) moment after which today's snapshot is
 * REFRESHED once while someone is online: 21:00, after the day's testing is
 * done. Before it, an existing snapshot is never auto-refreshed; at/after
 * it, the stored state is corrected to the end of the day.
 */
export const END_OF_DAY_REFRESH_TIME = '21:00';
export const END_OF_DAY_REFRESH_MINUTES = 21 * 60;

/** What the daily capture lane should do now. */
export type DailyCaptureDecision =
  | 'capture' // today's snapshot is missing: save it
  | 'endOfDayRefresh' // at/after 21:00 Tokyo and not yet refreshed today: re-capture
  | 'skip'; // nothing to do
;

/**
 * The daily capture policy, pure. `clock` is the business clock (Asia/Tokyo,
 * shared/businessTime.ts); `hasToday` says whether today's snapshot record
 * already exists; `endOfDayRefreshed` whether this session already performed
 * the end-of-day refresh for that date. A first capture at/after 21:00 IS
 * the end-of-day state — the caller marks it refreshed.
 */
export function dailyCaptureDecision(
  clock: { date: string; minutes: number },
  hasToday: boolean,
  endOfDayRefreshed: boolean,
): DailyCaptureDecision {
  if (!hasToday) return 'capture';
  if (clock.minutes >= END_OF_DAY_REFRESH_MINUTES && !endOfDayRefreshed) return 'endOfDayRefresh';
  return 'skip';
}

/** The next instant (ms) STRICTLY usable as "the next 21:00 Asia/Tokyo" at or after `nowMs`. */
export function nextEndOfDayMs(nowMs: number): number {
  const clock = businessClock(nowMs);
  const today = businessMomentMs(clock.date, END_OF_DAY_REFRESH_TIME);
  if (nowMs < today) return today;
  const epoch = parseDate(clock.date);
  const tomorrow = epoch === null ? clock.date : formatDate(epoch + 1);
  return businessMomentMs(tomorrow, END_OF_DAY_REFRESH_TIME);
}

// ---- Status classification --------------------------------------------------------------

/** The buckets an assigned case's current status can fall into. */
export type SnapshotStatusBucket =
  | 'passed'
  | 'failed'
  | 'notApplicable'
  | 'retest'
  | 'untested'
  | 'blocked'
  | 'custom';

/** Built-in status ids: 1 Passed, 2 Blocked, 3 Untested, 4 Retest, 5 Failed. */
const BUILTIN_BUCKETS: Record<number, SnapshotStatusBucket> = {
  1: 'passed',
  2: 'blocked',
  3: 'untested',
  4: 'retest',
  5: 'failed',
};

/**
 * Build the status_id → bucket classifier for one capture. The N/A custom
 * status comes from the SV's override when it is a valid custom id (≥ 6 —
 * built-ins can never be N/A); otherwise it is auto-detected from the
 * instance's status list. Statuses flagged is_untested count as untested.
 */
export function snapshotStatusClassifier(
  statuses: readonly TestRailStatusRow[],
  overrideNotApplicableId?: number,
): (statusId: number | null) => SnapshotStatusBucket {
  const notApplicableIds = new Set<number>();
  if (
    overrideNotApplicableId !== undefined &&
    Number.isInteger(overrideNotApplicableId) &&
    overrideNotApplicableId >= 6
  ) {
    notApplicableIds.add(overrideNotApplicableId);
  }
  const detected = detectNotApplicableStatusId(statuses);
  if (detected !== null) notApplicableIds.add(detected);

  const buckets = new Map<number, SnapshotStatusBucket>();
  for (const status of statuses) {
    if (!Number.isInteger(status.id) || status.id <= 0) continue;
    const builtin = BUILTIN_BUCKETS[status.id];
    if (builtin !== undefined) {
      buckets.set(status.id, builtin);
      continue;
    }
    if (notApplicableIds.has(status.id)) buckets.set(status.id, 'notApplicable');
    else if (status.isUntested === true) buckets.set(status.id, 'untested');
    else buckets.set(status.id, 'custom');
  }
  return (statusId) => {
    if (statusId === null || !Number.isInteger(statusId) || statusId <= 0) return 'untested';
    if (notApplicableIds.has(statusId)) return 'notApplicable'; // covers restricted get_statuses with an SV override
    return buckets.get(statusId) ?? (statusId >= 6 ? 'custom' : 'untested');
  };
}

// ---- Per-tester counting -----------------------------------------------------------------

/** One assigned tester's case-state counts (unassigned = one row, testerName ''). */
export interface AssignedTesterCounts {
  /** Display name from the TestRail user list; '' for the unassigned bucket. */
  testerName: string;
  /** The assigned tester's TestRail user id; null = the unassigned-tests bucket. */
  testrailUserId: number | null;
  /** Total assigned cases (the sum of every bucket). */
  total: number;
  passed: number;
  failed: number;
  notApplicable: number;
  retest: number;
  untested: number;
  blocked: number;
  custom: number;
}

/**
 * Group a run's (or plan's) test rows by assigned tester and count each
 * status bucket. Pure and defensive: every row lands in exactly one
 * group and one bucket (the same partition rule `testerProgressFromTests`
 * applies), sorted by name with the unassigned bucket last.
 */
export function countAssignedCasesByTester(
  tests: readonly TestRailTestRow[],
  users: readonly TestRailUser[],
  classify: (statusId: number | null) => SnapshotStatusBucket,
): AssignedTesterCounts[] {
  const usersById = new Map(users.map((u) => [u.id, u] as const));
  const byTester = new Map<number | null, AssignedTesterCounts>();
  for (const row of tests) {
    const acc =
      byTester.get(row.assignedToId) ??
      ({
        testerName:
          row.assignedToId === null
            ? ''
            : usersById.get(row.assignedToId)?.name ?? `User #${row.assignedToId}`,
        testrailUserId: row.assignedToId,
        total: 0,
        passed: 0,
        failed: 0,
        notApplicable: 0,
        retest: 0,
        untested: 0,
        blocked: 0,
        custom: 0,
      } satisfies AssignedTesterCounts);
    acc[classify(row.statusId)] += 1;
    acc.total += 1;
    byTester.set(row.assignedToId, acc);
  }
  return [...byTester.values()].sort((a, b) => {
    if (a.testrailUserId === null) return 1; // unassigned last
    if (b.testrailUserId === null) return -1;
    return a.testerName.localeCompare(b.testerName) || a.testrailUserId - b.testrailUserId;
  });
}

// ---- One day's capture -------------------------------------------------------------------

/** A per-tester row with the member identity resolved (same rule as the import lane). */
export interface SnapshotTesterRow extends AssignedTesterCounts {
  /** Stable Team Member id when the tester's identity resolved; absent = unlinked. */
  memberId?: string;
  team?: string;
}

export interface CaseSnapshotTotals {
  total: number;
  passed: number;
  failed: number;
  notApplicable: number;
  retest: number;
  untested: number;
  blocked: number;
  custom: number;
}

export interface CaseSnapshotDay {
  date: string;
  /** One row per assigned tester plus one for unassigned tests. */
  rows: SnapshotTesterRow[];
  /** The runs the rows were captured from. */
  runIds: number[];
  /** The custom status ids counted as N/A (for the capture summary). */
  notApplicableStatusIds: number[];
  /** Tester names that resolved to no Team Member (kept, flagged for the UI). */
  unlinked: string[];
  totals: CaseSnapshotTotals;
}

/**
 * Link per-tester rows to Team Members and merge same-member rows (one
 * person, two TestRail accounts) into one row. The SAME identity rule the
 * import lane applies (`linkTestRailMembers`): an ACTIVE testrail external
 * identity wins, then a unique email match. Pure; shared by the live
 * snapshot capture and the history backfill.
 */
export function linkSnapshotRows(
  rows: readonly AssignedTesterCounts[],
  users: readonly TestRailUser[],
  members: readonly RcsMember[],
  externalIdentities: readonly ExternalIdentity[],
): { rows: SnapshotTesterRow[]; unlinked: string[] } {
  const usersById = new Map(users.map((u) => [u.id, u] as const));
  const resolveMember = testrailMemberResolver(members, externalIdentities);
  const linked: SnapshotTesterRow[] = [];
  const unlinked: string[] = [];
  for (const row of rows) {
    // The unassigned bucket carries no identity to link.
    const member = row.testrailUserId === null ? undefined : resolveMember(row.testrailUserId, usersById.get(row.testrailUserId)?.email);
    linked.push({
      ...row,
      ...(member !== undefined ? { memberId: member.id, ...(member.team !== '' ? { team: member.team } : {}) } : {}),
    });
    if (member === undefined && row.testrailUserId !== null && row.testerName !== '') unlinked.push(row.testerName);
  }
  return { rows: mergeSameMemberRows(linked), unlinked };
}

/**
 * Build one day's snapshot: classify statuses, count each tester's assigned
 * cases, then link testers to Team Members with the SAME identity rule the
 * import lane applies (`linkTestRailMembers`): an ACTIVE testrail external
 * identity wins, then a unique email match. Unlinked rows are kept (they
 * display, and the UI flags them). Pure.
 */
export function buildCaseSnapshotDay(
  date: string,
  testsByRun: ReadonlyMap<number, readonly TestRailTestRow[]>,
  users: readonly TestRailUser[],
  statuses: readonly TestRailStatusRow[],
  overrideNotApplicableId: number | undefined,
  members: readonly RcsMember[] = [],
  externalIdentities: readonly ExternalIdentity[] = [],
): CaseSnapshotDay {
  const classify = snapshotStatusClassifier(statuses, overrideNotApplicableId);
  const tests = [...testsByRun.values()].flat();
  const base = countAssignedCasesByTester(tests, users, classify);
  const { rows, unlinked } = linkSnapshotRows(base, users, members, externalIdentities);

  const totals: CaseSnapshotTotals = {
    total: 0,
    passed: 0,
    failed: 0,
    notApplicable: 0,
    retest: 0,
    untested: 0,
    blocked: 0,
    custom: 0,
  };
  for (const row of rows) {
    for (const bucket of ['passed', 'failed', 'notApplicable', 'retest', 'untested', 'blocked', 'custom'] as const) {
      totals[bucket] += row[bucket];
    }
    totals.total += row.total;
  }

  const notApplicableStatusIds = new Set<number>();
  const detectedNa = detectNotApplicableStatusId(statuses);
  if (detectedNa !== null) notApplicableStatusIds.add(detectedNa);
  if (overrideNotApplicableId !== undefined && overrideNotApplicableId >= 6) {
    notApplicableStatusIds.add(overrideNotApplicableId);
  }

  return {
    date,
    rows,
    runIds: [...testsByRun.keys()],
    notApplicableStatusIds: [...notApplicableStatusIds],
    unlinked,
    totals,
  };
}

/**
 * Merge rows that resolved to the SAME Team Member (one person, two
 * TestRail accounts) into one row, summing every bucket. Rows without a
 * memberId are never merged. The merged row keeps the account with the
 * larger total as its `testrailUserId` (stable, deterministic).
 */
function mergeSameMemberRows(rows: readonly SnapshotTesterRow[]): SnapshotTesterRow[] {
  const out: SnapshotTesterRow[] = [];
  const byMember = new Map<string, SnapshotTesterRow>();
  for (const row of rows) {
    if (row.memberId === undefined) {
      out.push(row);
      continue;
    }
    const existing = byMember.get(row.memberId);
    if (existing === undefined) {
      byMember.set(row.memberId, row);
      out.push(row);
      continue;
    }
    const target = existing.total >= row.total ? existing : row;
    const other = existing.total >= row.total ? row : existing;
    for (const bucket of ['passed', 'failed', 'notApplicable', 'retest', 'untested', 'blocked', 'custom'] as const) {
      target[bucket] += other[bucket];
    }
    target.total += other.total;
    if (target !== existing) {
      // The new row wins the identity slot: replace it in the output.
      out[out.indexOf(existing)] = target;
      byMember.set(row.memberId, target);
    }
  }
  return out;
}

// ---- Merge into the project's snapshot records --------------------------------------------

/**
 * Merge one day's capture into the project's snapshot records. A snapshot
 * is TestRail's CURRENT fact for (project, date): the day's existing rows
 * are fully replaced (a re-capture is a correction; a tester whose
 * assignments went to zero drops out). Ids of testers that stay are kept
 * (stable React keys, stable cross-references).
 */
export function mergeTesterCaseSnapshots(
  records: readonly TesterTestRailCaseSnapshot[],
  projectId: string,
  day: CaseSnapshotDay,
  capturedAt: string,
): TesterTestRailCaseSnapshot[] {
  const previous = new Map<number | null, TesterTestRailCaseSnapshot>();
  for (const record of records) {
    if (record.projectId === projectId && record.date === day.date) previous.set(record.testrailUserId, record);
  }
  const kept = records.filter((record) => !(record.projectId === projectId && record.date === day.date));
  const fresh = day.rows.map(
    (row): TesterTestRailCaseSnapshot => ({
      id: previous.get(row.testrailUserId)?.id ?? generateId(),
      date: day.date,
      projectId,
      testerName: row.testerName,
      testrailUserId: row.testrailUserId,
      ...(row.memberId !== undefined ? { memberId: row.memberId } : {}),
      ...(row.team !== undefined && row.team !== '' ? { team: row.team } : {}),
      casesTotal: row.total,
      casesPassed: row.passed,
      casesFailed: row.failed,
      casesNotApplicable: row.notApplicable,
      casesRetest: row.retest,
      casesUntested: row.untested,
      casesBlocked: row.blocked,
      casesCustom: row.custom,
      runIds: [...day.runIds],
      capturedAt,
    }),
  );
  return [...kept, ...fresh];
}

// ---- History backfill (past days, reconstructed from result history) ------------------------

/** One backfilled day: per-tester EXECUTED counts reconstructed from results. */
export interface BackfilledDay {
  date: string;
  rows: SnapshotTesterRow[];
}

const SECONDS_PER_DAY_BACKFILL = 86_400;

/**
 * Reconstruct past days from TestRail's RESULT history — the Phase-4
 * backfill. Per Asia/Tokyo day: the LATEST result per test counts (the same
 * rule `aggregateTestRailDay` applies), attributed to `assignedToId`,
 * classified with the SAME status classifier as the live snapshot (so the
 * instance's custom N/A lands in the N/A bucket).
 *
 * This is an APPROXIMATION of a real snapshot, by TestRail's own limits:
 *  - the numbers are the day's EXECUTIONS, not the full assigned-case state
 *    (a case nobody touched that day is invisible in the result history);
 *  - Untested is UNKNOWABLE for a past day — backfilled rows always carry
 *    0 and the UI shows "—" with a backfill note;
 *  - results recorded on a test whose assignment changed later are
 *    attributed to the assignee AT RESULT TIME (the result row's own
 *    assignedto_id), which is the best available truth.
 * Days without results produce no day at all; invalid/misordered ranges
 * return []. Pure.
 */
export function backfillSnapshotDays(
  results: readonly TestRailResultRow[],
  users: readonly TestRailUser[],
  statuses: readonly TestRailStatusRow[],
  overrideNotApplicableId: number | undefined,
  fromDate: string,
  toDate: string,
  members: readonly RcsMember[] = [],
  externalIdentities: readonly ExternalIdentity[] = [],
): BackfilledDay[] {
  const from = parseDate(fromDate);
  const to = parseDate(toDate);
  if (from === null || to === null || to < from) return [];
  const classify = snapshotStatusClassifier(statuses, overrideNotApplicableId);
  const usersById = new Map(users.map((u) => [u.id, u] as const));
  const days: BackfilledDay[] = [];

  for (let epoch = from; epoch <= to; epoch += 1) {
    const date = new Date(epoch * 86_400_000).toISOString().slice(0, 10);
    const dayStart = tokyoDayStartUnix(date);
    if (dayStart === null) continue;
    const dayEnd = dayStart + SECONDS_PER_DAY_BACKFILL;

    // Latest result per test within this Tokyo day (tie-break: higher id).
    const latest = new Map<number, TestRailResultRow>();
    for (const row of results) {
      if (row.createdOn < dayStart || row.createdOn >= dayEnd) continue;
      const current = latest.get(row.testId);
      if (current === undefined || row.createdOn > current.createdOn || (row.createdOn === current.createdOn && row.id > current.id)) {
        latest.set(row.testId, row);
      }
    }
    if (latest.size === 0) continue;

    const byTester = new Map<number | null, SnapshotTesterRow>();
    for (const row of latest.values()) {
      const bucket = classify(row.statusId);
      // Not an execution: skipped exactly like the daily import lane.
      if (bucket === 'untested') continue;
      const acc =
        byTester.get(row.assignedToId) ??
        ({
          testerName: row.assignedToId === null ? '' : usersById.get(row.assignedToId)?.name ?? `User #${row.assignedToId}`,
          testrailUserId: row.assignedToId,
          total: 0,
          passed: 0,
          failed: 0,
          notApplicable: 0,
          retest: 0,
          untested: 0, // unknowable for a past day — the UI shows "—"
          blocked: 0,
          custom: 0,
        } satisfies SnapshotTesterRow);
      acc[bucket] += 1;
      acc.total += 1;
      byTester.set(row.assignedToId, acc);
    }
    if (byTester.size === 0) continue;
    const ordered = [...byTester.values()].sort(
      (a, b) =>
        (a.testrailUserId === null ? 1 : 0) - (b.testrailUserId === null ? 1 : 0) ||
        a.testerName.localeCompare(b.testerName) ||
        (a.testrailUserId ?? -1) - (b.testrailUserId ?? -1),
    );
    const linked = linkSnapshotRows(ordered, users, members, externalIdentities);
    days.push({ date, rows: linked.rows });
  }
  return days;
}

/**
 * Merge backfilled days into the project's snapshot records. A REAL snapshot
 * (a live capture, backfilled !== true) for a date is NEVER touched — the
 * backfill only fills and refreshes dates that have no real rows. Re-running
 * the same backfill is idempotent (ids of testers that stay are kept).
 */
export function mergeBackfilledCaseSnapshots(
  records: readonly TesterTestRailCaseSnapshot[],
  projectId: string,
  days: readonly BackfilledDay[],
  runIds: readonly number[],
  capturedAt: string,
): { records: TesterTestRailCaseSnapshot[]; skippedDays: number } {
  let next = [...records];
  let skippedDays = 0;
  for (const day of days) {
    const existing = next.filter((r) => r.projectId === projectId && r.date === day.date);
    if (existing.some((r) => r.backfilled !== true)) {
      skippedDays += 1; // a real snapshot already owns this date
      continue;
    }
    const previous = new Map(existing.map((r) => [r.testrailUserId, r]));
    next = next.filter((r) => !(r.projectId === projectId && r.date === day.date));
    next = [
      ...next,
      ...day.rows.map(
        (row): TesterTestRailCaseSnapshot => ({
          id: previous.get(row.testrailUserId)?.id ?? generateId(),
          date: day.date,
          projectId,
          testerName: row.testerName,
          testrailUserId: row.testrailUserId,
          ...(row.memberId !== undefined ? { memberId: row.memberId } : {}),
          ...(row.team !== undefined && row.team !== '' ? { team: row.team } : {}),
          casesTotal: row.total,
          casesPassed: row.passed,
          casesFailed: row.failed,
          casesNotApplicable: row.notApplicable,
          casesRetest: row.retest,
          casesUntested: row.untested,
          casesBlocked: row.blocked,
          casesCustom: row.custom,
          runIds: [...runIds],
          capturedAt,
          backfilled: true,
        }),
      ),
    ];
  }
  return { records: next, skippedDays };
}

