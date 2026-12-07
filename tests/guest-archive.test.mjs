import assert from "node:assert/strict";
import { test } from "node:test";

import { archiveVerifiedGuestProgress } from "../src/lib/migration/guest-archive.ts";

import { createMigrationPlan } from "../src/lib/migration/migration-service.ts";

import { DEFAULT_MIGRATION_SELECTION } from "../src/lib/migration/types.ts";

const USER_ID = "user-123";
const MIGRATION_ID = "migration-001";
const TIMESTAMP = "2026-12-07T10:00:00Z";

function entry(overrides = {}) {
  return {
    completed: false,
    bookmarked: false,
    needsRevision: false,
    notes: "",
    completedAt: null,
    lastRevisedAt: null,
    ...overrides,
  };
}

function checkpointFor(
  progress,
  selection = DEFAULT_MIGRATION_SELECTION,
  cloud = {},
  choices = {},
) {
  const plan = createMigrationPlan(
    MIGRATION_ID,
    USER_ID,
    {
      progress,
      sheetDrafts: [],
    },
    cloud,
    {
      ...selection,
      sheetDrafts: false,
    },
    {
      progress: choices,
      sheets: {},
    },
  );

  return {
    version: 1,
    migrationId: MIGRATION_ID,
    userId: USER_ID,
    status: "completed",
    selection: plan.selection,
    verifiedProgressIds: plan.entries.map((item) => item.problemId),
    verifiedSheetIds: [],
    startedAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    plan,
  };
}

// Successful archival

test("archives fully migrated guest progress", () => {
  const progress = {
    p1: entry({
      completed: true,
      bookmarked: true,
      needsRevision: true,
      notes: "Guest notes",
      completedAt: TIMESTAMP,
      lastRevisedAt: TIMESTAMP,
    }),
  };

  const result = archiveVerifiedGuestProgress(progress, checkpointFor(progress), USER_ID);

  assert.equal(Object.keys(result.progress).length, 0);
  assert.deepEqual(result.archivedProgressIds, ["p1"]);
});

test("archives multiple verified problems", () => {
  const progress = {
    p1: entry({ completed: true }),
    p2: entry({ bookmarked: true }),
    p3: entry({ notes: "Guest notes" }),
  };

  const result = archiveVerifiedGuestProgress(progress, checkpointFor(progress), USER_ID);

  assert.equal(Object.keys(result.progress).length, 0);

  assert.deepEqual(result.archivedProgressIds, ["p1", "p2", "p3"]);
});

test("preserves the original guest progress object", () => {
  const progress = {
    p1: entry({
      completed: true,
      notes: "Guest notes",
    }),
  };

  const original = structuredClone(progress);

  archiveVerifiedGuestProgress(progress, checkpointFor(progress), USER_ID);

  assert.deepEqual(progress, original);
});

test("handles an empty migration safely", () => {
  const result = archiveVerifiedGuestProgress({}, checkpointFor({}), USER_ID);

  assert.equal(Object.keys(result.progress).length, 0);
  assert.deepEqual(result.archivedProgressIds, []);
});

// Selective archival

test("archives only selected completion data", () => {
  const progress = {
    p1: entry({
      completed: true,
      completedAt: TIMESTAMP,
      bookmarked: true,
      notes: "Keep these notes",
    }),
  };

  const checkpoint = checkpointFor(progress, {
    completed: true,
    bookmarked: false,
    needsRevision: false,
    notes: false,
    sheetDrafts: false,
  });

  const result = archiveVerifiedGuestProgress(progress, checkpoint, USER_ID);

  assert.equal(result.progress.p1.completed, false);
  assert.equal(result.progress.p1.completedAt, null);
  assert.equal(result.progress.p1.bookmarked, true);
  assert.equal(result.progress.p1.notes, "Keep these notes");
});

test("archives bookmarks without clearing other categories", () => {
  const progress = {
    p1: entry({
      completed: true,
      bookmarked: true,
      notes: "Keep notes",
    }),
  };

  const checkpoint = checkpointFor(progress, {
    completed: false,
    bookmarked: true,
    needsRevision: false,
    notes: false,
    sheetDrafts: false,
  });

  const result = archiveVerifiedGuestProgress(progress, checkpoint, USER_ID);

  assert.equal(result.progress.p1.bookmarked, false);
  assert.equal(result.progress.p1.completed, true);
  assert.equal(result.progress.p1.notes, "Keep notes");
});

test("archives revision state and timestamp together", () => {
  const progress = {
    p1: entry({
      needsRevision: true,
      lastRevisedAt: TIMESTAMP,
      notes: "Keep notes",
    }),
  };

  const checkpoint = checkpointFor(progress, {
    completed: false,
    bookmarked: false,
    needsRevision: true,
    notes: false,
    sheetDrafts: false,
  });

  const result = archiveVerifiedGuestProgress(progress, checkpoint, USER_ID);

  assert.equal(result.progress.p1.needsRevision, false);
  assert.equal(result.progress.p1.lastRevisedAt, null);
  assert.equal(result.progress.p1.notes, "Keep notes");
});

test("archives selected notes without clearing bookmarks", () => {
  const progress = {
    p1: entry({
      bookmarked: true,
      notes: "Imported notes",
    }),
  };

  const checkpoint = checkpointFor(progress, {
    completed: false,
    bookmarked: false,
    needsRevision: false,
    notes: true,
    sheetDrafts: false,
  });

  const result = archiveVerifiedGuestProgress(progress, checkpoint, USER_ID);

  assert.equal(result.progress.p1.notes, "");
  assert.equal(result.progress.p1.bookmarked, true);
});

// Guest edits during migration

test("preserves notes changed during migration", () => {
  const original = {
    p1: entry({ notes: "Original notes" }),
  };

  const current = {
    p1: entry({ notes: "Updated notes" }),
  };

  const result = archiveVerifiedGuestProgress(current, checkpointFor(original), USER_ID);

  assert.equal(result.progress.p1.notes, "Updated notes");

  assert.deepEqual(result.archivedProgressIds, []);
  assert.deepEqual(result.preservedProgressIds, ["p1"]);
});

test("preserves completion changed during migration", () => {
  const original = {
    p1: entry({
      completed: true,
      completedAt: TIMESTAMP,
    }),
  };

  const current = {
    p1: entry({
      completed: true,
      completedAt: "2026-12-07T11:00:00Z",
    }),
  };

  const result = archiveVerifiedGuestProgress(current, checkpointFor(original), USER_ID);

  assert.equal(result.progress.p1.completed, true);

  assert.equal(result.progress.p1.completedAt, "2026-12-07T11:00:00Z");
});

test("preserves newly added bookmarks", () => {
  const original = {
    p1: entry({ completed: true }),
  };

  const current = {
    p1: entry({
      completed: true,
      bookmarked: true,
    }),
  };

  const result = archiveVerifiedGuestProgress(current, checkpointFor(original), USER_ID);

  assert.equal(result.progress.p1.completed, false);
  assert.equal(result.progress.p1.bookmarked, true);
});

test("preserves newly changed revision timestamps", () => {
  const original = {
    p1: entry({
      needsRevision: true,
      lastRevisedAt: TIMESTAMP,
    }),
  };

  const current = {
    p1: entry({
      needsRevision: true,
      lastRevisedAt: "2026-12-07T12:00:00Z",
    }),
  };

  const result = archiveVerifiedGuestProgress(current, checkpointFor(original), USER_ID);

  assert.equal(result.progress.p1.needsRevision, true);

  assert.equal(result.progress.p1.lastRevisedAt, "2026-12-07T12:00:00Z");
});

test("archives unchanged fields while preserving changed notes", () => {
  const original = {
    p1: entry({
      completed: true,
      notes: "Original notes",
    }),
  };

  const current = {
    p1: entry({
      completed: true,
      notes: "New notes",
    }),
  };

  const result = archiveVerifiedGuestProgress(current, checkpointFor(original), USER_ID);

  assert.equal(result.progress.p1.completed, false);
  assert.equal(result.progress.p1.notes, "New notes");

  assert.deepEqual(result.archivedProgressIds, ["p1"]);
  assert.deepEqual(result.preservedProgressIds, ["p1"]);
});

test("preserves problems added after migration planning", () => {
  const original = {
    p1: entry({ completed: true }),
  };

  const current = {
    ...original,
    p2: entry({ bookmarked: true }),
  };

  const result = archiveVerifiedGuestProgress(current, checkpointFor(original), USER_ID);

  assert.equal(Object.hasOwn(result.progress, "p1"), false);
  assert.equal(result.progress.p2.bookmarked, true);
});

// Conflict resolution

test("archives handled guest data after Keep Cloud", () => {
  const guest = {
    p1: entry({ notes: "Guest notes" }),
  };

  const checkpoint = checkpointFor(
    guest,
    DEFAULT_MIGRATION_SELECTION,
    {
      p1: entry({ notes: "Cloud notes" }),
    },
    {
      p1: "keep_cloud",
    },
  );

  const result = archiveVerifiedGuestProgress(guest, checkpoint, USER_ID);

  assert.equal(Object.hasOwn(result.progress, "p1"), false);
  assert.deepEqual(result.archivedProgressIds, ["p1"]);
});

test("archives original guest notes after Merge", () => {
  const guest = {
    p1: entry({ notes: "Guest notes" }),
  };

  const checkpoint = checkpointFor(
    guest,
    DEFAULT_MIGRATION_SELECTION,
    {
      p1: entry({ notes: "Cloud notes" }),
    },
    {
      p1: "merge",
    },
  );

  const result = archiveVerifiedGuestProgress(guest, checkpoint, USER_ID);

  assert.equal(Object.hasOwn(result.progress, "p1"), false);
});

// Safety and verification

test("rejects archival after a failed migration", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const checkpoint = {
    ...checkpointFor(progress),
    status: "failed",
  };

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpoint, USER_ID),
    /before migration verification/,
  );

  assert.equal(progress.p1.completed, true);
});

test("rejects archival while migration is in progress", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const checkpoint = {
    ...checkpointFor(progress),
    status: "in_progress",
  };

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpoint, USER_ID),
    /before migration verification/,
  );
});

test("rejects archival for another account", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpointFor(progress), "different-user"),
    /account does not match/,
  );
});

test("rejects archival when signed out", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpointFor(progress), ""),
    /account does not match/,
  );
});

test("rejects mismatched migration identifiers", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const checkpoint = {
    ...checkpointFor(progress),
    migrationId: "incorrect-id",
  };

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpoint, USER_ID),
    /Invalid migration checkpoint/,
  );
});

test("rejects unsupported checkpoint versions", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const checkpoint = {
    ...checkpointFor(progress),
    version: 99,
  };

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpoint, USER_ID),
    /Invalid migration checkpoint/,
  );
});

test("rejects missing verified problem identifiers", () => {
  const progress = {
    p1: entry({ completed: true }),
    p2: entry({ bookmarked: true }),
  };

  const checkpoint = {
    ...checkpointFor(progress),
    verifiedProgressIds: ["p1"],
  };

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpoint, USER_ID),
    /Invalid verified migration entries/,
  );
});

test("rejects unexpected verified problem identifiers", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const checkpoint = {
    ...checkpointFor(progress),
    verifiedProgressIds: ["unknown-problem"],
  };

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpoint, USER_ID),
    /Invalid verified migration entries/,
  );
});

test("rejects unresolved migration conflicts", () => {
  const progress = {
    p1: entry({ notes: "Guest notes" }),
  };

  const checkpoint = checkpointFor(progress, DEFAULT_MIGRATION_SELECTION, {
    p1: entry({ notes: "Cloud notes" }),
  });

  assert.throws(
    () => archiveVerifiedGuestProgress(progress, checkpoint, USER_ID),
    /unresolved conflicts/,
  );
});

// Repeated archival

test("handles guest entries that are already absent", () => {
  const original = {
    p1: entry({ completed: true }),
  };

  const result = archiveVerifiedGuestProgress({}, checkpointFor(original), USER_ID);

  assert.deepEqual(result.missingProgressIds, ["p1"]);
  assert.deepEqual(result.archivedProgressIds, []);
});

test("repeated archival does not recreate removed progress", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const checkpoint = checkpointFor(progress);

  const first = archiveVerifiedGuestProgress(progress, checkpoint, USER_ID);

  const second = archiveVerifiedGuestProgress(first.progress, checkpoint, USER_ID);

  assert.deepEqual(second.progress, first.progress);
  assert.deepEqual(second.archivedProgressIds, []);
});

test("repeated archival preserves unselected notes", () => {
  const progress = {
    p1: entry({
      completed: true,
      notes: "Keep notes",
    }),
  };

  const checkpoint = checkpointFor(progress, {
    completed: true,
    bookmarked: false,
    needsRevision: false,
    notes: false,
    sheetDrafts: false,
  });

  const first = archiveVerifiedGuestProgress(progress, checkpoint, USER_ID);

  const second = archiveVerifiedGuestProgress(first.progress, checkpoint, USER_ID);

  assert.equal(second.progress.p1.notes, "Keep notes");
  assert.deepEqual(second.archivedProgressIds, []);
});
