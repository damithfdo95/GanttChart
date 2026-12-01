import { executionSourceLabelKey, executionSourceOf } from '../../domain/executionSource';
import type {
  AppState,
  AttendanceRecord,
  AttendanceStatus,
  BugTicket,
  DailyActualSnapshot,
  CaseResult,
  DailyExecutionEntry,
  DailyReport,
  IdentityAuditEntry,
  Language,
  ProgressRules,
  ProjectRecord,
  QaInputs,
  RcsMember,
  TesterDailyPerformance,
  TesterProjectAssignment,
  TesterReview,
} from '../../types';
import { t } from '../../i18n';
import { nameHistoryEntryLabel } from '../../domain/members';
import {
  attendanceIdentityState,
  ticketIdentityState,
  type IdentityState,
} from '../../domain/identityResolution';
import { calculateCumulativeCapacityByDay, type MultiDayProjectionResult } from '../calculations/planning';
import { dayWindowsFromRows, projectDayWindowDefaults, workdayProductiveHours } from '../calculations/workday';
import { buildExecutionHistory } from '../calculations/history';
import {
  aggregateTesterPerformance,
  getTesterProjectBreakdown,
  type TesterPerformanceRow,
} from '../calculations/testerPerformance';
import { calculateActivityProgress, DEFAULT_PROGRESS_RULES, percentRatio } from '../reporting/progress';
import { isAttending } from '../reporting/sections';
import { projectPlanningStatus, projectDisplayName } from '../../domain/projects';
import type { TicketAnalysis } from '../../domain/jira';
import type { XlsxCell, XlsxSheet } from './xlsx';
import { readinessReasonTexts, readinessStateLabel } from '../../features/readiness/readinessText';
import type { ReleaseReadiness } from '../../domain/readiness';
import type { SupervisorDailyOperations } from '../../domain/supervisorOperations';
import { assessDetailedCoverage, isCaseDerivedAggregateStale, reconcileDailyExecution } from '../../domain/executionReconciliation';
import { compareDailyExecution, dailyDetailedSummary, eventActorLabel, eventBusinessDate, sortEventsAscending, type CaseExecutionEvent, type DailyDetailedSummary, type TestCase, type TestScope } from '../../domain/testManagement';
import { isPublished } from '../../../shared/reportPublication';
import { businessDateOfIso } from '../../../shared/businessTime';
import type { QaImprovementAnalytics } from '../../domain/qaImprovementAnalytics';
import { buildManagementReportRow, riskStatusLabel, type ManagementReportRow } from './management';
/** Export filters (date range, team, attendance status). */

export interface ExportFilters {
  dateFrom: string | null;
  dateTo: string | null;
  team: string | null;
  status: AttendanceStatus | null;
}

export const EMPTY_FILTERS: ExportFilters = { dateFrom: null, dateTo: null, team: null, status: null };

function dateInRange(date: string, filters: ExportFilters): boolean {
  if (filters.dateFrom !== null && date < filters.dateFrom) return false;
  if (filters.dateTo !== null && date > filters.dateTo) return false;
  return true;
}

export function filterAttendanceRecords(records: AttendanceRecord[], filters: ExportFilters): AttendanceRecord[] {
  return records.filter(
    (r) =>
      dateInRange(r.date, filters) &&
      (filters.team === null || r.team === filters.team) &&
      (filters.status === null || r.status === filters.status),
  );
}

export function filterReports(reports: DailyReport[], filters: ExportFilters): DailyReport[] {
  return reports.filter((r) => dateInRange(r.reportDate, filters));
}

// ---- Sheet builders (headers localized in the UI language) -------------------

const PLANNING_STATUS_KEY: Record<
  string,
  'status.onTrack' | 'status.atRisk' | 'status.capacityShortage' | 'status.completed' | 'plan.noTargetSet' | 'status.onHold'
> = {
  onTrack: 'status.onTrack',
  atRisk: 'status.atRisk',
  capacityShortage: 'status.capacityShortage',
  completed: 'status.completed',
  noTarget: 'plan.noTargetSet',
  onHold: 'status.onHold',
};

const LIFECYCLE_STATUS_KEY: Record<
  ProjectRecord['status'],
  'overall.todo' | 'overall.ongoing' | 'overall.extended' | 'overall.onHold' | 'overall.done'
> = {
  todo: 'overall.todo',
  ongoing: 'overall.ongoing',
  extended: 'overall.extended',
  onHold: 'overall.onHold',
  done: 'overall.done',
};

/** Project portfolio export: lifecycle + planning status + completion metadata. */
export function projectsSheet(lang: Language, projects: ProjectRecord[], readiness?: ReadonlyMap<string, ReleaseReadiness>): XlsxSheet {
  const withReadiness = readiness !== undefined;
  const reasonsOf = (r: ReleaseReadiness | undefined, severity: 'blocking' | 'warning'): string => (r === undefined ? '' : readinessReasonTexts(lang, r, severity).join(' | '));
  return {
    name: t(lang, 'dataset.projects'),
    headers: [
      t(lang, 'columns.projectId'),
      t(lang, 'columns.name'),
      t(lang, 'overall.lifecycleStatus'),
      t(lang, 'overall.planningStatus'),
      t(lang, 'columns.team'),
      t(lang, 'columns.date'),
      t(lang, 'dashboard.deadline'),
      t(lang, 'columns.totalCases'),
      t(lang, 'columns.completedCases'),
      t(lang, 'columns.spoAssigned'),
      t(lang, 'columns.pass'),
      t(lang, 'fields.casesFailed'),
      t(lang, 'columns.notApplicable'),
      t(lang, 'columns.blocked'),
      t(lang, 'fields.casesRetest'),
      t(lang, 'fields.casesQuestioned'),
      t(lang, 'metrics.qaTested'),
      t(lang, 'overall.progress'),
      t(lang, 'columns.remaining'),
      t(lang, 'overall.testers'),
      t(lang, 'overall.capacity'),
      t(lang, 'overall.updated'),
      t(lang, 'overall.completedAt'),
      ...(withReadiness ? [t(lang, 'readiness.export.state'), t(lang, 'readiness.export.blocking'), t(lang, 'readiness.export.warning'), t(lang, 'readiness.export.codes')] : []),
    ],
    rows: projects.map((project) => {
      const ready = readiness?.get(project.id);
      const total = project.inputs.totalCases;
      const completed = project.inputs.casesCompleted;
      const spoAssigned = project.inputs.spoAssigned ?? 0;
      const qaTested = Math.max(0, completed - spoAssigned);
      const ratio = total > 0 ? completed / total : null;
      const capacity = project.inputs.currentTesters * project.inputs.perHourPerTester * workdayProductiveHours(project.inputs.startTime, project.inputs.dailyOvertimeMinutes);
      return [
        project.projectId,
        project.nameEn !== '' ? project.nameEn : project.nameJa,
        t(lang, LIFECYCLE_STATUS_KEY[project.status] ?? 'overall.todo'),
        t(lang, PLANNING_STATUS_KEY[projectPlanningStatus(project)] ?? 'status.onTrack'),
        project.team,
        { kind: 'date', value: project.inputs.startDate },
        project.inputs.targetCompletionDate === null ? t(lang, 'report.dueDateNone') : { kind: 'date', value: project.inputs.targetCompletionDate },
        total,
        completed,
        spoAssigned,
        project.inputs.casesPassed ?? 0,
        project.inputs.casesFailed ?? 0,
        project.inputs.casesNotApplicable ?? 0,
        project.inputs.casesBlocked ?? 0,
        project.inputs.casesRetest ?? 0,
        project.inputs.casesQuestioned ?? 0,
        qaTested,
        ratio === null ? '—' : { kind: 'percent', value: ratio },
        Math.max(0, total - completed),
        project.inputs.currentTesters,
        Math.round(capacity * 100) / 100,
        project.updatedAt,
        project.completedAt ?? '',
        ...(withReadiness
          ? [ready === undefined ? '' : readinessStateLabel(lang, ready), reasonsOf(ready, 'blocking'), reasonsOf(ready, 'warning'), ready === undefined ? '' : ready.reasons.map((x) => x.code).join(';')]
          : []),
      ];
    }),
  };
}

export function attendanceSheet(
  lang: Language,
  records: AttendanceRecord[],
  members: readonly RcsMember[] = [],
): XlsxSheet {
  const memberById = new Map(members.map((member) => [member.id, member]));
  return {
    name: t(lang, 'dataset.attendance'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'columns.member'),
      t(lang, 'attendance.memberIdColumn'),
      t(lang, 'attendance.memberNameColumn'),
      t(lang, 'columns.team'),
      t(lang, 'columns.status'),
      t(lang, 'columns.workingStart'),
      t(lang, 'columns.workingEnd'),
      t(lang, 'columns.leaveType'),
      t(lang, 'columns.comment'),
      t(lang, 'columns.attending'),
      t(lang, 'identity.stateColumn'),
    ],
    rows: records.map((r) => [
      { kind: 'date', value: r.date },
      r.memberName,
      r.memberId ?? '',
      r.memberId !== undefined ? memberById.get(r.memberId)?.name ?? '' : '',
      r.team,
      r.status,
      r.workingStart ?? '',
      r.workingEnd ?? '',
      r.leaveType ?? '',
      r.comment,
      isAttending(r.status) ? t(lang, 'common.yes') : t(lang, 'common.no'),
      identityStateLabel(lang, attendanceIdentityState(r, members)),
    ]),
  };
}

export function reportsSheet(lang: Language, reports: DailyReport[]): XlsxSheet {
  return {
    name: t(lang, 'dataset.reports'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'columns.projectId'),
      t(lang, 'columns.language'),
      t(lang, 'columns.finalizedStatus'),
      t(lang, 'columns.finalizedAt'),
      t(lang, 'columns.finalizedBy'),
      t(lang, 'columns.publicationStatus'),
      t(lang, 'columns.publishedAt'),
      t(lang, 'columns.publishedBy'),
      t(lang, 'columns.item'),
    ],
    rows: reports.map((r) => [
      { kind: 'date', value: r.reportDate },
      r.projectId ?? '',
      r.language,
      r.status === 'FINALIZED' ? t(lang, 'dailyReport.statusFinalized') : t(lang, 'dailyReport.statusDraft'),
      r.finalizedAt ?? '',
      r.finalizedBy ?? '',
      r.status === 'FINALIZED' ? t(lang, isPublished(r) ? 'dailyReport.publication.published' : 'dailyReport.publication.notPublished') : '',
      isPublished(r) ? r.publishedAt ?? '' : '',
      isPublished(r) ? r.publishedByMemberId ?? r.publishedByUserId ?? '' : '',
      r.revisionOf !== null ? t(lang, 'dailyReport.revision', { date: r.reportDate }) : '',
    ]),
  };
}

export function dailyProgressSheet(
  lang: Language,
  reports: DailyReport[],
  rules: ProgressRules = DEFAULT_PROGRESS_RULES,
): XlsxSheet {
  const rows: XlsxCell[][] = [];
  for (const report of reports) {
    if (report.status !== 'FINALIZED' || report.snapshot === null) continue;
    for (const activity of report.snapshot.activities) {
      if (!activity.included) continue;
      const progress = calculateActivityProgress(activity, rules);
      rows.push([
        { kind: 'date', value: report.reportDate },
        activity.name,
        percentRatio(progress.workingPct),
        progress.workingCount,
        progress.workingDenom,
        percentRatio(progress.completePct),
        progress.completeCount,
        progress.completeDenom,
        activity.casesPassed ?? 0,
        activity.casesFailed ?? 0,
        activity.notApplicableCases,
        activity.blockedCases,
        activity.spoAssigned ?? 0,
        activity.casesRetest ?? 0,
        activity.casesQuestioned ?? 0,
        activity.dueDate === null ? t(lang, 'report.dueDateNone') : { kind: 'date', value: activity.dueDate },
      ]);
    }
  }
  return {
    name: t(lang, 'dataset.progress'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'columns.name'),
      t(lang, 'columns.workingPct'),
      t(lang, 'columns.started'),
      t(lang, 'columns.workingEligible'),
      t(lang, 'columns.completePct'),
      t(lang, 'columns.completedCases'),
      t(lang, 'columns.totalCases'),
      t(lang, 'columns.pass'),
      t(lang, 'fields.casesFailed'),
      t(lang, 'columns.notApplicable'),
      t(lang, 'columns.blocked'),
      t(lang, 'columns.spoAssigned'),
      t(lang, 'fields.casesRetest'),
      t(lang, 'fields.casesQuestioned'),
      t(lang, 'columns.dueDate'),
    ],
    rows,
  };
}

export function executionLogsSheet(lang: Language, reports: DailyReport[]): XlsxSheet {
  const rows: XlsxCell[][] = [];
  for (const report of reports) {
    if (report.status !== 'FINALIZED' || report.snapshot === null) continue;
    for (const activity of report.snapshot.activities) {
      rows.push([
        { kind: 'date', value: report.reportDate },
        activity.name,
        activity.memberCount,
        activity.completedCases,
        activity.spoAssigned ?? 0,
        activity.casesPassed ?? 0,
        activity.casesFailed ?? 0,
        activity.notApplicableCases,
        activity.blockedCases,
        activity.casesRetest ?? 0,
        activity.casesQuestioned ?? 0,
        activity.workingStatus,
      ]);
    }
  }
  return {
    name: t(lang, 'dataset.executionLogs'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'columns.name'),
      t(lang, 'columns.memberCount'),
      t(lang, 'columns.completedCases'),
      t(lang, 'columns.spoAssigned'),
      t(lang, 'columns.pass'),
      t(lang, 'fields.casesFailed'),
      t(lang, 'columns.notApplicable'),
      t(lang, 'columns.blocked'),
      t(lang, 'fields.casesRetest'),
      t(lang, 'fields.casesQuestioned'),
      t(lang, 'columns.workingStatus'),
    ],
    rows,
  };
}

/**
 * V6.5 §18: Execution History sheet — daily snapshots with the granular
 * seven-status breakdown. Historical accuracy: values that were never
 * recorded (pre-V6.5 snapshots) export as the "not available" marker, never
 * as a false zero. Derived values (QA Tested / QA Completed / Remaining)
 * use the existing execution logic on the recorded aggregates.
 */
export function executionHistorySheet(
  lang: Language,
  snapshots: DailyActualSnapshot[],
  totalCases: number,
  entries: readonly DailyExecutionEntry[] = [],
): XlsxSheet {
  const history = buildExecutionHistory(snapshots, totalCases);
  const entryOf = (date: string): DailyExecutionEntry | undefined => entries.find((e) => e.date === date);
  return {
    name: t(lang, 'dataset.executionHistory'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'columns.pass'),
      t(lang, 'fields.casesFailed'),
      t(lang, 'fields.casesNotApplicable'),
      t(lang, 'columns.spoAssigned'),
      t(lang, 'metrics.qaTested'),
      t(lang, 'metrics.qaCompleted'),
      t(lang, 'dashboard.remainingCases'),
      t(lang, 'fields.casesBlocked'),
      t(lang, 'fields.casesRetest'),
      t(lang, 'fields.casesQuestioned'),
      t(lang, 'exec.source.exportSource'),
      t(lang, 'exec.source.exportUpdatedAt'),
    ],
    rows: history.map((row) => [
      { kind: 'date', value: row.date },
      row.pass,
      row.fail ?? '—',
      row.notApplicable ?? '—',
      row.spo ?? '—',
      row.qaTested,
      row.qaCompleted,
      row.remaining,
      row.blocked ?? '—',
      row.retest ?? '—',
      row.questioned ?? '—',
      // A day with an entry reads its source (older entries: Manual); a snapshot without an entry has no recorded source.
      entryOf(row.date) === undefined ? '—' : t(lang, executionSourceLabelKey(executionSourceOf(entryOf(row.date)))),
      entryOf(row.date)?.sourceUpdatedAt ?? '—',
    ]),
  };
}

/**
 * Case Execution History: one row per execution event, oldest first (newest within a case is the current result). Text cells go
 * through the same CSV/XLSX escaping as every other sheet. Never touches finalized Daily Reports.
 */
export function caseExecutionHistorySheet(
  lang: Language,
  events: readonly CaseExecutionEvent[],
  scopes: readonly TestScope[],
  cases: readonly TestCase[],
  members: readonly RcsMember[],
): XlsxSheet {
  const scopeName = new Map(scopes.map((s) => [s.id, s.name] as const));
  const caseOf = new Map(cases.map((c) => [c.id, c] as const));
  const yes = (v: boolean | undefined): string => (v === true ? '✔' : '');
  return {
    name: t(lang, 'tm.history.exportSheet'),
    headers: [
      t(lang, 'tm.history.exportProjectId'),
      t(lang, 'tm.col.scope'),
      t(lang, 'tm.col.case'),
      t(lang, 'tm.col.title'),
      t(lang, 'tm.history.exportDateTime'),
      t(lang, 'tm.col.status'),
      t(lang, 'tm.col.retest'),
      t(lang, 'tm.col.question'),
      t(lang, 'tm.history.exportActor'),
      t(lang, 'tm.history.exportSource'),
      t(lang, 'tm.history.exportRunId'),
      t(lang, 'tm.history.exportResultId'),
      t(lang, 'tm.history.exportTicket'),
      t(lang, 'tm.col.memo'),
      t(lang, 'tm.col.device'),
      t(lang, 'tm.col.os'),
    ],
    rows: sortEventsAscending(events).map((e) => [
      e.projectId,
      scopeName.get(e.scopeId) ?? '',
      caseOf.get(e.testCaseId)?.key ?? '',
      caseOf.get(e.testCaseId)?.title ?? '',
      e.executedAt,
      t(lang, `tm.status.${e.status}` as Parameters<typeof t>[1]),
      yes(e.retest),
      yes(e.question),
      eventActorLabel(e, members, () => '—'),
      t(lang, e.source === 'testrail' ? 'tm.history.sourceTestrail' : 'tm.history.sourceManual'),
      e.sourceRef?.runId ?? '',
      e.sourceRef?.resultId ?? '',
      e.ticketRef ?? '',
      e.memo ?? '',
      e.device ?? '',
      e.os ?? '',
    ]),
  };
}

/**
 * Detailed Daily Execution: for every project and every date that has case-history events, one project row (with the saved daily
 * aggregate beside it) and one row per scope. Derived from the immutable events only; the saved figures are read, never written.
 * Event columns count events, case columns count unique cases - they are never the same column.
 */
export function detailedDailyExecutionSheet(
  lang: Language,
  projects: readonly ProjectRecord[],
  scopes: readonly TestScope[],
  cases: readonly TestCase[],
  events: readonly CaseExecutionEvent[],
  results: readonly Pick<CaseResult, 'testCaseId' | 'status'>[] = [],
): XlsxSheet {
  const rows: XlsxCell[][] = [];
  const yesNo = (v: boolean): string => t(lang, v ? 'exec.rec.yes' : 'exec.rec.no');
  const row = (date: string, p: ProjectRecord, scopeName: string, sm: DailyDetailedSummary, saved: [string | number, string, string | number], rec: [string, string, string, string], workType = ''): XlsxCell[] => [
    { kind: 'date', value: date },
    p.projectId,
    projectDisplayName(p, lang),
    scopeName,
    sm.scopeTotalCases ?? '—',
    sm.uniqueCasesExecuted,
    sm.eventCount,
    sm.passed,
    sm.failed,
    sm.blocked,
    sm.inProgress,
    sm.manualEvents,
    sm.testrailEvents,
    saved[0],
    saved[1],
    saved[2],
    rec[0],
    rec[1],
    rec[2],
    rec[3],
    workType,
  ];
  for (const p of projects) {
    const mine = events.filter((e) => e.projectId === p.projectId);
    const dates = [...new Set(mine.map(eventBusinessDate))].sort();
    for (const date of dates) {
      const input = { date, projectId: p.projectId, scopes, cases, events: mine, fallbackTotal: p.inputs.totalCases };
      const project = dailyDetailedSummary(input);
      const entry = (p.inputs.dailyExecuted ?? []).find((e) => e.date === date) ?? null;
      const cmp = compareDailyExecution({ savedDaily: entry, caseDerived: project });
      const coverage = assessDetailedCoverage({ date, projectId: p.projectId, scopes, cases, events: mine, results });
      const rec = reconcileDailyExecution({ date, today: '9999-12-31', savedDaily: entry, summary: project, coverage, isSv: true });
      rows.push(row(date, p, '', project, [cmp.executed.saved ?? '—', entry === null ? '—' : t(lang, executionSourceLabelKey(executionSourceOf(entry))), cmp.executed.difference ?? '—'], [t(lang, `exec.rec.coverage.${coverage.state}` as Parameters<typeof t>[1]), t(lang, `exec.rec.state.${rec.state}` as Parameters<typeof t>[1]), yesNo(rec.canAdopt), yesNo(isCaseDerivedAggregateStale(entry, project))]));
      for (const sc of scopes.filter((s) => s.projectId === p.projectId)) {
        const sm = dailyDetailedSummary({ ...input, scopeId: sc.id });
        if (sm.eventCount > 0) rows.push(row(date, p, sc.name, sm, ['', '', ''], [t(lang, `exec.rec.coverage.${assessDetailedCoverage({ date, projectId: p.projectId, scopeId: sc.id, scopes, cases, events: mine, results }).state}` as Parameters<typeof t>[1]), '', '', ''], t(lang, `qa.workType.${sc.workType ?? 'unspecified'}` as Parameters<typeof t>[1])));
      }
    }
  }
  return {
    name: t(lang, 'exec.detail.exportSheet'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'tm.history.exportProjectId'),
      t(lang, 'columns.name'),
      t(lang, 'tm.col.scope'),
      t(lang, 'exec.detail.exportScopeTotal'),
      t(lang, 'exec.detail.exportUnique'),
      t(lang, 'exec.detail.exportEvents'),
      t(lang, 'tm.status.pass'),
      t(lang, 'tm.status.fail'),
      t(lang, 'tm.status.blocked'),
      t(lang, 'tm.status.inProgress'),
      t(lang, 'exec.detail.exportManual'),
      t(lang, 'exec.detail.exportTestrail'),
      t(lang, 'exec.detail.exportSaved'),
      t(lang, 'exec.detail.exportSavedSource'),
      t(lang, 'exec.detail.exportDifference'),
      t(lang, 'exec.rec.exportCoverage'),
      t(lang, 'exec.rec.exportState'),
      t(lang, 'exec.rec.exportEligible'),
      t(lang, 'exec.rec.exportStale'),
      t(lang, 'qa.workType.export'),
    ],
    rows,
  };
}

/**
 * SV Daily Operations: one row per project for the selected day. Units stay explicit (cases, tickets, testers). Saved figures are the
 * daily aggregate; readiness, tickets and the forecast are CURRENT. Derived from the same selector as the Command Center.
 */
/** The QA Improvement Analytics workbook: separate logical tables (never one denormalised sheet). */
export function improvementSheets(lang: Language, a: QaImprovementAnalytics): XlsxSheet[] {
  const wtLabel = (w: string): string => t(lang, `qa.workType.${w}` as Parameters<typeof t>[1]);
  const dash = (v: number | null): string | number => (v === null ? '—' : v);
  const rate = (v: number | null): string | number => (v === null ? '—' : Math.round(v * 1000) / 10);
  const round1 = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10);
  return [
    {
      name: t(lang, 'ia.export.sheetDaily'),
      headers: [t(lang, 'ia.col.date'), t(lang, 'ia.col.completed'), t(lang, 'ia.col.failed'), t(lang, 'ia.col.blocked'), t(lang, 'ia.col.events'), t(lang, 'ia.col.unique'), t(lang, 'ia.col.retest'), t(lang, 'ia.col.planned'), t(lang, 'ia.col.actual')],
      rows: a.days.map((d) => [{ kind: 'date', value: d.date }, dash(d.completed), dash(d.failed), dash(d.blocked), dash(d.events), dash(d.uniqueCases), dash(d.retestEvents), dash(d.plannedTesters), dash(d.actualTesters)]),
    },
    {
      name: t(lang, 'ia.export.sheetWorkTypes'),
      headers: [t(lang, 'ia.col.workType'), t(lang, 'ia.col.scopes'), t(lang, 'ia.col.completed'), t(lang, 'ia.col.failureRate'), t(lang, 'ia.col.events'), t(lang, 'ia.col.unique'), t(lang, 'ia.col.retest'), t(lang, 'ia.col.retestPer100'), t(lang, 'ia.col.activeDays'), t(lang, 'ia.col.perDay'), t(lang, 'ia.col.tickets')],
      rows: a.workTypes.map((w) => [wtLabel(w.workType), w.scopes, w.completedCases, rate(w.failureRate), w.events, w.uniqueCases, w.retestEvents, dash(round1(w.retestPer100Events)), w.activeDays, dash(round1(w.completedPerActiveDay)), dash(w.tickets)]),
    },
    {
      name: t(lang, 'ia.export.sheetReleases'),
      headers: [t(lang, 'ia.col.project'), t(lang, 'ia.col.plannedFinish'), t(lang, 'ia.col.actualCompletion'), t(lang, 'ia.col.variance'), t(lang, 'ia.col.outcome'), t(lang, 'ia.col.completed'), t(lang, 'ia.col.failureRate'), t(lang, 'ia.col.blockedAtEnd'), t(lang, 'ia.col.duration'), t(lang, 'ia.col.testers'), t(lang, 'ia.col.volume')],
      rows: a.releases.map((r) => [r.projectName, r.plannedFinish ?? '—', r.actualCompletion, dash(r.daysVariance), t(lang, `ia.outcome.${r.outcome}` as Parameters<typeof t>[1]), r.completedCases, rate(r.failureRate), dash(r.blockedAtEnd), `${r.plannedDurationDays ?? '—'} / ${r.actualDurationDays ?? '—'}`, `${r.plannedAvgTesters === null ? '—' : r.plannedAvgTesters.toFixed(1)} / ${r.actualAvgTesters === null ? '—' : r.actualAvgTesters.toFixed(1)}`, r.plannedVolume]),
    },
    {
      name: t(lang, 'ia.export.sheetStaffing'),
      headers: [t(lang, 'ia.col.project'), t(lang, 'ia.col.compared'), t(lang, 'ia.col.under'), t(lang, 'ia.col.avgVariance')],
      rows: (a.staffing?.byProject ?? []).map((p) => [p.projectName, p.comparedDays, p.understaffedDays, dash(p.avgVariance === null ? null : Math.round(p.avgVariance * 100) / 100)]),
    },
    {
      name: t(lang, 'ia.export.sheetComparison'),
      headers: [t(lang, 'ia.col.metric'), t(lang, 'ia.col.current'), t(lang, 'ia.col.previous'), t(lang, 'ia.col.change')],
      rows: a.comparison.map((c) => {
        const label: Record<typeof c.metric, Parameters<typeof t>[1]> = { completed: 'ia.m.completed', failureRate: 'ia.m.failureRate', retestEvents: 'ia.m.retest', staffingVariance: 'ia.m.staffingVariance', executionEvents: 'ia.m.events', uniqueCases: 'ia.m.unique' };
        const isRate = c.metric === 'failureRate';
        const show = (v: number | null): string | number => (v === null ? '—' : isRate ? Math.round(v * 1000) / 10 : Math.round(v * 100) / 100);
        return [t(lang, label[c.metric]), show(c.current), show(c.previous), c.percent !== null ? `${Math.round(c.percent * 1000) / 10}%` : c.absolute === null ? '—' : isRate ? `${Math.round(c.absolute * 1000) / 10} pp` : Math.round(c.absolute * 100) / 100];
      }),
    },
  ];
}

export function supervisorDailyOperationsSheet(lang: Language, ops: SupervisorDailyOperations): XlsxSheet {
  const attention = (id: string): string => ops.summary.attentionItems.filter((a) => a.projectId === id).map((a) => a.reasonCode).join(';');
  return {
    name: t(lang, 'ops.export.sheet'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'tm.history.exportProjectId'),
      t(lang, 'columns.name'),
      t(lang, 'qa.workType.export'),
      t(lang, 'readiness.column'),
      t(lang, 'fields.currentTesters'),
      t(lang, 'capacity.assigned'),
      t(lang, 'exec.actualTesters'),
      t(lang, 'exec.detail.exportSaved'),
      t(lang, 'tm.status.pass'),
      t(lang, 'tm.status.fail'),
      t(lang, 'tm.status.blocked'),
      t(lang, 'ops.export.projected'),
      t(lang, 'ops.export.plannedEnd'),
      t(lang, 'ops.export.criticalTickets'),
      t(lang, 'ops.export.codes'),
    ],
    rows: ops.projects.map((p) => [
      { kind: 'date', value: ops.selectedDate },
      p.projectId,
      p.projectName,
      p.workTypes.map((w) => t(lang, `qa.workType.${w}` as Parameters<typeof t>[1])).join('; '),
      readinessStateLabel(lang, p.readiness),
      p.staffing.planned,
      p.staffing.assigned,
      p.staffing.actual ?? '—',
      p.saved?.executed ?? '—',
      p.saved?.passed ?? '—',
      p.saved?.failed ?? '—',
      p.saved?.blocked ?? '—',
      p.schedule.projectedFinish ?? '—',
      p.schedule.plannedEnd ?? '—',
      p.tickets.criticalUnresolved,
      attention(p.projectId),
    ]),
  };
}

export function wbsSheet(lang: Language, inputs: QaInputs): XlsxSheet {  return {
    name: t(lang, 'dataset.wbs'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'columns.plannedTesters'),
      t(lang, 'columns.absentTesters'),
      t(lang, 'columns.availableTesters'),
      t(lang, 'columns.nonWorkingDay'),
      t(lang, 'columns.note'),
    ],
    rows: inputs.planningRows.map((r) => [
      { kind: 'date', value: r.date },
      r.plannedTesters,
      r.absentTesters,
      Math.max(0, r.plannedTesters - r.absentTesters),
      r.nonWorkingDay ? t(lang, 'common.yes') : t(lang, 'common.no'),
      r.note,
    ]),
  };
}

export function capacitySheet(lang: Language, inputs: QaInputs): XlsxSheet {
  const productiveHours = workdayProductiveHours(inputs.startTime, inputs.dailyOvertimeMinutes);
  const daily = calculateCumulativeCapacityByDay(
    inputs.planningRows,
    inputs.perHourPerTester,
    productiveHours,
    dayWindowsFromRows(inputs.planningRows, projectDayWindowDefaults(inputs)),
  );
  const casesRemaining = Math.max(0, inputs.totalCases - inputs.casesCompleted);
  return {
    name: t(lang, 'dataset.capacity'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'columns.plannedTesters'),
      t(lang, 'columns.absentTesters'),
      t(lang, 'columns.availableTesters'),
      t(lang, 'columns.dailyCapacity'),
      t(lang, 'columns.cumulativeCapacity'),
      t(lang, 'columns.remaining'),
    ],
    rows: daily.map((row) => [
      { kind: 'date', value: row.date },
      row.plannedTesters,
      row.absentTesters,
      row.availableTesters,
      Math.round(row.dailyCapacity * 100) / 100,
      Math.round(row.cumulativeCapacity * 100) / 100,
      Math.max(0, Math.round((casesRemaining - row.cumulativeCapacity) * 100) / 100),
    ]),
  };
}

export function overtimeSheet(lang: Language, inputs: QaInputs): XlsxSheet {
  const productiveHours = workdayProductiveHours(inputs.startTime, inputs.dailyOvertimeMinutes);
  const daily = calculateCumulativeCapacityByDay(
    inputs.planningRows,
    inputs.perHourPerTester,
    productiveHours,
    dayWindowsFromRows(inputs.planningRows, projectDayWindowDefaults(inputs)),
  );
  const casesRemaining = Math.max(0, inputs.totalCases - inputs.casesCompleted);
  const rows: XlsxCell[][] = [];
  let previousCumulative = 0;
  for (const row of daily) {
    const remainingAtStart = Math.max(0, casesRemaining - previousCumulative);
    const shortage = Math.max(0, remainingAtStart - row.dailyCapacity);
    const personHours = inputs.perHourPerTester > 0 ? shortage / inputs.perHourPerTester : null;
    const perTester = personHours !== null && row.availableTesters > 0 ? personHours / row.availableTesters : null;
    rows.push([
      { kind: 'date', value: row.date },
      row.availableTesters,
      Math.round(row.dailyCapacity * 100) / 100,
      Math.round(remainingAtStart * 100) / 100,
      Math.round(shortage * 100) / 100,
      personHours === null ? null : Math.round(personHours * 100) / 100,
      perTester === null ? null : Math.round(perTester * 100) / 100,
    ]);
    previousCumulative = row.cumulativeCapacity;
  }
  return {
    name: t(lang, 'dataset.overtime'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'columns.availableTesters'),
      t(lang, 'columns.dailyCapacity'),
      t(lang, 'columns.remaining'),
      t(lang, 'dashboard.capacityShortage'),
      t(lang, 'mgmt.totalOt'),
      t(lang, 'mgmt.requiredOt'),
    ],
    rows,
  };
}

export function summarySheet(lang: Language, state: AppState, projection: MultiDayProjectionResult): XlsxSheet {
  const mgmt = buildManagementReportRow(state, projection);
  return {
    name: t(lang, 'dataset.summary'),
    headers: [t(lang, 'columns.item'), t(lang, 'columns.value')],
    rows: [
      [t(lang, 'mgmt.project'), mgmt.project],
      [t(lang, 'fields.totalCases'), state.totalCases],
      [t(lang, 'fields.casesCompleted'), state.casesCompleted],
      [t(lang, 'fields.casesPassed'), state.casesPassed ?? 0],
      [t(lang, 'fields.casesFailed'), state.casesFailed ?? 0],
      [t(lang, 'fields.casesNotApplicable'), state.casesNotApplicable ?? 0],
      [t(lang, 'metrics.spoAssigned'), state.spoAssigned ?? 0],
      [t(lang, 'fields.casesBlocked'), state.casesBlocked ?? 0],
      [t(lang, 'fields.casesRetest'), state.casesRetest ?? 0],
      [t(lang, 'fields.casesQuestioned'), state.casesQuestioned ?? 0],
      [t(lang, 'metrics.qaTested'), Math.max(0, state.casesCompleted - (state.spoAssigned ?? 0))],
      [t(lang, 'mgmt.remainingTestCases'), mgmt.remainingTestCases],
      [t(lang, 'mgmt.currentTesters'), mgmt.currentTesters],
      [t(lang, 'mgmt.requiredTesters'), mgmt.requiredTesters ?? '—'],
      [t(lang, 'mgmt.capacityGap'), mgmt.capacityGap ?? '—'],
      [t(lang, 'mgmt.predictedFinish'), mgmt.predictedFinishEpoch === null ? '—' : { kind: 'date', value: formatEpoch(mgmt.predictedFinishEpoch) }],
      [t(lang, 'mgmt.totalOt'), mgmt.totalOtPersonHours ?? '—'],
      [t(lang, 'mgmt.riskStatus'), riskStatusLabel(lang, mgmt.riskStatus)],
    ],
  };
}

export function managementSheet(lang: Language, row: ManagementReportRow): XlsxSheet {
  return {
    name: t(lang, 'reports.management'),
    headers: [
      t(lang, 'mgmt.project'),
      t(lang, 'mgmt.dueDate'),
      t(lang, 'mgmt.remainingTestCases'),
      t(lang, 'mgmt.currentTesters'),
      t(lang, 'mgmt.requiredTesters'),
      t(lang, 'mgmt.capacityGap'),
      t(lang, 'mgmt.predictedFinish'),
      t(lang, 'mgmt.requiredOt'),
      t(lang, 'mgmt.totalOt'),
      t(lang, 'mgmt.riskStatus'),
    ],
    rows: [
      [
        row.project,
        row.dueDate === null ? t(lang, 'report.dueDateNone') : { kind: 'date', value: row.dueDate },
        row.remainingTestCases,
        row.currentTesters,
        row.requiredTesters ?? '—',
        row.capacityGap ?? '—',
        row.predictedFinishEpoch === null ? '—' : { kind: 'date', value: formatEpoch(row.predictedFinishEpoch) },
        row.requiredOtPerTesterPerDay === null ? '—' : Math.round(row.requiredOtPerTesterPerDay * 100) / 100,
        row.totalOtPersonHours === null ? '—' : Math.round(row.totalOtPersonHours * 100) / 100,
        riskStatusLabel(lang, row.riskStatus),
      ],
    ],
  };
}

function formatEpoch(epochDays: number): string {
  const d = new Date(epochDays * 86_400_000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// ---- V6.6: Bug tickets & tester performance sheets ---------------------------

function projectNameResolver(lang: Language, projects: readonly ProjectRecord[]): (projectId: string) => string {
  const names = new Map(projects.map((p) => [p.projectId, projectDisplayName(p, lang)]));
  return (projectId: string): string => names.get(projectId) ?? projectId;
}

function bugSeverityLabel(lang: Language, severity: BugTicket['severity']): string {
  if (severity === undefined) return '';
  switch (severity) {
    case 'Critical':
      return t(lang, 'severity.critical');
    case 'Major':
      return t(lang, 'severity.major');
    case 'Minor':
      return t(lang, 'severity.minor');
    default:
      return t(lang, 'severity.trivial');
  }
}

function bugStatusLabel(lang: Language, status: BugTicket['status']): string {
  if (status === undefined) return '';
  switch (status) {
    case 'Open':
      return t(lang, 'bugStatus.open');
    case 'In Progress':
      return t(lang, 'bugStatus.inProgress');
    case 'Resolved':
      return t(lang, 'bugStatus.resolved');
    case 'Closed':
      return t(lang, 'bugStatus.closed');
    case 'Rejected':
      return t(lang, 'bugStatus.rejected');
    default:
      return t(lang, 'bugStatus.duplicate');
  }
}

/** V6.6 §24: Bug Tickets sheet — one row per recorded JIRA ticket. */
export function bugTicketsSheet(
  lang: Language,
  tickets: readonly BugTicket[],
  projects: readonly ProjectRecord[],
  members: readonly RcsMember[] = [],
): XlsxSheet {
  const nameOf = projectNameResolver(lang, projects);
  const memberById = new Map(members.map((member) => [member.id, member]));
  return {
    name: t(lang, 'dataset.bugTickets'),
    headers: [
      t(lang, 'tickets.project'),
      t(lang, 'tickets.ticketKey'),
      t(lang, 'tickets.titleField'),
      t(lang, 'tickets.url'),
      t(lang, 'tickets.createdDate'),
      t(lang, 'tickets.reporter'),
      t(lang, 'tickets.reporterMemberIdColumn'),
      t(lang, 'tickets.reporterNameColumn'),
      t(lang, 'tickets.severity'),
      t(lang, 'tickets.statusField'),
      t(lang, 'tickets.memo'),
      t(lang, 'identity.stateColumn'),
    ],
    rows: tickets.map((ticket) => [
      nameOf(ticket.projectId),
      ticket.ticketKey ?? '',
      ticket.title,
      ticket.url,
      { kind: 'date', value: ticket.createdAt },
      ticket.reportedBy,
      ticket.reporterMemberId ?? '',
      ticket.reporterMemberId !== undefined ? memberById.get(ticket.reporterMemberId)?.name ?? '' : '',
      ticket.severity === undefined ? '' : bugSeverityLabel(lang, ticket.severity),
      ticket.status === undefined ? '' : bugStatusLabel(lang, ticket.status),
      ticket.memo ?? '',
      identityStateLabel(lang, ticketIdentityState(ticket, members)),
    ]),
  };
}

/**
 * JIRA ticket-analysis sheet — one row per analyzed ticket (newest first),
 * with the reporter resolution reflected via the Member column: the member's
 * name when the reporter matched a Team Member, '(unmatched)' otherwise.
 */
export function ticketAnalysisSheet(a: TicketAnalysis): XlsxSheet {
  return {
    name: 'JIRA Ticket Analysis',
    headers: [
      'Issue Key',
      'Summary',
      'Status',
      'Status Category',
      'Type',
      'Reporter',
      'Member ID',
      'Member',
      'Updated',
    ],
    rows: a.tickets.map((ticket) => [
      ticket.issueKey,
      ticket.summary,
      ticket.statusName,
      ticket.statusCategory,
      ticket.typeName,
      ticket.reporterName,
      ticket.memberId ?? '',
      ticket.memberName ?? '(unmatched)',
      ticket.updated ?? '',
    ]),
  };
}

/** V6.6 §24 / V6.8 §25: Tester Performance sheet — objective per-tester evidence. */
export function testerPerformanceSheet(
  lang: Language,
  rows: readonly TesterPerformanceRow[],
  projects: readonly ProjectRecord[],
  periodLabel: string,
): XlsxSheet {
  const nameOf = projectNameResolver(lang, projects);
  return {
    name: t(lang, 'dataset.testerPerformance'),
    headers: [
      t(lang, 'performance.period'),
      t(lang, 'performance.tester'),
      t(lang, 'members.memberId'),
      t(lang, 'columns.team'),
      t(lang, 'performance.projectsCount'),
      t(lang, 'performance.activeDays'),
      t(lang, 'performance.casesTestedField'),
      t(lang, 'columns.pass'),
      t(lang, 'fields.casesFailed'),
      t(lang, 'columns.notApplicable'),
      t(lang, 'columns.blocked'),
      t(lang, 'fields.casesRetest'),
      t(lang, 'fields.casesQuestioned'),
      t(lang, 'columns.spoAssigned'),
      t(lang, 'performance.bugsFound'),
      t(lang, 'performance.avgPerDay'),
      t(lang, 'performance.executionSource'),
    ],
    rows: rows.map((row) => [
      periodLabel,
      row.testerName,
      row.memberId ?? '',
      row.team,
      row.projectIds.map(nameOf).join(' / '),
      row.activeDays,
      row.casesTested,
      row.casesPassed,
      row.casesFailed,
      row.casesNotApplicable,
      row.casesBlocked,
      row.casesRetest,
      row.casesQuestioned,
      row.casesSpoAssigned,
      row.bugsFound,
      Math.round(row.averageCasesPerDay * 100) / 100,
      // V6.9-B §20/§34: provenance — every execution source of the row,
      // joined (never ranked; manual overrides are visible).
      row.sources.join(' / '),
    ]),
  };
}

/** V6.6 §24 / V6.8 §25: Tester Daily Detail sheet — raw daily execution evidence. */
export function testerDailyDetailSheet(
  lang: Language,
  records: readonly TesterDailyPerformance[],
  tickets: readonly BugTicket[],
  projects: readonly ProjectRecord[],
): XlsxSheet {
  const nameOf = projectNameResolver(lang, projects);
  const bugsByProjectTesterDate = new Map<string, number>();
  for (const ticket of tickets) {
    const key = `${ticket.projectId}\u0000${ticket.reportedBy.trim()}\u0000${ticket.createdAt}`;
    bugsByProjectTesterDate.set(key, (bugsByProjectTesterDate.get(key) ?? 0) + 1);
  }
  const sorted = [...records].sort(
    (a, b) => a.date.localeCompare(b.date) || a.testerName.localeCompare(b.testerName) || a.projectId.localeCompare(b.projectId),
  );
  return {
    name: t(lang, 'dataset.testerDailyDetail'),
    headers: [
      t(lang, 'columns.date'),
      t(lang, 'performance.tester'),
      t(lang, 'members.memberId'),
      t(lang, 'performance.projectScope'),
      t(lang, 'performance.casesTestedField'),
      t(lang, 'columns.pass'),
      t(lang, 'fields.casesFailed'),
      t(lang, 'columns.notApplicable'),
      t(lang, 'columns.blocked'),
      t(lang, 'fields.casesRetest'),
      t(lang, 'fields.casesQuestioned'),
      t(lang, 'columns.spoAssigned'),
      t(lang, 'performance.bugsFound'),
    ],
    rows: sorted.map((record) => {
      const key = `${record.projectId}\u0000${record.testerName.trim()}\u0000${record.date}`;
      return [
        { kind: 'date', value: record.date },
        record.testerName,
        record.memberId ?? '',
        nameOf(record.projectId),
        record.casesTested,
        record.casesPassed ?? 0,
        record.casesFailed ?? 0,
        record.casesNotApplicable ?? 0,
        record.casesBlocked ?? 0,
        record.casesRetest ?? 0,
        record.casesQuestioned ?? 0,
        record.casesSpoAssigned ?? 0,
        bugsByProjectTesterDate.get(key) ?? 0,
      ];
    }),
  };
}

/** V6.6 helper: aggregate all-time tester performance for exports. */
export function allTimeTesterPerformanceRows(
  records: readonly TesterDailyPerformance[],
  tickets: readonly BugTicket[],
): TesterPerformanceRow[] {
  return aggregateTesterPerformance(records, tickets);
}

// ---- V6.8: RCS member master & assignment sheets -------------------------------

/** Localized label of an identity state (V6.9-B §34). */
function identityStateLabel(lang: Language, state: IdentityState): string {
  switch (state) {
    case 'linked':
      return t(lang, 'identity.stateLinked');
    case 'resolved':
      return t(lang, 'identity.stateResolved');
    case 'ambiguous':
      return t(lang, 'identity.stateAmbiguous');
    default:
      return t(lang, 'identity.stateUnmatched');
  }
}

/** V6.9-B §30/§34: Identity Resolution Audit sheet — the append-only decision log. */
export function identityAuditSheet(
  lang: Language,
  entries: readonly IdentityAuditEntry[],
  members: readonly RcsMember[],
): XlsxSheet {
  const memberById = new Map(members.map((member) => [member.id, member]));
  const sorted = [...entries].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return {
    name: t(lang, 'dataset.identityAudit'),
    headers: [
      t(lang, 'identity.timestampColumn'),
      t(lang, 'identity.recordTypeColumn'),
      t(lang, 'identity.recordIdColumn'),
      t(lang, 'identity.recordDateColumn'),
      t(lang, 'identity.recordedNameColumn'),
      t(lang, 'identity.memberIdColumn'),
      t(lang, 'identity.memberNameColumn'),
      t(lang, 'identity.methodColumn'),
      t(lang, 'identity.previousStateColumn'),
      t(lang, 'identity.newStateColumn'),
    ],
    rows: sorted.map((entry) => [
      entry.timestamp,
      entry.recordType === 'attendance' ? t(lang, 'identityResolution.attendance') : t(lang, 'identityResolution.ticket'),
      entry.recordId,
      entry.recordDate ?? '',
      entry.recordedName,
      entry.resolvedMemberId ?? '',
      entry.resolvedMemberId !== undefined ? memberById.get(entry.resolvedMemberId)?.name ?? '' : '',
      entry.method === 'bulk' ? t(lang, 'identity.methodBulk') : t(lang, 'identity.methodManual'),
      identityStateLabel(lang, entry.previousState === 'ambiguous' ? 'ambiguous' : 'unmatched'),
      entry.resolvedMemberId !== undefined
        ? t(lang, 'identity.stateLinked')
        : t(lang, 'identity.stateKeptUnresolved'),
    ]),
  };
}

/** V6.8 §25 / V6.9-A §30: RCS Members sheet — the stable roster with identity data and name history. */
export function rcsMembersSheet(lang: Language, members: readonly RcsMember[]): XlsxSheet {
  const sorted = [...members].sort((a, b) => a.id.localeCompare(b.id));
  return {
    name: t(lang, 'dataset.rcsMembers'),
    headers: [
      t(lang, 'members.memberId'),
      t(lang, 'members.name'),
      t(lang, 'columns.team'),
      t(lang, 'members.role'),
      t(lang, 'members.startDate'),
      t(lang, 'members.endDate'),
      t(lang, 'members.status'),
      t(lang, 'members.nameHistory'),
    ],
    rows: sorted.map((member) => [
      member.id,
      member.name,
      member.team,
      member.role,
      { kind: 'date', value: member.startDate },
      member.endDate === undefined ? '' : { kind: 'date', value: member.endDate },
      member.active ? t(lang, 'members.active') : t(lang, 'members.inactive'),
      (member.nameHistory ?? []).map((entry) => nameHistoryEntryLabel(entry)).join(' / '),
    ]),
  };
}

/** V6.8 §25: Tester Assignments sheet — identity-based roster per project. */
export function testerAssignmentsSheet(
  lang: Language,
  assignments: readonly TesterProjectAssignment[],
  members: readonly RcsMember[],
  projects: readonly ProjectRecord[],
): XlsxSheet {
  const nameOf = projectNameResolver(lang, projects);
  const memberById = new Map(members.map((member) => [member.id, member]));
  const sorted = [...assignments].sort(
    (a, b) =>
      a.projectId.localeCompare(b.projectId) ||
      a.startDate.localeCompare(b.startDate) ||
      (a.memberId ?? a.testerName ?? '').localeCompare(b.memberId ?? b.testerName ?? ''),
  );
  return {
    name: t(lang, 'dataset.testerAssignments'),
    headers: [
      t(lang, 'tickets.project'),
      t(lang, 'members.memberId'),
      t(lang, 'members.name'),
      t(lang, 'columns.team'),
      t(lang, 'members.role'),
      t(lang, 'performance.assignmentStartDate'),
      t(lang, 'performance.assignmentEndDate'),
      t(lang, 'members.status'),
    ],
    rows: sorted.map((assignment) => {
      const member = assignment.memberId !== undefined ? memberById.get(assignment.memberId) : undefined;
      return [
        nameOf(assignment.projectId),
        assignment.memberId ?? '',
        member?.name ?? assignment.testerName ?? '',
        member?.team ?? assignment.team ?? '',
        member?.role ?? '',
        { kind: 'date', value: assignment.startDate },
        assignment.endDate === undefined ? '' : { kind: 'date', value: assignment.endDate },
        assignment.active ? t(lang, 'performance.assignmentActive') : t(lang, 'performance.assignmentInactive'),
      ];
    }),
  };
}

// ---- V6.7: Tester Review sheet ---------------------------------------------------

/** Human-readable review period label ("H2 2026", "2026-09", "a ~ b"). */
export function reviewPeriodLabel(review: Pick<TesterReview, 'periodType' | 'periodStart' | 'periodEnd'>): string {
  switch (review.periodType) {
    case 'month':
      return review.periodStart.slice(0, 7);
    case 'h1':
      return `H1 ${review.periodStart.slice(0, 4)}`;
    case 'h2':
      return `H2 ${review.periodStart.slice(0, 4)}`;
    case 'year':
      return review.periodStart.slice(0, 4);
    default:
      return `${review.periodStart} ~ ${review.periodEnd}`;
  }
}

/**
 * V6.7 §27 / V6.8 §25: Tester Review sheet — one row per saved review, with
 * the objective metrics recalculated from the evidence chain for the
 * review's period (never stored values). Supervisor notes travel verbatim.
 */
export function testerReviewsSheet(
  lang: Language,
  reviews: readonly TesterReview[],
  records: readonly TesterDailyPerformance[],
  tickets: readonly BugTicket[],
  projects: readonly ProjectRecord[],
  members: readonly RcsMember[] = [],
): XlsxSheet {
  const nameOf = projectNameResolver(lang, projects);
  return {
    name: t(lang, 'dataset.testerReviews'),
    headers: [
      t(lang, 'review.period'),
      t(lang, 'performance.tester'),
      t(lang, 'members.memberId'),
      t(lang, 'review.status'),
      t(lang, 'performance.projectsCount'),
      t(lang, 'performance.activeDays'),
      t(lang, 'performance.casesTestedField'),
      t(lang, 'performance.avgPerDay'),
      t(lang, 'columns.pass'),
      t(lang, 'fields.casesFailed'),
      t(lang, 'columns.notApplicable'),
      t(lang, 'columns.blocked'),
      t(lang, 'fields.casesRetest'),
      t(lang, 'fields.casesQuestioned'),
      t(lang, 'columns.spoAssigned'),
      t(lang, 'performance.bugsFound'),
      t(lang, 'performance.bugDiscoveryRate'),
      t(lang, 'review.summary'),
      t(lang, 'review.strengths'),
      t(lang, 'review.improvement'),
      t(lang, 'review.supervisorNotes'),
      t(lang, 'columns.date') + ' (created)',
      t(lang, 'columns.date') + ' (updated)',
    ],
    rows: [...reviews]
      .sort(
        (a, b) =>
          a.periodStart.localeCompare(b.periodStart) || a.testerName.localeCompare(b.testerName),
      )
      .map((review) => {
        const options = { range: { start: review.periodStart, end: review.periodEnd }, members };
        const key = review.memberId ?? review.testerName.trim();
        const row = aggregateTesterPerformance(records, tickets, options).find(
          (candidate) => (candidate.memberId ?? candidate.testerName) === key,
        );
        const breakdown = getTesterProjectBreakdown(records, tickets, review.memberId ?? review.testerName, options);
        return [
          reviewPeriodLabel(review),
          review.testerName,
          review.memberId ?? '',
          review.status === 'completed' ? t(lang, 'review.completed') : t(lang, 'review.draft'),
          breakdown.map((entry) => nameOf(entry.projectId)).join(' / '),
          row?.activeDays ?? 0,
          row?.casesTested ?? 0,
          row === undefined || row.activeDays === 0 ? 0 : Math.round(row.averageCasesPerDay * 100) / 100,
          row?.casesPassed ?? 0,
          row?.casesFailed ?? 0,
          row?.casesNotApplicable ?? 0,
          row?.casesBlocked ?? 0,
          row?.casesRetest ?? 0,
          row?.casesQuestioned ?? 0,
          row?.casesSpoAssigned ?? 0,
          row?.bugsFound ?? 0,
          row?.bugDiscoveryRate === null || row?.bugDiscoveryRate === undefined
            ? '—'
            : Math.round(row.bugDiscoveryRate * 100) / 100,
          review.summaryNote ?? '',
          review.strengthsNote ?? '',
          review.improvementNote ?? '',
          review.supervisorNote ?? '',
          { kind: 'date', value: businessDateOfIso(review.createdAt) },
          { kind: 'date', value: businessDateOfIso(review.updatedAt) },
        ];
      }),
  };
}
