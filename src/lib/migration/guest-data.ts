import type { ProgressEntry, ProgressMap } from "../progress-store";
import type { GuestDataSummary, GuestMigrationData, GuestSheetDraft } from "./types";

export interface GuestDataSource {
  readProgress(): Promise<unknown>;
  readSheetDrafts?(): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function normalizeProgressEntry(value: unknown): ProgressEntry {
  if (!isRecord(value)) {
    throw new Error("Invalid guest progress entry.");
  }

  for (const field of ["completed", "bookmarked", "needsRevision"]) {
    if (value[field] !== undefined && typeof value[field] !== "boolean") {
      throw new Error(`Invalid progress field: ${field}`);
    }
  }

  if (value.notes !== undefined && typeof value.notes !== "string") {
    throw new Error("Invalid guest notes.");
  }

  for (const field of ["completedAt", "lastRevisedAt"]) {
    const date = value[field];

    if (date !== undefined && date !== null && !isValidDate(date)) {
      throw new Error(`Invalid progress timestamp: ${field}`);
    }
  }

  return {
    completed: value.completed === true,
    bookmarked: value.bookmarked === true,
    needsRevision: value.needsRevision === true,
    notes: typeof value.notes === "string" ? value.notes : "",
    completedAt: isValidDate(value.completedAt) ? value.completedAt : null,
    lastRevisedAt: isValidDate(value.lastRevisedAt) ? value.lastRevisedAt : null,
  };
}

export function hasMeaningfulProgress(entry: ProgressEntry): boolean {
  return (
    entry.completed ||
    entry.bookmarked ||
    entry.needsRevision ||
    entry.notes.trim().length > 0 ||
    entry.completedAt !== null ||
    entry.lastRevisedAt !== null
  );
}

export function normalizeGuestProgress(value: unknown): ProgressMap {
  if (!isRecord(value)) {
    throw new Error("Invalid guest progress data.");
  }

  const progress: ProgressMap = Object.create(null);

  for (const [problemId, rawEntry] of Object.entries(value)) {
    if (!problemId.trim() || ["__proto__", "constructor", "prototype"].includes(problemId)) {
      throw new Error("Invalid guest problem identifier.");
    }

    const entry = normalizeProgressEntry(rawEntry);

    if (hasMeaningfulProgress(entry)) {
      progress[problemId] = entry;
    }
  }

  return progress;
}

export function normalizeSheetDrafts(value: unknown): GuestSheetDraft[] {
  if (!Array.isArray(value)) {
    throw new Error("Invalid guest sheet drafts.");
  }

  const seenIds = new Set<string>();

  return value.map((draft: unknown) => {
    if (
      !isRecord(draft) ||
      typeof draft.id !== "string" ||
      !draft.id.trim() ||
      typeof draft.title !== "string" ||
      !draft.title.trim() ||
      !isRecord(draft.content) ||
      !isValidDate(draft.updatedAt)
    ) {
      throw new Error("Invalid guest sheet draft.");
    }

    if (seenIds.has(draft.id)) {
      throw new Error("Duplicate guest sheet identifier.");
    }

    seenIds.add(draft.id);

    return {
      id: draft.id,
      title: draft.title,
      content: structuredClone(draft.content),
      updatedAt: draft.updatedAt,
    };
  });
}

export async function detectGuestData(source: GuestDataSource): Promise<GuestMigrationData> {
  const progress = normalizeGuestProgress(await source.readProgress());

  const sheetDrafts = source.readSheetDrafts
    ? normalizeSheetDrafts(await source.readSheetDrafts())
    : [];

  return {
    progress,
    sheetDrafts,
  };
}

export function summarizeGuestData(data: GuestMigrationData): GuestDataSummary {
  const entries = Object.values(data.progress).filter(hasMeaningfulProgress);

  return {
    totalProblems: entries.length,
    completed: entries.filter((entry) => entry.completed).length,
    bookmarked: entries.filter((entry) => entry.bookmarked).length,
    needsRevision: entries.filter((entry) => entry.needsRevision).length,
    notes: entries.filter((entry) => entry.notes.trim().length > 0).length,
    sheetDrafts: data.sheetDrafts.length,
  };
}

export function hasGuestData(data: GuestMigrationData): boolean {
  const summary = summarizeGuestData(data);

  return summary.totalProblems > 0 || summary.sheetDrafts > 0;
}
