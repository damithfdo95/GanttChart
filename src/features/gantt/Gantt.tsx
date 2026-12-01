import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ProjectRecord } from '../../types';
import { useAppStateCtx, useReportsStateCtx, activateProject } from '../../app/state-contexts';
import { t, resolveBilingualName, otherLanguage, LANGUAGES } from '../../i18n';
import { formatDate, formatDateDisplay, parseDate, todayEpochDays } from '../../lib/dates/dates';
import { calculateMultiDayProjection } from '../../lib/calculations/planning';
import { WORK_DAY_END, WORK_LUNCH } from '../../lib/calculations/workday';
import { projectPlanningStatus, projectProgress, buildDayTimeline } from '../../domain/projects';
import { formatCases, formatClock, formatInteger, formatNumber, parseTimeToMinutes } from '../../lib/formatting/format';
import { hasAuthoritativeScopeTotals } from '../../domain/testManagement/totals';
import { PlanningPanel } from '../../components/PlanningPanel';
import { useAccess } from '../../app/access';
import { SectionCard } from '../../components/SectionCard';
import { MetricCard } from '../../components/MetricCard';
import { MultiDayTimeline } from '../../components/MultiDayTimeline';
import { GanttChartView } from '../../components/GanttChartView';
import { ReadinessBadge } from '../readiness/ReadinessCard';
import { useReadiness } from '../readiness/useReadiness';
import type { ReleaseReadiness } from '../../domain/readiness';
import { MeetingView, type MeetingSession } from '../meeting/MeetingView';
import { ProjectReferenceEditor } from './ProjectReferenceEditor';
import { LIFECYCLE_KEY, PLANNING_KEY } from '../../lib/statusKeys';

type GanttStatusFilter = 'active' | 'all' | 'todo' | 'ongoing' | 'extended' | 'onHold' | 'done';

/** Optional Planning View sections that can be shown/hidden. */
type GanttSection = 'timeline' | 'chart' | 'projects';

interface GanttProps {
  focusProjectId: string | null;
  onFocusHandled: () => void;
}

/**
 * Gantt: the SV chooses between the Planning View (below: edit one project's schedule) and the Meeting View (Stage 8D: the whole team's
 * Morning / Evening presentation). A Tester has only the read-only Planning View.
 */
export function Gantt({ focusProjectId, onFocusHandled, meeting = null, onMeetingHandled }: GanttProps & { meeting?: MeetingSession | null; onMeetingHandled?: () => void }) {
  const app = useAppStateCtx();
  const lang = app.state.language;
  const isTester = useAccess().isTester;
  const [mode, setMode] = useState<'planning' | 'meeting'>(meeting === null ? 'planning' : 'meeting');
  const [session, setSession] = useState<MeetingSession>(meeting ?? 'morning');
  // The Dashboard's "Open Morning / Evening Meeting" lands here already in the Meeting View.
  useEffect(() => {
    if (meeting === null || isTester) return;
    setMode('meeting');
    setSession(meeting);
    onMeetingHandled?.();
  }, [meeting, isTester, onMeetingHandled]);
  // EN / 日本語 quick switch inside the tab. Same language as the app's header
  // control — just always reachable here, including during a meeting
  // presentation (which hides the app shell).
  const langToggle = (
    <div className="lang-toggle" role="group" aria-label={t(lang, 'app.languageLabel')}>
      {LANGUAGES.map((option) => (
        <button
          key={option.code}
          type="button"
          className={lang === option.code ? 'active' : undefined}
          aria-pressed={lang === option.code}
          onClick={() => app.updateField('language', option.code)}
        >
          {option.short}
        </button>
      ))}
    </div>
  );
  if (isTester) return <GanttPlanning focusProjectId={focusProjectId} onFocusHandled={onFocusHandled} langToggle={langToggle} />;
  // The switch lives in the page header of whichever view is showing (not in the app shell), so it sits
  // on the same left edge as the page title and the content below.
  const viewSwitch = (
    <div className="view-toggle gantt-mode" role="tablist" aria-label={t(lang, 'gantt.viewSwitch')}>
      {(['planning', 'meeting'] as const).map((id) => (
        <button key={id} type="button" role="tab" aria-selected={mode === id} className={mode === id ? 'active' : undefined} onClick={() => setMode(id)}>
          {mode === id ? <span aria-hidden="true">✓ </span> : null}
          {t(lang, id === 'planning' ? 'mt.planningView' : 'mt.meetingView')}
        </button>
      ))}
    </div>
  );
  return mode === 'meeting' ? (
    <MeetingView key={session} initialSession={session} viewSwitch={viewSwitch} langToggle={langToggle} />
  ) : (
    <GanttPlanning focusProjectId={focusProjectId} onFocusHandled={onFocusHandled} viewSwitch={viewSwitch} langToggle={langToggle} />
  );
}

/**
 * Planning View — detailed scheduling and resource planning for one selected project.
 * Project selection and status filtering live here; Done projects stay out of
 * the way but are never deleted.
 */
function GanttPlanning({ focusProjectId, onFocusHandled, viewSwitch, langToggle }: GanttProps & { viewSwitch?: ReactNode; langToggle?: ReactNode }) {
  const app = useAppStateCtx();
  const reportsApi = useReportsStateCtx();
  const lang = app.state.language;
  const sub = otherLanguage(lang);
  // A Tester sees the plan; changing it is an SV's (the server enforces the same).
  const readOnly = useAccess().isTester;
  const readiness = useReadiness(reportsApi.state.projects);

  const [statusFilter, setStatusFilter] = useState<GanttStatusFilter>('active');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  /** Which optional Planning View sections are hidden (Timeline / chart / projects list). Default: all visible. */
  const [hiddenSections, setHiddenSections] = useState<Set<GanttSection>>(new Set());

  const projects = reportsApi.state.projects;

  // "Open in Gantt" from the Overall screen focuses the requested project.
  useEffect(() => {
    if (focusProjectId !== null) {
      const project = projects.find((p) => p.id === focusProjectId);
      if (project !== undefined) activateProject(reportsApi, app, focusProjectId);
      else if (projects.length > 0) activateProject(reportsApi, app, projects[0].id);
      // Selecting a project always reveals its day table.
      setCollapsed((prev) => {
        if (!prev.has(focusProjectId)) return prev;
        const next = new Set(prev);
        next.delete(focusProjectId);
        return next;
      });
      onFocusHandled();
    }
  }, [focusProjectId, projects, reportsApi, app, onFocusHandled]);

  const activeProject =
    projects.find((p) => p.id === reportsApi.state.activeProjectId) ?? projects[0] ?? null;

  const visibleProjects = useMemo(
    () =>
      projects.filter((project) => {
        if (
          statusFilter === 'todo' ||
          statusFilter === 'ongoing' ||
          statusFilter === 'extended' ||
          statusFilter === 'onHold' ||
          statusFilter === 'done'
        ) {
          return project.status === statusFilter;
        }
        if (statusFilter === 'active') return project.status !== 'done';
        return true;
      }),
    [projects, statusFilter],
  );

  // Daily progress across the visible projects, one colored segment per
  // project per day.
  const today = formatDate(todayEpochDays());
  const dayTimeline = useMemo(
    () => buildDayTimeline(visibleProjects, lang, today),
    [visibleProjects, lang, today],
  );

  const handleSelectProject = (id: string): void => {
    activateProject(reportsApi, app, id);
    // Selecting a project always reveals its day table.
    setCollapsed((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const toggleCollapsed = (id: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSection = (section: GanttSection): void => {
    setHiddenSections((prev) => {
      const next = new Set(prev);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  };

  const sectionToggle = (section: GanttSection): ReactNode => (
    <button
      type="button"
      className="btn btn-ghost panel-toggle"
      aria-expanded={!hiddenSections.has(section)}
      onClick={() => toggleSection(section)}
    >
      <span className="panel-toggle-chevron" aria-hidden="true">{hiddenSections.has(section) ? '▶' : '▼'}</span>
      {t(lang, hiddenSections.has(section) ? 'common.expand' : 'common.collapse')}
    </button>
  );

  const activeProgress = activeProject !== null ? projectProgress(activeProject) : null;
  const activePlanning = activeProject !== null ? projectPlanningStatus(activeProject) : 'noTarget';
  // The active project can be excluded by the status filter; it must stay
  // selectable so the summary card and selector never disagree about which
  // project is being edited.
  const activeHiddenByFilter = activeProject !== null && !visibleProjects.some((p) => p.id === activeProject.id);

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-title-group">
          <h1>{t(lang, 'nav.gantt')}</h1>
          {viewSwitch}
        </div>
        <div className="app-header-actions">
          <label className="dr-toolbar-field">
            {t(lang, 'overall.projects')}
            <select
              className="input"
              value={activeProject?.id ?? ''}
              onChange={(e) => handleSelectProject(e.target.value)}
            >
              {activeHiddenByFilter && activeProject !== null ? (
                <option value={activeProject.id}>
                  {resolveBilingualName(lang, { nameEn: activeProject.nameEn, nameJa: activeProject.nameJa }) || activeProject.id}
                </option>
              ) : null}
              {visibleProjects.map((project) => (
                <option key={project.id} value={project.id}>
                  {resolveBilingualName(lang, { nameEn: project.nameEn, nameJa: project.nameJa }) || project.id}
                </option>
              ))}
            </select>
          </label>
          <label className="dr-toolbar-field">
            {t(lang, 'columns.status')}
            <select
              className="input"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as GanttStatusFilter)}
            >
              <option value="active">{t(lang, 'overall.active')}</option>
              <option value="all">{t(lang, 'overall.all')}</option>
              <option value="todo">{t(lang, 'overall.todo')}</option>
              <option value="ongoing">{t(lang, 'overall.ongoing')}</option>
              <option value="extended">{t(lang, 'overall.extended')}</option>
              <option value="onHold">{t(lang, 'overall.onHold')}</option>
              <option value="done">{t(lang, 'overall.done')}</option>
            </select>
          </label>
          {langToggle === undefined ? null : <div className="gantt-lang-slot">{langToggle}</div>}
        </div>
      </header>

      {activeProject !== null ? (
        <>
          <SectionCard title={t(lang, 'gantt.projectSummary')} span={12}>
            <div className="metrics-grid">
              <MetricCard label={t(lang, 'columns.name')} value={resolveBilingualName(lang, { nameEn: activeProject.nameEn, nameJa: activeProject.nameJa }) || '—'} />
              <MetricCard
                label={t(lang, 'overall.lifecycleStatus')}
                value={t(lang, LIFECYCLE_KEY[activeProject.status])}
              />
              <MetricCard label={t(lang, 'overall.planningStatus')} value={t(lang, PLANNING_KEY[activePlanning])} />
              <MetricCard label={t(lang, 'columns.date')} value={activeProject.inputs.startDate} />
              <MetricCard label={t(lang, 'dashboard.deadline')} value={activeProject.inputs.targetCompletionDate ?? '—'} />
              <MetricCard
                label={t(lang, 'overall.progress')}
                value={activeProgress === null || activeProgress.ratio === null ? '—' : `${formatNumber(activeProgress.ratio * 100, 2, lang)}%`}
              />
              <MetricCard
                label={t(lang, 'columns.remaining')}
                value={activeProgress === null ? '—' : `${formatInteger(activeProgress.remaining, lang)} ${t(lang, 'units.cases')}`}
              />
              <MetricCard
                label={t(lang, 'fields.currentTesters')}
                value={`${formatInteger(activeProject.inputs.currentTesters, lang)} ${t(lang, 'units.testers')}`}
              />
            </div>
          </SectionCard>

          {readOnly ? <p className="dr-summary" role="note">{t(lang, 'gantt.testerReadOnly')}</p> : null}
          <fieldset className="plain-fieldset" disabled={readOnly}>
          <PlanningPanel
            inputs={app.state}
            lang={lang}
            totalFromScopes={hasAuthoritativeScopeTotals(activeProject, reportsApi.state.scopes ?? [], reportsApi.state.testCases ?? [])}
            onChangeStartDate={app.changeStartDate}
            onSetTargetCompletionDate={(value) => app.updateField('targetCompletionDate', value)}
            onSetTargetCompletionTime={(value) => app.updateField('targetCompletionTime', value)}
            onSetPlanStartTime={(minutes) => app.updateField('startTime', minutes)}
            onSetProjectName={(field, value) => app.updateField(field, value)}
            onSetTotalCases={(value) => app.updateField('totalCases', value)}
            onSetCurrentTesters={(value) => app.updateField('currentTesters', value)}
            onSetPerHourPerTester={(value) => app.updateField('perHourPerTester', value)}
            onUpdateRow={app.updatePlanningRow}
            onAddRow={app.addPlanningRow}
            onRemoveRow={app.removePlanningRow}
            onMoveRow={app.movePlanningRow}
            onInsertRowAfter={app.insertPlanningRowAfter}
          />
          </fieldset>
          {!readOnly ? <ProjectReferenceEditor lang={lang} project={activeProject} /> : null}
        </>
      ) : null}

      {!hiddenSections.has('timeline') && dayTimeline.days.length > 1 ? (
        <SectionCard title={t(lang, 'timeline.title')} span={12} actions={sectionToggle('timeline')}>
          <MultiDayTimeline data={dayTimeline} lang={lang} defaultProjectId={activeProject?.projectId ?? ''} />
        </SectionCard>
      ) : null}

      {!hiddenSections.has('chart') && visibleProjects.length > 0 ? (
        <SectionCard title={t(lang, 'gantt.chart.title')} subtitle={t(sub, 'gantt.chart.title')} span={12} actions={sectionToggle('chart')}>
          <p className="gantt-chart-hint">{t(lang, 'gantt.chart.hint')}</p>
          <GanttChartView
            projects={visibleProjects}
            activeProjectId={activeProject?.id ?? null}
            lang={lang}
            onSelect={handleSelectProject}
          />
        </SectionCard>
      ) : null}

      {!hiddenSections.has('projects') ? (
      <SectionCard title={t(lang, 'gantt.projects')} span={12} actions={sectionToggle('projects')}>
        <div className="gantt-project-list">
          {activeHiddenByFilter && activeProject !== null ? (
            <p className="empty-note">{t(lang, 'gantt.activeHiddenByFilter')}</p>
          ) : null}
          {visibleProjects.length === 0 ? (
            <p className="empty-note">{t(lang, 'gantt.noProjectsMatch')}</p>
          ) : null}
          {visibleProjects.map((project) => {
            // Only the selected (active) project shows its day table; every
            // other project stays collapsed. The active one can still be
            // collapsed manually via its toggle.
            const isCollapsed = project.id !== activeProject?.id || collapsed.has(project.id);
            const planning = projectPlanningStatus(project);
            const progress = projectProgress(project);
            const projectName = resolveBilingualName(lang, { nameEn: project.nameEn, nameJa: project.nameJa }) || project.id;
            return (
              <div
                key={project.id}
                className={`gantt-project ${isCollapsed ? 'collapsed' : 'expanded'}${activeProject?.id === project.id ? ' active' : ''}`}
              >
                <div className="gantt-project-head">
                  <div className="gantt-project-title-row">
                    <button
                      type="button"
                      className="btn-icon gantt-collapse"
                      title={isCollapsed ? t(lang, 'gantt.expandProject') : t(lang, 'gantt.collapseProject')}
                      aria-label={`${isCollapsed ? t(lang, 'gantt.expandProject') : t(lang, 'gantt.collapseProject')}: ${projectName}`}
                      aria-expanded={!isCollapsed}
                      aria-controls={`gantt-days-${project.id}`}
                      onClick={() => {
                        // Expanding a non-selected project selects it (which
                        // reveals its table); the selected one just toggles.
                        if (project.id === activeProject?.id) toggleCollapsed(project.id);
                        else handleSelectProject(project.id);
                      }}
                    >
                      {isCollapsed ? '▶' : '▼'}
                    </button>
                    <span className="overall-project-name" title={projectName}>
                      {projectName}
                    </span>
                    {activeProject?.id === project.id ? (
                      <span className="gantt-active-tag">{t(lang, 'gantt.activeProject')}</span>
                    ) : null}
                    <span className="gantt-project-statuses">
                      {t(lang, LIFECYCLE_KEY[project.status])} · {t(lang, PLANNING_KEY[planning])}
                    </span>
                    {activeProject?.id !== project.id ? (
                      <button type="button" className="btn btn-ghost" onClick={() => handleSelectProject(project.id)}>
                        {t(lang, 'overall.openGantt')}
                      </button>
                    ) : null}
                  </div>
                  <div className="gantt-project-meta-grid">
                    <span className="gantt-meta-cell">
                      <span className="gantt-meta-label">{t(lang, 'dashboard.deadline')}</span>
                      <span className="gantt-meta-value">{project.inputs.targetCompletionDate ?? '—'}</span>
                    </span>
                    <span className="gantt-meta-cell">
                      <span className="gantt-meta-label">{t(lang, 'overall.progress')}</span>
                      <span className="gantt-meta-value">
                        {progress.ratio === null ? '—' : `${formatNumber(progress.ratio * 100, 2, lang)}%`}
                      </span>
                    </span>
                    <span className="gantt-meta-cell">
                      <span className="gantt-meta-label">{t(lang, 'columns.remaining')}</span>
                      <span className="gantt-meta-value">{formatInteger(progress.remaining, lang)}</span>
                    </span>
                    <span className="gantt-meta-cell">
                      <span className="gantt-meta-label">{t(lang, 'fields.currentTesters')}</span>
                      <span className="gantt-meta-value">{formatInteger(project.inputs.currentTesters, lang)}</span>
                    </span>
                    {readOnly || readiness.get(project.id) === undefined ? null : (
                      <span className="gantt-meta-cell">
                        <span className="gantt-meta-label">{t(lang, 'readiness.column')}</span>
                        <span className="gantt-meta-value">
                          <ReadinessBadge lang={lang} readiness={readiness.get(project.id) as ReleaseReadiness} />
                        </span>
                      </span>
                    )}
                  </div>
                </div>
                {isCollapsed ? null : (
                  <div id={`gantt-days-${project.id}`}>
                    <ProjectDayTable project={project} lang={lang} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </SectionCard>
      ) : null}
    </div>
  );
}

/** Read-only per-day planning rows for one project (expanded view). */
function ProjectDayTable({ project, lang }: { project: ProjectRecord; lang: 'en' | 'ja' }) {
  const projection = useMemo(
    () =>
      calculateMultiDayProjection({
        casesRemaining: Math.max(0, project.inputs.totalCases - project.inputs.casesCompleted),
        planningRows: project.inputs.planningRows,
        perHourPerTester: project.inputs.perHourPerTester,
        workStartTime: project.inputs.startTime,
        workEndTime: WORK_DAY_END,
        lunch: WORK_LUNCH,
        targetCompletionDate: project.inputs.targetCompletionDate,
        // The record stores the time-of-day as an "HH:MM" input value; the
        // engine wants minutes (same conversion as projectProjection).
        targetCompletionTime:
          project.inputs.targetCompletionTime === null ? null : parseTimeToMinutes(project.inputs.targetCompletionTime),
        dailyOvertimeMinutes: project.inputs.dailyOvertimeMinutes,
      }),
    [project.inputs],
  );
  const today = formatDate(todayEpochDays());
  return (
    <div className="table-wrap">
      <table className="dr-table gantt-day-table">
        <thead>
          <tr>
            <th>{t(lang, 'columns.date')}</th>
            <th className="num">{t(lang, 'columns.availableTesters')}</th>
            <th className="num">{t(lang, 'columns.dailyCapacity')}</th>
            <th className="num">{t(lang, 'columns.cumulativeCapacity')}</th>
            <th className="num">{t(lang, 'columns.remaining')}</th>
            <th>{t(lang, 'plan.projectedCompletion')}</th>
          </tr>
        </thead>
        <tbody>
          {projection.rows.map((row) => {
            const epoch = parseDate(row.date);
            return (
              <tr key={row.date} className={row.date === today ? 'completes' : row.nonWorkingDay ? 'off' : undefined}>
                <td>
                  {epoch === null ? row.date : formatDateDisplay(epoch, lang)}
                  {row.date === today ? <span className="tag tag-today">{t(lang, 'gap.todayTag')}</span> : null}
                </td>
                <td className="num">{formatInteger(row.availableTesters, lang)}</td>
                <td className="num">{formatCases(row.dailyCapacity, lang)}</td>
                <td className="num">{formatCases(row.cumulativeCapacity, lang)}</td>
                <td className="num">{formatCases(Math.max(0, row.remainingCases), lang)}</td>
                <td>
                  {projection.projectedCompletion?.date === row.date
                    ? `${projection.projectedCompletion.date} ${formatClock(projection.projectedCompletion.time)}`
                    : '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
