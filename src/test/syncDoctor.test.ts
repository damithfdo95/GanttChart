import { describe, expect, it } from 'vitest';
import { overPlannedProjects } from '../lib/sync/syncDoctor';
import type { ProjectRecord } from '../types';
import { DEMO_STATE } from '../lib/storage/storage';

const project = (over: { projectId: string; nameEn?: string; nameJa?: string; totalCases: number; days: Array<Record<string, number>> }): ProjectRecord =>
  ({
    id: `p-${over.projectId}`,
    projectId: over.projectId,
    nameEn: over.nameEn ?? over.projectId,
    nameJa: over.nameJa ?? over.projectId,
    team: 'RCS',
    status: 'ongoing',
    statusHistory: [],
    completedAt: null,
    completedBy: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    inputs: {
      ...DEMO_STATE,
      totalCases: over.totalCases,
      dailyExecuted: over.days.map((day, i) => ({
        id: `e-${i}`,
        date: `2026-11-${String(10 + i).padStart(2, '0')}`,
        startTime: 540,
        endTime: 1050,
        testers: 1,
        overtimeMinutes: 0,
        intervalEnabled: true,
        pass: 0,
        fail: 0,
        notApplicable: 0,
        spo: 0,
        blocked: 0,
        retest: 0,
        questioned: 0,
        uncategorizedCompleted: 0,
        note: '',
        ...day,
      })),
    },
  });

describe('overPlannedProjects (the sync doctor)', () => {
  it('names the projects whose completed entries exceed the planned total, with the gap', () => {
    const out = overPlannedProjects([
      project({ projectId: 'PRJ-001', nameEn: 'Fine', totalCases: 100, days: [{ pass: 90 }, { pass: 10 }] }), // exactly 100: fine
      project({ projectId: 'PRJ-002', nameEn: 'Over', totalCases: 62, days: [{ pass: 7 }, { pass: 50, fail: 5, notApplicable: 5 }] }), // 67 > 62
      project({ projectId: 'PRJ-003', nameEn: 'NoPlan', totalCases: 0, days: [{ pass: 5 }] }), // no plan: never reported
    ]);
    expect(out).toEqual([{ projectId: 'PRJ-002', name: 'Over', totalCases: 62, completed: 67, overBy: 5 }]);
  });

  it('counts only the completed categories (Blocked/Retest/Questioned are open-status tallies, never completed)', () => {
    const out = overPlannedProjects([
      project({ projectId: 'PRJ-009', totalCases: 10, days: [{ pass: 1, fail: 1, notApplicable: 1, spo: 1, uncategorizedCompleted: 1, blocked: 90, retest: 90, questioned: 90 }] }),
    ]);
    expect(out).toEqual([]); // 5 completed ≤ 10 planned: the open statuses cannot exceed anything
  });

  it('falls back through the name fields and returns [] when nothing is over', () => {
    const jaOnly = project({ projectId: 'PRJ-005', nameEn: '', nameJa: '日本語プロジェクト', totalCases: 5, days: [{ pass: 9 }] });
    expect(overPlannedProjects([jaOnly])[0]?.name).toBe('日本語プロジェクト');
    expect(overPlannedProjects([])).toEqual([]);
    const under = project({ projectId: 'PRJ-006', totalCases: 50, days: [{ pass: 5 }] });
    expect(overPlannedProjects([under])).toEqual([]);
  });
});
