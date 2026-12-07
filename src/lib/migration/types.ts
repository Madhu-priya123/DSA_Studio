import type { ProgressEntry, ProgressMap } from "../progress-store";

export type MigrationStatus =
  "not_started" | "in_progress" | "completed" | "partially_completed" | "failed";

export type ConflictResolution = "keep_cloud" | "keep_local" | "merge";

export interface MigrationSelection {
  completed: boolean;
  bookmarked: boolean;
  needsRevision: boolean;
  notes: boolean;
  sheetDrafts: boolean;
}

export interface GuestDataSummary {
  totalProblems: number;
  completed: number;
  bookmarked: number;
  needsRevision: number;
  notes: number;
  sheetDrafts: number;
}

export interface GuestSheetDraft {
  id: string;
  title: string;
  content: Record<string, unknown>;
  updatedAt: string;
}

export interface GuestMigrationData {
  progress: ProgressMap;
  sheetDrafts: GuestSheetDraft[];
}

export interface ProgressConflict {
  problemId: string;
  local: ProgressEntry;
  cloud: ProgressEntry;
  conflictingFields: (keyof ProgressEntry)[];
}

export interface SheetConflict {
  sheetId: string;
  local: GuestSheetDraft;
  cloud: GuestSheetDraft;
}

export interface MigrationConflictChoices {
  progress: Record<string, ConflictResolution>;
  sheets: Record<string, ConflictResolution>;
}

export interface MigrationBatchEntry {
  problemId: string;
  patch: Partial<ProgressEntry>;
}

export interface MigrationFailure {
  id: string;
  dataType: "progress" | "sheet";
  reason: string;
}

export interface MigrationResult {
  status: MigrationStatus;
  migratedProgressIds: string[];
  migratedSheetIds: string[];
  failures: MigrationFailure[];
}

export interface MigrationCheckpoint {
  migrationId: string;
  userId: string;
  status: MigrationStatus;
  selection: MigrationSelection;
  verifiedProgressIds: string[];
  verifiedSheetIds: string[];
  startedAt: string;
  updatedAt: string;
}

export const DEFAULT_MIGRATION_SELECTION: Readonly<MigrationSelection> = Object.freeze({
  completed: true,
  bookmarked: true,
  needsRevision: true,
  notes: true,
  sheetDrafts: true,
});
