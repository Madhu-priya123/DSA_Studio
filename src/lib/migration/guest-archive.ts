import type { ProgressEntry, ProgressMap } from "../progress-store";
import type { StoredMigration } from "./checkpoints";

import { hasMeaningfulProgress } from "./guest-data.ts";

export interface GuestArchiveResult {
  progress: ProgressMap;
  archivedProgressIds: string[];
  preservedProgressIds: string[];
  missingProgressIds: string[];
}

export function archiveVerifiedGuestProgress(
  currentProgress: ProgressMap,
  checkpoint: StoredMigration,
  authenticatedUserId: string,
): GuestArchiveResult {
  if (
    !authenticatedUserId ||
    checkpoint.userId !== authenticatedUserId ||
    checkpoint.plan.userId !== authenticatedUserId
  ) {
    throw new Error("Migration account does not match.");
  }

  if (checkpoint.version !== 1 || checkpoint.migrationId !== checkpoint.plan.migrationId) {
    throw new Error("Invalid migration checkpoint.");
  }

  if (checkpoint.status !== "completed") {
    throw new Error("Guest progress cannot be archived before migration verification.");
  }

  if (checkpoint.plan.unresolvedConflicts.length > 0) {
    throw new Error("Migration contains unresolved conflicts.");
  }

  const plannedIds = new Set(checkpoint.plan.entries.map((item) => item.problemId));

  const verifiedIds = new Set(checkpoint.verifiedProgressIds);

  if (
    plannedIds.size !== checkpoint.plan.entries.length ||
    plannedIds.size !== verifiedIds.size ||
    [...verifiedIds].some((id) => !plannedIds.has(id))
  ) {
    throw new Error("Invalid verified migration entries.");
  }

  const progress: ProgressMap = Object.create(null);

  for (const [problemId, value] of Object.entries(currentProgress)) {
    progress[problemId] = { ...value };
  }

  const archivedProgressIds: string[] = [];
  const preservedProgressIds: string[] = [];
  const missingProgressIds: string[] = [];

  const selection = checkpoint.plan.selection;

  for (const item of checkpoint.plan.entries) {
    if (!verifiedIds.has(item.problemId)) {
      continue;
    }

    if (!Object.hasOwn(progress, item.problemId)) {
      missingProgressIds.push(item.problemId);
      continue;
    }

    const current = progress[item.problemId];
    const original = item.guestSnapshot;

    const next: ProgressEntry = { ...current };

    let changed = false;
    let preserved = false;

    // Completion and its timestamp must be handled together.
    if (selection.completed) {
      if (
        current.completed === original.completed &&
        current.completedAt === original.completedAt
      ) {
        if (current.completed || current.completedAt !== null) {
          next.completed = false;
          next.completedAt = null;
          changed = true;
        }
      } else {
        preserved = true;
      }
    }

    if (selection.bookmarked) {
      if (current.bookmarked === original.bookmarked) {
        if (current.bookmarked) {
          next.bookmarked = false;
          changed = true;
        }
      } else {
        preserved = true;
      }
    }

    // Revision state and its timestamp are also a single category.
    if (selection.needsRevision) {
      if (
        current.needsRevision === original.needsRevision &&
        current.lastRevisedAt === original.lastRevisedAt
      ) {
        if (current.needsRevision || current.lastRevisedAt !== null) {
          next.needsRevision = false;
          next.lastRevisedAt = null;
          changed = true;
        }
      } else {
        preserved = true;
      }
    }

    if (selection.notes) {
      if (current.notes === original.notes) {
        if (current.notes !== "") {
          next.notes = "";
          changed = true;
        }
      } else {
        preserved = true;
      }
    }

    // Preserve unselected categories and newly changed data.
    if (hasMeaningfulProgress(next)) {
      progress[item.problemId] = next;
    } else if (changed) {
      delete progress[item.problemId];
    }

    if (changed) {
      archivedProgressIds.push(item.problemId);
    }

    if (preserved || hasMeaningfulProgress(next)) {
      preservedProgressIds.push(item.problemId);
    }
  }

  return {
    progress,
    archivedProgressIds,
    preservedProgressIds,
    missingProgressIds,
  };
}
