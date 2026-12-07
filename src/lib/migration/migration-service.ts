import type { ProgressEntry, ProgressMap } from "../progress-store";
import type {
  GuestMigrationData,
  MigrationSelection,
  MigrationConflictChoices,
  MigrationBatchEntry,
  ProgressConflict,
} from "./types";

import {
  createProgressPatch,
  detectProgressConflicts,
  resolveProgressConflict,
} from "./conflicts.ts";

export interface PlannedProgressEntry extends MigrationBatchEntry {
  expectedCloud: ProgressEntry | null;
  guestSnapshot: ProgressEntry;
}

export interface MigrationPlan {
  migrationId: string;
  userId: string;
  selection: MigrationSelection;
  entries: PlannedProgressEntry[];
  unresolvedConflicts: ProgressConflict[];
}

export interface ProgressMigrationAdapter {
  getAuthenticatedUserId(): Promise<string | null>;

  importProgressBatch(migrationId: string, entries: readonly PlannedProgressEntry[]): Promise<void>;

  readProgress(): Promise<{
    userId: string;
    progress: ProgressMap;
  }>;
}

export interface ProgressMigrationResult {
  status: "completed" | "failed";
  verifiedProgressIds: string[];
  error?: string;
}

export function createMigrationPlan(
  migrationId: string,
  userId: string,
  guest: GuestMigrationData,
  cloud: ProgressMap,
  selection: MigrationSelection,
  choices: MigrationConflictChoices,
): MigrationPlan {
  if (!migrationId.trim() || !userId.trim()) {
    throw new Error("Migration and account identifiers are required.");
  }

  if (selection.sheetDrafts && guest.sheetDrafts.length > 0) {
    throw new Error("Sheet draft migration is not available yet. Deselect sheet drafts.");
  }

  const conflicts = detectProgressConflicts(guest.progress, cloud, selection);

  const conflictMap = new Map(conflicts.map((conflict) => [conflict.problemId, conflict]));

  const entries: PlannedProgressEntry[] = [];
  const unresolvedConflicts: ProgressConflict[] = [];

  for (const [problemId, local] of Object.entries(guest.progress)) {
    const existing = Object.hasOwn(cloud, problemId) ? cloud[problemId] : null;

    const conflict = conflictMap.get(problemId);

    let resolved = local;

    if (conflict) {
      const choice = Object.hasOwn(choices.progress, problemId)
        ? choices.progress[problemId]
        : undefined;

      if (!choice) {
        unresolvedConflicts.push(conflict);
        continue;
      }

      resolved = resolveProgressConflict(conflict, choice, selection);
    }

    const patch = createProgressPatch(resolved, selection);

    if (Object.keys(patch).length === 0) {
      continue;
    }

    if (typeof patch.notes === "string" && Array.from(patch.notes).length > 2000) {
      throw new Error(`Notes for problem ${problemId} exceed 2000 characters.`);
    }

    // Do not create empty cloud records for categories
    // that contain no guest data.
    if (
      !existing &&
      !patch.completed &&
      !patch.bookmarked &&
      !patch.needsRevision &&
      !patch.notes?.trim() &&
      !patch.completedAt &&
      !patch.lastRevisedAt
    ) {
      continue;
    }

    entries.push({
      problemId,
      patch: { ...patch },
      expectedCloud: existing ? { ...existing } : null,
      guestSnapshot: { ...local },
    });
  }

  return {
    migrationId,
    userId,
    selection: { ...selection },
    entries,
    unresolvedConflicts,
  };
}

export function verifyProgressPatch(
  actual: ProgressEntry | undefined,
  expected: Partial<ProgressEntry>,
): boolean {
  if (!actual) {
    return false;
  }

  return Object.entries(expected).every(([field, value]) => {
    const actualValue = actual[field as keyof ProgressEntry];

    if (
      (field === "completedAt" || field === "lastRevisedAt") &&
      typeof actualValue === "string" &&
      typeof value === "string"
    ) {
      return Date.parse(actualValue) === Date.parse(value);
    }

    return actualValue === value;
  });
}

export async function executeMigrationPlan(
  plan: MigrationPlan,
  adapter: ProgressMigrationAdapter,
): Promise<ProgressMigrationResult> {
  // Keep the approved plan stable throughout asynchronous operations.
  const snapshot = structuredClone(plan);

  try {
    if (snapshot.unresolvedConflicts.length > 0) {
      throw new Error("Resolve all migration conflicts before continuing.");
    }

    const authenticatedUserId = await adapter.getAuthenticatedUserId();

    if (authenticatedUserId !== snapshot.userId) {
      throw new Error("The authenticated account does not match the migration account.");
    }

    if (snapshot.entries.length === 0) {
      return {
        status: "completed",
        verifiedProgressIds: [],
      };
    }

    await adapter.importProgressBatch(snapshot.migrationId, snapshot.entries);

    // Verify persisted cloud data instead of trusting
    // the import response alone.
    const persisted = await adapter.readProgress();

    if (persisted.userId !== snapshot.userId) {
      throw new Error("Migration verification returned a different account.");
    }

    for (const entry of snapshot.entries) {
      const actual = Object.hasOwn(persisted.progress, entry.problemId)
        ? persisted.progress[entry.problemId]
        : undefined;

      if (!verifyProgressPatch(actual, entry.patch)) {
        throw new Error(`Cloud verification failed for problem ${entry.problemId}.`);
      }
    }

    const currentUserId = await adapter.getAuthenticatedUserId();

    if (currentUserId !== snapshot.userId) {
      throw new Error("The authenticated account changed during migration.");
    }

    return {
      status: "completed",
      verifiedProgressIds: snapshot.entries.map((entry) => entry.problemId),
    };
  } catch (error) {
    return {
      status: "failed",
      verifiedProgressIds: [],
      error: error instanceof Error ? error.message : "Migration failed.",
    };
  }
}
