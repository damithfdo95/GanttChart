import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStateCtx, useReportsStateCtx } from '../../app/state-contexts';
import { createTestRailClient, backfillTestRailUsers } from '../../lib/testrail/client';
import { parseTestRailUrl, testrailHostMatches } from '../../domain/testrail';
import { buildCaseSnapshotDay, mergeTesterCaseSnapshots } from '../../domain/testrail/caseSnapshot';
import { formatDate, todayEpochDays } from '../../lib/dates/dates';
import { t } from '../../i18n';
import type { TestRailClientError, TestRailStatusRow, TestRailTestRow, TestRailUser } from '../../../shared/testrail';
import type { Language, ProjectRecord } from '../../types';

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
 *  - Auto-capture: the first time the tab is opened on a given day, today's
 *    snapshot is captured once (deduped: an existing snapshot for today is
 *    never auto-refreshed). TestRail cannot answer "what was the state
 *    yesterday", so this daily save is the only way history accumulates.
 *    The refresh button re-captures the same day on demand (a correction).
 *  - A capture writes through the ACTIVE project's editing surface
 *    (app.updateField, so the write-back persists it) or, for other
 *    projects, directly into the registry's project record — the same rule
 *    the testerDailyPerformance sync applies.
 *  - The N/A custom status is auto-detected via get_statuses; the SV's
 *    shared override (settings.testrailNotApplicableStatusId) wins when
 *    set. A get_statuses failure degrades to the built-in mapping, never
 *    to a failed capture.
 */

export interface SnapshotCaptureStatus {
  busy: boolean;
  /** The last capture's outcome, for the inline message area. */
  message: { kind: 'ok' | 'error' | 'note'; text: string } | null;
  /** Start a capture of the given project's linked plan/run (manual refresh). */
  capture: (project: ProjectRecord) => Promise<void>;
}

export function useTesterCaseSnapshotCapture(lang: Language, canManage: boolean): SnapshotCaptureStatus {
  const app = useAppStateCtx();
  const reports = useReportsStateCtx();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'note'; text: string } | null>(null);
  const autoCapturedFor = useRef<string | null>(null);

  const capture = useCallback(
    async (project: ProjectRecord): Promise<void> => {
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
          formatDate(todayEpochDays()),
          testsByRun,
          users,
          statuses,
          reports.state.settings.testrailNotApplicableStatusId,
          reports.state.rcsMembers ?? [],
          reports.state.externalIdentities ?? [],
        );
        const merged = mergeTesterCaseSnapshots(
          project.inputs.testerDailyCaseSnapshots ?? [],
          project.projectId,
          day,
          new Date().toISOString(),
        );
        // The ACTIVE project writes through the editing surface (the
        // write-back persists it); other projects go to the registry
        // directly — the same routing rule the performance sync applies.
        if (project.id === reports.state.activeProjectId) {
          app.updateField('testerDailyCaseSnapshots', merged);
        } else {
          reports.updateProject(project.id, { inputs: { ...project.inputs, testerDailyCaseSnapshots: merged } });
        }
        setMessage(
          day.rows.length === 0
            ? { kind: 'note', text: t(lang, 'performance.assignedCases.noAssignedCases') }
            : { kind: 'ok', text: t(lang, 'performance.assignedCases.captured', { testers: day.rows.length, total: day.totals.total }) },
        );
      } catch (e) {
        const err = e as TestRailClientError;
        const hint = t(lang, `testrail.error.${err.kind}`);
        setMessage({ kind: 'error', text: err.message !== undefined && err.message !== '' ? `${hint} — ${err.message}` : hint });
      } finally {
        setBusy(false);
      }
    },
    [app, reports, lang],
  );

  // Auto-capture today's snapshot for the ACTIVE project, once per mount and
  // only when that day has no snapshot yet (a re-capture is a deliberate
  // correction). SV-managed evidence: a Tester's device never captures (the
  // server would refuse the write anyway — snapshots are not a Tester field).
  // The ref guards against React StrictMode double-mounts.
  useEffect(() => {
    const project = reports.state.projects.find((p) => p.id === reports.state.activeProjectId);
    if (project === undefined) return;
    if (autoCapturedFor.current === project.id) return;
    autoCapturedFor.current = project.id;
    if (!canManage) return;
    if (reports.state.settings.testrail === undefined) return;
    if (project.testrailPlanUrl === undefined) return;
    const today = formatDate(todayEpochDays());
    if ((project.inputs.testerDailyCaseSnapshots ?? []).some((s) => s.date === today)) return;
    void capture(project);
    // Deliberately runs once per active-project switch only — `capture`
    // from this render closes over the project state that triggered it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reports.state.activeProjectId]);

  return { busy, message, capture };
}
