import { readFile } from "node:fs/promises";
import { processPatch } from "@pierre/diffs";
import type { Page } from "@playwright/test";
import { expect, openLineComposer, test } from "./test.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("diffdeck-e2e-initialized") === "true") return;
    localStorage.clear();
    sessionStorage.setItem("diffdeck-e2e-initialized", "true");
  });
  await page.goto("/");
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.locator('[data-file-path][aria-current="location"]')).toBeVisible();
});

test("command palette lists, filters, and executes review commands", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/?file=src%2Fapp.ts");
  await expect(page.locator('[data-file-path="src/app.ts"]')).toBeVisible();

  await page.keyboard.press("?");
  const palette = page.getByRole("combobox", { name: "Search DiffDeck commands and files" });
  await expect(palette).toBeVisible();
  await expect(page.getByRole("option", { name: /^Next visible file/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /^Toggle viewed/ })).toBeVisible();

  await palette.fill("zzz-no-such-command");
  await expect(page.getByText("No matching command.")).toBeVisible();
  await palette.fill("");

  await page.getByRole("option", { name: /^Next visible file/ }).click();
  await expect(palette).toBeHidden();
  await expect.poll(() => new URL(page.url()).searchParams.get("file")).not.toBe("src/app.ts");

  await page.keyboard.press("Control+K");
  await page.getByRole("option", { name: /^Open settings/ }).click();
  const settings = page.getByRole("dialog", { name: "Diff settings" });
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();

  await page.keyboard.press("?");
  await page.getByRole("option", { name: /^Open accessible linear patch view/ }).click();
  await expect(page.getByRole("main", { name: /^Accessible patch for/ })).toBeVisible();
  await page.keyboard.press("?");
  await page.getByRole("option", { name: /^Return to rich diff view/ }).click();
  await expect(page.getByRole("main", { name: "Diff review workspace" })).toBeVisible();
});

test("global shortcuts drive files, hunks, surfaces, and composers", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/?file=src%2Fapp.ts");
  await expect(
    page.locator('[data-file-path="src/app.ts"][aria-current="location"]'),
  ).toBeVisible();

  await page.keyboard.press("j");
  await expect.poll(() => new URL(page.url()).searchParams.get("file")).not.toBe("src/app.ts");
  await page.keyboard.press("k");
  await expect.poll(() => new URL(page.url()).searchParams.get("file")).toBe("src/app.ts");

  // Collapse while the selection is deterministically on src/app.ts; hunk
  // navigation below may legitimately move the selection to another file.
  await page.keyboard.press("x");
  await expect(page.getByRole("button", { name: "Expand src/app.ts" })).toBeVisible();
  await page.keyboard.press("x");
  await expect(page.getByRole("button", { name: "Collapse src/app.ts" })).toBeVisible();

  await page.keyboard.press("n");
  await expect.poll(() => new URL(page.url()).searchParams.get("line")).not.toBeNull();

  await page.keyboard.press("a");
  await expect(page.getByRole("main", { name: /^Accessible patch for/ })).toBeVisible();
  await page.keyboard.press("a");
  await expect(page.getByRole("main", { name: "Diff review workspace" })).toBeVisible();

  await page.keyboard.press("f");
  await expect(page.getByRole("button", { name: "Show all visible files" })).toBeVisible();
  await expect(page.locator("[data-file-path]")).toHaveCount(1);
  await page.keyboard.press("f");
  await expect(page.getByRole("button", { name: "Focus selected file" })).toBeVisible();

  await page.keyboard.press("c");
  const composer = page.getByRole("textbox", { name: /^Comment on / });
  await expect(composer).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(composer).toBeHidden();

  await page.keyboard.press("s");
  const settings = page.getByRole("dialog", { name: "Diff settings" });
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
});

test("viewed lifecycle: mark, skip, persist, filter, and reset", async ({ diagnostics, page }) => {
  void diagnostics;
  // The tree orders directories first, so the review opens on assets/blob.bin.
  const first = page.locator('[data-file-path="assets/blob.bin"]');
  await expect(page.locator('[data-file-path][aria-current="location"]')).toHaveAttribute(
    "data-file-path",
    "assets/blob.bin",
  );

  await first.getByRole("button", { name: "Mark assets/blob.bin viewed" }).click();
  await expect(
    first.getByRole("button", { name: "Mark assets/blob.bin unviewed" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(first.getByRole("button", { name: "Expand assets/blob.bin" })).toBeVisible();
  await expect(page.getByLabel(/^1 of \d+ files viewed$/)).toBeVisible();

  await page.keyboard.press("Shift+J");
  await expect.poll(() => new URL(page.url()).searchParams.get("file")).not.toBe("assets/blob.bin");

  await page.reload();
  await expect(page.getByLabel(/^1 of \d+ files viewed$/)).toBeVisible();

  await page.getByRole("button", { name: /^Filter review, showing/ }).click();
  await page.getByRole("checkbox", { name: "Hide viewed" }).check();
  await expect(page.locator('[data-file-path="assets/blob.bin"]')).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Diff settings" }).click();
  await page.getByRole("button", { name: "Reset review state" }).click();
  await page.getByRole("button", { name: "Reset review", exact: true }).click();
  await expect(page.getByLabel(/^0 of \d+ files viewed$/)).toBeVisible();
  await expect(page.locator('[data-file-path="assets/blob.bin"]')).toBeVisible();
});

test("review filters narrow files truthfully and clear honestly", async ({ diagnostics, page }) => {
  void diagnostics;
  await page.getByRole("button", { name: /^Filter review, showing/ }).click();
  await expect(page.getByRole("dialog", { name: "Filter review" })).toBeVisible();
  const pathFilter = page.getByRole("textbox", { name: "Filter changed files by path" });
  await expect(pathFilter).toBeFocused();

  await pathFilter.fill("src/");
  await expect(page.getByText(/^Showing 1 of \d+ changed files$/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Filter review, showing 1 of \d+ files, 1 active$/ }),
  ).toBeVisible();
  await expect(page.locator("[data-file-path]")).toHaveCount(1);
  await page.getByRole("button", { name: "Clear path filter" }).click();

  await page.getByRole("textbox", { name: "Filter by file extensions" }).fill("md");
  await expect(page.getByText(/^Showing 2 of \d+ changed files$/)).toBeVisible();
  await expect(page.locator('[data-file-path="README.md"]')).toBeVisible();
  await page.getByRole("textbox", { name: "Filter by file extensions" }).fill("");

  await page.getByRole("checkbox", { name: "Dependencies" }).check();
  await expect(page.getByText(/^Showing 1 of \d+ changed files$/)).toBeVisible();
  await expect(page.locator('[data-file-path="package.json"]')).toBeVisible();
  await page.getByRole("checkbox", { name: "Dependencies" }).uncheck();

  await page.getByRole("combobox", { name: "Filter by Git status" }).selectOption({
    label: "Modified",
  });
  await expect(page.getByText(/^Showing 6 of \d+ changed files$/)).toBeVisible();
  await expect(page.locator('[data-file-path="src/app.ts"]')).toBeVisible();

  await page.getByRole("checkbox", { name: "Conflicts only" }).check();
  await expect(page.getByText(/^Showing 0 of \d+ changed files$/)).toBeVisible();
  await expect(page.getByText("No files match")).toBeVisible();

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByRole("checkbox", { name: "Conflicts only" })).not.toBeChecked();
  await expect(
    page.getByRole("button", { name: /^Filter review, showing (\d+) of \1 files$/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close review filters" }).click();
  await expect(page.getByRole("dialog", { name: "Filter review" })).toBeHidden();
});

test("comment lifecycle: edit, persist, delete, packet actions, clear all", async ({
  context,
  diagnostics,
  page,
}) => {
  void diagnostics;
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: "http://127.0.0.1:4187",
  });
  await page.goto("/?file=src%2Fapp.ts");
  const file = page.locator('[data-file-path="src/app.ts"]');
  await expect(file).toBeVisible();

  const composer = await openLineComposer(file);
  await composer.fill("First pass note");
  await file.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(file.getByText("First pass note", { exact: true })).toBeVisible();

  await file.getByRole("button", { name: "Edit comment" }).click();
  const editor = file.getByRole("textbox", { name: /^Comment on additions line / });
  await expect(editor).toHaveValue("First pass note");
  await editor.fill("Edited pass note");
  await file.getByRole("button", { name: "Save", exact: true }).click();
  await expect(file.getByText("Edited pass note", { exact: true })).toBeVisible();

  await page.reload();
  await expect(page.locator('[data-file-path="src/app.ts"]')).toBeVisible();
  await expect(
    page.locator('[data-file-path="src/app.ts"]').getByText("Edited pass note", { exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Copy 1 note for agent" }).click();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toContain("Edited pass note");
  expect(clipboard).toContain("src/app.ts");

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download review packet as JSON" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^diffdeck-review-.+\.json$/);

  const terminalResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/review-packet" && response.status() === 202,
  );
  await page.getByRole("button", { name: "Send review packet to terminal" }).click();
  await terminalResponse;
  await expect(page.locator(".app-comment-action-badge")).toHaveAttribute("data-status", "copied");

  await page
    .locator('[data-file-path="src/app.ts"]')
    .getByRole("button", { name: "Delete comment" })
    .click();
  await expect(page.getByText("Edited pass note", { exact: true })).toBeHidden();
  await expect(page.getByRole("region", { name: "Comment actions" })).toBeHidden();

  await page
    .locator('[data-file-path="src/app.ts"]')
    .getByRole("button", { name: "Add file-level note to src/app.ts" })
    .click();
  await page
    .getByRole("textbox", { name: "File-level note for src/app.ts" })
    .fill("Sweep the whole module");
  await page.getByRole("button", { name: "Add note" }).click();
  const draft = await openLineComposer(file);
  await draft.fill("Keep this unfinished comment");
  await page.getByRole("tab", { name: /^Notes/ }).click();
  await page.getByRole("button", { name: "Clear 1 note" }).click();
  await page.getByRole("button", { name: "Confirm clear 1 note" }).click();
  await expect(page.getByRole("button", { name: /^Copy \d+ note/ })).toBeHidden();
  await expect(draft).toHaveValue("Keep this unfinished comment");
  await page.reload();
  await expect(draft).toHaveValue("Keep this unfinished comment");
  await file.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(file.getByText("Keep this unfinished comment", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy 1 note for agent" })).toBeVisible();
});

test("a note label survives edit, cancel, reload, Notes and both handoff formats", async ({
  context,
  diagnostics,
  page,
}) => {
  void diagnostics;
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: "http://127.0.0.1:4187",
  });
  await page.goto("/?file=src%2Fapp.ts");
  const file = page.locator('[data-file-path="src/app.ts"]');
  const labels = file.getByRole("group", { name: "Note label" });
  const composer = await openLineComposer(file);
  await composer.fill("Null input crashes here");
  await labels.getByRole("button", { name: "Nit" }).click();
  await labels.getByRole("button", { name: "Nit" }).click();
  await expect(labels.getByRole("button", { name: "Nit" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await labels.getByRole("button", { name: "Blocking" }).click();
  await expect(labels.getByRole("button", { name: "Blocking" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await file.getByRole("button", { name: "Comment", exact: true }).click();
  const saved = file.locator('[data-variant="saved"]');
  await expect(saved.locator('[data-intent="blocking"]')).toHaveText("Blocking");

  await file.getByRole("button", { name: "Edit comment" }).click();
  await labels.getByRole("button", { name: "FYI" }).click();
  await file.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(saved.locator('[data-intent="blocking"]')).toBeVisible();

  await file.getByRole("button", { name: "Edit comment" }).click();
  await expect(labels.getByRole("button", { name: "Blocking" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await labels.getByRole("button", { name: "Nit" }).click();
  await file.getByRole("button", { name: "Save", exact: true }).click();
  await expect(saved.locator('[data-intent="nit"]')).toHaveText("Nit");

  await page.reload();
  await expect(
    page.locator('[data-file-path="src/app.ts"] [data-variant="saved"] [data-intent="nit"]'),
  ).toBeVisible();
  await page.getByRole("tab", { name: /^Notes/ }).click();
  await expect(page.locator('[data-note-id] [data-intent="nit"]')).toHaveText("Nit");

  await page.getByRole("button", { name: "Copy 1 note for agent" }).click();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toMatch(/^1\. src\/app\.ts:\d+ \(new file\) \[nit, optional\]$/m);

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download review packet as JSON" }).click();
  const downloadPath = await (await downloadPromise).path();
  const packet = JSON.parse(await readFile(downloadPath, "utf8"));
  expect(packet.version).toBe(2);
  expect(packet.comments).toEqual([
    expect.objectContaining({ body: "Null input crashes here", intent: "nit" }),
  ]);
});

test("labels work in the linear view, on file notes, and in Notes edit", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  // Plain HTTP on a LAN has getRandomValues but lacks randomUUID.
  await page.addInitScript(() => {
    Object.defineProperty(crypto, "randomUUID", { value: undefined });
  });
  await page.goto("/?file=src%2Fapp.ts");
  await page.getByRole("button", { name: "Open accessible linear patch view" }).click();
  const patch = page.getByRole("main", { name: /Accessible patch for/ });
  const pressed = (scope: import("@playwright/test").Locator, name: string) =>
    expect(scope.getByRole("group", { name: "Note label" }).getByRole("button", { name }));
  await patch
    .getByRole("button", { name: /^Comment/ })
    .first()
    .click();
  await page.getByPlaceholder("What should change?").fill("Linear blocker");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Blocking" })).toBeFocused();
  await page.keyboard.press("Space");
  await pressed(patch, "Blocking").toHaveAttribute("aria-pressed", "true");
  await patch.getByRole("button", { name: "Add note" }).click();
  await expect(patch.locator('aside [data-intent="blocking"]')).toHaveText("Blocking");
  await patch.getByRole("button", { name: /^Comment \(1\)/ }).click();
  await pressed(patch, "Blocking").toHaveAttribute("aria-pressed", "false");
  await patch.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Rich diff", exact: true }).click();

  const file = page.locator('[data-file-path="src/app.ts"]');
  await expect(file.locator('[data-variant="saved"] [data-intent="blocking"]')).toBeVisible();
  const fileNote = page.getByRole("dialog", { name: "File-level note" });
  await file.getByRole("button", { name: "Add file-level note to src/app.ts" }).click();
  await fileNote.getByRole("textbox").fill("File FYI");
  await fileNote.getByRole("button", { name: "FYI" }).click();
  await fileNote.getByRole("button", { name: "Keep draft" }).click();
  await page.reload();
  await file.getByRole("button", { name: "Add file-level note to src/app.ts" }).click();
  await expect(fileNote.getByRole("textbox")).toHaveValue("File FYI");
  await pressed(fileNote, "FYI").toHaveAttribute("aria-pressed", "true");
  await fileNote.getByRole("button", { name: "Add note" }).click();
  await file.getByRole("button", { name: "Add file-level note to src/app.ts" }).click();
  await pressed(fileNote, "FYI").toHaveAttribute("aria-pressed", "false");
  await fileNote.getByRole("button", { name: "Close file-level note" }).click();

  await page.getByRole("tab", { name: /^Notes/ }).click();
  const fileCard = page.locator("[data-note-id]").filter({ hasText: "File FYI" });
  const lineCard = page.locator("[data-note-id]").filter({ hasText: "Linear blocker" });
  await expect(fileCard.locator('[data-intent="fyi"]')).toHaveText("FYI");
  await fileCard.getByRole("button", { name: "Edit note in src/app.ts" }).click();
  await pressed(fileCard, "FYI").toHaveAttribute("aria-pressed", "true");
  await fileCard.getByRole("button", { name: "Nit" }).click();
  await fileCard.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(fileCard.locator('[data-intent="fyi"]')).toBeVisible();
  await fileCard.getByRole("button", { name: "Edit note in src/app.ts" }).click();
  await fileCard.getByRole("button", { name: "FYI" }).click();
  await fileCard.getByRole("button", { name: "Save", exact: true }).click();
  await expect(fileCard.locator("[data-intent]")).toHaveCount(0);
  await file.getByRole("button", { name: "Edit comment" }).click();
  await file
    .getByRole("group", { name: "Note label" })
    .getByRole("button", { name: "FYI" })
    .click();
  await lineCard.getByRole("button", { name: "Edit note in src/app.ts" }).click();
  await lineCard.getByRole("button", { name: "Nit" }).click();
  await lineCard.getByRole("button", { name: "Save", exact: true }).click();
  await expect(lineCard.locator('[data-intent="nit"]')).toBeVisible();
  await pressed(file, "FYI").toHaveAttribute("aria-pressed", "true");
  await file.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(file.locator('[data-variant="saved"] [data-intent="nit"]')).toBeVisible();

  await page.getByText("Preview exact packet", { exact: true }).click();
  const markdown = page.getByLabel("Exact markdown review packet");
  await expect(markdown).toContainText(/src\/app\.ts:\d+ \((old|new) file\) \[nit, optional\]/);
  await expect(markdown).toContainText("src/app.ts (file-level note)\n");
  await expect(markdown).not.toContainText("FYI, no change needed");
});

test("a review summary hands off alone, survives reload, clears, and joins notes", async ({
  context,
  diagnostics,
  page,
}) => {
  void diagnostics;
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: "http://127.0.0.1:4187",
  });
  await page.getByRole("tab", { name: /^Notes/ }).click();
  const summary = page.getByRole("textbox", { name: "Review summary" });
  await summary.fill("Looks good. No changes needed.");
  await summary.press("Escape");
  await expect(summary).not.toBeFocused();
  await page.goto("/?file=src%2Fapp.ts");
  await page.getByRole("tab", { name: /^Notes/ }).click();
  await expect(summary).toHaveValue("Looks good. No changes needed.");
  await page.getByRole("button", { name: "Copy review summary for agent" }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toMatch(/## Review summary\n\nLooks good\. No changes needed\.$/);
  const terminal = page.waitForRequest((request) => request.url().endsWith("/api/review-packet"));
  await page.getByRole("button", { name: "Send review packet to terminal" }).click();
  expect((await terminal).postDataJSON()).toMatchObject({
    summary: "Looks good. No changes needed.",
  });
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download review packet as JSON" }).click();
  const text = (await (await (await download).createReadStream()).toArray()).join("");
  expect(JSON.parse(text)).toMatchObject({ summary: "Looks good. No changes needed.", version: 2 });

  await page.getByRole("button", { name: "Clear review summary" }).click();
  await expect(summary).toBeFocused();
  await expect(page.getByRole("region", { name: "Comment actions" })).toBeHidden();

  await summary.fill("Ship after the naming fix");
  await page
    .locator('[data-file-path="src/app.ts"]')
    .getByRole("button", { name: "Add file-level note to src/app.ts" })
    .click();
  await page.getByRole("textbox", { name: "File-level note for src/app.ts" }).fill("Rename it");
  await page.getByRole("button", { name: "Add note" }).click();
  await page.getByRole("tab", { name: /^Notes/ }).click();
  await expect(
    page.getByRole("button", { name: "Copy 1 note and summary for agent" }),
  ).toBeVisible();
  await page.getByText("Preview exact packet", { exact: true }).click();
  await expect(page.getByLabel("Exact markdown review packet")).toContainText(
    "Ship after the naming fix\n\nAddress these diff review comments:",
  );
});

test("a rejected save warns, offers the notes as JSON, and clears once saving works", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/?file=src%2Fapp.ts");
  const file = page.locator('[data-file-path="src/app.ts"]');
  const warning = page.getByRole("region", { name: "Review not saved" });
  const save = warning.getByRole("button", { name: "Download JSON" });
  const composer = await openLineComposer(file);
  await composer.fill("Only in this tab");
  await expect(warning).toBeHidden();

  await rejectReviewSaves(page);
  await composer.pressSequentially(", still typing");
  await expect(warning.getByRole("alert")).toContainText("aren’t being saved in this browser");
  // The warning moves the page down without taking the composer's focus or text.
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Only in this tab, still typing");
  await expect(save).toBeHidden();

  await file.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(save).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await save.click();
  const packet = JSON.parse(await readFile(await (await downloadPromise).path(), "utf8"));
  expect(packet.comments).toEqual([
    expect.objectContaining({ body: "Only in this tab, still typing" }),
  ]);
  await expect(warning).toBeVisible();

  await page.evaluate(() => (window as unknown as { restoreSaves: () => void }).restoreSaves());
  await file.getByRole("button", { name: "Edit comment" }).click();
  await file.getByRole("textbox", { name: /^Comment on additions line / }).fill("Saved again");
  await file.getByRole("button", { name: "Save", exact: true }).click();
  await expect(warning).toBeHidden();
  await page.reload();
  await expect(file.getByText("Saved again", { exact: true })).toBeVisible();
  await expect(warning).toBeHidden();
});

test("the rejected-save warning and its download fit Files and Review at 320px", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.setViewportSize({ height: 568, width: 320 });
  await rejectReviewSaves(page);
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await page.getByRole("tab", { name: /^Notes/ }).click();
  await page.getByRole("textbox", { name: "Review summary" }).fill("Only in this tab");
  const warning = page.getByRole("region", { name: "Review not saved" });
  const expectWarningFits = async () => {
    await expect(warning.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await expect(warning.getByRole("button", { name: "Download JSON" })).toBeInViewport({
      ratio: 1,
    });
  };
  await expectWarningFits();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByRole("main")).toBeVisible();
  await expectWarningFits();
});

/** Fails only review saves, as a full quota does. `restoreSaves()` in the page undoes it. */
async function rejectReviewSaves(page: Page): Promise<void> {
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (value.includes('"commentExports"')) throw new DOMException("Full", "QuotaExceededError");
      setItem.call(this, key, value);
    };
    Object.assign(window, {
      restoreSaves: () => {
        Storage.prototype.setItem = setItem;
      },
    });
  });
}

test("deep links with line and side land on the requested change", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/?file=src%2Fapp.ts&line=2&side=additions");
  await expect(
    page.locator('[data-file-path="src/app.ts"][aria-current="location"]'),
  ).toBeVisible();
  await expect(
    page
      .locator('[data-file-path="src/app.ts"] diffs-container [data-line-type="change-addition"]')
      .first(),
  ).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get("file")).toBe("src/app.ts");
  await expect.poll(() => new URL(page.url()).searchParams.get("line")).toBe("2");
  await expect.poll(() => new URL(page.url()).searchParams.get("side")).toBe("additions");
});

test("image diff supports side-by-side, overlay, and swipe modes", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/?file=assets%2Flogo.png");
  const imageDiff = page.getByRole("region", { name: "Image diff for assets/logo.png" });
  await expect(imageDiff).toBeVisible();
  await expect(imageDiff.getByRole("img", { name: "Before version" })).toBeVisible();
  await expect(imageDiff.getByRole("img", { name: "After version" })).toBeVisible();

  const modeGroup = imageDiff.getByRole("group", { name: "Image comparison mode" });
  await expect(modeGroup.getByRole("button", { name: "Side by side" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await modeGroup.getByRole("button", { name: "Overlay" }).click();
  await expect(imageDiff.getByRole("slider", { name: "Overlay opacity" })).toBeVisible();

  await modeGroup.getByRole("button", { name: "Swipe" }).click();
  await expect(imageDiff.getByRole("slider", { name: "Swipe reveal percentage" })).toBeVisible();

  await modeGroup.getByRole("button", { name: "Side by side" }).click();
  await expect(imageDiff.getByRole("img", { name: "Before version" })).toBeVisible();
});

test("dependency summary toggles to the raw source diff and back", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/?file=package.json");
  const file = page.locator('[data-file-path="package.json"]');
  const summary = page.getByRole("region", { name: "Dependency changes for package.json" });
  await expect(summary).toBeVisible();
  await expect(page.getByText("19.0.0 → 20.0.0")).toBeVisible();

  await file.getByRole("button", { name: "Show source diff" }).click();
  await expect(summary).toBeHidden();
  await expect(file.locator("diffs-container")).toBeVisible();

  await file.getByRole("button", { name: "Show package summary" }).click();
  await expect(
    page.getByRole("region", { name: "Dependency changes for package.json" }),
  ).toBeVisible();
});

test("binary and unusual paths stay reviewable", async ({ diagnostics, page }) => {
  void diagnostics;
  await page.goto("/?file=assets%2Fblob.bin");
  await expect(page.locator('[data-file-path="assets/blob.bin"]')).toBeVisible();
  await expect(page.getByText("Binary file not shown")).toBeVisible();

  await page.getByRole("button", { name: "Flat file view" }).click();
  const search = page.getByRole("searchbox", { name: "Search files" });
  await search.fill("space");
  await page.getByRole("button", { name: /^docs\/space # question\?\.md,/ }).click();
  await expect(page.locator('[data-file-path="docs/space # question?.md"]')).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("file"))
    .toBe("docs/space # question?.md");
});

test("diff settings apply theme, layout, and line numbers live", async ({ diagnostics, page }) => {
  void diagnostics;
  await page.goto("/?file=src%2Fapp.ts");
  await expect(page.locator('[data-file-path="src/app.ts"]')).toBeVisible();

  await page.getByRole("button", { name: "Diff settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Diff settings" });
  await expect(dialog).toBeVisible();

  await dialog.getByRole("button", { name: "Dark", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
    .toBe(true);
  await dialog.getByRole("button", { name: "Light", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("light")))
    .toBe(true);

  await dialog.getByRole("button", { name: "Unified", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Unified", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  const lineNumbers = dialog.getByRole("checkbox", { name: "Line nums" });
  await lineNumbers.uncheck();
  await expect(lineNumbers).not.toBeChecked();
  await lineNumbers.check();
  await expect(lineNumbers).toBeChecked();

  await page.keyboard.press("Escape");
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("light")))
    .toBe(true);
  await page.getByRole("button", { name: "Diff settings" }).click();
  await expect(
    page
      .getByRole("dialog", { name: "Diff settings" })
      .getByRole("button", { name: "Unified", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("auto-collapsed large files expand on demand", async ({ diagnostics, page }) => {
  void diagnostics;
  await page.goto("/?file=large.txt");
  const file = page.locator('[data-file-path="large.txt"]');
  await expect(file).toBeVisible();
  await expect(file.getByRole("button", { name: "Expand large.txt" })).toBeVisible();

  await file.getByRole("button", { name: "Expand large.txt" }).click();
  await expect(file.getByText("line 0", { exact: true })).toBeVisible();

  await file.getByRole("button", { name: "Collapse large.txt" }).click();
  await expect(file.getByText("line 0", { exact: true })).toBeHidden();
});

test("heavy diffs fall back to lightweight rendering", async ({ diagnostics, page }) => {
  void diagnostics;
  const heavyPath = "heavy/big-module.ts";
  const heavyLines = Array.from(
    { length: 2_500 },
    (_, index) => `+export const v${index} = ${index};`,
  );
  await page.route("**/api/session**", async (route) => {
    await route.fulfill({
      body: JSON.stringify({
        capabilities: {
          editor: false,
          structural: false,
          watch: false,
          write: false,
          writeActions: [],
        },
        currentDirectory: ".",
        diffArgs: [],
        files: [
          {
            additions: 2_500,
            changeType: "new",
            deletions: 0,
            diffId: "heavy-1",
            gitStatus: "added",
            path: heavyPath,
          },
        ],
        preferences: { whitespaceMode: "normal" },
        repoRoot: "/fixture/heavy",
        snapshotId: "heavy-v1",
      }),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.route("**/api/file-diff**", async (route) => {
    const fileDiff = processPatch(
      `diff --git a/${heavyPath} b/${heavyPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${heavyPath}\n@@ -0,0 +1,2500 @@\n${heavyLines.join("\n")}\n`,
    ).files[0];
    await route.fulfill({
      body: JSON.stringify(fileDiff),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  const heavyFile = page.locator(`[data-file-path="${heavyPath}"]`);
  await expect(heavyFile).toBeVisible();
  // Files this large start auto-collapsed; the lightweight renderer appears
  // once the reviewer expands the card.
  await heavyFile.getByRole("button", { name: "Expand heavy/big-module.ts" }).click();
  await expect(page.getByLabel(/diff rows \(lightweight rendering\)/)).toBeVisible();
});

test("editor opens from the file menu and the o shortcut", async ({ diagnostics, page }) => {
  void diagnostics;
  await page.goto("/?file=src%2Fapp.ts");
  const file = page.locator('[data-file-path="src/app.ts"]');
  await expect(file).toBeVisible();

  // The shortcut runs first while focus is still on the document body; the
  // file-actions menu suppresses shortcuts once it has been opened.
  await page.keyboard.press("o");
  await expect(page.getByText("Opened selected file in editor.")).toBeVisible();

  await file.getByRole("button", { name: "More actions for src/app.ts" }).click();
  await page.getByRole("button", { name: "Open src/app.ts in editor" }).click();
  await expect(page.getByText(/^Opened src\/app\.ts/).first()).toBeVisible();
});
