import { useAskConfirm } from '../../components/ConfirmDialog';
import { selectableMembers } from '../../domain/teamMembers';
import { businessDate } from '../../../shared/businessTime';
import { useMemo, useState } from 'react';
import type { PerformanceRecordSource, ProjectRecord, RcsMember, TesterDailyPerformance } from '../../types';
import { useAppStateCtx, useReportsStateCtx } from '../../app/state-contexts';
import { t, type TranslationKey } from '../../i18n';
import { formatDate, todayEpochDays } from '../../lib/dates/dates';
import { formatInteger } from '../../lib/formatting/format';
import { resolveBilingualName } from '../../i18n';
import { projectDisplayName } from '../../domain/projects';
import {
  getPeriodRange,
  type PeriodHalf,
  type PeriodSelector,
} from '../../lib/calculations/testerPerformance';
import {
  removeTesterDailyPerformance,
  upsertTesterDailyPerformance,
} from '../../domain/performance';
import { dailyAttributionMismatches } from '../../lib/calculations/testerAttribution';
import { nextMemberId, normalizeMemberNameHistory } from '../../domain/members';
import { sourceLabel } from './TesterPerformanceTable';
import { TesterDayRecordForm, type ParsedDailyExecution } from './TesterDayRecordForm';
import { SyncSection } from './SyncSection';
import { useAccess } from '../../app/access';
import { TesterProfileNotice } from '../tenancy/TesterProfileNotice';
import { TablePager } from '../../components/TablePager';
import { usePagedRows } from '../../lib/pagination/usePagedRows';
import { PerformanceOverviewTab } from './PerformanceOverviewTab';
import { PerTesterTab } from './PerTesterTab';
import { UnlinkedTestersPanel } from './UnlinkedTestersPanel';
import { AssignedCasesTab } from './AssignedCasesTab';

type PeriodKind = PeriodSelector['kind'];
type PerfTab = 'overview' | 'perTester' | 'assignedCases' | 'unlinked' | 'data';

const MONTH_LABELS: string[] = [
  '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12',
];

const PERF_TABS: readonly PerfTab[] = ['overview', 'perTester', 'assignedCases', 'unlinked', 'data'];

function availableYears(projects: readonly ProjectRecord[], fallback: number): number[] {
  const years = new Set<number>([fallback]);
  for (const project of projects) {
    for (const record of project.inputs.testerDailyPerformance ?? []) {
      const year = Number(record.date.slice(0, 4));
      if (Number.isFinite(year)) years.add(year);
    }
    for (const ticket of project.inputs.bugTickets ?? []) {
      const year = Number(ticket.createdAt.slice(0, 4));
      if (Number.isFinite(year)) years.add(year);
    }
  }
  return [...years].sort((a, b) => b - a);
}

/**
 * Performance screen (V6.6, V6.10): objective tester analytics over the
 * existing evidence chain, organised into focused tabs:
 *  - Overview: team summary + aggregated per-tester table
 *  - Per-Tester: one tester's performance by day / week / month
 *  - Assigned Cases: daily snapshots of each tester's TestRail-assigned
 *    case states (Pass/Fail/N-A/Retest/Untested)
 *  - Unlinked Testers: confirm & merge recorded names that match no member
 *  - Data Management: daily execution entry + sync (SV)
 * Reads every project's tester daily records and bug tickets — including
 * Done projects (§22) — and never computes a bonus/salary/rating score.
 */
export function PerformanceTab() {
  const app = useAppStateCtx();
  const reportsApi = useReportsStateCtx();
  const lang = app.state.language;
  const ask = useAskConfirm(lang);

  const today = formatDate(todayEpochDays());
  const defaultYear = Number(today.slice(0, 4));
  const defaultMonth = Number(today.slice(5, 7));

  const [tab, setTab] = useState<PerfTab>('overview');
  const [periodKind, setPeriodKind] = useState<PeriodKind>('month');
  const [year, setYear] = useState<number>(defaultYear);
  const [month, setMonth] = useState<number>(defaultMonth);
  const [half, setHalf] = useState<PeriodHalf>(defaultMonth <= 6 ? 1 : 2);
  const [customStart, setCustomStart] = useState<string>(today);
  const [customEnd, setCustomEnd] = useState<string>(today);
  const [projectScope, setProjectScope] = useState<string>('');
  const [selectedTester, setSelectedTester] = useState<string | null>(null);

  const projects = reportsApi.state.projects;
  const members = useMemo(() => reportsApi.state.rcsMembers ?? [], [reportsApi.state.rcsMembers]);
  const access = useAccess();
  const tester = access.isTester;
  const ownMember = members.find((m) => m.id === access.ownMemberId) ?? null;
  /** A Tester changes only their own rows (the server enforces the same). */
  const isOwnRow = (record: TesterDailyPerformance): boolean => !tester || (access.ownMemberId !== null && record.memberId === access.ownMemberId);
  const activeMembers = useMemo(() => selectableMembers(members, { today: businessDate() }), [members]);

  // Full evidence across ALL projects (Done included — §22).
  const allRecords = useMemo(
    () => projects.flatMap((p) => p.inputs.testerDailyPerformance ?? []),
    [projects],
  );
  const allTickets = useMemo(() => projects.flatMap((p) => p.inputs.bugTickets ?? []), [projects]);

  const memberNames = useMemo(() => {
    const names = new Set<string>();
    for (const record of reportsApi.state.attendance) {
      const name = record.memberName.trim();
      if (name !== '') names.add(name);
    }
    for (const record of allRecords) {
      const name = record.testerName.trim();
      if (name !== '') names.add(name);
    }
    return [...names].sort();
  }, [reportsApi.state.attendance, allRecords]);

  const selector: PeriodSelector = useMemo(() => {
    switch (periodKind) {
      case 'month':
        return { kind: 'month', year, month };
      case 'year':
        return { kind: 'year', year };
      case 'halfYear':
        return { kind: 'halfYear', year, half };
      default:
        return { kind: 'custom', start: customStart, end: customEnd };
    }
  }, [periodKind, year, month, half, customStart, customEnd]);

  const range = useMemo(() => getPeriodRange(selector), [selector]);
  const scopeProjectIds = useMemo(() => (projectScope === '' ? null : [projectScope]), [projectScope]);

  const options = useMemo(
    () => ({ range, projectIds: scopeProjectIds, members, registeredOnly: true }),
    [range, scopeProjectIds, members],
  );

  const periodLabel =
    range === null
      ? '—'
      : periodKind === 'month'
        ? `${year}-${MONTH_LABELS[month - 1]}`
        : periodKind === 'halfYear'
          ? `${t(lang, half === 1 ? 'performance.periodH1' : 'performance.periodH2')} ${year}`
          : periodKind === 'year'
            ? String(year)
            : `${range.start} ~ ${range.end}`;

  // ---- active-project daily execution entry (V6.6 §12) ----
  const activeProject = projects.find((p) => p.id === reportsApi.state.activeProjectId);
  const activeProjectId = activeProject?.projectId ?? '';
  const activeRecords: TesterDailyPerformance[] = useMemo(() => app.state.testerDailyPerformance ?? [], [app.state.testerDailyPerformance]);
  const activeProjectName =
    activeProject !== undefined
      ? projectDisplayName(activeProject, lang)
      : resolveBilingualName(lang, { nameEn: app.state.projectNameEn, nameJa: app.state.projectNameJa });

  const [editingRecord, setEditingRecord] = useState<TesterDailyPerformance | undefined>(undefined);

  // Input-consolidation check: dates where Σ tester casesTested disagrees
  // with the project's daily execution entry (the canonical input).
  const attributionMismatches = useMemo(
    () => (activeProjectId === '' ? [] : dailyAttributionMismatches(app.state.dailyExecuted ?? [], activeRecords)),
    [activeProjectId, app.state.dailyExecuted, activeRecords],
  );

  const handleDailySubmit = (values: ParsedDailyExecution): void => {
    if (activeProjectId === '') return;
    // Manual entries are marked 'manual'; correcting an automatic/assisted
    // record marks it as a manual override that sync never overwrites (§12).
    const source =
      editingRecord !== undefined &&
      (editingRecord.source === 'automatic' || editingRecord.source === 'assisted')
        ? 'manualOverride'
        : 'manual';
    app.updateField(
      'testerDailyPerformance',
      upsertTesterDailyPerformance(activeRecords, activeProjectId, { ...values, source }),
    );
    setEditingRecord(undefined);
  };

  /**
   * Sync write helper (V6.7): the ACTIVE project's records route through the
   * app-state editing surface (so the write-back stays authoritative), all
   * other projects through the reports registry directly.
   */
  const handleProjectRecordsChange = (
    projectRecordId: string,
    records: readonly TesterDailyPerformance[],
  ): void => {
    const next = [...records];
    if (projectRecordId === reportsApi.state.activeProjectId) {
      app.updateField('testerDailyPerformance', next);
      return;
    }
    const project = projects.find((p) => p.id === projectRecordId);
    if (project === undefined) return;
    reportsApi.updateProject(projectRecordId, {
      inputs: { ...project.inputs, testerDailyPerformance: next },
    });
  };

  const handleEditRecord = (record: TesterDailyPerformance): void => {
    setEditingRecord(record);
  };

  /**
   * Apply one confirmed assisted allocation (V6.8 §17/§18, V6.9-B §10–§19):
   * each entry — including its granular Pass/Fail/NA/Blocked/Retest/
   * Questioned/SPO values — is upserted for the active project; untouched
   * suggestions land as assisted records, supervisor-edited values as
   * manual overrides that synchronization never overwrites.
   */
  const handleApplyAllocation = (
    projectId: string,
    date: string,
    entries: readonly {
      memberId?: string;
      testerName: string;
      casesTested: number;
      casesPassed?: number;
      casesFailed?: number;
      casesNotApplicable?: number;
      casesBlocked?: number;
      casesRetest?: number;
      casesQuestioned?: number;
      casesSpoAssigned?: number;
      source: PerformanceRecordSource;
    }[],
  ): void => {
    if (projectId !== activeProjectId || activeProjectId === '') return;
    let records = activeRecords;
    for (const entry of entries) {
      records = upsertTesterDailyPerformance(records, activeProjectId, {
        date,
        testerName: entry.testerName,
        ...(entry.memberId !== undefined ? { memberId: entry.memberId } : {}),
        casesTested: entry.casesTested,
        ...(entry.casesPassed !== undefined ? { casesPassed: entry.casesPassed } : {}),
        ...(entry.casesFailed !== undefined ? { casesFailed: entry.casesFailed } : {}),
        ...(entry.casesNotApplicable !== undefined ? { casesNotApplicable: entry.casesNotApplicable } : {}),
        ...(entry.casesBlocked !== undefined ? { casesBlocked: entry.casesBlocked } : {}),
        ...(entry.casesRetest !== undefined ? { casesRetest: entry.casesRetest } : {}),
        ...(entry.casesQuestioned !== undefined ? { casesQuestioned: entry.casesQuestioned } : {}),
        ...(entry.casesSpoAssigned !== undefined ? { casesSpoAssigned: entry.casesSpoAssigned } : {}),
        source: entry.source,
      });
    }
    app.updateField('testerDailyPerformance', records);
  };

  const handleRemoveRecord = async (record: TesterDailyPerformance): Promise<void> => {
    // Removing a record is irreversible (sync cannot restore manual history).
    if (!(await ask(t(lang, 'performance.confirmRemoveRecord'), { severity: 'danger' }))) return;
    app.updateField('testerDailyPerformance', removeTesterDailyPerformance(activeRecords, record.id));
    if (editingRecord?.id === record.id) setEditingRecord(undefined);
  };

  const sortedActiveRecords = useMemo(
    () =>
      [...activeRecords].sort(
        (a, b) => b.date.localeCompare(a.date) || a.testerName.localeCompare(b.testerName),
      ),
    [activeRecords],
  );
  // One record per tester per executed day (newest-first) — paginated;
  // switching projects resets to the new project's first page.
  const pager = usePagedRows(sortedActiveRecords, 10, { resetKey: activeProjectId });

  const years = useMemo(() => availableYears(projects, defaultYear), [projects, defaultYear]);

  // ---- Unlinked-tester merge handlers (V6.10) ----
  const handleMergeToMember = (memberId: string, recordedName: string): void => {
    const member = members.find((m) => m.id === memberId);
    if (member === undefined) return;
    const history = normalizeMemberNameHistory([...(member.nameHistory ?? []), { name: recordedName }]);
    reportsApi.upsertMember({ ...member, nameHistory: history });
  };

  const handleCreateMember = (recordedName: string): void => {
    const member: RcsMember = {
      id: nextMemberId(members),
      name: recordedName.trim(),
      team: 'RCS',
      role: 'Tester',
      startDate: today,
      active: true,
    };
    reportsApi.upsertMember(member);
  };

  const tabLabel = (id: PerfTab): TranslationKey => {
    switch (id) {
      case 'overview':
        return 'performance.tabOverview';
      case 'perTester':
        return 'performance.tabPerTester';
      case 'assignedCases':
        return 'performance.tabAssignedCases';
      case 'unlinked':
        return 'performance.tabUnlinked';
      default:
        return 'performance.tabData';
    }
  };

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-title-group">
          <h1>{t(lang, 'performance.title')}</h1>
          <span className="app-subtitle">{t(lang, 'performance.period')}: {periodLabel}</span>
        </div>
        <div className="view-toggle" role="tablist" aria-label={t(lang, 'performance.title')}>
          {PERF_TABS.map((id) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'active' : undefined} onClick={() => setTab(id)}>
              {t(lang, tabLabel(id))}
            </button>
          ))}
        </div>
      </header>

      <section className="dr-section">
        <div className="dr-filter-bar">
          <label>
            {t(lang, 'performance.period')}
            <select className="input" value={periodKind} onChange={(e) => setPeriodKind(e.target.value as PeriodKind)}>
              <option value="month">{t(lang, 'performance.periodMonth')}</option>
              <option value="year">{t(lang, 'performance.periodYear')}</option>
              <option value="halfYear">{t(lang, 'performance.periodH1')} / {t(lang, 'performance.periodH2')}</option>
              <option value="custom">{t(lang, 'performance.periodCustom')}</option>
            </select>
          </label>
          {periodKind === 'month' ? (
            <>
              <label>
                {t(lang, 'performance.year')}
                <select className="input" value={year} onChange={(e) => setYear(Number(e.target.value))}>
                  {years.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t(lang, 'performance.monthLabel')}
                <select className="input" value={month} onChange={(e) => setMonth(Number(e.target.value))}>
                  {MONTH_LABELS.map((label, index) => (
                    <option key={label} value={index + 1}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </>
          ) : null}
          {periodKind === 'year' ? (
            <label>
              {t(lang, 'performance.year')}
              <select className="input" value={year} onChange={(e) => setYear(Number(e.target.value))}>
                {years.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {periodKind === 'halfYear' ? (
            <>
              <label>
                {t(lang, 'performance.year')}
                <select className="input" value={year} onChange={(e) => setYear(Number(e.target.value))}>
                  {years.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t(lang, 'performance.period')}
                <select className="input" value={half} onChange={(e) => setHalf(Number(e.target.value) === 1 ? 1 : 2)}>
                  <option value={1}>{t(lang, 'performance.periodH1')}</option>
                  <option value={2}>{t(lang, 'performance.periodH2')}</option>
                </select>
              </label>
            </>
          ) : null}
          {periodKind === 'custom' ? (
            <>
              <label>
                {t(lang, 'performance.startDate')}
                <input className="input" type="date" value={customStart} onChange={(e) => setCustomStart(e.target.value)} />
              </label>
              <label>
                {t(lang, 'performance.endDate')}
                <input className="input" type="date" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)} />
              </label>
            </>
          ) : null}
          <label>
            {t(lang, 'performance.projectScope')}
            <select className="input" value={projectScope} onChange={(e) => setProjectScope(e.target.value)}>
              <option value="">{t(lang, 'performance.allProjects')}</option>
              {projects.map((p) => (
                <option key={p.projectId} value={p.projectId}>
                  {projectDisplayName(p, lang)}
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>

      {tab === 'overview' ? (
        <PerformanceOverviewTab
          lang={lang}
          projects={projects}
          members={members}
          allRecords={allRecords}
          allTickets={allTickets}
          options={options}
          range={range}
          selectedTester={selectedTester}
          onToggleTester={(key) => setSelectedTester((prev) => (prev === key ? null : key))}
        />
      ) : null}

      {tab === 'perTester' ? (
        <PerTesterTab
          lang={lang}
          projects={projects}
          allRecords={allRecords}
          allTickets={allTickets}
          options={options}
          periodLabel={periodLabel}
        />
      ) : null}

      {tab === 'assignedCases' ? (
        <AssignedCasesTab
          lang={lang}
          projects={projects}
          members={members}
          projectScope={projectScope}
          activeProjectId={reportsApi.state.activeProjectId}
        />
      ) : null}

      {tab === 'unlinked' ? (
        <UnlinkedTestersPanel
          lang={lang}
          members={members}
          allRecords={allRecords}
          allTickets={allTickets}
          scope={{ range, projectIds: scopeProjectIds }}
          onMergeToMember={handleMergeToMember}
          onCreateMember={handleCreateMember}
        />
      ) : null}

      {tab === 'data' ? (
        <>
          <section className="dr-section">
            <h2>{t(lang, 'performance.dailyExecutionTitle')}</h2>
        <p className="exec-help">{t(lang, 'performance.attributionHint')}</p>
        {activeProjectId !== '' ? (
          <div className="dp-history-compare" role="status">
            {attributionMismatches.length === 0 ? (
              <span className="gap-pill">{t(lang, 'performance.consistencyOk')}</span>
            ) : (
              <>
                <span className="gap-pill bad">{t(lang, 'performance.consistencyMismatch')}</span>
                {attributionMismatches.slice(0, 5).map((mismatch) => (
                  <span
                    key={mismatch.date}
                    className="gap-pill bad"
                    title={`${t(lang, 'performance.casesTested')}: ${mismatch.testersTotal} / ${t(lang, 'gap.dayExecuted')}: ${mismatch.entryCompleted}`}
                  >
                    {mismatch.date}: {t(lang, 'performance.casesTested')} {mismatch.testersTotal} / {t(lang, 'gap.dayExecuted')}{' '}
                    {mismatch.entryCompleted}
                  </span>
                ))}
                {attributionMismatches.length > 5 ? (
                  <span className="gap-pill bad">+{attributionMismatches.length - 5}</span>
                ) : null}
              </>
            )}
          </div>
        ) : null}
        <p className="dr-summary">
          {activeProjectName === '' ? '' : `${activeProjectName} — `}
          {t(lang, 'performance.casesTested')}: {formatInteger(activeRecords.reduce((sum, r) => sum + r.casesTested, 0), lang)}
        </p>
        <TesterDayRecordForm
          key={editingRecord?.id ?? 'new'}
          lang={lang}
          members={activeMembers}
          memberNames={memberNames}
          {...(tester ? { lockedMember: ownMember } : {})}
          existing={editingRecord}
          disabled={activeProjectId === ''}
          onSubmit={handleDailySubmit}
          onCancelEdit={() => setEditingRecord(undefined)}
        />
        {tester && ownMember === null ? <TesterProfileNotice lang={lang} /> : null}
        <h3>{t(lang, 'performance.dailyRecords')}</h3>
        {sortedActiveRecords.length === 0 ? (
          <p className="dr-empty">{t(lang, 'performance.noDailyRecords')}</p>
        ) : (
          <div className="table-wrap">
            <table className="dr-table table-wide">
              <thead>
                <tr>
                  <th scope="col">{t(lang, 'columns.date')}</th>
                  <th scope="col">{t(lang, 'performance.tester')}</th>
                  <th scope="col" className="num">{t(lang, 'performance.cases')}</th>
                  <th scope="col" className="num">{t(lang, 'columns.pass')}</th>
                  <th scope="col" className="num">{t(lang, 'fields.casesFailed')}</th>
                  <th scope="col" className="num">{t(lang, 'columns.notApplicable')}</th>
                  <th scope="col" className="num">{t(lang, 'columns.blocked')}</th>
                  <th scope="col" className="num">{t(lang, 'fields.casesRetest')}</th>
                  <th scope="col" className="num">{t(lang, 'fields.casesQuestioned')}</th>
                  <th scope="col" className="num">{t(lang, 'columns.spoAssigned')}</th>
                  <th scope="col">{t(lang, 'performance.executionSource')}</th>
                  <th scope="col">{t(lang, 'columns.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {pager.pagedRows.map((record) => (
                  <tr key={record.id}>
                    <td>{record.date}</td>
                    <td>{record.testerName}</td>
                    <td className="num">{formatInteger(record.casesTested, lang)}</td>
                    <td className="num">{record.casesPassed ?? '—'}</td>
                    <td className="num">{record.casesFailed ?? '—'}</td>
                    <td className="num">{record.casesNotApplicable ?? '—'}</td>
                    <td className="num">{record.casesBlocked ?? '—'}</td>
                    <td className="num">{record.casesRetest ?? '—'}</td>
                    <td className="num">{record.casesQuestioned ?? '—'}</td>
                    <td className="num">{record.casesSpoAssigned ?? '—'}</td>
                    <td>{sourceLabel(lang, record.source)}</td>
                    <td className="dr-row-actions">
                      {isOwnRow(record) ? (
                        <>
                          <button type="button" className="btn" onClick={() => handleEditRecord(record)}>
                            {t(lang, 'buttons.edit')}
                          </button>
                          <button type="button" className="btn btn-danger" onClick={() => handleRemoveRecord(record)}>
                            {t(lang, 'buttons.remove')}
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <TablePager lang={lang} pager={pager} />
      </section>

      {tester ? null : (
        <SyncSection
          lang={lang}
          activeProjectId={activeProjectId}
          activeProjectName={activeProjectName}
          projects={projects}
          assignments={reportsApi.state.testerAssignments ?? []}
          attendance={reportsApi.state.attendance}
          members={members}
          onProjectRecordsChange={handleProjectRecordsChange}
          onApplyAllocation={handleApplyAllocation}
          onUpsertAssignment={reportsApi.upsertTesterAssignment}
          onRemoveAssignment={reportsApi.removeTesterAssignment}
        />
      )}
        </>
      ) : null}
    </div>
  );
}
