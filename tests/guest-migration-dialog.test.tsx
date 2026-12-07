import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { afterEach, describe, expect, it, vi } from "vitest";

import { GuestMigrationDialog } from "@/components/migration/GuestMigrationDialog";

import type { ProgressEntry } from "@/lib/progress-store";

import type { MigrationWorkflowResult } from "@/lib/migration/migration-workflow";

import type { ComponentProps } from "react";

type DialogProps = ComponentProps<typeof GuestMigrationDialog>;

function entry(overrides: Partial<ProgressEntry> = {}): ProgressEntry {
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

function successfulResult(): MigrationWorkflowResult {
  return {
    status: "completed",
    stage: "completed",
    verifiedProgressIds: ["p1"],
    alreadyArchived: false,
  };
}

function setup(overrides: Partial<DialogProps> = {}) {
  const onMigrate = vi.fn(async (): Promise<MigrationWorkflowResult> => successfulResult());

  const onRetry = vi.fn(async (): Promise<MigrationWorkflowResult> => successfulResult());

  const onSkip = vi.fn();
  const onPostpone = vi.fn();
  const onComplete = vi.fn();

  const props: DialogProps = {
    open: true,
    userId: "user-123",
    migrationId: "migration-001",

    guestData: {
      progress: {
        p1: entry({
          completed: true,
          bookmarked: true,
          needsRevision: true,
          notes: "Guest notes",
        }),
      },
      sheetDrafts: [],
    },

    cloudProgress: {},

    onMigrate,
    onRetry,
    onSkip,
    onPostpone,
    onComplete,

    ...overrides,
  };

  const rendered = render(<GuestMigrationDialog {...props} />);

  return {
    ...rendered,
    props,
    onMigrate,
    onRetry,
    onSkip,
    onPostpone,
    onComplete,
  };
}

function migrateButton() {
  return screen.getByRole("button", {
    name: "Migrate selected data",
  }) as HTMLButtonElement;
}

afterEach(() => {
  cleanup();
});

describe("Guest migration dialog", () => {
  it("does not render when closed", () => {
    setup({ open: false });

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not prompt when guest data is empty", () => {
    setup({
      guestData: {
        progress: {},
        sheetDrafts: [],
      },
    });

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("displays the guest migration title", () => {
    setup();

    expect(
      screen.getByRole("heading", {
        name: "Import your guest progress",
      }),
    ).toBeTruthy();
  });

  it("displays all supported migration categories", () => {
    setup();

    expect(
      screen.getByRole("checkbox", {
        name: /Solved problems/,
      }),
    ).toBeTruthy();

    expect(
      screen.getByRole("checkbox", {
        name: /Bookmarks/,
      }),
    ).toBeTruthy();

    expect(
      screen.getByRole("checkbox", {
        name: /Revision flags/,
      }),
    ).toBeTruthy();

    expect(
      screen.getByRole("checkbox", {
        name: /Problem notes/,
      }),
    ).toBeTruthy();
  });

  it("selects categories containing guest data", () => {
    setup();

    for (const checkbox of screen.getAllByRole("checkbox")) {
      expect(checkbox.getAttribute("aria-checked")).toBe("true");
    }
  });

  it("does not automatically import guest progress", () => {
    const { onMigrate } = setup();

    expect(onMigrate).not.toHaveBeenCalled();
  });

  it("disables migration when all categories are deselected", () => {
    setup();

    for (const checkbox of screen.getAllByRole("checkbox")) {
      fireEvent.click(checkbox);
    }

    expect(migrateButton().disabled).toBe(true);
  });

  it("imports only the selected categories", async () => {
    const { onMigrate } = setup();

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /Problem notes/,
      }),
    );

    fireEvent.click(migrateButton());

    await waitFor(() => {
      expect(onMigrate).toHaveBeenCalledTimes(1);
    });

    expect(onMigrate).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: expect.objectContaining({
          completed: true,
          notes: false,
          sheetDrafts: false,
        }),

        entries: [
          expect.objectContaining({
            problemId: "p1",

            patch: expect.not.objectContaining({
              notes: expect.anything(),
            }),
          }),
        ],
      }),
    );
  });

  it("allows the user to skip migration", () => {
    const { onSkip, onMigrate } = setup();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Skip",
      }),
    );

    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onMigrate).not.toHaveBeenCalled();
  });

  it("allows the user to postpone migration", () => {
    const { onPostpone, onMigrate } = setup();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Remind me later",
      }),
    );

    expect(onPostpone).toHaveBeenCalledTimes(1);
    expect(onMigrate).not.toHaveBeenCalled();
  });

  it("blocks migration until conflicts are resolved", () => {
    setup({
      cloudProgress: {
        p1: entry({
          notes: "Cloud notes",
        }),
      },
    });

    expect(screen.getByText("Resolve data conflicts")).toBeTruthy();

    expect(migrateButton().disabled).toBe(true);
  });

  it("displays guest and cloud conflict values", () => {
    setup({
      cloudProgress: {
        p1: entry({
          notes: "Cloud notes",
        }),
      },
    });

    expect(screen.getByText("Guest notes")).toBeTruthy();

    expect(screen.getByText("Cloud notes")).toBeTruthy();
  });

  it.each([
    ["Keep Cloud", "Cloud notes"],
    ["Keep Local", "Guest notes"],
  ])("supports the %s conflict decision", async (label, expectedNotes) => {
    const { onMigrate } = setup({
      cloudProgress: {
        p1: entry({
          notes: "Cloud notes",
        }),
      },
    });

    fireEvent.click(
      screen.getByRole("radio", {
        name: new RegExp(label),
      }),
    );

    expect(migrateButton().disabled).toBe(false);

    fireEvent.click(migrateButton());

    await waitFor(() => {
      expect(onMigrate).toHaveBeenCalledWith(
        expect.objectContaining({
          entries: [
            expect.objectContaining({
              patch: expect.objectContaining({
                notes: expectedNotes,
              }),
            }),
          ],
        }),
      );
    });
  });

  it("supports merging guest and cloud notes", async () => {
    const { onMigrate } = setup({
      cloudProgress: {
        p1: entry({
          notes: "Cloud notes",
        }),
      },
    });

    fireEvent.click(
      screen.getByRole("radio", {
        name: /^Merge/,
      }),
    );

    fireEvent.click(migrateButton());

    await waitFor(() => {
      expect(onMigrate).toHaveBeenCalledWith(
        expect.objectContaining({
          entries: [
            expect.objectContaining({
              patch: expect.objectContaining({
                notes: expect.stringMatching(/Cloud notes[\s\S]*Guest notes/),
              }),
            }),
          ],
        }),
      );
    });
  });

  it("requires fresh conflict choices after changing selection", () => {
    setup({
      cloudProgress: {
        p1: entry({
          notes: "Cloud notes",
        }),
      },
    });

    fireEvent.click(
      screen.getByRole("radio", {
        name: /Keep Cloud/,
      }),
    );

    expect(migrateButton().disabled).toBe(false);

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /Bookmarks/,
      }),
    );

    expect(migrateButton().disabled).toBe(true);
  });

  it("shows successful migration completion", async () => {
    const { onComplete } = setup();

    fireEvent.click(migrateButton());

    await screen.findByRole("heading", {
      name: "Guest migration completed",
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Done",
      }),
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("displays a migration failure and retry action", async () => {
    setup({
      onMigrate: async () => ({
        status: "failed",
        stage: "migration",
        verifiedProgressIds: [],
        error: "Cloud migration failed.",
      }),
    });

    fireEvent.click(migrateButton());

    expect(await screen.findByRole("alert")).toBeTruthy();

    expect(screen.getByText("Cloud migration failed.")).toBeTruthy();

    expect(
      screen.getByRole("button", {
        name: "Retry",
      }),
    ).toBeTruthy();
  });

  it("retries a failed migration", async () => {
    const { onRetry } = setup({
      onMigrate: async () => ({
        status: "failed",
        stage: "migration",
        verifiedProgressIds: [],
        error: "Network failure.",
      }),
    });

    fireEvent.click(migrateButton());

    await screen.findByRole("alert");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Retry",
      }),
    );

    await screen.findByRole("heading", {
      name: "Guest migration completed",
    });

    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("displays partially completed migration", async () => {
    setup({
      onMigrate: async () => ({
        status: "partially_completed",
        stage: "archival",
        verifiedProgressIds: ["p1"],
        error: "Archival failed.",
      }),
    });

    fireEvent.click(migrateButton());

    await screen.findByText(/guest archival is unfinished/);

    expect(
      screen.getByRole("button", {
        name: "Retry",
      }),
    ).toBeTruthy();
  });

  it("disables migration controls while processing", async () => {
    setup({
      onMigrate: () => new Promise<MigrationWorkflowResult>(() => {}),
    });

    fireEvent.click(migrateButton());

    expect(await screen.findByText("Processing your migration. Please wait.")).toBeTruthy();

    const processingButton = screen.getByRole("button", {
      name: "Processing...",
    }) as HTMLButtonElement;

    expect(processingButton.disabled).toBe(true);

    const postponeButton = screen.getByRole("button", {
      name: "Remind me later",
    }) as HTMLButtonElement;

    expect(postponeButton.disabled).toBe(true);

    for (const checkbox of screen.getAllByRole("checkbox")) {
      expect(checkbox.hasAttribute("disabled")).toBe(true);
    }
  });

  it("preserves unsupported sheet drafts", () => {
    const { onMigrate } = setup({
      guestData: {
        progress: {},
        sheetDrafts: [
          {
            id: "sheet-1",
            title: "My DSA Sheet",
            content: {},
            updatedAt: "2026-12-07T10:00:00Z",
          },
        ],
      },
    });

    expect(screen.getByText(/Sheet migration is not available yet/)).toBeTruthy();

    expect(migrateButton().disabled).toBe(true);
    expect(onMigrate).not.toHaveBeenCalled();
  });

  it("preserves the completion screen after guest data is archived", async () => {
    const { props, rerender, onComplete } = setup();

    fireEvent.click(migrateButton());

    await screen.findByRole("heading", {
      name: "Guest migration completed",
    });

    rerender(
      <GuestMigrationDialog
        {...props}
        guestData={{
          progress: {},
          sheetDrafts: [],
        }}
      />,
    );

    expect(
      screen.getByRole("heading", {
        name: "Guest migration completed",
      }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Done",
      }),
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("does not display the previous account's completion state", async () => {
    const { props, rerender } = setup();

    fireEvent.click(migrateButton());

    await screen.findByRole("heading", {
      name: "Guest migration completed",
    });

    rerender(<GuestMigrationDialog {...props} userId="user-456" migrationId="migration-002" />);

    expect(
      screen.queryByRole("heading", {
        name: "Guest migration completed",
      }),
    ).toBeNull();

    expect(
      screen.getByRole("heading", {
        name: "Import your guest progress",
      }),
    ).toBeTruthy();
  });
});
