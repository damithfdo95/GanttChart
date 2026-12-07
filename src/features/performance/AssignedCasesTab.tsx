import { useMemo, useState } from 'react';
import type { Language, ProjectRecord, RcsMember, TesterTestRailCaseSnapshot } from '../../types';
import { t } from '../../i18n';
import { businessDate } from '../../../shared/businessTime';
import { formatInteger } from '../../lib/formatting/format';
import { projectDisplayName } from '../../domain/projects';
import { useAccess } from '../../app/access';
import { useTesterCaseSnapshotCapture } from './useTesterCaseSnapshotCapture';interface AssignedCasesTabProps {
  lang: Language;
  projects: readonly ProjectRecord[];
  members: readonly RcsMember[];
  /** The project-scope filter ('' = all projects). */
  projectScope: string;
  /** The registry id of the active project (the capture default). */
  activeProjectId: string | null;
}

interface SnapshotRow {
  snapshot: TesterTestRailCaseSnapshot;
  project: ProjectRecord;
}

/**
 * Performance → Assigned Cases (TestRail): each tester's ASSIGNED TestRail
 * cases with their current Pass / Fail / N-A / Retest / Untested counts,
 * one snapshot per day. Only the tester's own assigned cases are counted
 * (grouped by TestRail's assigned-to); unassigned tests form one separate
 * row so nothing is silently dropped.
 *
 * A snapshot is the linked plan/run's state AT CAPTURE TIME. TestRail has
 * no "state of yesterday" API — the history exists only because one
 * snapshot is saved each day (auto-captured when the Dashboard or this tab
 * is opened, or with the capture button; a re-capture corrects the same
 * day). Dates before the first capture can be RECONSTRUCTED with the
 * backfill (approximate: executed counts, Untested unknown), and are
 * marked as backfilled wherever they display.
 */
export function AssignedCasesTab({ lang, projects, members, projectScope, activeProjectId }: AssignedCasesTabProps) {
  const access = useAccess();
  const capture = useTesterCaseSnapshotCapture(access.canManage);
  const today = businessDate();
  const [selectedDate, setSelectedDate] = useState('');
  const [backfillFrom, setBackfillFrom] = useState('');
  const [backfillTo, setBackfillTo] = useState(today);

  const scoped = useMemo<SnapshotRow[]>(
    () =>
      projects
        .filter((p) => projectScope === '' || p.projectId === projectScope)
        .flatMap((project) => (project.inputs.testerDailyCaseSnapshots ?? []).map((snapshot) => ({ snapshot, project }))),
    [projects, projectScope],
  );

  // Every saved snapshot date, newest first.
  const dates = useMemo(() => [...new Set(scoped.map((r) => r.snapshot.date))].sort().reverse(), [scoped]);
  const effectiveDate = dates.includes(selectedDate) ? selectedDate : (dates.includes(today) ? today : (dates[0] ?? today));

  const rows = useMemo(
    () =>
      scoped
        .filter((r) => r.snapshot.date === effectiveDate)
        .sort((a, b) => a.snapshot.testerName.localeCompare(b.snapshot.testerName)),
    [scoped, effectiveDate],
  );

  // The registered member name wins over the TestRail display name when the
  // tester is linked (the same read rule the other Performance tabs apply).
  const nameOf = (snapshot: TesterTestRailCaseSnapshot): string => {
    if (snapshot.testrailUserId === null) return t(lang, 'performance.assignedCases.unassigned');
    const member = members.find((m) => m.id === snapshot.memberId);
    return member?.name ?? (snapshot.testerName !== '' ? snapshot.testerName : `Tester #${snapshot.testrailUserId}`);
  };

  const totals = useMemo(
    () =>
      rows.reduce(
        (acc, { snapshot }) => ({
          total: acc.total + snapshot.casesTotal,
          passed: acc.passed + snapshot.casesPassed,
          failed: acc.failed + snapshot.casesFailed,
          notApplicable: acc.notApplicable + snapshot.casesNotApplicable,
          retest: acc.retest + snapshot.casesRetest,
          untested: acc.untested + snapshot.casesUntested,
          blocked: acc.blocked + snapshot.casesBlocked,
          custom: acc.custom + snapshot.casesCustom,
        }),
        { total: 0, passed: 0, failed: 0, notApplicable: 0, retest: 0, untested: 0, blocked: 0, custom: 0 },
      ),
    [rows],
  );

  const unlinked = useMemo(
    () => [...new Set(rows.filter((r) => r.snapshot.memberId === undefined && r.snapshot.testrailUserId !== null).map((r) => nameOf(r.snapshot)))],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, members, lang],
  );

  // The capture target: the scoped project when one is selected, otherwise
  // the active project. Needs a TestRail plan/run link.
  const captureProject = projects.find((p) => (projectScope !== '' ? p.projectId === projectScope : p.id === activeProjectId));
  const canCapture = access.canManage && captureProject !== undefined;
  // A fully backfilled date: reconstructed from result history (executed
  // counts; Untested unknowable — shown "—", with a note above the table).
  const dayBackfilled = rows.length > 0 && rows.every((r) => r.snapshot.backfilled === true);

  return (
    <section className="dr-section">
      <h2>{t(lang, 'performance.assignedCases.title')}</h2>
      <p className="dr-summary">{t(lang, 'performance.assignedCases.help')}</p>

      <div className="dr-filter-bar">
        <label>
          {t(lang, 'performance.assignedCases.date')}
          <select className="input" value={effectiveDate} onChange={(e) => setSelectedDate(e.target.value)}>
            {dates.length === 0 ? <option value={today}>{today}</option> : null}
            {dates.map((date) => (
              <option key={date} value={date}>
                {date}
                {date === today ? ` (${t(lang, 'performance.assignedCases.today')})` : ''}
              </option>
            ))}
          </select>
        </label>
        {access.canManage ? (
          <button
            type="button"
            className="btn"
            disabled={!canCapture || capture.busy}
            title={captureProject === undefined ? t(lang, 'performance.assignedCases.noProject') : undefined}
            onClick={() => {
              if (captureProject !== undefined) void capture.capture(captureProject);
            }}
          >
            {capture.busy ? t(lang, 'performance.assignedCases.capturing') : t(lang, 'performance.assignedCases.capture')}
          </button>
        ) : null}
      </div>

      {access.canManage ? (
        <details className="link-help">
          <summary>{t(lang, 'performance.assignedCases.backfill')}</summary>
          <p className="dr-summary">{t(lang, 'performance.assignedCases.backfillHelp')}</p>
          <div className="dr-filter-bar">
            <label>
              {t(lang, 'performance.startDate')}
              <input className="input" type="date" value={backfillFrom} onChange={(e) => setBackfillFrom(e.target.value)} />
            </label>
            <label>
              {t(lang, 'performance.endDate')}
              <input className="input" type="date" value={backfillTo} onChange={(e) => setBackfillTo(e.target.value)} />
            </label>
            <button
              type="button"
              className="btn"
              disabled={!canCapture || capture.backfillBusy || backfillFrom === '' || backfillTo === ''}
              onClick={() => {
                if (captureProject !== undefined) void capture.backfill(captureProject, backfillFrom, backfillTo);
              }}
            >
              {capture.backfillBusy ? t(lang, 'performance.assignedCases.capturing') : t(lang, 'performance.assignedCases.backfillRun')}
            </button>
          </div>
        </details>
      ) : null}

      {capture.message === null ? null : (
        <p className={`data-controls-message ${capture.message.kind}`} role={capture.message.kind === 'error' ? 'alert' : 'status'}>
          {capture.message.text}
        </p>
      )}

      {dayBackfilled ? (
        <p className="dr-summary" role="note">
          {t(lang, 'performance.assignedCases.backfilledNote')}
        </p>
      ) : null}

      {unlinked.length > 0 ? (
        <p className="dr-summary" role="note">
          {t(lang, 'performance.assignedCases.unlinkedNote', { names: unlinked.join(' / ') })}
        </p>
      ) : null}

      {rows.length === 0 ? (
        <p className="dr-empty">{t(lang, 'performance.assignedCases.empty')}</p>
      ) : (
        <div className="table-wrap">
          <table className="dr-table table-wide">
            <thead>
              <tr>
                <th scope="col">{t(lang, 'performance.tester')}</th>
                {projectScope === '' ? <th scope="col">{t(lang, 'performance.projectScope')}</th> : null}
                <th scope="col" className="num">{t(lang, 'performance.assignedCases.total')}</th>
                <th scope="col" className="num">{t(lang, 'columns.pass')}</th>
                <th scope="col" className="num">{t(lang, 'fields.casesFailed')}</th>
                <th scope="col" className="num">{t(lang, 'columns.notApplicable')}</th>
                <th scope="col" className="num">{t(lang, 'fields.casesRetest')}</th>
                <th scope="col" className="num">{t(lang, 'performance.assignedCases.untested')}</th>
                <th scope="col" className="num">{t(lang, 'columns.blocked')}</th>
                <th scope="col" className="num">{t(lang, 'performance.assignedCases.other')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ snapshot, project }) => (
                <tr key={snapshot.id} className={snapshot.testrailUserId === null ? 'unassigned-row' : undefined}>
                  <td>{nameOf(snapshot)}</td>
                  {projectScope === '' ? <td>{projectDisplayName(project, lang)}</td> : null}
                  <td className="num">{formatInteger(snapshot.casesTotal, lang)}</td>
                  <td className="num">{formatInteger(snapshot.casesPassed, lang)}</td>
                  <td className="num">{formatInteger(snapshot.casesFailed, lang)}</td>
                  <td className="num">{formatInteger(snapshot.casesNotApplicable, lang)}</td>
                  <td className="num">{formatInteger(snapshot.casesRetest, lang)}</td>
                  <td className="num">{snapshot.backfilled === true ? '—' : formatInteger(snapshot.casesUntested, lang)}</td>
                  <td className="num">{formatInteger(snapshot.casesBlocked, lang)}</td>
                  <td className="num">{formatInteger(snapshot.casesCustom, lang)}</td>
                </tr>
              ))}
              <tr className="totals-row">
                <td>{t(lang, 'performance.assignedCases.teamTotal')}</td>
                {projectScope === '' ? <td /> : null}
                <td className="num">{formatInteger(totals.total, lang)}</td>
                <td className="num">{formatInteger(totals.passed, lang)}</td>
                <td className="num">{formatInteger(totals.failed, lang)}</td>
                <td className="num">{formatInteger(totals.notApplicable, lang)}</td>
                <td className="num">{formatInteger(totals.retest, lang)}</td>
                <td className="num">{dayBackfilled ? '—' : formatInteger(totals.untested, lang)}</td>
                <td className="num">{formatInteger(totals.blocked, lang)}</td>
                <td className="num">{formatInteger(totals.custom, lang)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
