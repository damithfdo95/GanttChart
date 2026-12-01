import type { ProjectRecord } from '../../types';
import { entryCompletedCases } from '../calculations/dailyExecuted';

/**
 * The sync doctor: when the shared server refuses a change, name the data
 * that caused it — locally, on the device holding the refused change.
 *
 * `executed_exceeds_planned` is the one refusal whose cause is computable from
 * the local state alone (the refused commit was built from it): a project
 * whose daily entries' completed sum (Pass + Fail + N/A + SPO + uncategorized)
 * exceeds its planned Total Cases. This is the same formula the server's
 * rule applies (shared/qaRules.ts projectExecutionError) and the same scan
 * an SV would otherwise do by hand.
 */
export interface OverPlannedProject {
  /** Stable project id ("PRJ-001"), for the SV's project picker. */
  projectId: string;
  /** Display name (English, falling back to Japanese, then the id). */
  name: string;
  totalCases: number;
  completed: number;
  overBy: number;
}

export function overPlannedProjects(projects: readonly ProjectRecord[]): OverPlannedProject[] {
  const out: OverPlannedProject[] = [];
  for (const project of projects) {
    const total = project.inputs.totalCases;
    if (!Number.isFinite(total) || total <= 0) continue;
    const entries = project.inputs.dailyExecuted ?? [];
    let completed = 0;
    for (const entry of entries) completed += entryCompletedCases(entry);
    if (completed > total) {
      out.push({
        projectId: project.projectId,
        name: project.nameEn !== '' ? project.nameEn : project.nameJa !== '' ? project.nameJa : project.projectId,
        totalCases: total,
        completed,
        overBy: completed - total,
      });
    }
  }
  return out;
}
