import type {
  MigrationPlan,
  ProgressMigrationAdapter,
  ProgressMigrationResult,
} from "./migration-service";

import type { MigrationCheckpoint } from "./types";

import { executeMigrationPlan } from "./migration-service.ts";

export interface StoredMigration extends MigrationCheckpoint {
  version: 1;
  plan: MigrationPlan;
  lastError?: string;
}

export interface MigrationCheckpointStorage {
  read(userId: string): Promise<StoredMigration | null>;

  write(record: StoredMigration): Promise<void>;
}

export class MigrationCheckpointRepository {
  private readonly storage: MigrationCheckpointStorage;

  constructor(storage: MigrationCheckpointStorage) {
    this.storage = storage;
  }

  async get(userId: string): Promise<StoredMigration | null> {
    const record = await this.storage.read(userId);

    if (!record) {
      return null;
    }

    if (
      record.version !== 1 ||
      record.userId !== userId ||
      record.plan.userId !== userId ||
      record.migrationId !== record.plan.migrationId
    ) {
      throw new Error("Invalid migration checkpoint.");
    }

    return structuredClone(record);
  }

  async save(record: StoredMigration): Promise<void> {
    if (
      record.version !== 1 ||
      record.userId !== record.plan.userId ||
      record.migrationId !== record.plan.migrationId
    ) {
      throw new Error("Invalid migration checkpoint.");
    }

    await this.storage.write(structuredClone(record));
  }

  async initialize(plan: MigrationPlan): Promise<StoredMigration> {
    const snapshot = structuredClone(plan);

    if (snapshot.unresolvedConflicts.length > 0) {
      throw new Error("Resolve all conflicts before saving a migration plan.");
    }

    const existing = await this.get(snapshot.userId);

    if (existing) {
      if (
        existing.migrationId !== snapshot.migrationId ||
        JSON.stringify(existing.plan) !== JSON.stringify(snapshot)
      ) {
        throw new Error("An existing migration checkpoint must be resolved first.");
      }

      return existing;
    }

    const now = new Date().toISOString();

    const record: StoredMigration = {
      version: 1,
      migrationId: snapshot.migrationId,
      userId: snapshot.userId,
      status: "not_started",
      selection: { ...snapshot.selection },
      verifiedProgressIds: [],
      verifiedSheetIds: [],
      startedAt: now,
      updatedAt: now,
      plan: snapshot,
    };

    await this.save(record);

    return structuredClone(record);
  }
}

export class RecoverableMigrationService {
  private readonly repository: MigrationCheckpointRepository;
  private readonly adapter: ProgressMigrationAdapter;

  private readonly activeAccounts = new Set<string>();

  constructor(repository: MigrationCheckpointRepository, adapter: ProgressMigrationAdapter) {
    this.repository = repository;
    this.adapter = adapter;
  }

  async start(plan: MigrationPlan): Promise<ProgressMigrationResult> {
    const snapshot = structuredClone(plan);

    return this.runExclusive(snapshot.userId, async () => {
      await this.assertAccount(snapshot.userId);

      const record = await this.repository.initialize(snapshot);

      return this.execute(record);
    });
  }

  async resume(userId: string): Promise<ProgressMigrationResult> {
    return this.runExclusive(userId, async () => {
      await this.assertAccount(userId);

      const record = await this.repository.get(userId);

      if (!record) {
        throw new Error("No migration checkpoint found.");
      }

      return this.execute(record);
    });
  }

  private async assertAccount(userId: string): Promise<void> {
    const authenticatedUserId = await this.adapter.getAuthenticatedUserId();

    if (!userId.trim() || authenticatedUserId !== userId) {
      throw new Error("The authenticated account does not match the migration account.");
    }
  }

  private async runExclusive(
    userId: string,
    operation: () => Promise<ProgressMigrationResult>,
  ): Promise<ProgressMigrationResult> {
    if (this.activeAccounts.has(userId)) {
      return {
        status: "failed",
        verifiedProgressIds: [],
        error: "A migration is already running for this account.",
      };
    }

    this.activeAccounts.add(userId);

    try {
      return await operation();
    } catch (error) {
      return {
        status: "failed",
        verifiedProgressIds: [],
        error: error instanceof Error ? error.message : "Migration recovery failed.",
      };
    } finally {
      this.activeAccounts.delete(userId);
    }
  }

  private async execute(record: StoredMigration): Promise<ProgressMigrationResult> {
    await this.assertAccount(record.userId);

    // Never automatically import a completed migration again.
    if (record.status === "completed") {
      return {
        status: "completed",
        verifiedProgressIds: [...record.verifiedProgressIds],
      };
    }

    const running: StoredMigration = {
      ...record,
      status: "in_progress",
      updatedAt: new Date().toISOString(),
      lastError: undefined,
    };

    // Persist the original plan before attempting cloud writes.
    await this.repository.save(running);

    const result = await executeMigrationPlan(running.plan, this.adapter);

    // Do not publish a successful checkpoint after an account switch.
    await this.assertAccount(running.userId);

    const updated: StoredMigration = {
      ...running,
      status: result.status,
      verifiedProgressIds: [...result.verifiedProgressIds],
      updatedAt: new Date().toISOString(),
      lastError: result.error,
    };

    await this.repository.save(updated);

    return result;
  }
}
