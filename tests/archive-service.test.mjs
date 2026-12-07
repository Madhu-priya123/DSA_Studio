import assert from "node:assert/strict";
import { test } from "node:test";

import { GuestArchiveService } from "../src/lib/migration/archive-service.ts";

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

function checkpointFor(progress, selection = DEFAULT_MIGRATION_SELECTION) {
  const plan = createMigrationPlan(
    MIGRATION_ID,
    USER_ID,
    {
      progress,
      sheetDrafts: [],
    },
    {},
    {
      ...selection,
      sheetDrafts: false,
    },
    {
      progress: {},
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

function setup(initialProgress = {}) {
  const state = {
    userId: USER_ID,
    progress: structuredClone(initialProgress),
    receipts: new Map(),
    transactionCalls: 0,
    progressWrites: 0,
    receiptWrites: 0,
    failRead: false,
    failProgressWrite: false,
    failReceiptWrite: false,
    failCommit: false,
    loseCommitResponse: false,
    switchAccountOnReceipt: false,
  };

  let queue = Promise.resolve();

  const storage = {
    runTransaction(operation) {
      const execute = async () => {
        state.transactionCalls += 1;

        let stagedProgress = structuredClone(state.progress);

        const stagedReceipts = structuredClone(state.receipts);

        const transaction = {
          async readProgress() {
            if (state.failRead) {
              throw new Error("Storage read failed.");
            }

            return structuredClone(stagedProgress);
          },

          async readReceipt(userId, migrationId) {
            const key = JSON.stringify([userId, migrationId]);

            const receipt = stagedReceipts.get(key);

            return receipt ? structuredClone(receipt) : null;
          },

          async writeProgress(progress) {
            if (state.failProgressWrite) {
              throw new Error("Progress write failed.");
            }

            state.progressWrites += 1;

            stagedProgress = structuredClone(progress);
          },

          async writeReceipt(receipt) {
            if (state.failReceiptWrite) {
              throw new Error("Receipt write failed.");
            }

            state.receiptWrites += 1;

            const key = JSON.stringify([receipt.userId, receipt.migrationId]);

            stagedReceipts.set(key, structuredClone(receipt));

            if (state.switchAccountOnReceipt) {
              state.userId = "different-user";
            }
          },
        };

        const result = await operation(transaction);

        if (state.failCommit) {
          throw new Error("Transaction commit failed.");
        }

        // Commit both staged changes together.
        state.progress = stagedProgress;
        state.receipts = stagedReceipts;

        if (state.loseCommitResponse) {
          state.loseCommitResponse = false;

          throw new Error("Commit response lost.");
        }

        return result;
      };

      // Serialize transactions in this mock storage.
      const result = queue.then(execute);

      queue = result.then(
        () => undefined,
        () => undefined,
      );

      return result;
    },
  };

  const dependencies = {
    storage,

    async getAuthenticatedUserId() {
      return state.userId;
    },
  };

  const service = new GuestArchiveService(dependencies);

  return {
    state,
    storage,
    dependencies,
    service,
  };
}

// Successful archival

test("archives verified progress and saves a receipt", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "completed");
  assert.equal(result.alreadyArchived, false);

  assert.deepEqual(result.receipt.archivedProgressIds, ["p1"]);

  assert.equal(Object.keys(state.progress).length, 0);
  assert.equal(state.receipts.size, 1);
});

test("receipt belongs to the correct migration and account", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service } = setup(progress);

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.receipt.userId, USER_ID);

  assert.equal(result.receipt.migrationId, MIGRATION_ID);

  assert.ok(Number.isFinite(Date.parse(result.receipt.archivedAt)));
});

test("preserves unselected guest categories", async () => {
  const progress = {
    p1: entry({
      completed: true,
      notes: "Keep these notes",
    }),
  };

  const { service, state } = setup(progress);

  const checkpoint = checkpointFor(progress, {
    completed: true,
    bookmarked: false,
    needsRevision: false,
    notes: false,
    sheetDrafts: false,
  });

  const result = await service.archive(checkpoint);

  assert.equal(result.status, "completed");
  assert.equal(state.progress.p1.completed, false);

  assert.equal(state.progress.p1.notes, "Keep these notes");
});

test("preserves guest edits made before archival", async () => {
  const original = {
    p1: entry({
      completed: true,
      notes: "Original notes",
    }),
  };

  const current = {
    p1: entry({
      completed: true,
      notes: "Updated notes",
    }),
  };

  const { service, state } = setup(current);

  const result = await service.archive(checkpointFor(original));

  assert.equal(result.status, "completed");
  assert.equal(state.progress.p1.completed, false);
  assert.equal(state.progress.p1.notes, "Updated notes");
});

test("empty migrations save a receipt without writing progress", async () => {
  const { service, state } = setup();

  const result = await service.archive(checkpointFor({}));

  assert.equal(result.status, "completed");
  assert.equal(state.progressWrites, 0);
  assert.equal(state.receipts.size, 1);
});

// Duplicate archival prevention

test("does not archive the same migration twice", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  const checkpoint = checkpointFor(progress);

  const first = await service.archive(checkpoint);
  const second = await service.archive(checkpoint);

  assert.equal(first.status, "completed");
  assert.equal(second.status, "completed");
  assert.equal(second.alreadyArchived, true);

  assert.equal(state.progressWrites, 1);
  assert.equal(state.receiptWrites, 1);

  assert.deepEqual(second.receipt, first.receipt);
});

test("repeated archival preserves newly created guest progress", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  const checkpoint = checkpointFor(progress);

  await service.archive(checkpoint);

  // The guest solves the same problem again.
  state.progress.p1 = entry({
    completed: true,
  });

  const result = await service.archive(checkpoint);

  assert.equal(result.alreadyArchived, true);
  assert.equal(state.progress.p1.completed, true);
  assert.equal(state.progressWrites, 1);
});

test("receipt survives recreation of the service instance", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state, dependencies } = setup(progress);

  const checkpoint = checkpointFor(progress);

  await service.archive(checkpoint);

  const recreatedService = new GuestArchiveService(dependencies);

  const result = await recreatedService.archive(checkpoint);

  assert.equal(result.status, "completed");
  assert.equal(result.alreadyArchived, true);
  assert.equal(state.progressWrites, 1);
});

test("serialized concurrent transactions archive only once", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  const checkpoint = checkpointFor(progress);

  const results = await Promise.all([service.archive(checkpoint), service.archive(checkpoint)]);

  assert.ok(results.every((result) => result.status === "completed"));

  assert.equal(results.filter((result) => result.alreadyArchived).length, 1);

  assert.equal(state.progressWrites, 1);
  assert.equal(state.receipts.size, 1);
});

// Transaction rollback

test("storage read failure preserves guest progress", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  state.failRead = true;

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "failed");
  assert.match(result.error, /Storage read failed/);

  assert.deepEqual(state.progress, progress);
  assert.equal(state.receipts.size, 0);
});

test("progress write failure prevents receipt creation", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  state.failProgressWrite = true;

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "failed");
  assert.match(result.error, /Progress write failed/);

  assert.deepEqual(state.progress, progress);
  assert.equal(state.receipts.size, 0);
});

test("receipt write failure rolls back staged progress changes", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  state.failReceiptWrite = true;

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "failed");
  assert.match(result.error, /Receipt write failed/);

  assert.deepEqual(state.progress, progress);
  assert.equal(state.receipts.size, 0);
});

test("commit failure rolls back progress and receipt", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  state.failCommit = true;

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "failed");
  assert.match(result.error, /Transaction commit failed/);

  assert.deepEqual(state.progress, progress);
  assert.equal(state.receipts.size, 0);
});

test("failed archival can be retried safely", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  const checkpoint = checkpointFor(progress);

  state.failReceiptWrite = true;

  const first = await service.archive(checkpoint);

  assert.equal(first.status, "failed");

  state.failReceiptWrite = false;

  const retry = await service.archive(checkpoint);

  assert.equal(retry.status, "completed");
  assert.equal(retry.alreadyArchived, false);

  assert.equal(Object.keys(state.progress).length, 0);
  assert.equal(state.receipts.size, 1);
});

test("recovers safely after a lost commit response", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  const checkpoint = checkpointFor(progress);

  state.loseCommitResponse = true;

  const first = await service.archive(checkpoint);

  assert.equal(first.status, "failed");
  assert.equal(state.receipts.size, 1);

  const retry = await service.archive(checkpoint);

  assert.equal(retry.status, "completed");
  assert.equal(retry.alreadyArchived, true);
  assert.equal(state.progressWrites, 1);
});

// Account and checkpoint safety

test("rejects archival for another account", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  state.userId = "different-user";

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "failed");
  assert.match(result.error, /account does not match/);

  assert.equal(state.transactionCalls, 0);
  assert.deepEqual(state.progress, progress);
});

test("rejects archival when signed out", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  state.userId = null;

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "failed");
  assert.equal(state.transactionCalls, 0);
  assert.deepEqual(state.progress, progress);
});

test("rejects archival before migration verification", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  const checkpoint = {
    ...checkpointFor(progress),
    status: "failed",
  };

  const result = await service.archive(checkpoint);

  assert.equal(result.status, "failed");
  assert.match(result.error, /before migration verification/);

  assert.equal(state.transactionCalls, 0);
  assert.deepEqual(state.progress, progress);
});

test("rolls back archival after an account switch", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  state.switchAccountOnReceipt = true;

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "failed");
  assert.match(result.error, /account does not match/);

  assert.deepEqual(state.progress, progress);
  assert.equal(state.receipts.size, 0);
});

test("rejects a receipt belonging to another account", async () => {
  const progress = {
    p1: entry({ completed: true }),
  };

  const { service, state } = setup(progress);

  state.receipts.set(JSON.stringify([USER_ID, MIGRATION_ID]), {
    userId: "different-user",
    migrationId: MIGRATION_ID,
    archivedProgressIds: ["p1"],
    preservedProgressIds: [],
    missingProgressIds: [],
    archivedAt: TIMESTAMP,
  });

  const result = await service.archive(checkpointFor(progress));

  assert.equal(result.status, "failed");
  assert.match(result.error, /Invalid guest archive receipt/);

  assert.deepEqual(state.progress, progress);
  assert.equal(state.progressWrites, 0);
});
