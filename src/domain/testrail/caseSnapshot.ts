import type { TestRailStatusRow, TestRailTestRow, TestRailUser } from '../../../shared/testrail';
import { detectNotApplicableStatusId } from '../../../shared/testrail';
import type { ExternalIdentity, RcsMember, TesterTestRailCaseSnapshot } from '../../types';
import { generateId } from '../../lib/id';
import { testrailMemberResolver } from './index';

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
  const usersById = new Map(users.map((u) => [u.id, u] as const));
  const resolveMember = testrailMemberResolver(members, externalIdentities);

  const linked: SnapshotTesterRow[] = [];
  const unlinked: string[] = [];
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

  for (const base of countAssignedCasesByTester(tests, users, classify)) {
    // The unassigned bucket carries no identity to link.
    const member = base.testrailUserId === null ? undefined : resolveMember(base.testrailUserId, usersById.get(base.testrailUserId)?.email);
    const row: SnapshotTesterRow = {
      ...base,
      ...(member !== undefined ? { memberId: member.id, ...(member.team !== '' ? { team: member.team } : {}) } : {}),
    };
    if (member === undefined && row.testrailUserId !== null && row.testerName !== '') unlinked.push(row.testerName);
    for (const bucket of ['passed', 'failed', 'notApplicable', 'retest', 'untested', 'blocked', 'custom'] as const) {
      totals[bucket] += row[bucket];
    }
    totals.total += row.total;
    linked.push(row);
  }

  // One person under two TestRail accounts: merge into one row so one
  // person is one row (the same rule `linkTestRailMembers` applies). The
  // row keeps the account with more assigned cases as its identity.
  const rows = mergeSameMemberRows(linked);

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

