import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

import type { ProgressMap } from "@/lib/progress-store";

import type {
  ConflictResolution,
  GuestMigrationData,
  MigrationSelection,
  MigrationConflictChoices,
} from "@/lib/migration/types";

import type { MigrationPlan } from "@/lib/migration/migration-service";

import type { MigrationWorkflowResult } from "@/lib/migration/migration-workflow";

import { summarizeGuestData, hasGuestData } from "@/lib/migration/guest-data";

import { createMigrationPlan } from "@/lib/migration/migration-service";

interface GuestMigrationDialogProps {
  open: boolean;
  userId: string;
  migrationId: string;
  guestData: GuestMigrationData;
  cloudProgress: ProgressMap;
  onMigrate: (plan: MigrationPlan) => Promise<MigrationWorkflowResult>;
  onRetry: () => Promise<MigrationWorkflowResult>;
  onSkip: () => void;
  onPostpone: () => void;
  onComplete: () => void;
}

const CONFLICT_OPTIONS: {
  value: ConflictResolution;
  label: string;
  description: string;
}[] = [
  {
    value: "keep_cloud",
    label: "Keep Cloud",
    description: "Keep your existing account data.",
  },
  {
    value: "keep_local",
    label: "Keep Local",
    description: "Use the selected guest data instead.",
  },
  {
    value: "merge",
    label: "Merge",
    description: "Combine compatible guest and account data.",
  },
];

function describeValue(value: unknown): string {
  if (value === true) return "Yes";
  if (value === false) return "No";
  if (value === null || value === "") return "None";

  return String(value);
}

export function GuestMigrationDialog(props: GuestMigrationDialogProps) {
  if (!props.open) {
    return null;
  }

  return <MigrationDialogContent key={`${props.userId}:${props.migrationId}`} {...props} />;
}

function MigrationDialogContent({
  userId,
  migrationId,
  guestData,
  cloudProgress,
  onMigrate,
  onRetry,
  onSkip,
  onPostpone,
  onComplete,
}: GuestMigrationDialogProps) {
  const baseId = useId();

  const summary = summarizeGuestData(guestData);

  const [selection, setSelection] = useState<MigrationSelection>({
    completed: Object.values(guestData.progress).some(
      (item) => item.completed || item.completedAt !== null,
    ),
    bookmarked: summary.bookmarked > 0,
    needsRevision: Object.values(guestData.progress).some(
      (item) => item.needsRevision || item.lastRevisedAt !== null,
    ),
    notes: summary.notes > 0,
    sheetDrafts: false,
  });

  const [choices, setChoices] = useState<MigrationConflictChoices>({
    progress: {},
    sheets: {},
  });

  const [busy, setBusy] = useState(false);

  const [started, setStarted] = useState(false);

  const [result, setResult] = useState<MigrationWorkflowResult | null>(null);

  const [error, setError] = useState<string | null>(null);

  const categories = [
    {
      key: "completed" as const,
      label: "Solved problems",
      count: summary.completed,
    },
    {
      key: "bookmarked" as const,
      label: "Bookmarks",
      count: summary.bookmarked,
    },
    {
      key: "needsRevision" as const,
      label: "Revision flags",
      count: summary.needsRevision,
    },
    {
      key: "notes" as const,
      label: "Problem notes",
      count: summary.notes,
    },
  ];

  let plan: MigrationPlan | null = null;
  let planningError: string | null = null;

  try {
    plan = createMigrationPlan(migrationId, userId, guestData, cloudProgress, selection, choices);
  } catch (cause) {
    planningError = cause instanceof Error ? cause.message : "Unable to prepare migration.";
  }

  const unresolvedConflicts = plan?.unresolvedConflicts ?? [];

  const selectedAny = categories.some((category) => selection[category.key]);

  const canMigrate =
    !busy &&
    !started &&
    selectedAny &&
    plan !== null &&
    plan.entries.length > 0 &&
    unresolvedConflicts.length === 0 &&
    !planningError;

  function updateSelection(key: keyof MigrationSelection, checked: boolean) {
    if (busy || started) return;

    setSelection((previous) => ({
      ...previous,
      [key]: checked,
    }));

    // A changed selection requires fresh conflict decisions.
    setChoices({
      progress: {},
      sheets: {},
    });

    setError(null);
  }

  function updateConflict(problemId: string, value: string) {
    if (busy || started) return;

    if (value !== "keep_cloud" && value !== "keep_local" && value !== "merge") {
      return;
    }

    setChoices((previous) => ({
      ...previous,
      progress: {
        ...previous.progress,
        [problemId]: value,
      },
    }));

    setError(null);
  }

  async function runMigration(retry: boolean) {
    if (busy) return;

    if (!retry && (!canMigrate || !plan)) {
      return;
    }

    setBusy(true);
    setStarted(true);
    setError(null);

    try {
      const outcome = retry ? await onRetry() : await onMigrate(structuredClone(plan!));

      setResult(outcome);

      if (outcome.status !== "completed") {
        setError(outcome.error ?? "Migration could not be completed.");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Migration failed. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const completed = result?.status === "completed";
  if (!started && !hasGuestData(guestData)) {
    return null;
  }

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) {
          if (completed) {
            onComplete();
          } else {
            onPostpone();
          }
        }
      }}
    >
      <DialogContent
        className="max-h-[85vh] max-w-2xl overflow-y-auto"
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {completed ? "Guest migration completed" : "Import your guest progress"}
          </DialogTitle>

          <DialogDescription>
            {completed
              ? "Your selected guest progress has been processed."
              : "Choose which progress to transfer to your account. Nothing is imported until you confirm."}
          </DialogDescription>
        </DialogHeader>

        {!completed && (
          <>
            <div className="rounded-lg border p-3">
              <p className="text-sm font-medium">Guest data detected</p>

              <p className="mt-1 text-sm text-muted-foreground">
                {summary.totalProblems} problem records found on this device.
              </p>
            </div>

            <fieldset disabled={busy || started} className="space-y-3">
              <legend className="mb-2 text-sm font-semibold">Select data to migrate</legend>

              {categories.map((category) => {
                const id = `${baseId}-${category.key}`;

                return (
                  <div key={category.key} className="flex items-center gap-3 rounded-md border p-3">
                    <Checkbox
                      id={id}
                      checked={selection[category.key]}
                      disabled={busy || started}
                      onCheckedChange={(checked) => updateSelection(category.key, checked === true)}
                    />

                    <label
                      htmlFor={id}
                      className="flex flex-1 cursor-pointer items-center justify-between gap-2 text-sm"
                    >
                      <span>{category.label}</span>

                      <span className="text-muted-foreground">{category.count}</span>
                    </label>
                  </div>
                );
              })}
            </fieldset>

            {summary.sheetDrafts > 0 && (
              <div className="rounded-md border p-3 text-sm">
                <p className="font-medium">Sheet drafts: {summary.sheetDrafts}</p>

                <p className="mt-1 text-muted-foreground">
                  Sheet migration is not available yet. Your drafts will remain on this device.
                </p>
              </div>
            )}

            {unresolvedConflicts.length > 0 && (
              <section className="space-y-3">
                <h3 className="text-sm font-semibold">Resolve data conflicts</h3>

                <p className="text-sm text-muted-foreground">
                  Choose how to handle differences between your guest and account data.
                </p>

                {unresolvedConflicts.map((conflict, index) => (
                  <div key={conflict.problemId} className="space-y-3 rounded-lg border p-3">
                    <h4
                      id={`${baseId}-conflict-${index}`}
                      className="break-all text-sm font-medium"
                    >
                      Problem: {conflict.problemId}
                    </h4>

                    {conflict.conflictingFields.map((field) => (
                      <div key={field} className="space-y-1 text-xs">
                        <p className="font-medium">{field}</p>

                        <div className="grid gap-2 sm:grid-cols-2">
                          <div className="min-w-0 rounded border p-2">
                            <p className="font-semibold">Guest</p>

                            <p className="whitespace-pre-wrap break-all">
                              {describeValue(conflict.local[field])}
                            </p>
                          </div>

                          <div className="min-w-0 rounded border p-2">
                            <p className="font-semibold">Cloud</p>

                            <p className="whitespace-pre-wrap break-all">
                              {describeValue(conflict.cloud[field])}
                            </p>
                          </div>
                        </div>
                      </div>
                    ))}

                    <RadioGroup
                      aria-labelledby={`${baseId}-conflict-${index}`}
                      value={
                        Object.hasOwn(choices.progress, conflict.problemId)
                          ? choices.progress[conflict.problemId]
                          : ""
                      }
                      disabled={busy || started}
                      onValueChange={(value) => updateConflict(conflict.problemId, value)}
                    >
                      {CONFLICT_OPTIONS.map((option) => {
                        const id = `${baseId}-${index}-${option.value}`;

                        return (
                          <div key={option.value} className="flex items-start gap-2">
                            <RadioGroupItem id={id} value={option.value} />

                            <label htmlFor={id} className="cursor-pointer text-sm">
                              <span className="font-medium">{option.label}</span>

                              <span className="block text-xs text-muted-foreground">
                                {option.description}
                              </span>
                            </label>
                          </div>
                        );
                      })}
                    </RadioGroup>
                  </div>
                ))}
              </section>
            )}

            {!started && Object.keys(choices.progress).length > 0 && (
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  setChoices({
                    progress: {},
                    sheets: {},
                  })
                }
              >
                Review conflict choices again
              </Button>
            )}

            {planningError && !started && (
              <p
                role="alert"
                className="rounded-md border border-destructive p-3 text-sm text-destructive"
              >
                {planningError}
              </p>
            )}
          </>
        )}

        {busy && (
          <div role="status" aria-live="polite" className="rounded-md border p-3 text-sm">
            Processing your migration. Please wait.
          </div>
        )}

        {result?.status === "partially_completed" && (
          <div role="status" className="rounded-md border p-3 text-sm">
            Your cloud progress was verified, but guest archival is unfinished. Retry to finish the
            remaining operation.
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-md border border-destructive p-3 text-sm text-destructive"
          >
            {error}
          </div>
        )}

        {completed && (
          <div role="status" className="rounded-md border p-3 text-sm">
            Verified problem records: {result.verifiedProgressIds.length}.
            <p className="mt-1">
              Unselected or newly changed guest data may remain on this device.
            </p>
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {completed ? (
            <Button type="button" onClick={onComplete}>
              Done
            </Button>
          ) : (
            <>
              {!started && (
                <Button type="button" variant="ghost" disabled={busy} onClick={onSkip}>
                  Skip
                </Button>
              )}

              <Button type="button" variant="outline" disabled={busy} onClick={onPostpone}>
                Remind me later
              </Button>

              {started ? (
                <Button type="button" disabled={busy} onClick={() => void runMigration(true)}>
                  {busy ? "Processing..." : "Retry"}
                </Button>
              ) : (
                <Button
                  type="button"
                  disabled={!canMigrate}
                  onClick={() => void runMigration(false)}
                >
                  Migrate selected data
                </Button>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
