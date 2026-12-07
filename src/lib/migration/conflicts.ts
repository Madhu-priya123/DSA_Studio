import type { ProgressEntry, ProgressMap } from "../progress-store";
import type { ConflictResolution, MigrationSelection, ProgressConflict } from "./types";

export function getSelectedFields(selection: MigrationSelection): (keyof ProgressEntry)[] {
  const fields: (keyof ProgressEntry)[] = [];

  if (selection.completed) {
    fields.push("completed", "completedAt");
  }

  if (selection.bookmarked) {
    fields.push("bookmarked");
  }

  if (selection.needsRevision) {
    fields.push("needsRevision", "lastRevisedAt");
  }

  if (selection.notes) {
    fields.push("notes");
  }

  return fields;
}

export function detectProgressConflicts(
  localProgress: ProgressMap,
  cloudProgress: ProgressMap,
  selection: MigrationSelection,
): ProgressConflict[] {
  const conflicts: ProgressConflict[] = [];
  const selectedFields = getSelectedFields(selection);

  for (const [problemId, local] of Object.entries(localProgress)) {
    if (!Object.hasOwn(cloudProgress, problemId)) {
      continue;
    }

    const cloud = cloudProgress[problemId];

    const conflictingFields = selectedFields.filter((field) => local[field] !== cloud[field]);

    if (conflictingFields.length > 0) {
      conflicts.push({
        problemId,
        local: { ...local },
        cloud: { ...cloud },
        conflictingFields,
      });
    }
  }

  return conflicts;
}

function latestTimestamp(local: string | null, cloud: string | null): string | null {
  if (!local) return cloud;
  if (!cloud) return local;

  return Date.parse(local) > Date.parse(cloud) ? local : cloud;
}

export function mergeNotes(local: string, cloud: string): string {
  if (!local.trim()) return cloud;
  if (!cloud.trim()) return local;
  if (local === cloud) return cloud;

  const merged = `${cloud}\n\n--- Imported guest notes ---\n\n${local}`;

  if (merged.length > 2000) {
    throw new Error("Merged notes exceed 2000 characters. Choose Keep Cloud or Keep Local.");
  }

  return merged;
}

export function mergeProgressEntries(
  local: ProgressEntry,
  cloud: ProgressEntry,
  selection: MigrationSelection,
): ProgressEntry {
  const result: ProgressEntry = { ...cloud };

  if (selection.completed) {
    result.completed = local.completed || cloud.completed;

    result.completedAt = result.completed
      ? latestTimestamp(
          local.completed ? local.completedAt : null,
          cloud.completed ? cloud.completedAt : null,
        )
      : null;
  }

  if (selection.bookmarked) {
    result.bookmarked = local.bookmarked || cloud.bookmarked;
  }

  if (selection.needsRevision) {
    result.needsRevision = local.needsRevision || cloud.needsRevision;

    result.lastRevisedAt = latestTimestamp(local.lastRevisedAt, cloud.lastRevisedAt);
  }

  if (selection.notes) {
    result.notes = mergeNotes(local.notes, cloud.notes);
  }

  return result;
}

export function resolveProgressConflict(
  conflict: ProgressConflict,
  resolution: ConflictResolution,
  selection: MigrationSelection,
): ProgressEntry {
  const { local, cloud } = conflict;

  switch (resolution) {
    case "keep_cloud":
      return { ...cloud };

    case "keep_local":
      return {
        ...cloud,
        ...(selection.completed
          ? {
              completed: local.completed,
              completedAt: local.completedAt,
            }
          : {}),
        ...(selection.bookmarked ? { bookmarked: local.bookmarked } : {}),
        ...(selection.needsRevision
          ? {
              needsRevision: local.needsRevision,
              lastRevisedAt: local.lastRevisedAt,
            }
          : {}),
        ...(selection.notes ? { notes: local.notes } : {}),
      };

    case "merge":
      return mergeProgressEntries(local, cloud, selection);

    default:
      throw new Error("Invalid conflict resolution.");
  }
}

export function createProgressPatch(
  entry: ProgressEntry,
  selection: MigrationSelection,
): Partial<ProgressEntry> {
  return {
    ...(selection.completed
      ? {
          completed: entry.completed,
          completedAt: entry.completedAt,
        }
      : {}),
    ...(selection.bookmarked ? { bookmarked: entry.bookmarked } : {}),
    ...(selection.needsRevision
      ? {
          needsRevision: entry.needsRevision,
          lastRevisedAt: entry.lastRevisedAt,
        }
      : {}),
    ...(selection.notes ? { notes: entry.notes } : {}),
  };
}
