import type { ProgressMap } from "../progress-store";
import type { StoredMigration } from "./checkpoints";
import type { GuestArchiveResult } from "./guest-archive";

import { archiveVerifiedGuestProgress } from "./guest-archive.ts";

export interface GuestArchiveReceipt {
  migrationId: string;
  userId: string;
  archivedProgressIds: string[];
  preservedProgressIds: string[];
  missingProgressIds: string[];
  archivedAt: string;
}

export interface GuestArchiveTransaction {
  readProgress(): Promise<ProgressMap>;

  readReceipt(userId: string, migrationId: string): Promise<GuestArchiveReceipt | null>;

  writeProgress(progress: ProgressMap): Promise<void>;

  writeReceipt(receipt: GuestArchiveReceipt): Promise<void>;
}

export interface AtomicGuestArchiveStorage {
  // All writes must commit together or roll back together.
  // The transaction must exclude concurrent guest writes.
  runTransaction<T>(operation: (transaction: GuestArchiveTransaction) => Promise<T>): Promise<T>;
}

export interface ArchiveExecutionResult {
  status: "completed" | "failed";
  alreadyArchived: boolean;
  receipt?: GuestArchiveReceipt;
  error?: string;
}

export interface GuestArchiveDependencies {
  storage: AtomicGuestArchiveStorage;

  getAuthenticatedUserId(): Promise<string | null>;
}

export class GuestArchiveService {
  private readonly dependencies: GuestArchiveDependencies;

  constructor(dependencies: GuestArchiveDependencies) {
    this.dependencies = dependencies;
  }

  private async assertAccount(userId: string): Promise<void> {
    const authenticatedUserId = await this.dependencies.getAuthenticatedUserId();

    if (!userId.trim() || authenticatedUserId !== userId) {
      throw new Error("Migration account does not match.");
    }
  }

  async archive(checkpoint: StoredMigration): Promise<ArchiveExecutionResult> {
    try {
      const snapshot = structuredClone(checkpoint);

      await this.assertAccount(snapshot.userId);

      // Validate the checkpoint before opening a transaction.
      archiveVerifiedGuestProgress({}, snapshot, snapshot.userId);

      return await this.dependencies.storage.runTransaction(async (transaction) => {
        await this.assertAccount(snapshot.userId);

        const existingReceipt = await transaction.readReceipt(
          snapshot.userId,
          snapshot.migrationId,
        );

        if (existingReceipt) {
          if (
            existingReceipt.userId !== snapshot.userId ||
            existingReceipt.migrationId !== snapshot.migrationId
          ) {
            throw new Error("Invalid guest archive receipt.");
          }

          // Never archive the same migration twice.
          // Newly created guest progress must remain untouched.
          return {
            status: "completed",
            alreadyArchived: true,
            receipt: structuredClone(existingReceipt),
          };
        }

        const currentProgress = await transaction.readProgress();

        const result: GuestArchiveResult = archiveVerifiedGuestProgress(
          currentProgress,
          snapshot,
          snapshot.userId,
        );

        const receipt: GuestArchiveReceipt = {
          migrationId: snapshot.migrationId,
          userId: snapshot.userId,
          archivedProgressIds: [...result.archivedProgressIds],
          preservedProgressIds: [...result.preservedProgressIds],
          missingProgressIds: [...result.missingProgressIds],
          archivedAt: new Date().toISOString(),
        };

        await this.assertAccount(snapshot.userId);

        if (result.archivedProgressIds.length > 0) {
          await transaction.writeProgress(result.progress);
        }

        // Persist the receipt in the same transaction.
        await transaction.writeReceipt(receipt);

        await this.assertAccount(snapshot.userId);

        return {
          status: "completed",
          alreadyArchived: false,
          receipt: structuredClone(receipt),
        };
      });
    } catch (error) {
      return {
        status: "failed",
        alreadyArchived: false,
        error: error instanceof Error ? error.message : "Guest archival failed.",
      };
    }
  }
}
