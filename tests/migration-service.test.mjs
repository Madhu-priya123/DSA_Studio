import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createMigrationPlan,
  executeMigrationPlan,
  verifyProgressPatch,
} from "../src/lib/migration/migration-service.ts";

import { DEFAULT_MIGRATION_SELECTION } from "../src/lib/migration/types.ts";

const USER_ID = "user-123";
const MIGRATION_ID = "migration-001";

const selection = {
  ...DEFAULT_MIGRATION_SELECTION,
  sheetDrafts: false,
};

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

function guestData(progress = {}) {
  return {
    progress,
    sheetDrafts: [],
  };
}

function planFor(progress, cloud = {}, choices = {}, selected = selection) {
  return createMigrationPlan(MIGRATION_ID, USER_ID, guestData(progress), cloud, selected, {
    progress: choices,
    sheets: {},
  });
}

function mockAdapter(initialProgress = {}) {
  let progress = structuredClone(initialProgress);
  const imported = new Map();

  const state = {
    userId: USER_ID,
    importCalls: 0,
    appliedBatches: 0,
  };

  return {
    state,

    async getAuthenticatedUserId() {
      return state.userId;
    },

    async importProgressBatch(migrationId, entries) {
      state.importCalls += 1;

      if (state.userId !== USER_ID) {
        throw new Error("Unauthorized account.");
      }

      const payload = JSON.stringify(entries);

      if (imported.has(migrationId)) {
        if (imported.get(migrationId) !== payload) {
          throw new Error("Migration identifier reused.");
        }

        return;
      }

      const next = structuredClone(progress);

      for (const item of entries) {
        const current = Object.hasOwn(next, item.problemId) ? next[item.problemId] : null;

        assert.deepEqual(current, item.expectedCloud, "Cloud progress changed after planning.");

        next[item.problemId] = {
          ...entry(),
          ...current,
          ...item.patch,
        };
      }

      progress = next;
      imported.set(migrationId, payload);
      state.appliedBatches += 1;
    },

    async readProgress() {
      return {
        userId: state.userId,
        progress: structuredClone(progress),
      };
    },
  };
}

// Migration planning

test("creates a plan for new guest progress", () => {
  const plan = planFor({
    p1: entry({ completed: true }),
  });

  assert.equal(plan.entries.length, 1);
  assert.equal(plan.entries[0].problemId, "p1");
  assert.equal(plan.entries[0].patch.completed, true);
  assert.equal(plan.entries[0].expectedCloud, null);
});

test("empty guest data produces an empty plan", () => {
  const plan = planFor({});

  assert.equal(plan.entries.length, 0);
  assert.equal(plan.unresolvedConflicts.length, 0);
});

test("requires valid migration and account identifiers", () => {
  assert.throws(
    () =>
      createMigrationPlan("", USER_ID, guestData(), {}, selection, { progress: {}, sheets: {} }),
    /identifiers are required/,
  );
});

test("includes only selected progress categories", () => {
  const plan = planFor(
    {
      p1: entry({
        completed: true,
        bookmarked: true,
        notes: "Private notes",
      }),
    },
    {},
    {},
    {
      completed: false,
      bookmarked: true,
      needsRevision: false,
      notes: false,
      sheetDrafts: false,
    },
  );

  assert.deepEqual(plan.entries[0].patch, {
    bookmarked: true,
  });
});

test("does not create empty records for unselected data", () => {
  const plan = planFor(
    { p1: entry({ notes: "Guest notes" }) },
    {},
    {},
    {
      completed: true,
      bookmarked: false,
      needsRevision: false,
      notes: false,
      sheetDrafts: false,
    },
  );

  assert.equal(plan.entries.length, 0);
});

test("reports unresolved progress conflicts", () => {
  const plan = planFor({ p1: entry({ notes: "Guest" }) }, { p1: entry({ notes: "Cloud" }) });

  assert.equal(plan.unresolvedConflicts.length, 1);
  assert.equal(plan.entries.length, 0);
});

test("Keep Cloud preserves account progress in the plan", () => {
  const cloud = {
    p1: entry({ notes: "Cloud notes" }),
  };

  const plan = planFor({ p1: entry({ notes: "Guest notes" }) }, cloud, { p1: "keep_cloud" });

  assert.equal(plan.entries[0].patch.notes, "Cloud notes");
  assert.deepEqual(plan.entries[0].expectedCloud, cloud.p1);
});

test("Keep Local includes guest progress in the plan", () => {
  const plan = planFor(
    { p1: entry({ notes: "Guest notes" }) },
    { p1: entry({ notes: "Cloud notes" }) },
    { p1: "keep_local" },
  );

  assert.equal(plan.entries[0].patch.notes, "Guest notes");
});

test("Merge includes both guest and cloud notes", () => {
  const plan = planFor(
    { p1: entry({ notes: "Guest notes" }) },
    { p1: entry({ notes: "Cloud notes" }) },
    { p1: "merge" },
  );

  assert.ok(plan.entries[0].patch.notes.includes("Guest notes"));
  assert.ok(plan.entries[0].patch.notes.includes("Cloud notes"));
});

test("rejects notes exceeding the cloud limit", () => {
  assert.throws(
    () =>
      planFor({
        p1: entry({ notes: "a".repeat(2001) }),
      }),
    /exceed 2000 characters/,
  );
});

test("preserves independent guest and cloud snapshots", () => {
  const guest = {
    p1: entry({ notes: "Guest notes" }),
  };

  const cloud = {
    p1: entry({ notes: "Cloud notes" }),
  };

  const plan = planFor(guest, cloud, {
    p1: "keep_local",
  });

  guest.p1.notes = "Changed guest";
  cloud.p1.notes = "Changed cloud";

  assert.equal(plan.entries[0].guestSnapshot.notes, "Guest notes");

  assert.equal(plan.entries[0].expectedCloud.notes, "Cloud notes");
});

test("rejects unsupported selected sheet drafts", () => {
  assert.throws(
    () =>
      createMigrationPlan(
        MIGRATION_ID,
        USER_ID,
        {
          progress: {},
          sheetDrafts: [
            {
              id: "sheet-1",
              title: "Guest sheet",
              content: {},
              updatedAt: "2026-12-07T10:00:00Z",
            },
          ],
        },
        {},
        { ...selection, sheetDrafts: true },
        { progress: {}, sheets: {} },
      ),
    /Sheet draft migration is not available/,
  );
});

// Migration execution

test("successfully imports and verifies guest progress", async () => {
  const adapter = mockAdapter();

  const plan = planFor({
    p1: entry({ completed: true }),
    p2: entry({ bookmarked: true }),
  });

  const result = await executeMigrationPlan(plan, adapter);

  assert.equal(result.status, "completed");
  assert.deepEqual(result.verifiedProgressIds, ["p1", "p2"]);
  assert.equal(adapter.state.appliedBatches, 1);

  const persisted = await adapter.readProgress();

  assert.equal(persisted.progress.p1.completed, true);
  assert.equal(persisted.progress.p2.bookmarked, true);
});

test("empty plans do not trigger cloud imports", async () => {
  const adapter = mockAdapter();

  const result = await executeMigrationPlan(planFor({}), adapter);

  assert.equal(result.status, "completed");
  assert.equal(adapter.state.importCalls, 0);
});

test("blocks migration when conflicts remain unresolved", async () => {
  const adapter = mockAdapter();

  const plan = planFor({ p1: entry({ notes: "Guest" }) }, { p1: entry({ notes: "Cloud" }) });

  const result = await executeMigrationPlan(plan, adapter);

  assert.equal(result.status, "failed");
  assert.match(result.error, /Resolve all migration conflicts/);
  assert.equal(adapter.state.importCalls, 0);
});

test("blocks migration into a different account", async () => {
  const adapter = mockAdapter();
  adapter.state.userId = "different-user";

  const result = await executeMigrationPlan(planFor({ p1: entry({ completed: true }) }), adapter);

  assert.equal(result.status, "failed");
  assert.match(result.error, /does not match/);
  assert.equal(adapter.state.importCalls, 0);
});

test("blocks migration when the user is signed out", async () => {
  const adapter = mockAdapter();
  adapter.state.userId = null;

  const result = await executeMigrationPlan(planFor({ p1: entry({ completed: true }) }), adapter);

  assert.equal(result.status, "failed");
  assert.equal(adapter.state.importCalls, 0);
});

test("handles network failures without modifying guest data", async () => {
  const adapter = mockAdapter();

  adapter.importProgressBatch = async () => {
    throw new Error("Network unavailable");
  };

  const guest = {
    p1: entry({ completed: true, notes: "Guest notes" }),
  };

  const original = structuredClone(guest);

  const result = await executeMigrationPlan(planFor(guest), adapter);

  assert.equal(result.status, "failed");
  assert.match(result.error, /Network unavailable/);
  assert.deepEqual(result.verifiedProgressIds, []);
  assert.deepEqual(guest, original);
});

test("rejects verification from another account", async () => {
  const adapter = mockAdapter();

  adapter.readProgress = async () => ({
    userId: "different-user",
    progress: {},
  });

  const result = await executeMigrationPlan(planFor({ p1: entry({ completed: true }) }), adapter);

  assert.equal(result.status, "failed");
  assert.match(result.error, /different account/);
});

test("rejects missing persisted progress", async () => {
  const adapter = mockAdapter();

  adapter.readProgress = async () => ({
    userId: USER_ID,
    progress: {},
  });

  const result = await executeMigrationPlan(planFor({ p1: entry({ completed: true }) }), adapter);

  assert.equal(result.status, "failed");
  assert.match(result.error, /Cloud verification failed/);
});

test("rejects incorrectly persisted progress", async () => {
  const adapter = mockAdapter();

  adapter.readProgress = async () => ({
    userId: USER_ID,
    progress: {
      p1: entry({ completed: false }),
    },
  });

  const result = await executeMigrationPlan(planFor({ p1: entry({ completed: true }) }), adapter);

  assert.equal(result.status, "failed");
  assert.deepEqual(result.verifiedProgressIds, []);
});

test("detects account changes during verification", async () => {
  const adapter = mockAdapter();
  const originalRead = adapter.readProgress;

  adapter.readProgress = async () => {
    const persisted = await originalRead();
    adapter.state.userId = "different-user";
    return persisted;
  };

  const result = await executeMigrationPlan(planFor({ p1: entry({ completed: true }) }), adapter);

  assert.equal(result.status, "failed");
  assert.match(result.error, /account changed/);
});

test("preserves unselected cloud fields during import", async () => {
  const cloud = {
    p1: entry({ notes: "Existing cloud notes" }),
  };

  const adapter = mockAdapter(cloud);

  const plan = planFor(
    { p1: entry({ completed: true, notes: "Guest notes" }) },
    cloud,
    { p1: "keep_local" },
    { ...selection, notes: false },
  );

  const result = await executeMigrationPlan(plan, adapter);

  assert.equal(result.status, "completed");

  const persisted = await adapter.readProgress();

  assert.equal(persisted.progress.p1.completed, true);
  assert.equal(persisted.progress.p1.notes, "Existing cloud notes");
});

test("mock adapter rejects stale cloud snapshots", async () => {
  const adapter = mockAdapter({
    p1: entry({ notes: "New cloud edit" }),
  });

  const plan = planFor({ p1: entry({ completed: true }) }, {});

  const result = await executeMigrationPlan(plan, adapter);

  assert.equal(result.status, "failed");
  assert.equal(adapter.state.appliedBatches, 0);

  const persisted = await adapter.readProgress();

  assert.equal(persisted.progress.p1.notes, "New cloud edit");
});

test("retrying the same plan does not duplicate merged notes", async () => {
  const cloud = {
    p1: entry({ notes: "Cloud notes" }),
  };

  const adapter = mockAdapter(cloud);

  const plan = planFor({ p1: entry({ notes: "Guest notes" }) }, cloud, { p1: "merge" });

  const first = await executeMigrationPlan(plan, adapter);
  const second = await executeMigrationPlan(plan, adapter);

  assert.equal(first.status, "completed");
  assert.equal(second.status, "completed");
  assert.equal(adapter.state.appliedBatches, 1);

  const persisted = await adapter.readProgress();

  assert.equal(persisted.progress.p1.notes.split("Guest notes").length - 1, 1);
});

test("retry succeeds after a lost import response", async () => {
  const adapter = mockAdapter();
  const originalImport = adapter.importProgressBatch;

  let loseResponse = true;

  adapter.importProgressBatch = async (...args) => {
    await originalImport(...args);

    if (loseResponse) {
      loseResponse = false;
      throw new Error("Response lost");
    }
  };

  const plan = planFor({
    p1: entry({ completed: true }),
  });

  const first = await executeMigrationPlan(plan, adapter);
  const retry = await executeMigrationPlan(plan, adapter);

  assert.equal(first.status, "failed");
  assert.equal(retry.status, "completed");
  assert.equal(adapter.state.appliedBatches, 1);
});

// Verification helpers

test("verifies equivalent timestamp representations", () => {
  assert.equal(
    verifyProgressPatch(
      entry({
        completedAt: "2026-12-07T10:00:00.000Z",
      }),
      {
        completedAt: "2026-12-07T10:00:00Z",
      },
    ),
    true,
  );
});

test("verification ignores unselected fields", () => {
  assert.equal(
    verifyProgressPatch(
      entry({
        completed: true,
        notes: "Existing notes",
      }),
      { completed: true },
    ),
    true,
  );
});

test("verification rejects missing records", () => {
  assert.equal(verifyProgressPatch(undefined, { completed: true }), false);
});
