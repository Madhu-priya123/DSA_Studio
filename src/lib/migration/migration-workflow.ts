import type { MigrationPlan, ProgressMigrationResult } from "./migration-service";

import type { MigrationCheckpointRepository, RecoverableMigrationService } from "./checkpoints";

import type { GuestArchiveService, GuestArchiveReceipt } from "./archive-service";

export interface MigrationWorkflowResult {
  status: "completed" | "partially_completed" | "failed";
  stage: "migration" | "archival" | "completed";
  verifiedProgressIds: string[];
  archiveReceipt?: GuestArchiveReceipt;
  alreadyArchived?: boolean;
  error?: string;
}

export interface MigrationWorkflowDependencies {
  repository: MigrationCheckpointRepository;
  migrationService: RecoverableMigrationService;
  archiveService: GuestArchiveService;
  getAuthenticatedUserId(): Promise<string | null>;
}

export class MigrationWorkflow {
  private readonly dependencies: MigrationWorkflowDependencies;

  private running = false;

  constructor(dependencies: MigrationWorkflowDependencies) {
    this.dependencies = dependencies;
  }

  async start(plan: MigrationPlan): Promise<MigrationWorkflowResult> {
    return this.runExclusive(async () => {
      const snapshot = structuredClone(plan);

      await this.assertAccount(snapshot.userId);

      const result = await this.dependencies.migrationService.start(snapshot);

      return this.finishMigration(snapshot.userId, result, snapshot.migrationId);
    });
  }

  async resume(userId: string): Promise<MigrationWorkflowResult> {
    return this.runExclusive(async () => {
      await this.assertAccount(userId);

      const checkpoint = await this.dependencies.repository.get(userId);

      if (!checkpoint) {
        throw new Error("No migration checkpoint found.");
      }

      const result = await this.dependencies.migrationService.resume(userId);

      return this.finishMigration(userId, result, checkpoint.migrationId);
    });
  }

  private async assertAccount(userId: string): Promise<void> {
    const authenticatedUserId = await this.dependencies.getAuthenticatedUserId();

    if (!userId.trim() || authenticatedUserId !== userId) {
      throw new Error("The authenticated account does not match the migration account.");
    }
  }

  private async runExclusive(
    operation: () => Promise<MigrationWorkflowResult>,
  ): Promise<MigrationWorkflowResult> {
    if (this.running) {
      return {
        status: "failed",
        stage: "migration",
        verifiedProgressIds: [],
        error: "A migration workflow is already running.",
      };
    }

    this.running = true;

    try {
      return await operation();
    } catch (error) {
      return {
        status: "failed",
        stage: "migration",
        verifiedProgressIds: [],
        error: error instanceof Error ? error.message : "Migration workflow failed.",
      };
    } finally {
      this.running = false;
    }
  }

  private async finishMigration(
    userId: string,
    result: ProgressMigrationResult,
    migrationId: string,
  ): Promise<MigrationWorkflowResult> {
    if (result.status !== "completed") {
      return {
        status: "failed",
        stage: "migration",
        verifiedProgressIds: [],
        error: result.error ?? "Cloud migration failed.",
      };
    }

    const verifiedProgressIds = [...result.verifiedProgressIds];

    try {
      await this.assertAccount(userId);

      const checkpoint = await this.dependencies.repository.get(userId);

      if (
        !checkpoint ||
        checkpoint.status !== "completed" ||
        checkpoint.migrationId !== migrationId ||
        checkpoint.userId !== userId
      ) {
        throw new Error("A verified migration checkpoint is required before archival.");
      }

      const expectedIds = new Set(verifiedProgressIds);

      const checkpointIds = new Set(checkpoint.verifiedProgressIds);

      if (
        expectedIds.size !== verifiedProgressIds.length ||
        checkpointIds.size !== checkpoint.verifiedProgressIds.length ||
        expectedIds.size !== checkpointIds.size ||
        [...expectedIds].some((id) => !checkpointIds.has(id))
      ) {
        throw new Error("Migration verification does not match the saved checkpoint.");
      }

      const archiveResult = await this.dependencies.archiveService.archive(checkpoint);

      if (archiveResult.status !== "completed" || !archiveResult.receipt) {
        return {
          status: "partially_completed",
          stage: "archival",
          verifiedProgressIds,
          error: archiveResult.error ?? "Guest archival failed. Retry to finish migration.",
        };
      }

      return {
        status: "completed",
        stage: "completed",
        verifiedProgressIds,
        archiveReceipt: archiveResult.receipt,
        alreadyArchived: archiveResult.alreadyArchived,
      };
    } catch (error) {
      return {
        status: "partially_completed",
        stage: "archival",
        verifiedProgressIds,
        error: error instanceof Error ? error.message : "Guest archival could not be completed.",
      };
    }
  }
}
