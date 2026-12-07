import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStateCtx, useReportsStateCtx } from '../../app/state-contexts';
import { createTestRailClient, backfillTestRailUsers } from '../../lib/testrail/client';
import { parseTestRailUrl, testrailHostMatches, tokyoDayStartUnix } from '../../domain/testrail';
import {
  buildCaseSnapshotDay,
  backfillSnapshotDays,
  dailyCaptureDecision,
  END_OF_DAY_REFRESH_MINUTES,
  mergeTesterCaseSnapshots,
  mergeBackfilledCaseSnapshots,
  nextEndOfDayMs,
} from '../../domain/testrail/caseSnapshot';
import { parseDate } from '../../lib/dates/dates';
import { businessClock, businessDate } from '../../../shared/businessTime';
import { t } from '../../i18n';
import type { TestRailClientError, TestRailResultRow, TestRailStatusRow, TestRailTestRow, TestRailUser } from '../../../shared/testrail';
import type { ProjectRecord, TesterTestRailCaseSnapshot } from '../../types';

/** The longest history one backfill run may reconstruct (TestRail's look-back window, notifications.ts). */
const BACKFILL_MAX_DAYS = 366;
/** A failed daily capture waits this long before the next automatic attempt. */
const DAILY_RETRY_MS = 30 * 60_000;

/**
 * The capture lane of the Performance page's "Assigned Cases (TestRail)"
 * evidence. One capture = the CURRENT state of every test of the project's
 * linked plan/run, grouped per ASSIGNED tester into Pass/Fail/N-A/Retest/
 * Untested counts, saved as that day's snapshot records.
 *
 * Data flow rules (fixed by design):
 *  - The TestRail connection is DEVICE-LOCAL (settings.testrail); the plan
 *    link is the SHARED project's testrailPlanUrl. The snapshot RECORDS are
 *    shared project data (testerDailyCaseSnapshots inside the project
 *    inputs) — they carry run ids only, never credentials.
 *  - Auto-capture: `maybeCaptureToday` saves today's snapshot per the daily
 *    policy (domain: dailyCaptureDecision) — capture when the day's snapshot
 *    is missing, and at/after 21:00 Tokyo REFRESH it once per session so the
 *    stored state is the end of the day, not whenever the app was first
 *    opened (an end-of-day alarm timer also fires the refresh when a session
 *    crosses 21:00). It is called when this hook mounts (the Performance tab,
 *    the Dashboard) and after every successful TestRail refresh of the
 *    Dashboard (a session left open across midnight still saves the new
 *    day). The refresh button re-captures the same day on demand (a
 *    correction).
 *  - SV-managed evidence: a Tester's device never captures (canManage is
 *    false; the server would refuse the write anyway).
 *  - A capture writes through the ACTIVE project's editing surface
 *    (app.updateField, so the write-back persists it) or, for other
 *    projects, directly into the registry's project record — the same rule
 *    the testerDailyPerformance sync applies.
 *  - The N/A custom status is auto-detected via get_statuses; the SV's
 *    shared override (settings.testrailNotApplicableStatusId) wins when
 *    set. A get_statuses failure degrades to the built-in mapping, never
 *    to a failed capture.
 *  - The BACKFILL reconstructs PAST days from TestRail's result history
 *    (executed statuses per assigned tester, Untested unknowable). It only
 *    fills dates that have no real snapshot, and is idempotent.
 */

export interface SnapshotCaptureStatus {
  busy: boolean;
  /** True while a backfill is running. */
  backfillBusy: boolean;
  /** The last capture's or backfill's outcome, for the inline message area. */
  message: { kind: 'ok' | 'error' | 'note'; text: string } | null;
  /** Start a capture of the given project's linked plan/run (manual refresh). True = records were written. */
  capture: (project: ProjectRecord) => Promise<boolean>;
  /** Save today's snapshot if it is missing (silent; deduped per day). */
  maybeCaptureToday: () => Promise<void>;
  /** Reconstruct past days from TestRail's result history (approximate). */
  backfill: (project: ProjectRecord, from: string, to: string) => Promise<void>;
}

export function useTesterCaseSnapshotCapture(canManage: boolean): SnapshotCaptureStatus {
  const app = useAppStateCtx();
  const reports = useReportsStateCtx();
  const lang = app.state.language;
  const [busy, setBusy] = useState(false);
  const [backfillBusy, setBackfillBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'note'; text: string } | null>(null);
  const autoCapturedFor = useRef<string | null>(null);
  const dailyBusy = useRef(false);
  const dailyLastAttempt = useRef<{ day: string; at: number } | null>(null);
  /** The business date whose end-of-day (21:00 JST) refresh this session already saved. */
  const endOfDayDone = useRef<string | null>(null);

  /** The write routing every lane applies: the ACTIVE project through the editing surface, others into the registry. */
  const writeRecords = useCallback(
    (project: ProjectRecord, records: TesterTestRailCaseSnapshot[]): void => {
      if (project.id === reports.state.activeProjectId) {
        app.updateField('testerDailyCaseSnapshots', records);
      } else {
        reports.updateProject(project.id, { inputs: { ...project.inputs, testerDailyCaseSnapshots: records } });
      }
    },
    [app, reports],
  );

  const capture = useCallback(
    async (project: ProjectRecord): Promise<boolean> => {
      const conn = reports.state.settings.testrail;
      const link = project.testrailPlanUrl !== undefined ? parseTestRailUrl(project.testrailPlanUrl) : null;
      if (conn === undefined) {
        setMessage({ kind: 'error', text: t(lang, 'testrail.error.notConfigured') });
        return false;
      }
      if (link === null) {
        setMessage({ kind: 'error', text: t(lang, 'performance.assignedCases.noLink') });
        return false;
      }
      if (!testrailHostMatches(conn.baseUrl, project.testrailPlanUrl ?? '')) {
        setMessage({ kind: 'error', text: t(lang, 'exec.testrailLinkHostMismatch') });
        return false;
      }
      setBusy(true);
      setMessage(null);
      try {
        const client = createTestRailClient(conn);
        const runs = link.kind === 'plan' ? await client.getPlanRuns(link.id) : [await client.getRun(link.id)];
        const testsByRun = new Map<number, TestRailTestRow[]>();
        for (const run of runs) {
          testsByRun.set(run.id, await client.getTestsForRun(run.id));
        }
        // Names are cosmetic: without user-list access the capture still
        // works ("User #id"), the same fallback rule as the import lane.
        let users: TestRailUser[] = [];
        try {
          users = await client.getUsers();
        } catch {
          /* self-hosted instances may restrict get_users to admins */
        }
        users = await backfillTestRailUsers(
          client,
          users,
          [...testsByRun.values()].flat().map((t0) => t0.assignedToId).filter((id): id is number => id !== null),
        );
        // get_statuses is best-effort: restricted instances degrade to the
        // built-in mapping (or the SV's explicit N/A override).
        let statuses: TestRailStatusRow[] = [];
        try {
          statuses = await client.getStatuses();
        } catch {
          /* auto-detection unavailable — the override still applies */
        }
        const day = buildCaseSnapshotDay(
          // The snapshot's date is the BUSINESS day (Asia/Tokyo) — the same
          // calendar the import lane and the server's rules use, never the
          // browser's own zone.
          businessDate(),
          testsByRun,
          users,
          statuses,
          reports.state.settings.testrailNotApplicableStatusId,
          reports.state.rcsMembers ?? [],
          reports.state.externalIdentities ?? [],
        );
        writeRecords(project, mergeTesterCaseSnapshots(project.inputs.testerDailyCaseSnapshots ?? [], project.projectId, day, new Date().toISOString()));
        setMessage(
          day.rows.length === 0
            ? { kind: 'note', text: t(lang, 'performance.assignedCases.noAssignedCases') }
            : { kind: 'ok', text: t(lang, 'performance.assignedCases.captured', { testers: day.rows.length, total: day.totals.total }) },
        );
        return true;
      } catch (e) {
        const err = e as TestRailClientError;
        const hint = t(lang, `testrail.error.${err.kind}`);
        setMessage({ kind: 'error', text: err.message !== undefined && err.message !== '' ? `${hint} — ${err.message}` : hint });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [reports, lang, writeRecords],
  );

  /**
   * Save today's snapshot per the daily policy: capture when it is missing;
   * at/after 21:00 Tokyo (after the day's testing is done), refresh it once
   * per session so the stored state is the END of the day, not whenever the
   * app happened to be first opened. Silent; at most one failed attempt per
   * 30 minutes.
   */
  const maybeCaptureToday = useCallback(async (): Promise<void> => {
    if (!canManage || dailyBusy.current) return;
    const project = reports.state.projects.find((p) => p.id === reports.state.activeProjectId);
    if (project === undefined) return;
    if (reports.state.settings.testrail === undefined || project.testrailPlanUrl === undefined) return;
    const clock = businessClock();
    const today = clock.date;
    const hasToday = (project.inputs.testerDailyCaseSnapshots ?? []).some((s) => s.date === today);
    const decision = dailyCaptureDecision(clock, hasToday, endOfDayDone.current === today);
    if (decision === 'skip') return;
    const now = Date.now();
    if (dailyLastAttempt.current?.day === today && now - dailyLastAttempt.current.at < DAILY_RETRY_MS) return;
    dailyLastAttempt.current = { day: today, at: now };
    dailyBusy.current = true;
    try {
      const ok = await capture(project);
      // Only a capture made AT/AFTER 21:00 (or an explicit end-of-day
      // refresh) counts as the day's final state: a morning capture must NOT
      // suppress the evening refresh.
      const isEndOfDay = decision === 'endOfDayRefresh' || clock.minutes >= END_OF_DAY_REFRESH_MINUTES;
      if (ok && isEndOfDay) endOfDayDone.current = today;
    } finally {
      dailyBusy.current = false;
    }
  }, [canManage, reports, capture]);

  const backfill = useCallback(
    async (project: ProjectRecord, from: string, to: string): Promise<void> => {
      const fromEpoch = parseDate(from);
      const toEpoch = parseDate(to);
      if (fromEpoch === null || toEpoch === null || toEpoch < fromEpoch) {
        setMessage({ kind: 'error', text: t(lang, 'performance.assignedCases.backfillRange') });
        return;
      }
      if (toEpoch - fromEpoch + 1 > BACKFILL_MAX_DAYS) {
        setMessage({ kind: 'error', text: t(lang, 'performance.assignedCases.backfillRange') });
        return;
      }
      const conn = reports.state.settings.testrail;
      const link = project.testrailPlanUrl !== undefined ? parseTestRailUrl(project.testrailPlanUrl) : null;
      if (conn === undefined) {
        setMessage({ kind: 'error', text: t(lang, 'testrail.error.notConfigured') });
        return;
      }
      if (link === null) {
        setMessage({ kind: 'error', text: t(lang, 'performance.assignedCases.noLink') });
        return;
      }
      if (!testrailHostMatches(conn.baseUrl, project.testrailPlanUrl ?? '')) {
        setMessage({ kind: 'error', text: t(lang, 'exec.testrailLinkHostMismatch') });
        return;
      }
      setBackfillBusy(true);
      setMessage(null);
      try {
        const client = createTestRailClient(conn);
        const runs = link.kind === 'plan' ? await client.getPlanRuns(link.id) : [await client.getRun(link.id)];
        const start = tokyoDayStartUnix(from);
        const end = tokyoDayStartUnix(to);
        if (start === null || end === null) {
          setMessage({ kind: 'error', text: t(lang, 'performance.assignedCases.backfillRange') });
          return;
        }
        const results: TestRailResultRow[] = [];
        const runIds: number[] = [];
        for (const run of runs) {
          results.push(...(await client.getResultsForRun(run.id, { createdAfter: start, createdBefore: end + 86_400 })));
          runIds.push(run.id);
        }
        let users: TestRailUser[] = [];
        try {
          users = await client.getUsers();
        } catch {
          /* self-hosted instances may restrict get_users to admins */
        }
        users = await backfillTestRailUsers(
          client,
          users,
          results.map((r) => r.assignedToId).filter((id): id is number => id !== null),
        );
        let statuses: TestRailStatusRow[] = [];
        try {
          statuses = await client.getStatuses();
        } catch {
          /* auto-detection unavailable — the override still applies */
        }
        const days = backfillSnapshotDays(
          results,
          users,
          statuses,
          reports.state.settings.testrailNotApplicableStatusId,
          from,
          to,
          reports.state.rcsMembers ?? [],
          reports.state.externalIdentities ?? [],
        );
        if (days.length === 0) {
          setMessage({ kind: 'note', text: t(lang, 'performance.assignedCases.backfillEmpty') });
          return;
        }
        const merged = mergeBackfilledCaseSnapshots(
          project.inputs.testerDailyCaseSnapshots ?? [],
          project.projectId,
          days,
          runIds,
          new Date().toISOString(),
        );
        writeRecords(project, merged.records);
        setMessage(
          merged.skippedDays > 0
            ? { kind: 'ok', text: t(lang, 'performance.assignedCases.backfillDoneSkipped', { days: days.length - merged.skippedDays, skipped: merged.skippedDays }) }
            : { kind: 'ok', text: t(lang, 'performance.assignedCases.backfillDone', { days: days.length }) },
        );
      } catch (e) {
        const err = e as TestRailClientError;
        const hint = t(lang, `testrail.error.${err.kind}`);
        setMessage({ kind: 'error', text: err.message !== undefined && err.message !== '' ? `${hint} — ${err.message}` : hint });
      } finally {
        setBackfillBusy(false);
      }
    },
    [reports, lang, writeRecords],
  );

  // Auto-capture today's snapshot for the ACTIVE project, once per mount and
  // only when that day has no snapshot yet (a re-capture is a deliberate
  // correction). SV-managed evidence: a Tester's device never captures (the
  // server would refuse the write anyway — snapshots are not a Tester field).
  // The ref guards against React StrictMode double-mounts. This hook is
  // mounted by the Performance tab AND the Dashboard, so opening either
  // saves the day's snapshot even when nobody visits the other.
  useEffect(() => {
    const project = reports.state.projects.find((p) => p.id === reports.state.activeProjectId);
    if (project === undefined) return;
    if (autoCapturedFor.current === project.id) return;
    autoCapturedFor.current = project.id;
    void maybeCaptureToday();
    // Deliberately runs once per active-project switch only — the project
    // state that triggered it is read inside maybeCaptureToday.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reports.state.activeProjectId]);

  // The end-of-day alarm: a session that is open across 21:00 Tokyo gets
  // today's snapshot refreshed without waiting for the next dashboard
  // refresh or a page navigation. Cheap to keep armed — one setTimeout at a
  // time, re-armed only when it fires (or when the hook's inputs change).
  useEffect(() => {
    if (!canManage) return;
    let stopped = false;
    let timer: number | undefined;
    const arm = (): void => {
      // Never wait longer than a day; re-check at least at every boundary.
      const waitMs = Math.min(Math.max(nextEndOfDayMs(Date.now()) - Date.now(), 1_000), 24 * 3_600_000 + 1_000);
      timer = window.setTimeout(() => {
        if (stopped) return;
        void maybeCaptureToday();
        arm();
      }, waitMs);
    };
    arm();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [canManage, maybeCaptureToday]);

  return { busy, backfillBusy, message, capture, maybeCaptureToday, backfill };
}
