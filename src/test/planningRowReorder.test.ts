import { describe, expect, it } from 'vitest';
import { swapPlanningRowPlans } from '../features/dashboard/hooks/useAppState';
import type { PlanningRow } from '../types';

/**
 * Reordering a dated plan must never corrupt it: the dates stay anchored (the
 * stored invariant is ascending order; `startDate` mirrors the first row and
 * every schedule calculation drops rows before the plan start), and what moves
 * is each day's PLAN — staffing, flags, notes and window overrides.
 */
const row = (id: string, date: string, over: Partial<PlanningRow> = {}): PlanningRow => ({
  id,
  date,
  plannedTesters: 1,
  absentTesters: 0,
  nonWorkingDay: false,
  note: '',
  ...over,
});

describe('swapPlanningRowPlans (the move up/down action)', () => {
  const rows = [
    row('a', '2026-12-01', { plannedTesters: 4, note: 'heavy day', startTime: 600 }),
    row('b', '2026-12-02', { plannedTesters: 2, absentTesters: 1 }),
    row('c', '2026-12-03', { plannedTesters: 3 }),
  ];

  it('moving a row up swaps the plans, not the dates: the calendar and every id stay in place', () => {
    const moved = swapPlanningRowPlans(rows, 1, -1);
    expect(moved.map((r) => r.date)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']); // ascending, uncorrupted
    expect(moved.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    // The plans swapped contents: the heavy staffing moved to Dec 2.
    expect(moved[0]).toMatchObject({ id: 'a', date: '2026-12-01', plannedTesters: 2, absentTesters: 1 });
    expect(moved[1]).toMatchObject({ id: 'b', date: '2026-12-02', plannedTesters: 4, note: 'heavy day', startTime: 600 });
    expect(moved[2]).toEqual(rows[2]);
  });

  it('moving a row down is the same swap in the other direction (involution)', () => {
    const down = swapPlanningRowPlans(rows, 0, 1);
    expect(down.map((r) => r.date)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect(down[0]).toMatchObject({ plannedTesters: 2, absentTesters: 1 });
    expect(down[1]).toMatchObject({ plannedTesters: 4, note: 'heavy day', startTime: 600 });
    expect(swapPlanningRowPlans(down, 1, -1).map((r) => r.plannedTesters)).toEqual([4, 2, 3]);
  });

  it('out-of-range moves are a no-op (first row up, last row down)', () => {
    expect(swapPlanningRowPlans(rows, 0, -1).map((r) => r.plannedTesters)).toEqual([4, 2, 3]);
    expect(swapPlanningRowPlans(rows, 2, 1).map((r) => r.plannedTesters)).toEqual([4, 2, 3]);
    expect(swapPlanningRowPlans([], 0, 1)).toEqual([]);
  });

  it('V7 per-day window overrides travel with the plan', () => {
    const withWindows = [row('a', '2026-12-01'), row('b', '2026-12-02', { startTime: 540, endTime: 1200, overtimeMinutes: 60, intervalEnabled: false })];
    const swapped = swapPlanningRowPlans(withWindows, 1, -1);
    expect(swapped[0]).toMatchObject({ startTime: 540, endTime: 1200, overtimeMinutes: 60, intervalEnabled: false });
    expect(swapped[1].startTime).toBeUndefined();
    expect(swapped[1].endTime).toBeUndefined();
  });
});
