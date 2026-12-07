import assert from "node:assert/strict";
import { test } from "node:test";

import {
  detectGuestData,
  normalizeGuestProgress,
  normalizeProgressEntry,
  normalizeSheetDrafts,
  summarizeGuestData,
  hasGuestData,
} from "../src/lib/migration/guest-data.ts";

import {
  detectProgressConflicts,
  resolveProgressConflict,
  mergeNotes,
  createProgressPatch,
} from "../src/lib/migration/conflicts.ts";

import { DEFAULT_MIGRATION_SELECTION } from "../src/lib/migration/types.ts";

const selection = { ...DEFAULT_MIGRATION_SELECTION };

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

// Guest data detection and validation

test("empty guest data does not require migration", async () => {
  const data = await detectGuestData({
    readProgress: async () => ({}),
  });

  assert.equal(hasGuestData(data), false);
});

test("detects guest progress without modifying original data", async () => {
  const original = {
    p1: entry({ completed: true, notes: "Two pointers" }),
  };

  const snapshot = structuredClone(original);

  const data = await detectGuestData({
    readProgress: async () => original,
  });

  assert.equal(data.progress.p1.completed, true);
  assert.deepEqual(original, snapshot);
});

test("normalizes legacy progress entries", () => {
  const result = normalizeProgressEntry({
    completed: true,
  });

  assert.deepEqual(result, entry({ completed: true }));
});

test("rejects invalid boolean fields", () => {
  assert.throws(() => normalizeProgressEntry({ completed: "yes" }), /Invalid progress field/);
});

test("rejects invalid notes", () => {
  assert.throws(() => normalizeProgressEntry({ notes: 123 }), /Invalid guest notes/);
});

test("rejects invalid timestamps", () => {
  assert.throws(
    () => normalizeProgressEntry({ completedAt: "invalid" }),
    /Invalid progress timestamp/,
  );
});

test("rejects invalid progress containers", () => {
  assert.throws(() => normalizeGuestProgress(null));
  assert.throws(() => normalizeGuestProgress([]));
});

test("rejects unsafe problem identifiers", () => {
  const unsafe = JSON.parse('{"__proto__":{"completed":true}}');

  assert.throws(() => normalizeGuestProgress(unsafe), /Invalid guest problem identifier/);
});

test("ignores entries containing only default values", () => {
  const progress = normalizeGuestProgress({
    p1: entry(),
    p2: entry({ bookmarked: true }),
  });

  assert.deepEqual(Object.keys(progress), ["p2"]);
});

test("correctly summarizes guest progress", () => {
  const data = {
    progress: {
      p1: entry({
        completed: true,
        bookmarked: true,
        notes: "Binary search",
      }),
      p2: entry({
        needsRevision: true,
        bookmarked: true,
      }),
    },
    sheetDrafts: [],
  };

  assert.deepEqual(summarizeGuestData(data), {
    totalProblems: 2,
    completed: 1,
    bookmarked: 2,
    needsRevision: 1,
    notes: 1,
    sheetDrafts: 0,
  });
});

test("detects optional sheet drafts", async () => {
  const draft = {
    id: "sheet-1",
    title: "Practice Sheet",
    content: { problems: ["p1"] },
    updatedAt: "2026-12-07T10:00:00Z",
  };

  const data = await detectGuestData({
    readProgress: async () => ({}),
    readSheetDrafts: async () => [draft],
  });

  assert.equal(hasGuestData(data), true);
  assert.equal(summarizeGuestData(data).sheetDrafts, 1);
  assert.deepEqual(data.sheetDrafts[0], draft);
  assert.notEqual(data.sheetDrafts[0].content, draft.content);
});

test("rejects duplicate sheet identifiers", () => {
  const draft = {
    id: "sheet-1",
    title: "Practice Sheet",
    content: {},
    updatedAt: "2026-12-07T10:00:00Z",
  };

  assert.throws(() => normalizeSheetDrafts([draft, draft]), /Duplicate guest sheet identifier/);
});

test("propagates storage failures instead of treating them as empty data", async () => {
  await assert.rejects(
    () =>
      detectGuestData({
        readProgress: async () => {
          throw new Error("Storage unavailable");
        },
      }),
    /Storage unavailable/,
  );
});

// Conflict detection and resolution

test("does not report conflicts for identical entries", () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  assert.equal(detectProgressConflicts(progress, progress, selection).length, 0);
});

test("does not report conflicts for new guest problems", () => {
  const conflicts = detectProgressConflicts({ p1: entry({ completed: true }) }, {}, selection);

  assert.equal(conflicts.length, 0);
});

test("detects differences between guest and cloud progress", () => {
  const conflicts = detectProgressConflicts(
    { p1: entry({ completed: true, notes: "Guest" }) },
    { p1: entry({ bookmarked: true, notes: "Cloud" }) },
    selection,
  );

  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].problemId, "p1");
  assert.ok(conflicts[0].conflictingFields.includes("completed"));
  assert.ok(conflicts[0].conflictingFields.includes("notes"));
});

test("ignores conflicts in unselected fields", () => {
  const conflicts = detectProgressConflicts(
    { p1: entry({ notes: "Guest" }) },
    { p1: entry({ notes: "Cloud" }) },
    { ...selection, notes: false },
  );

  assert.equal(conflicts.length, 0);
});

function sampleConflict() {
  return {
    problemId: "p1",
    local: entry({
      completed: true,
      notes: "Guest notes",
      completedAt: "2026-12-07T10:00:00Z",
    }),
    cloud: entry({
      bookmarked: true,
      needsRevision: true,
      notes: "Cloud notes",
    }),
    conflictingFields: ["completed", "completedAt", "bookmarked", "needsRevision", "notes"],
  };
}

test("Keep Cloud preserves existing account data", () => {
  const conflict = sampleConflict();

  const result = resolveProgressConflict(conflict, "keep_cloud", selection);

  assert.deepEqual(result, conflict.cloud);
  assert.notEqual(result, conflict.cloud);
});

test("Keep Local imports selected guest data", () => {
  const conflict = sampleConflict();

  const result = resolveProgressConflict(conflict, "keep_local", selection);

  assert.deepEqual(result, conflict.local);
});

test("Keep Local preserves unselected cloud fields", () => {
  const result = resolveProgressConflict(sampleConflict(), "keep_local", {
    ...selection,
    bookmarked: false,
    notes: false,
  });

  assert.equal(result.completed, true);
  assert.equal(result.bookmarked, true);
  assert.equal(result.notes, "Cloud notes");
});

test("Merge preserves compatible guest and cloud progress", () => {
  const result = resolveProgressConflict(sampleConflict(), "merge", selection);

  assert.equal(result.completed, true);
  assert.equal(result.bookmarked, true);
  assert.equal(result.needsRevision, true);
  assert.ok(result.notes.includes("Guest notes"));
  assert.ok(result.notes.includes("Cloud notes"));
});

test("Merge does not modify either original entry", () => {
  const conflict = sampleConflict();
  const original = structuredClone(conflict);

  resolveProgressConflict(conflict, "merge", selection);

  assert.deepEqual(conflict, original);
});

test("identical notes are not duplicated", () => {
  assert.equal(mergeNotes("Same notes", "Same notes"), "Same notes");
});

test("empty guest notes preserve cloud notes", () => {
  assert.equal(mergeNotes("", "Cloud notes"), "Cloud notes");
});

test("empty cloud notes preserve guest notes", () => {
  assert.equal(mergeNotes("Guest notes", ""), "Guest notes");
});

test("oversized merged notes are rejected without truncation", () => {
  assert.throws(
    () => mergeNotes("a".repeat(1500), "b".repeat(1500)),
    /Merged notes exceed 2000 characters/,
  );
});

test("progress patch contains only selected fields", () => {
  const patch = createProgressPatch(
    entry({
      completed: true,
      bookmarked: true,
      notes: "Private notes",
    }),
    {
      completed: false,
      bookmarked: true,
      needsRevision: false,
      notes: false,
      sheetDrafts: false,
    },
  );

  assert.deepEqual(patch, {
    bookmarked: true,
  });
});
