import assert from "node:assert/strict";
import { test } from "node:test";

import { MigrationWorkflow } from "../src/lib/migration/migration-workflow.ts";

import {
  MigrationCheckpointRepository,
  RecoverableMigrationService,
} from "../src/lib/migration/checkpoints.ts";

import { GuestArchiveService } from "../src/lib/migration/archive-service.ts";

import { createMigrationPlan } from "../src/lib/migration/migration-service.ts";

import { DEFAULT_MIGRATION_SELECTION } from "../src/lib/migration/types.ts";

const USER_ID = "user-123";
const MIGRATION_ID = "migration-001";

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

function setup(
  guestProgress = {
    p1: entry({
      completed: true,
      notes: "Guest notes",
    }),
  },
  cloudProgress = {},
) {
  const state = {
    userId: USER_ID,
    guest: structuredClone(guestProgress),
    cloud: structuredClone(cloudProgress),
    checkpoints: new Map(),
    receipts: new Map(),
    importedBatches: new Map(),
    importCalls: 0,
    appliedBatches: 0,
    archiveCalls: 0,
    failImport: false,
    failVerification: false,
    failCheckpointWrite: false,
    failArchive: false,
    loseImportResponse: false,
    loseArchiveResponse: false,
  };

  const getAuthenticatedUserId = async () => state.userId;

  const checkpointStorage = {
    async read(userId) {
      const record = state.checkpoints.get(userId);

      return record ? structuredClone(record) : null;
    },

    async write(record) {
      if (state.failCheckpointWrite) {
        throw new Error("Checkpoint write failed.");
      }

      state.checkpoints.set(record.userId, structuredClone(record));
    },
  };

  const adapter = {
    getAuthenticatedUserId,

    async importProgressBatch(migrationId, entries) {
      state.importCalls += 1;

      if (state.failImport) {
        throw new Error("Cloud import failed.");
      }

      const payload = JSON.stringify(entries);

      if (state.importedBatches.has(migrationId)) {
        assert.equal(state.importedBatches.get(migrationId), payload);

        return;
      }

      const stagedCloud = structuredClone(state.cloud);

      for (const item of entries) {
        const existing = Object.hasOwn(stagedCloud, item.problemId)
          ? stagedCloud[item.problemId]
          : null;

        assert.deepEqual(existing, item.expectedCloud);

        stagedCloud[item.problemId] = {
          ...(existing ?? entry()),
          ...item.patch,
        };
      }

      state.cloud = stagedCloud;

      state.importedBatches.set(migrationId, payload);

      state.appliedBatches += 1;

      if (state.loseImportResponse) {
        state.loseImportResponse = false;

        throw new Error("Import response lost.");
      }
    },

    async readProgress() {
      return {
        userId: state.userId,
        progress: state.failVerification ? {} : structuredClone(state.cloud),
      };
    },
  };

  let transactionQueue = Promise.resolve();

  const archiveStorage = {
    runTransaction(operation) {
      const execute = async () => {
        state.archiveCalls += 1;

        let stagedGuest = structuredClone(state.guest);

        const stagedReceipts = structuredClone(state.receipts);

        const result = await operation({
          async readProgress() {
            return structuredClone(stagedGuest);
          },

          async readReceipt(userId, migrationId) {
            const key = JSON.stringify([userId, migrationId]);

            const receipt = stagedReceipts.get(key);

            return receipt ? structuredClone(receipt) : null;
          },

          async writeProgress(progress) {
            stagedGuest = structuredClone(progress);
          },

          async writeReceipt(receipt) {
            if (state.failArchive) {
              throw new Error("Guest archival failed.");
            }

            const key = JSON.stringify([receipt.userId, receipt.migrationId]);

            stagedReceipts.set(key, structuredClone(receipt));
          },
        });

        state.guest = stagedGuest;
        state.receipts = stagedReceipts;

        if (state.loseArchiveResponse) {
          state.loseArchiveResponse = false;

          throw new Error("Archive response lost.");
        }

        return result;
      };

      const result = transactionQueue.then(execute);

      transactionQueue = result.then(
        () => undefined,
        () => undefined,
      );

      return result;
    },
  };

  function createWorkflow() {
    const repository = new MigrationCheckpointRepository(checkpointStorage);

    const migrationService = new RecoverableMigrationService(repository, adapter);

    const archiveService = new GuestArchiveService({
      storage: archiveStorage,
      getAuthenticatedUserId,
    });

    return new MigrationWorkflow({
      repository,
      migrationService,
      archiveService,
      getAuthenticatedUserId,
    });
  }

  function makePlan(selection = DEFAULT_MIGRATION_SELECTION, choices = {}) {
    return createMigrationPlan(
      MIGRATION_ID,
      USER_ID,
      {
        progress: structuredClone(state.guest),
        sheetDrafts: [],
      },
      structuredClone(state.cloud),
      {
        ...selection,
        sheetDrafts: false,
      },
      {
        progress: choices,
        sheets: {},
      },
    );
  }

  return {
    state,
    workflow: createWorkflow(),
    createWorkflow,
    makePlan,
  };
}

// Complete migration workflow

test("imports verifies and archives guest progress", async () => {
  const { workflow, state, makePlan } = setup();

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "completed");
  assert.equal(result.stage, "completed");

  assert.deepEqual(result.verifiedProgressIds, ["p1"]);

  assert.equal(state.cloud.p1.completed, true);
  assert.equal(state.cloud.p1.notes, "Guest notes");

  assert.equal(Object.keys(state.guest).length, 0);
  assert.equal(state.receipts.size, 1);

  assert.equal(state.checkpoints.get(USER_ID).status, "completed");
});

test("preserves unselected guest data", async () => {
  const { workflow, state, makePlan } = setup();

  const plan = makePlan({
    completed: true,
    bookmarked: false,
    needsRevision: false,
    notes: false,
    sheetDrafts: false,
  });

  const result = await workflow.start(plan);

  assert.equal(result.status, "completed");
  assert.equal(state.cloud.p1.completed, true);
  assert.equal(state.cloud.p1.notes, "");
  assert.equal(state.guest.p1.notes, "Guest notes");
  assert.equal(state.guest.p1.completed, false);
});

test("handles an empty migration", async () => {
  const { workflow, state, makePlan } = setup({});

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "completed");
  assert.equal(state.importCalls, 0);
  assert.deepEqual(result.verifiedProgressIds, []);
});

test("resolves conflicts using Keep Cloud", async () => {
  const { workflow, state, makePlan } = setup(
    {
      p1: entry({ notes: "Guest notes" }),
    },
    {
      p1: entry({ notes: "Cloud notes" }),
    },
  );

  const result = await workflow.start(makePlan(DEFAULT_MIGRATION_SELECTION, { p1: "keep_cloud" }));

  assert.equal(result.status, "completed");
  assert.equal(state.cloud.p1.notes, "Cloud notes");
  assert.equal(Object.keys(state.guest).length, 0);
});

test("merges guest and cloud notes", async () => {
  const { workflow, state, makePlan } = setup(
    {
      p1: entry({ notes: "Guest notes" }),
    },
    {
      p1: entry({ notes: "Cloud notes" }),
    },
  );

  const result = await workflow.start(makePlan(DEFAULT_MIGRATION_SELECTION, { p1: "merge" }));

  assert.equal(result.status, "completed");

  assert.match(state.cloud.p1.notes, /Cloud notes/);
  assert.match(state.cloud.p1.notes, /Guest notes/);

  assert.equal(Object.keys(state.guest).length, 0);
});

// Failure and recovery

test("cloud failure prevents guest archival", async () => {
  const { workflow, state, makePlan } = setup();

  state.failImport = true;

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "failed");
  assert.equal(result.stage, "migration");
  assert.equal(state.archiveCalls, 0);
  assert.equal(state.guest.p1.completed, true);
});

test("failed cloud verification prevents archival", async () => {
  const { workflow, state, makePlan } = setup();

  state.failVerification = true;

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "failed");
  assert.equal(state.archiveCalls, 0);
  assert.equal(state.guest.p1.notes, "Guest notes");
});

test("checkpoint failure prevents cloud import", async () => {
  const { workflow, state, makePlan } = setup();

  state.failCheckpointWrite = true;

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "failed");
  assert.equal(state.importCalls, 0);
  assert.equal(state.archiveCalls, 0);
});

test("recovers a failed cloud migration", async () => {
  const { workflow, state, makePlan } = setup();

  state.failImport = true;

  const first = await workflow.start(makePlan());

  assert.equal(first.status, "failed");

  state.failImport = false;

  const retry = await workflow.resume(USER_ID);

  assert.equal(retry.status, "completed");
  assert.equal(state.appliedBatches, 1);
  assert.equal(Object.keys(state.guest).length, 0);
});

test("archival failure returns partially completed", async () => {
  const { workflow, state, makePlan } = setup();

  state.failArchive = true;

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "partially_completed");
  assert.equal(result.stage, "archival");

  assert.deepEqual(result.verifiedProgressIds, ["p1"]);

  assert.equal(state.cloud.p1.completed, true);
  assert.equal(state.guest.p1.completed, true);
  assert.equal(state.receipts.size, 0);
});

test("resumes failed archival without importing again", async () => {
  const { workflow, state, makePlan } = setup();

  state.failArchive = true;

  await workflow.start(makePlan());

  state.failArchive = false;

  const result = await workflow.resume(USER_ID);

  assert.equal(result.status, "completed");
  assert.equal(state.importCalls, 1);
  assert.equal(state.appliedBatches, 1);
  assert.equal(state.receipts.size, 1);
  assert.equal(Object.keys(state.guest).length, 0);
});

test("recovers after workflow recreation", async () => {
  const { workflow, state, makePlan, createWorkflow } = setup();

  state.failArchive = true;

  await workflow.start(makePlan());

  state.failArchive = false;

  const recreated = createWorkflow();

  const result = await recreated.resume(USER_ID);

  assert.equal(result.status, "completed");
  assert.equal(state.importCalls, 1);
  assert.equal(state.receipts.size, 1);
});

test("recovers after a lost cloud import response", async () => {
  const { workflow, state, makePlan } = setup();

  state.loseImportResponse = true;

  const first = await workflow.start(makePlan());

  assert.equal(first.status, "failed");
  assert.equal(state.appliedBatches, 1);
  assert.equal(state.archiveCalls, 0);

  const retry = await workflow.resume(USER_ID);

  assert.equal(retry.status, "completed");
  assert.equal(state.appliedBatches, 1);
  assert.equal(state.receipts.size, 1);
});

test("recovers after a lost archival response", async () => {
  const { workflow, state, makePlan } = setup();

  state.loseArchiveResponse = true;

  const first = await workflow.start(makePlan());

  assert.equal(first.status, "partially_completed");
  assert.equal(state.receipts.size, 1);

  const retry = await workflow.resume(USER_ID);

  assert.equal(retry.status, "completed");
  assert.equal(retry.alreadyArchived, true);
  assert.equal(state.importCalls, 1);
});

// Replay prevention

test("completed workflow does not import progress twice", async () => {
  const { workflow, state, makePlan } = setup();

  await workflow.start(makePlan());

  const result = await workflow.resume(USER_ID);

  assert.equal(result.status, "completed");
  assert.equal(result.alreadyArchived, true);
  assert.equal(state.importCalls, 1);
  assert.equal(state.appliedBatches, 1);
});

test("completed workflow preserves newly created guest data", async () => {
  const { workflow, state, makePlan } = setup();

  await workflow.start(makePlan());

  state.guest.p1 = entry({
    completed: true,
    notes: "New guest notes",
  });

  const result = await workflow.resume(USER_ID);

  assert.equal(result.status, "completed");
  assert.equal(result.alreadyArchived, true);

  assert.equal(state.guest.p1.notes, "New guest notes");
});

test("completed migration does not restore reset cloud progress", async () => {
  const { workflow, state, makePlan } = setup();

  await workflow.start(makePlan());

  // Simulate an authenticated cloud progress reset.
  state.cloud = {};

  const result = await workflow.resume(USER_ID);

  assert.equal(result.status, "completed");
  assert.equal(result.alreadyArchived, true);
  assert.equal(state.importCalls, 1);
  assert.equal(Object.keys(state.cloud).length, 0);
});

// Account and workflow safety

test("rejects migration for another account", async () => {
  const { workflow, state, makePlan } = setup();

  state.userId = "different-user";

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "failed");
  assert.equal(state.importCalls, 0);
  assert.equal(state.archiveCalls, 0);
});

test("rejects migration when signed out", async () => {
  const { workflow, state, makePlan } = setup();

  state.userId = null;

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "failed");
  assert.equal(state.importCalls, 0);
});

test("rejects recovery without a checkpoint", async () => {
  const { workflow, state } = setup();

  const result = await workflow.resume(USER_ID);

  assert.equal(result.status, "failed");

  assert.match(result.error, /No migration checkpoint found/);

  assert.equal(state.importCalls, 0);
});

test("unresolved conflicts prevent migration and archival", async () => {
  const { workflow, state, makePlan } = setup(
    {
      p1: entry({ notes: "Guest notes" }),
    },
    {
      p1: entry({ notes: "Cloud notes" }),
    },
  );

  const result = await workflow.start(makePlan());

  assert.equal(result.status, "failed");
  assert.equal(state.importCalls, 0);
  assert.equal(state.archiveCalls, 0);
});

test("prevents concurrent execution in one workflow instance", async () => {
  const { workflow, state, makePlan } = setup();

  const plan = makePlan();

  const results = await Promise.all([workflow.start(plan), workflow.start(plan)]);

  assert.equal(results.filter((result) => result.status === "completed").length, 1);

  assert.equal(results.filter((result) => result.status === "failed").length, 1);

  assert.equal(state.appliedBatches, 1);
});
