import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MigrationCheckpointRepository,
  RecoverableMigrationService,
} from "../src/lib/migration/checkpoints.ts";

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

function makePlan(userId = USER_ID, migrationId = MIGRATION_ID) {
  return createMigrationPlan(
    migrationId,
    userId,
    {
      progress: {
        p1: entry({
          completed: true,
          notes: "Guest notes",
        }),
      },
      sheetDrafts: [],
    },
    {},
    {
      ...DEFAULT_MIGRATION_SELECTION,
      sheetDrafts: false,
    },
    {
      progress: {},
      sheets: {},
    },
  );
}

function memoryStorage() {
  const records = new Map();

  return {
    records,

    async read(userId) {
      const record = records.get(userId);

      return record ? structuredClone(record) : null;
    },

    async write(record) {
      records.set(record.userId, structuredClone(record));
    },
  };
}

function mockAdapter() {
  const progress = {};
  const imported = new Map();

  const state = {
    userId: USER_ID,
    importCalls: 0,
    appliedBatches: 0,
    failImport: false,
    loseResponse: false,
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

      if (state.failImport) {
        throw new Error("Network unavailable.");
      }

      const payload = JSON.stringify(entries);

      if (imported.has(migrationId)) {
        if (imported.get(migrationId) !== payload) {
          throw new Error("Migration identifier reused.");
        }

        return;
      }

      for (const item of entries) {
        assert.deepEqual(progress[item.problemId] ?? null, item.expectedCloud);
      }

      for (const item of entries) {
        progress[item.problemId] = {
          ...entry(),
          ...progress[item.problemId],
          ...item.patch,
        };
      }

      imported.set(migrationId, payload);
      state.appliedBatches += 1;

      if (state.loseResponse) {
        state.loseResponse = false;
        throw new Error("Import response lost.");
      }
    },

    async readProgress() {
      return {
        userId: state.userId,
        progress: structuredClone(progress),
      };
    },
  };
}

function setup() {
  const storage = memoryStorage();

  const repository = new MigrationCheckpointRepository(storage);

  const adapter = mockAdapter();

  const service = new RecoverableMigrationService(repository, adapter);

  return {
    storage,
    repository,
    adapter,
    service,
  };
}

// Checkpoint repository tests

test("returns null when no checkpoint exists", async () => {
  const { repository } = setup();

  assert.equal(await repository.get(USER_ID), null);
});

test("initializes a checkpoint with not_started status", async () => {
  const { repository } = setup();

  const record = await repository.initialize(makePlan());

  assert.equal(record.status, "not_started");
  assert.equal(record.version, 1);
  assert.equal(record.userId, USER_ID);
  assert.equal(record.migrationId, MIGRATION_ID);
  assert.deepEqual(record.verifiedProgressIds, []);
  assert.deepEqual(record.verifiedSheetIds, []);
});

test("stores the complete original migration plan", async () => {
  const { repository } = setup();

  const plan = makePlan();

  await repository.initialize(plan);

  const stored = await repository.get(USER_ID);

  assert.deepEqual(stored.plan, plan);
});

test("checkpoint initialization is idempotent", async () => {
  const { repository } = setup();

  const plan = makePlan();

  const first = await repository.initialize(plan);
  const second = await repository.initialize(plan);

  assert.deepEqual(first, second);
});

test("rejects a different migration when a checkpoint exists", async () => {
  const { repository } = setup();

  await repository.initialize(makePlan());

  await assert.rejects(
    repository.initialize(makePlan(USER_ID, "migration-002")),
    /existing migration checkpoint/,
  );
});

test("rejects changes to an already approved plan", async () => {
  const { repository } = setup();

  const plan = makePlan();

  await repository.initialize(plan);

  plan.entries[0].patch.notes = "Changed notes";

  await assert.rejects(repository.initialize(plan), /existing migration checkpoint/);
});

test("isolates checkpoints belonging to different accounts", async () => {
  const { repository } = setup();

  await repository.initialize(makePlan());

  await repository.initialize(makePlan("user-456", "migration-002"));

  const first = await repository.get(USER_ID);
  const second = await repository.get("user-456");

  assert.equal(first.userId, USER_ID);
  assert.equal(second.userId, "user-456");

  assert.notEqual(first.migrationId, second.migrationId);
});

test("stored plans are protected from caller mutations", async () => {
  const { repository } = setup();

  const plan = makePlan();

  const record = await repository.initialize(plan);

  plan.entries[0].patch.notes = "Changed input";
  record.plan.entries[0].patch.notes = "Changed output";

  const stored = await repository.get(USER_ID);

  assert.equal(stored.plan.entries[0].patch.notes, "Guest notes");
});

test("rejects checkpoints with mismatched account ownership", async () => {
  const { repository, storage } = setup();

  const record = await repository.initialize(makePlan());

  storage.records.set(USER_ID, {
    ...record,
    userId: "different-user",
  });

  await assert.rejects(repository.get(USER_ID), /Invalid migration checkpoint/);
});

test("rejects unsupported checkpoint versions", async () => {
  const { repository, storage } = setup();

  const record = await repository.initialize(makePlan());

  storage.records.set(USER_ID, {
    ...record,
    version: 99,
  });

  await assert.rejects(repository.get(USER_ID), /Invalid migration checkpoint/);
});

test("rejects mismatched migration identifiers", async () => {
  const { repository } = setup();

  const record = await repository.initialize(makePlan());

  await assert.rejects(
    repository.save({
      ...record,
      migrationId: "incorrect-id",
    }),
    /Invalid migration checkpoint/,
  );
});

test("rejects plans containing unresolved conflicts", async () => {
  const { repository } = setup();

  const plan = createMigrationPlan(
    MIGRATION_ID,
    USER_ID,
    {
      progress: {
        p1: entry({ notes: "Guest notes" }),
      },
      sheetDrafts: [],
    },
    {
      p1: entry({ notes: "Cloud notes" }),
    },
    DEFAULT_MIGRATION_SELECTION,
    {
      progress: {},
      sheets: {},
    },
  );

  await assert.rejects(repository.initialize(plan), /Resolve all conflicts/);

  assert.equal(await repository.get(USER_ID), null);
});

// Recoverable migration service tests

test("successful migration saves a completed checkpoint", async () => {
  const { repository, service } = setup();

  const result = await service.start(makePlan());

  assert.equal(result.status, "completed");

  const stored = await repository.get(USER_ID);

  assert.equal(stored.status, "completed");

  assert.deepEqual(stored.verifiedProgressIds, ["p1"]);
});

test("saves in_progress before attempting cloud import", async () => {
  const { repository, adapter, service } = setup();

  const originalImport = adapter.importProgressBatch;

  adapter.importProgressBatch = async (...args) => {
    const stored = await repository.get(USER_ID);

    assert.equal(stored.status, "in_progress");

    await originalImport(...args);
  };

  const result = await service.start(makePlan());

  assert.equal(result.status, "completed");
});

test("failed migration preserves the original plan", async () => {
  const { repository, adapter, service } = setup();

  adapter.state.failImport = true;

  const plan = makePlan();

  const result = await service.start(plan);

  assert.equal(result.status, "failed");

  const stored = await repository.get(USER_ID);

  assert.equal(stored.status, "failed");
  assert.match(stored.lastError, /Network unavailable/);
  assert.deepEqual(stored.plan, plan);
  assert.deepEqual(stored.verifiedProgressIds, []);
});

test("resumes a failed migration using the same identifier", async () => {
  const { repository, adapter, service } = setup();

  adapter.state.failImport = true;

  const first = await service.start(makePlan());

  assert.equal(first.status, "failed");

  adapter.state.failImport = false;

  const retry = await service.resume(USER_ID);

  assert.equal(retry.status, "completed");

  const stored = await repository.get(USER_ID);

  assert.equal(stored.migrationId, MIGRATION_ID);
  assert.equal(adapter.state.appliedBatches, 1);
});

test("recovers after a lost cloud import response", async () => {
  const { repository, adapter, service } = setup();

  adapter.state.loseResponse = true;

  const first = await service.start(makePlan());

  assert.equal(first.status, "failed");
  assert.equal(adapter.state.appliedBatches, 1);

  const retry = await service.resume(USER_ID);

  assert.equal(retry.status, "completed");
  assert.equal(adapter.state.appliedBatches, 1);

  const stored = await repository.get(USER_ID);

  assert.equal(stored.status, "completed");
});

test("recovers an interrupted in_progress checkpoint", async () => {
  const { storage, repository, adapter } = setup();

  const record = await repository.initialize(makePlan());

  await repository.save({
    ...record,
    status: "in_progress",
  });

  // Simulate recreating the service after a page refresh.
  const recoveredRepository = new MigrationCheckpointRepository(storage);

  const recoveredService = new RecoverableMigrationService(recoveredRepository, adapter);

  const result = await recoveredService.resume(USER_ID);

  assert.equal(result.status, "completed");

  const stored = await recoveredRepository.get(USER_ID);

  assert.equal(stored.status, "completed");
});

test("completed migrations are not imported again", async () => {
  const { adapter, service } = setup();

  const first = await service.start(makePlan());

  const second = await service.resume(USER_ID);

  assert.equal(first.status, "completed");
  assert.equal(second.status, "completed");

  assert.equal(adapter.state.importCalls, 1);
  assert.equal(adapter.state.appliedBatches, 1);
});

test("rejects starting migration for another account", async () => {
  const { repository, adapter, service } = setup();

  adapter.state.userId = "different-user";

  const result = await service.start(makePlan());

  assert.equal(result.status, "failed");
  assert.match(result.error, /does not match/);

  assert.equal(adapter.state.importCalls, 0);
  assert.equal(await repository.get(USER_ID), null);
});

test("rejects recovery by another account", async () => {
  const { repository, adapter, service } = setup();

  await repository.initialize(makePlan());

  adapter.state.userId = "different-user";

  const result = await service.resume(USER_ID);

  assert.equal(result.status, "failed");
  assert.equal(adapter.state.importCalls, 0);
});

test("rejects recovery when signed out", async () => {
  const { repository, adapter, service } = setup();

  await repository.initialize(makePlan());

  adapter.state.userId = null;

  const result = await service.resume(USER_ID);

  assert.equal(result.status, "failed");
  assert.equal(adapter.state.importCalls, 0);
});

test("handles missing recovery checkpoints", async () => {
  const { adapter, service } = setup();

  const result = await service.resume(USER_ID);

  assert.equal(result.status, "failed");
  assert.match(result.error, /No migration checkpoint/);
  assert.equal(adapter.state.importCalls, 0);
});

test("storage failure prevents cloud writes", async () => {
  const { storage, adapter, service } = setup();

  storage.write = async () => {
    throw new Error("Storage unavailable.");
  };

  const result = await service.start(makePlan());

  assert.equal(result.status, "failed");
  assert.match(result.error, /Storage unavailable/);
  assert.equal(adapter.state.importCalls, 0);
});

test("prevents concurrent execution in one service instance", async () => {
  const { adapter, service } = setup();

  const originalImport = adapter.importProgressBatch;

  let releaseImport;
  let signalStarted;

  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });

  const gate = new Promise((resolve) => {
    releaseImport = resolve;
  });

  adapter.importProgressBatch = async (...args) => {
    signalStarted();

    await gate;

    return originalImport(...args);
  };

  const first = service.start(makePlan());

  await started;

  try {
    const second = await service.resume(USER_ID);

    assert.equal(second.status, "failed");
    assert.match(second.error, /already running/);
  } finally {
    releaseImport();
  }

  const result = await first;

  assert.equal(result.status, "completed");
  assert.equal(adapter.state.appliedBatches, 1);
});

test("does not save completed status after an account switch", async () => {
  const { repository, adapter, service } = setup();

  const originalRead = adapter.readProgress;

  adapter.readProgress = async () => {
    const result = await originalRead();

    adapter.state.userId = "different-user";

    return result;
  };

  const result = await service.start(makePlan());

  assert.equal(result.status, "failed");

  const stored = await repository.get(USER_ID);

  assert.equal(stored.status, "in_progress");
  assert.deepEqual(stored.verifiedProgressIds, []);
});
