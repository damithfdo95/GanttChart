import { useCallback, useState } from 'react';
import type { AppState, DailyExecutionEntry, PlanningRow, PlanningRowPatch } from '../../../types';
import { DEMO_STATE, loadState, normalizeAppState } from '../../../lib/storage/storage';
import { formatDate, parseDate, todayEpochDays } from '../../../lib/dates/dates';
import { nextBusinessDayEpoch } from '../../../lib/dates/businessDays';
import { generateId } from '../../../lib/id';
import { applyCumulativeExecutionEdit, applyDailyExecutionEntry, removeDailyExecutionEntry } from '../../../lib/calculations/dailyExecuted';

/**
 * Swap the PLANS of two adjacent planning rows (pure): each row keeps its
 * identity (id) and DATE — dates are the row identity and ascending order is
 * the stored invariant — while staffing, flags, notes and window overrides
 * move. Out-of-range targets are a no-op.
 */
export function swapPlanningRowPlans(rows: readonly PlanningRow[], index: number, direction: -1 | 1): PlanningRow[] {
  const target = index + direction;
  if (target < 0 || target >= rows.length) return [...rows];
  const moved = rows[target];
  const source = rows[index];
  if (moved === undefined || source === undefined) return [...rows];
  const carry = (from: PlanningRow, at: PlanningRow): PlanningRow => ({ ...from, id: at.id, date: at.date });
  const next = [...rows];
  next[index] = carry(moved, source);
  next[target] = carry(source, moved);
  return next;
}

/** Simple (non-planning) fields; planning state has dedicated handlers below. */
export type ScalarField = Exclude<keyof AppState, 'planningRows' | 'startDate'>;

export interface AppStateApi {
  state: AppState;
  updateField: <K extends ScalarField>(key: K, value: AppState[K]) => void;
  replaceState: (next: AppState) => void;
  resetToDemo: () => void;
  /** Changing the start date shifts the whole plan, keeping day offsets. */
  changeStartDate: (date: string) => void;
  updatePlanningRow: (index: number, patch: PlanningRowPatch) => void;
  /** Add the next sequential day; optionally copying the last row's values. */
  addPlanningRow: (copyPrevious: boolean) => void;
  /** Remove one planning row by index. */
  removePlanningRow: (index: number) => void;
  /** Move one planning row up/down by one position (reorders the plan). */
  movePlanningRow: (index: number, direction: -1 | 1) => void;
  /** Insert a new row directly after `index`, optionally copying that row's values. */
  insertPlanningRowAfter: (index: number, copyRow: boolean) => void;
  /**
   * Save one day's ACTUAL execution (V7): upserts the entry (one per date),
   * recomputes the canonical cumulative fields as Σ entries, regenerates the
   * end-of-day snapshots. The entry's tester count is the ACTUAL testers of
   * that date only: it never touches the planned capacity (currentTesters).
   *
   * `cumulative: true` (the form's TOTAL input mode, and TestRail totals)
   * routes through applyCumulativeExecutionEdit: editing an earlier day's
   * recorded totals re-bases the NEXT entry so every later day's recorded
   * running total is preserved.
   */
  saveDailyExecutionEntry: (entry: DailyExecutionEntry, options?: { cumulative?: boolean }) => void;
  /**
   * Delete one day's execution entry (the day itself, not just its counts):
   * cumulative totals and snapshots are recomputed from the remaining days.
   */
  deleteDailyExecutionEntry: (date: string) => void;
}

/**
 * Application state (raw inputs + language only — never derived values).
 * Persistence is centralized in AppProviders (V6.3 §5): this hook owns the
 * canonical state and its actions. The initial state comes from the V6.6
 * startup bootstrap (IndexedDB after migration, or the localStorage loaders
 * in fallback mode — both already applied the v1→v2 / schema migrations);
 * on storage problems the app falls back to demo defaults and keeps running
 * in-memory.
 */
export function useAppState(initial?: AppState): AppStateApi {
  const [state, setState] = useState<AppState>(() => initial ?? loadState());

  const updateField = useCallback(<K extends ScalarField>(key: K, value: AppState[K]): void => {
    setState((prev) => ({ ...prev, [key]: value }));
  }, []);

  const replaceState = useCallback((next: AppState): void => {
    setState(next);
  }, []);

  /** Reset to default demo data (§27); UI preferences (language, view) are kept. */
  const resetToDemo = useCallback((): void => {
    setState((prev) => ({
      ...normalizeAppState({ ...DEMO_STATE }),
      language: prev.language,
      dashboardView: prev.dashboardView,
    }));
  }, []);

  /**
   * Apply a planning-row mutation, then keep startDate mirroring the first
   * row's date (the single consistency rule for the stored start date).
   */
  const mutateRows = useCallback((updater: (rows: PlanningRow[]) => PlanningRow[]): void => {
    setState((prev) => {
      const rows = updater(prev.planningRows);
      const first = rows[0];
      return { ...prev, planningRows: rows, startDate: first !== undefined ? first.date : prev.startDate };
    });
  }, []);

  const changeStartDate = useCallback((date: string): void => {
    setState((prev) => {
      const newStart = parseDate(date);
      if (newStart === null) return prev;
      const firstRow = prev.planningRows[0];
      const firstDate = firstRow !== undefined ? firstRow.date : prev.startDate;
      const oldStart = parseDate(firstDate);
      const delta = oldStart === null ? 0 : newStart - oldStart;
      const rows = prev.planningRows.map((row) => {
        const d = parseDate(row.date);
        return d === null ? row : { ...row, date: formatDate(d + delta) };
      });
      const newFirst = rows[0];
      return { ...prev, planningRows: rows, startDate: newFirst !== undefined ? newFirst.date : date };
    });
  }, []);

  const updatePlanningRow = useCallback(
    (index: number, patch: PlanningRowPatch): void => {
      mutateRows((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
    },
    [mutateRows],
  );

  const addPlanningRow = useCallback(
    (copyPrevious: boolean): void => {
      mutateRows((rows) => {
        const last = rows[rows.length - 1];
        const lastEpoch = last !== undefined ? parseDate(last.date) ?? todayEpochDays() : todayEpochDays();
        const row: PlanningRow = {
          id: generateId(),
          // "Next day" is the next business day — weekends and Japanese
          // public holidays are never planned automatically.
          date: formatDate(nextBusinessDayEpoch(lastEpoch)),
          plannedTesters: last?.plannedTesters ?? 1,
          absentTesters: copyPrevious ? last?.absentTesters ?? 0 : 0,
          nonWorkingDay: copyPrevious ? last?.nonWorkingDay ?? false : false,
          note: copyPrevious ? last?.note ?? '' : '',
          // V7: duplicating a row copies its per-day window overrides too.
          ...(copyPrevious
            ? {
                startTime: last?.startTime,
                endTime: last?.endTime,
                overtimeMinutes: last?.overtimeMinutes,
                intervalEnabled: last?.intervalEnabled,
              }
            : {}),
        };
        return [...rows, row];
      });
    },
    [mutateRows],
  );

  const removePlanningRow = useCallback(
    (index: number): void => {
      mutateRows((rows) => (rows.length <= 1 ? rows : rows.filter((_, i) => i !== index)));
    },
    [mutateRows],
  );

  /**
   * Move one planning row up/down by one position. The DATES stay anchored to
   * the calendar (ascending order is the stored invariant; `startDate` mirrors
   * the first row, and every schedule calculation filters rows before the plan
   * start): what moves is each day's PLAN — staffing, flags, notes and window
   * overrides swap between the two adjacent dates.
   */
  const movePlanningRow = useCallback(
    (index: number, direction: -1 | 1): void => {
      mutateRows((rows) => swapPlanningRowPlans(rows, index, direction));
    },
    [mutateRows],
  );

  /**
   * Insert a new row directly after `index` (optionally copying that row's
   * staffing and window overrides). The new row gets the next business day
   * after the source row; when that date is already taken the existing
   * validation surfaces it — nothing is silently shifted.
   */
  const insertPlanningRowAfter = useCallback(
    (index: number, copyRow: boolean): void => {
      mutateRows((rows) => {
        const source = rows[index];
        if (source === undefined) return rows;
        const sourceEpoch = parseDate(source.date) ?? todayEpochDays();
        const row: PlanningRow = {
          id: generateId(),
          // "Next day" is the next business day — weekends and Japanese
          // public holidays are never planned automatically.
          date: formatDate(nextBusinessDayEpoch(sourceEpoch)),
          plannedTesters: copyRow ? source.plannedTesters : 1,
          absentTesters: copyRow ? source.absentTesters : 0,
          nonWorkingDay: copyRow ? source.nonWorkingDay : false,
          note: copyRow ? source.note : '',
          // V7: a copied row carries its per-day window overrides too.
          ...(copyRow
            ? {
                startTime: source.startTime,
                endTime: source.endTime,
                overtimeMinutes: source.overtimeMinutes,
                intervalEnabled: source.intervalEnabled,
              }
            : {}),
        };
        const next = [...rows];
        next.splice(index + 1, 0, row);
        return next;
      });
    },
    [mutateRows],
  );

  const saveDailyExecutionEntry = useCallback((entry: DailyExecutionEntry, options?: { cumulative?: boolean }): void => {
    setState((prev) =>
      options?.cumulative === true ? applyCumulativeExecutionEdit(prev, entry) : applyDailyExecutionEntry(prev, entry),
    );
  }, []);

  const deleteDailyExecutionEntry = useCallback((date: string): void => {
    setState((prev) => removeDailyExecutionEntry(prev, date));
  }, []);

  return {
    state,
    updateField,
    replaceState,
    resetToDemo,
    changeStartDate,
    updatePlanningRow,
    addPlanningRow,
    removePlanningRow,
    movePlanningRow,
    insertPlanningRowAfter,
    saveDailyExecutionEntry,
    deleteDailyExecutionEntry,
  };
}
