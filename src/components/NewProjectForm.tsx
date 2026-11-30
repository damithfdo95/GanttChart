import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectLifecycleStatus } from '../types';
import { useAppStateCtx, useReportsStateCtx, activateProjectRecord } from '../app/state-contexts';
import { t, type TranslationKey } from '../i18n';
import { isValidJiraProjectKey, normalizeJiraProjectKey } from '../domain/jira';
import { newProjectRecord } from '../domain/projects';
import { personOptions, selectableMembers } from '../domain/teamMembers';
import { normalizeOwnerText } from '../domain/projectOwners';
import {
  defaultNewProjectForm,
  validateNewProjectForm,
  type NewProjectForm,
} from '../lib/validation/newProjectForm';
import {
  calculateTeamCapacity,
} from '../lib/calculations/capacity';
import {
  calculateWorkdayProjection,
  dayWindowsFromRows,
  projectDayWindowDefaults,
  dayWindowProductiveHours,
  workingEpochDays,
} from '../lib/calculations/workday';
import { formatDateDisplay, formatDate, nowMinutesOfDay, todayEpochDays } from '../lib/dates/dates';
import { formatClock, formatDuration, formatInteger } from '../lib/formatting/format';
import { Field } from './Field';
import { MetricCard } from './MetricCard';
import { LIFECYCLE_KEY } from '../lib/statusKeys';

interface NewProjectFormProps {
  open: boolean;
  onClose: () => void;
  /** Called after the project is created, stored and activated. */
  onCreated: () => void;
}

/**
 * V6.2 — New Project form with initial QA planning. The form edits a
 * temporary NewProjectForm model only; "Create Project" builds the
 * canonical QaInputs (single source of truth), stores the project through
 * the existing registry and activates it. The calculation preview uses the
 * existing engine exclusively — nothing is recalculated locally. A created
 * project has no execution progress: casesCompleted/casesPassed are 0 and
 * no daily snapshots or blocking events are fabricated.
 */
export function NewProjectForm({ open, onClose, onCreated }: NewProjectFormProps) {
  const app = useAppStateCtx();
  const reportsApi = useReportsStateCtx();
  const lang = app.state.language;

  const [form, setForm] = useState<NewProjectForm>(() => defaultNewProjectForm(formatDate(todayEpochDays())));
  // Optional JIRA project key (the JIRA tab); normalized/validated like the mapping block.
  const [jiraProjectKey, setJiraProjectKey] = useState('');
  // Field errors appear only after the first Create attempt — a freshly
  // opened form never greets the user with red validation text.
  const [showErrors, setShowErrors] = useState(false);

  const firstInputRef = useRef<HTMLInputElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      setForm(defaultNewProjectForm(formatDate(todayEpochDays())));
      setJiraProjectKey('');
    }
  }, [open]);

  // Modal focus management: focus the first field on open, restore focus to
  // the trigger on close, close on Escape and keep Tab inside the dialog.
  useEffect(() => {
    if (!open) return;
    setShowErrors(false);
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    firstInputRef.current?.focus();
    return () => {
      restoreFocusRef.current?.focus();
      restoreFocusRef.current = null;
    };
  }, [open]);

  const handleBackdropKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusables = modalRef.current?.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );
    if (focusables === undefined || focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const validation = useMemo(() => validateNewProjectForm(form), [form]);

  // Owning options: previously registered Project Owners first (assignee then
  // project), then the directory's Team Members. Prefixed values let the
  // create path tell the two apart without guessing.
  const ownerEntries = useMemo(
    () =>
      [...(reportsApi.state.projectOwners ?? [])].sort(
        (a, b) => a.assignee.localeCompare(b.assignee) || a.project.localeCompare(b.project),
      ),
    [reportsApi.state.projectOwners],
  );
  const memberOptions = personOptions(lang, selectableMembers(reportsApi.state.rcsMembers ?? [], { today: formatDate(todayEpochDays()) }), formatDate(todayEpochDays()));

  const set = (patch: Partial<NewProjectForm>): void => setForm((prev) => ({ ...prev, ...patch }));

  // Calculation preview — the same workday method as the whole system
  // (default 9:00 plan start, fixed 17:30 end, 12:00–13:00 lunch) applied
  // over the Start → End dates. A new project has nothing completed; when
  // it starts today the preview runs from NOW, otherwise from the first
  // working day.
  const preview = useMemo(() => {
    if (validation.inputs === null) return null;
    const inputs = validation.inputs;
    const capacityPerHour = calculateTeamCapacity(inputs.currentTesters, inputs.perHourPerTester);
    const workingDays = workingEpochDays(inputs.planningRows, inputs.startDate);
    const defaults = projectDayWindowDefaults(inputs);
    const productiveHours = dayWindowProductiveHours(defaults);
    const anchor = {
      epochDay: todayEpochDays(),
      timeOfDay: Math.floor(nowMinutesOfDay()),
    };
    const projection = calculateWorkdayProjection({
      totalCases: inputs.totalCases,
      currentTesters: inputs.currentTesters,
      perHourPerTester: inputs.perHourPerTester,
      planningRows: inputs.planningRows,
      startDate: inputs.startDate,
      endDate: inputs.targetCompletionDate,
      planStartTime: inputs.startTime,
      anchor,
      dailyOvertimeMinutes: inputs.dailyOvertimeMinutes,
      dayWindows: dayWindowsFromRows(inputs.planningRows, defaults),
    });
    const finish = projection.expectedFinish;
    return {
      capacityPerHour,
      productiveHours,
      capacityPerDay: capacityPerHour * productiveHours,
      requiredTesters: projection.requiredTesters,
      requiredMinutes: projection.requiredMinutes,
      expectedFinishText:
        finish === null ? '—' : `${formatDateDisplay(finish.epochDay, lang)} ${formatClock(finish.time)}`,
      planningDays: inputs.planningRows.length,
      workingDays: workingDays.length,
    };
  }, [validation.inputs, lang]);

  const handleCreate = (): void => {
    if (!validation.isValid || validation.inputs === null) return;
    // The optional JIRA project key follows the mapping block's rule: empty or a valid key.
    if (jiraProjectKey.trim() !== '' && !isValidJiraProjectKey(jiraProjectKey)) return;
    const nowIso = new Date().toISOString();
    const record = newProjectRecord(
      validation.inputs,
      {
        nameEn: form.name.trim(),
        nameJa: form.name.trim(),
        // Team is internal-only now (kept for exports/legacy data); the RCS
        // side is the only team in operation.
        team: 'RCS',
        status: form.status,
      },
      nowIso,
      reportsApi.state.projects,
    );
    // The owner is picked from the dropdown: a Team Member of this workspace (a
    // directory profile, never typed) or a previously registered Project Owner
    // assignee (free text that may not be a member). The name is kept alongside
    // as a snapshot for exports. For a `po:` pick, ownerMemberId is stored ONLY
    // when a member's name matches the registered assignee exactly — worker
    // rules validate ownerMemberId against members, so an unmatched id is never
    // stored.
    const ownerValue = form.ownerMemberId;
    let ownerMemberId: string | undefined;
    let ownerName: string | undefined;
    if (ownerValue.startsWith('mem:')) {
      const member = (reportsApi.state.rcsMembers ?? []).find((m) => m.id === ownerValue.slice(4));
      if (member !== undefined) {
        ownerMemberId = member.id;
        ownerName = member.name;
      }
    } else if (ownerValue.startsWith('po:')) {
      const entry = (reportsApi.state.projectOwners ?? []).find((e) => e.id === ownerValue.slice(3));
      if (entry !== undefined) {
        ownerName = entry.assignee;
        const assignee = normalizeOwnerText(entry.assignee);
        const matched = (reportsApi.state.rcsMembers ?? []).find((m) => normalizeOwnerText(m.name) === assignee);
        if (matched !== undefined) ownerMemberId = matched.id;
      }
    }
    const ownerFields = ownerName === undefined ? {} : { owner: ownerName, ...(ownerMemberId === undefined ? {} : { ownerMemberId }) };
    const normalizedJiraKey = normalizeJiraProjectKey(jiraProjectKey);
    reportsApi.addProject({
      ...record,
      description: form.description.trim(),
      ...(normalizedJiraKey !== '' ? { jiraProjectKey: normalizedJiraKey } : {}),
      ...ownerFields,
    });
    activateProjectRecord(reportsApi, app, record);
    onCreated();
  };

  if (!open) return null;

  const errorText = (field: keyof NewProjectForm): string | undefined =>
    !showErrors || validation.errors[field] === undefined
      ? undefined
      : t(lang, validation.errors[field] as TranslationKey);

  // The optional JIRA project key: empty is fine, otherwise it must be a valid key (same rule as the JIRA tab mapping).
  const jiraKeyInvalid = jiraProjectKey.trim() !== '' && !isValidJiraProjectKey(jiraProjectKey);
  const jiraKeyError = !showErrors || !jiraKeyInvalid ? undefined : t(lang, 'jira.tab.projectKeyInvalid');

  return (
    <div
      className="npf-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t(lang, 'newProject.title')}
      onKeyDown={handleBackdropKeyDown}
    >
      <div className="npf-modal" ref={modalRef}>
        <header className="npf-header">
          <h2>{t(lang, 'newProject.title')}</h2>
          <button
            type="button"
            className="btn-row-remove npf-close"
            aria-label={t(lang, 'buttons.close')}
            title={t(lang, 'buttons.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        <div className="npf-body">
          <fieldset className="npf-section">
            <legend>{t(lang, 'newProject.sectionProject')}</legend>
            <div className="npf-grid">
              <Field label={t(lang, 'newProject.projectName')} error={errorText('name')}>
                <input
                  ref={firstInputRef}
                  className="input"
                  type="text"
                  value={form.name}
                  maxLength={120}
                  onChange={(e) => set({ name: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'newProject.description')}>
                <input
                  className="input"
                  type="text"
                  value={form.description}
                  maxLength={200}
                  onChange={(e) => set({ description: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'newProject.owner')}>
                <select className="input" value={form.ownerMemberId} onChange={(e) => set({ ownerMemberId: e.target.value })}>
                  <option value="">{t(lang, 'newProject.ownerNone')}</option>
                  {ownerEntries.length === 0 ? null : (
                    <optgroup label={t(lang, 'po.optGroupOwners')}>
                      {ownerEntries.map((entry) => (
                        <option key={entry.id} value={`po:${entry.id}`}>
                          {entry.assignee} ({entry.project})
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {memberOptions.length === 0 ? null : (
                    <optgroup label={t(lang, 'po.optGroupMembers')}>
                      {memberOptions.map((o) => (
                        <option key={o.memberId} value={`mem:${o.memberId}`}>
                          {o.label}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </Field>
              <Field label={t(lang, 'newProject.status')}>
                <select
                  className="input"
                  value={form.status}
                  onChange={(e) => set({ status: e.target.value as ProjectLifecycleStatus })}
                >
                  {(['todo', 'ongoing', 'done'] as const).map((status) => (
                    <option key={status} value={status}>
                      {t(lang, LIFECYCLE_KEY[status])}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={t(lang, 'newProject.jiraProjectKey')} error={jiraKeyError}>
                <input
                  className={`input${jiraKeyInvalid ? ' table-input-invalid' : ''}`}
                  type="text"
                  value={jiraProjectKey}
                  maxLength={20}
                  placeholder={t(lang, 'jira.tab.projectKeyPlaceholder')}
                  aria-invalid={jiraKeyInvalid}
                  onChange={(e) => setJiraProjectKey(e.target.value)}
                />
              </Field>
            </div>
            <p className="npf-hint">{t(lang, 'newProject.jiraProjectKeyHint')}</p>
          </fieldset>

          <fieldset className="npf-section">
            <legend>{t(lang, 'newProject.sectionTestPlan')}</legend>
            <div className="npf-grid">
              <Field label={t(lang, 'fields.totalCases')} error={errorText('totalCases')}>
                <input
                  className="input"
                  type="number"
                  min={0}
                  step={1}
                  value={form.totalCases}
                  onChange={(e) => set({ totalCases: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'fields.currentTesters')} error={errorText('currentTesters')}>
                <input
                  className="input"
                  type="number"
                  min={1}
                  step={1}
                  value={form.currentTesters}
                  onChange={(e) => set({ currentTesters: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'fields.perHourPerTester')} error={errorText('perHourPerTester')}>
                <input
                  className="input"
                  type="number"
                  min={0.5}
                  step={0.5}
                  value={form.perHourPerTester}
                  onChange={(e) => set({ perHourPerTester: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'newProject.targetPassRate')} error={errorText('targetPassRate')}>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={form.targetPassRate}
                  onChange={(e) => set({ targetPassRate: e.target.value })}
                />
              </Field>
            </div>
          </fieldset>

          <fieldset className="npf-section">
            <legend>{t(lang, 'newProject.sectionSchedule')}</legend>
            <div className="npf-grid">
              <Field label={t(lang, 'newProject.startDate')} error={errorText('startDate')}>
                <input
                  className="input"
                  type="date"
                  value={form.startDate}
                  onChange={(e) => set({ startDate: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'newProject.targetDate')} error={errorText('targetDate')}>
                <input
                  className="input"
                  type="date"
                  value={form.targetDate}
                  onChange={(e) => set({ targetDate: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'newProject.dailyOvertime')} error={errorText('dailyOvertime')}>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={180}
                  step={15}
                  value={form.dailyOvertime}
                  onChange={(e) => set({ dailyOvertime: e.target.value })}
                  title={t(lang, 'hint.dailyOvertime')}
                />
              </Field>
              <Field label={t(lang, 'newProject.startTime')} error={errorText('startTime')}>
                <input
                  className="input"
                  type="time"
                  value={form.startTime}
                  onChange={(e) => set({ startTime: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'newProject.endTime')} error={errorText('endTime')}>
                <input
                  className="input"
                  type="time"
                  value={form.endTime}
                  onChange={(e) => set({ endTime: e.target.value })}
                />
              </Field>
              <Field label={t(lang, 'newProject.interval')}>
                <select
                  className="input"
                  value={form.intervalEnabled ? 'yes' : 'no'}
                  onChange={(e) => set({ intervalEnabled: e.target.value === 'yes' })}
                >
                  <option value="yes">{t(lang, 'newProject.intervalOn')}</option>
                  <option value="no">{t(lang, 'newProject.intervalOff')}</option>
                </select>
              </Field>
            </div>
            <p className="npf-hint">{t(lang, 'newProject.fixedWorkdayHint')}</p>
          </fieldset>

          <fieldset className="npf-section">
            <legend>{t(lang, 'newProject.sectionPreview')}</legend>
            {preview === null ? (
              <p className="dr-empty">—</p>
            ) : (
              <div className="metrics-grid">
                <MetricCard
                  label={t(lang, 'metrics.teamCapacityHour')}
                  value={`${formatInteger(preview.capacityPerHour, lang)} ${t(lang, 'units.casesPerHour')}`}
                />
                <MetricCard label={t(lang, 'metrics.productiveHoursDay')} value={formatDuration(preview.productiveHours * 60)} />
                <MetricCard
                  label={t(lang, 'metrics.teamCapacityDay')}
                  value={`${formatInteger(preview.capacityPerDay, lang)} ${t(lang, 'units.cases')}`}
                />
                <MetricCard
                  label={t(lang, 'dashboard.requiredTesters')}
                  value={preview.requiredTesters === null ? '—' : formatInteger(preview.requiredTesters, lang)}
                />
                <MetricCard label={t(lang, 'metrics.requiredHours')} value={formatDuration(preview.requiredMinutes)} />
                <MetricCard label={t(lang, 'metrics.expectedEnd')} value={preview.expectedFinishText} />
                <MetricCard
                  label={t(lang, 'newProject.planningDays')}
                  value={formatInteger(preview.planningDays, lang)}
                />
              </div>
            )}
          </fieldset>
        </div>

        <footer className="npf-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t(lang, 'recovery.cancel')}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              // The optional JIRA key is part of the gate too: otherwise an
              // invalid key makes the button silently do nothing (the form
              // itself is valid, so showErrors alone never reveals it).
              if (!validation.isValid || jiraKeyInvalid) {
                setShowErrors(true);
                return;
              }
              handleCreate();
            }}
          >
            {t(lang, 'newProject.create')}
          </button>
        </footer>
      </div>
    </div>
  );
}
