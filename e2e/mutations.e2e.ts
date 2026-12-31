import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { createConflictRepo, createRepo, git, launchDiffdeck, writeRepoFile } from "./harness.js";
import { expect, openLineComposer, test } from "./test.js";

// Each test runs against its own server and disposable repository so that real
// write, watch, and reconciliation flows never leak state into other tests.
// Navigating to about:blank before stopping the server keeps browser
// diagnostics clean of connection-refused noise from the SSE stream.

test("write actions stage and revert whole files against the real repository", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createRepo(
    { "a.txt": "alpha one\nalpha two\n", "b.txt": "bravo one\nbravo two\n" },
    { "a.txt": "alpha one\nalpha two changed\n", "b.txt": "bravo CHANGED\nbravo two\n" },
  );
  const server = await launchDiffdeck(fixture.repo, ["--write"]);
  try {
    await page.goto(`${server.baseURL}/`);
    await expect(page.getByRole("main")).toBeVisible();
    const fileA = page.locator('[data-file-path="a.txt"]');
    await expect(fileA).toBeVisible();

    await fileA.getByRole("button", { name: "More actions for a.txt" }).click();
    await page.getByRole("button", { name: "Stage whole file", exact: true }).click();
    await expect(page.getByText(/^Staged /).first()).toBeVisible();
    await expect(page.locator('[data-file-path="a.txt"]')).toHaveCount(0);
    expect(git(fixture.repo, "diff", "--cached", "--name-only")).toContain("a.txt");
    expect(git(fixture.repo, "diff", "--name-only")).not.toContain("a.txt");

    const fileB = page.locator('[data-file-path="b.txt"]');
    await fileB.getByRole("button", { name: "More actions for b.txt" }).click();
    await page.getByRole("button", { name: "Revert whole file", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Revert whole file?" });
    await dialog.getByRole("button", { name: "Revert whole file" }).click();
    await expect(page.getByText(/^Reverted /).first()).toBeVisible();
    await expect(page.locator('[data-file-path="b.txt"]')).toHaveCount(0);
    expect(readFileSync(join(fixture.repo, "b.txt"), "utf8")).toBe("bravo one\nbravo two\n");
    await expect(page.getByRole("heading", { name: "No diff to render" })).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("hunk expansion reveals context and hunk-scoped staging targets one hunk", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const baseline = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
  const changed = [...baseline];
  changed[2] = "line 3 changed";
  changed[36] = "line 37 changed";
  const fixture = createRepo(
    { "multi.txt": `${baseline.join("\n")}\n` },
    { "multi.txt": `${changed.join("\n")}\n` },
  );
  const server = await launchDiffdeck(fixture.repo, ["--write"]);
  try {
    await page.goto(`${server.baseURL}/?file=multi.txt`);
    const file = page.locator('[data-file-path="multi.txt"]');
    await expect(file).toBeVisible();
    await expect(file.getByText("line 3 changed", { exact: true })).toBeVisible();

    const rows = file.locator("diffs-container [data-line-type]");
    const rowsBefore = await rows.count();
    await file
      .getByRole("button", { name: /Expand unchanged lines/ })
      .first()
      .click();
    await expect.poll(() => rows.count()).toBeGreaterThan(rowsBefore);

    await file.getByRole("button", { name: "More actions for multi.txt" }).click();
    await page
      .getByRole("combobox", { name: "Action scope for multi.txt" })
      .selectOption({ label: "Hunk 2" });
    await page.getByRole("button", { name: "Stage hunk 2", exact: true }).click();
    await expect(page.getByText(/^Staged /).first()).toBeVisible();

    await expect(page.locator('[data-file-path="multi.txt"]')).toBeVisible();
    expect(git(fixture.repo, "diff", "--cached")).toContain("line 37 changed");
    expect(git(fixture.repo, "diff")).toContain("line 3 changed");
    expect(git(fixture.repo, "diff")).not.toContain("line 37 changed");
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("watch events offer manual refresh and honor the auto-refresh setting", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createRepo(
    { "watch-a.txt": "one\ntwo\n", "watch-b.txt": "ten\ntwenty\n" },
    { "watch-a.txt": "one\ntwo changed\n" },
  );
  const server = await launchDiffdeck(fixture.repo, ["--watch", "--watch-interval", "200"]);
  try {
    await page.goto(`${server.baseURL}/?file=watch-a.txt`);
    await expect(page.locator('[data-file-path="watch-a.txt"]')).toBeVisible();
    await expect(page.locator('[data-file-path="watch-b.txt"]')).toHaveCount(0);

    writeRepoFile(fixture.repo, "watch-b.txt", "ten CHANGED\ntwenty\n");
    await expect(page.getByText("Repository changes detected")).toBeVisible();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.locator('[data-file-path="watch-b.txt"]')).toBeVisible();

    await page.keyboard.press("s");
    const dialog = page.getByRole("dialog", { name: "Diff settings" });
    await dialog.getByRole("checkbox", { name: "Auto refresh" }).check();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    writeRepoFile(fixture.repo, "watch-a.txt", "one\ntwo changed\nthree added\n");
    await expect(page.getByText("Diff refreshed after a repository change.")).toBeVisible();
    await expect(
      page.locator('[data-file-path="watch-a.txt"]').getByText("three added", { exact: true }),
    ).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a watching tab refreshing last preserves notes saved in another tab", async ({
  context,
  page,
}) => {
  const fixture = createRepo(
    { "edited.txt": "before\n", "reviewed.txt": "before\n" },
    { "edited.txt": "first edit\n", "reviewed.txt": "review this\n" },
  );
  const server = await launchDiffdeck(fixture.repo, ["--watch", "--watch-interval", "60000"]);
  const watcher = await context.newPage();
  try {
    await context.addInitScript(() =>
      localStorage.setItem("diffdeck.settings.autoRefresh", "true"),
    );
    await page.goto(server.baseURL);
    const reviewed = page.locator('[data-file-path="reviewed.txt"]');
    await expect(reviewed.getByText("review this")).toBeVisible();
    await watcher.goto(server.baseURL);
    await expect(watcher.getByText("first edit", { exact: true })).toBeVisible();

    await (await openLineComposer(reviewed)).fill("Keep this note");
    await reviewed.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(reviewed.getByText("Keep this note")).toBeVisible();

    // Make the stale tab apply its cached response after the author has refreshed.
    await watcher.route("**/api/session**", async (route) => {
      await page.getByText("second edit", { exact: true }).waitFor();
      await route.continue();
    });
    writeRepoFile(fixture.repo, "edited.txt", "second edit\n");
    await page.getByRole("button", { name: "Refresh diff" }).click();
    await expect(watcher.getByText("second edit", { exact: true })).toBeVisible();
    await page.reload();
    await expect(reviewed.getByText("Keep this note")).toBeVisible();
  } finally {
    await watcher.close();
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("tabs reviewing the same diff keep each other's notes and progress", async ({
  context,
  page,
}) => {
  const fixture = createRepo(
    { "edited.txt": "before\n", "reviewed.txt": "before\n" },
    { "edited.txt": "first edit\n", "reviewed.txt": "review this\n" },
  );
  const server = await launchDiffdeck(fixture.repo);
  const other = await context.newPage();
  const reviewed = page.locator('[data-file-path="reviewed.txt"]');
  try {
    await page.goto(server.baseURL);
    await expect(reviewed.getByText("review this")).toBeVisible();
    await other.goto(server.baseURL);
    await expect(other.getByText("first edit", { exact: true })).toBeVisible();

    await (await openLineComposer(reviewed)).fill("Keep this note");
    await reviewed.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(reviewed.getByText("Keep this note")).toBeVisible();
    // This tab loaded before the note existed.
    await other
      .locator('[data-file-path="reviewed.txt"]')
      .getByRole("button", { name: "Mark reviewed.txt viewed" })
      .click();
    await expect(other.getByLabel("1 of 2 files viewed")).toBeVisible();

    writeRepoFile(fixture.repo, "edited.txt", "second edit\n");
    await page.getByRole("button", { name: "Refresh diff" }).click();
    await expect(page.getByText("second edit", { exact: true })).toBeVisible();
    await expect(reviewed.getByText("Keep this note")).toBeVisible();

    await page.reload();
    await expect(page.getByText("second edit", { exact: true })).toBeVisible();
    await expect(page.getByLabel("1 of 2 files viewed")).toBeVisible();
    await page.getByRole("tab", { name: /^Notes/ }).click();
    await expect(page.locator("[data-note-id]")).toContainText("Keep this note");
  } finally {
    await other.close();
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("browser reload reads edits without watch and keeps review progress", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createRepo(
    { "edited.txt": "before\n", "reviewed.txt": "before\n" },
    { "edited.txt": "first edit\n", "reviewed.txt": "review this\n" },
  );
  const server = await launchDiffdeck(fixture.repo);
  const edited = page.locator('[data-file-path="edited.txt"]');
  const reviewed = page.locator('[data-file-path="reviewed.txt"]');
  try {
    await page.goto(`${server.baseURL}/`);
    await expect(edited.getByText("first edit", { exact: true })).toBeVisible();
    await (await openLineComposer(reviewed)).fill("Keep this note");
    await reviewed.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(reviewed.getByText("Keep this note")).toBeVisible();
    await reviewed.getByRole("button", { name: "Mark reviewed.txt viewed" }).click();
    await expect(page.getByLabel("1 of 2 files viewed")).toBeVisible();

    writeRepoFile(fixture.repo, "edited.txt", "second edit\n");
    await page.reload();
    await expect(edited.getByText("second edit", { exact: true })).toBeVisible();
    await expect(edited.getByText("first edit", { exact: true })).toHaveCount(0);
    await expect(
      reviewed.getByRole("button", { name: "Mark reviewed.txt unviewed" }),
    ).toBeVisible();
    await page.getByRole("tab", { name: /^Notes/ }).click();
    await expect(page.locator("[data-note-id]")).toContainText("Keep this note");
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a refresh loads only the file that changed", async ({ diagnostics, page }) => {
  void diagnostics;
  const paths = ["kept-a.txt", "edited.txt", "kept-b.txt"];
  const fixture = createRepo(
    Object.fromEntries(paths.map((path) => [path, "before\n"])),
    Object.fromEntries(paths.map((path) => [path, `first edit of ${path}\n`])),
  );
  const server = await launchDiffdeck(fixture.repo);
  const requested: (string | null)[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/file-diff") requested.push(url.searchParams.get("path"));
  });
  const text = (path: string, value: string) =>
    page.locator(`[data-file-path="${path}"]`).getByText(value, { exact: true });
  try {
    await page.goto(`${server.baseURL}/`);
    for (const path of paths) await expect(text(path, `first edit of ${path}`)).toBeVisible();

    writeRepoFile(fixture.repo, "edited.txt", "second edit\n");
    requested.length = 0;
    await page.getByRole("button", { name: "Refresh diff" }).click();
    await expect(text("edited.txt", "second edit")).toBeVisible();
    await expect(text("edited.txt", "first edit of edited.txt")).toHaveCount(0);
    for (const path of ["kept-a.txt", "kept-b.txt"]) {
      await expect(text(path, `first edit of ${path}`)).toBeVisible();
    }
    expect(requested).toEqual(["edited.txt"]);
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a change made while the watch connection is down is noticed on reconnect", async ({
  page,
}) => {
  const fixture = createRepo({ "watch.txt": "one\ntwo\n" }, { "watch.txt": "one\ntwo changed\n" });
  const server = await launchDiffdeck(fixture.repo, ["--watch", "--watch-interval", "100"]);
  try {
    // Hold the first connection back until the repository has already changed.
    let connections = 0;
    await page.route("**/api/events*", async (route) => {
      connections += 1;
      if (connections === 1) {
        writeRepoFile(fixture.repo, "watch.txt", "one\ntwo changed\nmissed\n");
        await expect
          .poll(async () =>
            JSON.stringify(await (await fetch(`${server.baseURL}/api/session`)).json()),
          )
          .toContain('"additions":2');
      }
      await route.continue();
    });
    await page.goto(`${server.baseURL}/?file=watch.txt`);
    await expect(page.getByText("Repository changes detected")).toBeVisible();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.locator('[data-file-path="watch.txt"]').getByText("missed")).toBeVisible();

    // Changing how updates are handled must not drop the connection.
    await page.keyboard.press("s");
    await page.getByRole("checkbox", { name: "Auto refresh" }).check();
    await page.keyboard.press("Escape");
    writeRepoFile(fixture.repo, "watch.txt", "one\ntwo changed\nautomatic\n");
    await expect(page.locator('[data-file-path="watch.txt"]').getByText("automatic")).toBeVisible();
    expect(connections).toBe(1);
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("notes reconcile to stale and resolved states and the re-review summary clears them", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const noteBaseline = Array.from({ length: 12 }, (_, index) => `alpha ${index + 1}`);
  const noteChanged = [...noteBaseline];
  noteChanged[4] = "alpha five CHANGED";
  const resolvedBaseline = Array.from({ length: 8 }, (_, index) => `row ${index + 1}`);
  const resolvedChanged = [...resolvedBaseline];
  resolvedChanged[3] = "row four CHANGED";
  const fixture = createRepo(
    {
      "note.txt": `${noteBaseline.join("\n")}\n`,
      "resolved.txt": `${resolvedBaseline.join("\n")}\n`,
    },
    {
      "note.txt": `${noteChanged.join("\n")}\n`,
      "resolved.txt": `${resolvedChanged.join("\n")}\n`,
    },
  );
  const server = await launchDiffdeck(fixture.repo);
  try {
    const addLineNote = async (path: string, body: string) => {
      await page.goto(`${server.baseURL}/?file=${encodeURIComponent(path)}`);
      const file = page.locator(`[data-file-path="${path}"]`);
      await expect(file).toBeVisible();
      await (await openLineComposer(file)).fill(body);
      await file.getByRole("button", { name: "Comment", exact: true }).click();
      await expect(file.getByText(body, { exact: true })).toBeVisible();
    };
    await addLineNote("note.txt", "Track alpha");
    await addLineNote("resolved.txt", "Resolve me");

    // The commented content becomes ambiguous in note.txt (two identical
    // additions) and disappears entirely from resolved.txt.
    const ambiguous = [...noteChanged];
    ambiguous[8] = "alpha five CHANGED";
    writeRepoFile(fixture.repo, "note.txt", `${ambiguous.join("\n")}\n`);
    const resolvedNext = [...resolvedBaseline];
    resolvedNext[6] = "row seven CHANGED";
    writeRepoFile(fixture.repo, "resolved.txt", `${resolvedNext.join("\n")}\n`);

    await page.getByRole("button", { name: "Refresh diff" }).click();
    // Stale notes flag the Notes tab so the reviewer knows to look there.
    await expect(page.getByRole("img", { name: "1 stale" })).toBeVisible();
    await page.getByRole("tab", { name: /^Notes/ }).click();
    const summary = page.getByRole("region", { name: "Re-review summary" });
    await expect(summary).toBeVisible();
    await expect(summary).toContainText("1 stale · 1 resolved");
    const search = page.getByRole("searchbox", { name: "Search notes by text or file path" });
    await search.fill("note.txt");
    await expect(summary).toBeHidden();
    await expect(page.locator("[data-note-id]")).toHaveCount(1);
    await expect(page.locator("[data-note-id]")).toContainText("Track alpha");
    await search.press("Escape");
    await expect(summary).toBeVisible();

    await page.getByRole("button", { name: "Reopen note in note.txt" }).click();
    await expect(summary).toContainText("0 stale · 1 resolved");

    await summary.getByRole("button", { name: "Clear resolved" }).click();
    await expect(summary).toBeHidden();
    await expect(page.getByText("Resolve me", { exact: true })).toBeHidden();
    await expect(page.getByText("Track alpha", { exact: true }).first()).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

const numberedRows = (edits: Record<number, string>) =>
  Array.from({ length: 12 }, (_, index) => `${edits[index + 1] ?? `row ${index + 1}`}\n`).join("");

/** Leaves a line note on each noted file and marks it viewed, which collapses it. */
async function reviewWithViewedNotes(page: Page, noted: string[]) {
  const paths = [...noted, "other.txt"];
  const fixture = createRepo(
    Object.fromEntries(paths.map((path) => [path, numberedRows({})])),
    Object.fromEntries(paths.map((path) => [path, numberedRows({ 5: `edit of ${path}` })])),
  );
  const server = await launchDiffdeck(fixture.repo);
  const leaveNotes = async () => {
    for (const path of noted) {
      await page.goto(`${server.baseURL}/?file=${path}`);
      const file = page.locator(`[data-file-path="${path}"]`);
      await (await openLineComposer(file)).fill(`Note on ${path}`);
      await file.getByRole("button", { name: "Comment", exact: true }).click();
      await expect(file.getByText(`Note on ${path}`, { exact: true })).toBeVisible();
      await file.getByRole("button", { name: `Mark ${path} viewed` }).click();
      await expect(file.getByRole("button", { name: `Expand ${path}` })).toBeVisible();
    }
    await page.goto(`${server.baseURL}/?file=other.txt`);
    await expect(
      page.locator('[data-file-path="other.txt"]').getByText("edit of other.txt", { exact: true }),
    ).toBeVisible();
  };
  return { fixture, leaveNotes, server };
}

test("a refresh checks notes in collapsed files before calling them stale", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const { fixture, leaveNotes, server } = await reviewWithViewedNotes(page, [
    "doubled.txt",
    "kept.txt",
  ]);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await leaveNotes();
    await page.getByRole("tab", { name: /^Notes/ }).click();
    await page.getByText("Preview exact packet").click();
    const packet = page.getByLabel("Exact markdown review packet");
    await expect(packet).toContainText("kept.txt:5 (new file) Context:");

    // The noted line moves down by one in kept.txt and becomes ambiguous in doubled.txt.
    writeRepoFile(
      fixture.repo,
      "kept.txt",
      `new first row\n${numberedRows({ 5: "edit of kept.txt" })}`,
    );
    writeRepoFile(
      fixture.repo,
      "doubled.txt",
      numberedRows({ 5: "edit of doubled.txt", 9: "edit of doubled.txt" }),
    );
    const requested: (string | null)[] = [];
    await page.route(
      (url) => url.pathname === "/api/file-diff",
      async (route) => {
        requested.push(new URL(route.request().url()).searchParams.get("path"));
        await held;
        await route.continue();
      },
    );
    await page.getByRole("button", { name: "Refresh diff" }).click();

    const summary = page.getByRole("region", { name: "Re-review summary" });
    await expect(summary).toBeVisible();
    await expect(packet).not.toContainText("stale, may be outdated");
    await expect(packet).toContainText(
      "kept.txt:5 (new file) [not checked against the latest diff]",
    );
    await expect(summary).toContainText("Checking 2 notes");
    await expect(summary.getByRole("button", { name: "Delete stale" })).toHaveCount(0);
    await expect(page.getByRole("img", { name: /stale/ })).toHaveCount(0);

    release();
    await expect(summary).toContainText("1 stale · 0 resolved");
    await expect(packet).toContainText("doubled.txt:5 (new file) [stale, may be outdated]");
    await expect(packet).toContainText("kept.txt:6 (new file) Context:");
    await expect(page.getByRole("img", { name: "1 stale" })).toBeVisible();
    expect(requested.toSorted()).toEqual(["doubled.txt", "kept.txt"]);
    // Checking neither opens the file nor moves the selection.
    await expect(page).toHaveURL(/file=other\.txt/);
    await expect(page.getByRole("button", { name: "Expand kept.txt" })).toBeVisible();

    await summary.getByRole("button", { name: "Delete stale" }).click();
    await expect(page.locator("[data-note-id]")).toHaveCount(1);
    await expect(page.locator("[data-note-id]")).toContainText("Note on kept.txt");
  } finally {
    release();
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a note in a filtered-out file survives a failed check until a retry succeeds", async ({
  page,
}) => {
  const { fixture, leaveNotes, server } = await reviewWithViewedNotes(page, ["kept.txt"]);
  try {
    await leaveNotes();
    await page.getByRole("button", { name: /^Filter review, showing/ }).click();
    await page.getByRole("textbox", { name: "Filter changed files by path" }).fill("other");
    await page.getByRole("button", { name: "Close review filters" }).click();
    await expect(page.locator('[data-file-path="kept.txt"]')).toHaveCount(0);

    writeRepoFile(
      fixture.repo,
      "kept.txt",
      numberedRows({ 5: "edit of kept.txt", 11: "unrelated edit" }),
    );
    let attempts = 0;
    await page.route(
      (url) => url.pathname === "/api/file-diff" && url.searchParams.get("path") === "kept.txt",
      async (route) => {
        attempts += 1;
        if (attempts > 1) await route.continue();
        else await route.fulfill({ json: { error: "Git is busy." }, status: 500 });
      },
    );
    await page.getByRole("button", { name: "Refresh diff" }).click();
    await page.getByRole("tab", { name: /^Notes/ }).click();
    const summary = page.getByRole("region", { name: "Re-review summary" });
    const card = page.locator("[data-note-id]");
    await expect(card).toContainText("Not checked");
    await expect(card).toContainText("Note on kept.txt");
    await expect(page.getByRole("img", { name: "1 not checked" })).toBeVisible();
    await expect(summary.getByRole("button", { name: "Delete stale" })).toHaveCount(0);
    expect(attempts).toBe(1);

    await summary.getByRole("button", { name: "Retry check" }).click();
    await expect(summary).toBeHidden();
    await expect(card).toHaveAttribute("data-status", "open");
    await expect(card).toContainText("L5");
    expect(attempts).toBe(2);
    await expect(page.locator('[data-file-path="kept.txt"]')).toHaveCount(0);
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("new files left out of the diff are named until they are added", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createRepo({ "a.txt": "one\n" }, { "src/new file.ts": "export {};\n" });
  const command = "git add -N -- 'src/new file.ts'";
  const server = await launchDiffdeck(fixture.repo);
  try {
    await expect
      .poll(() => server.output())
      .toContain(`1 new file is not in this diff:\n  src/new file.ts\nTo include it, run:\n`);
    expect(server.output()).toContain(command);

    await page.goto(`${server.baseURL}/`);
    const sidebar = page.getByRole("complementary", { name: "Changed files and review controls" });
    const notice = sidebar.getByRole("region", { name: "New files not in this diff" });
    await expect(notice).toContainText("1 new file is not in this diff");
    await expect(notice.getByRole("listitem")).toHaveText(["src/new file.ts"]);
    await expect(notice.getByText(command, { exact: true })).toBeVisible();
    // Reachable by Tab, so a longer notice can be scrolled from the keyboard.
    await notice.focus();
    await expect(notice).toBeFocused();

    // Only new files is not the same as a clean tree.
    await expect(sidebar.getByText("Nothing to diff")).toBeVisible();
    await expect(sidebar.getByText(/^Only new files exist here/)).toBeVisible();
    await expect(sidebar.getByText(/working tree is clean/)).toHaveCount(0);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "No diff to render" })).toBeVisible();
    await expect(main.getByText(/^Only new files exist here/)).toBeVisible();
    expect(git(fixture.repo, "status", "--porcelain", "-uall")).toBe('?? "src/new file.ts"\n');

    git(fixture.repo, "add", "-N", "--", "src/new file.ts");
    await page.getByRole("button", { name: "Refresh diff" }).click();
    await expect(page.locator('[data-file-path="src/new file.ts"]')).toBeVisible();
    await expect(notice).toHaveCount(0);
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a new file's name and command keep every space on screen", async ({ diagnostics, page }) => {
  void diagnostics;
  const fixture = createRepo({ "a.txt": "one\n" }, { "Meeting  notes.md": "# Notes\n" });
  const server = await launchDiffdeck(fixture.repo);
  try {
    await page.goto(`${server.baseURL}/`);
    const notice = page.getByRole("region", { name: "New files not in this diff" });
    // innerText is the text as rendered and copied; toHaveText would ignore collapsed spaces.
    expect(await notice.getByRole("listitem").innerText()).toBe("Meeting  notes.md");
    expect(await notice.getByRole("code").innerText()).toBe("git add -N -- 'Meeting  notes.md'");
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("the terminal packet reaches CLI stdout and a missing editor explains itself", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createRepo({ "t.txt": "one\n" }, { "t.txt": "one\ntwo\n" });
  const server = await launchDiffdeck(fixture.repo);
  try {
    await page.goto(`${server.baseURL}/?file=t.txt`);
    const file = page.locator('[data-file-path="t.txt"]');
    await expect(file).toBeVisible();

    // The shortcut runs first while focus is still on the document body; the
    // file-actions menu suppresses shortcuts once it has been opened.
    await page.keyboard.press("o");
    await expect(page.getByText("No editor is configured")).toBeVisible();
    await file.getByRole("button", { name: "More actions for t.txt" }).click();
    await expect(page.getByRole("button", { name: "Open t.txt in editor" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await file.getByRole("button", { name: "Add file-level note to t.txt" }).click();
    await page.getByRole("textbox", { name: "File-level note for t.txt" }).fill("Ship it");
    await page.getByRole("button", { name: "Add note" }).click();
    await page.getByRole("button", { name: "Send review packet to terminal" }).click();
    await expect(page.locator(".app-comment-action-badge")).toHaveAttribute(
      "data-status",
      "copied",
    );
    await expect.poll(() => server.output()).toContain("DIFFDECK REVIEW PACKET BEGIN");
    await expect.poll(() => server.output()).toContain("Ship it");
    expect(server.output()).toContain("DIFFDECK REVIEW PACKET END");
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("staged image additions and deletions request only the side present in the diff", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
  const fixture = createRepo({ ".gitattributes": "*.svg -diff\n", "old.svg": svg });
  git(fixture.repo, "mv", "old.svg", "new.svg");
  // This untracked replacement is not the after side of the staged deletion.
  writeRepoFile(fixture.repo, "old.svg", svg);
  const server = await launchDiffdeck(fixture.repo, ["--cached", "--no-renames"]);
  const requests: string[] = [];
  page.on("request", (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === "/api/image") {
      requests.push(`${searchParams.get("path")}:${searchParams.get("side")}`);
    }
  });
  try {
    await page.goto(`${server.baseURL}/`);
    const added = page.getByRole("region", { name: "Image diff for new.svg" });
    const deleted = page.getByRole("region", { name: "Image diff for old.svg" });
    await expect(added.getByRole("img", { name: "After version" })).toBeVisible();
    await expect(deleted.getByRole("img", { name: "Before version" })).toBeVisible();
    await expect(added.getByRole("figure")).toHaveCount(1);
    await expect(deleted.getByRole("figure")).toHaveCount(1);
    expect(requests.toSorted()).toEqual(["new.svg:new", "old.svg:old"]);
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("cached diffs expose staged renames and the unstage write action", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createRepo({ "old-name.txt": "renamed contents\n" });
  git(fixture.repo, "mv", "old-name.txt", "new-name.txt");
  writeRepoFile(fixture.repo, "new-name.txt", "renamed contents\nplus a new line\n");
  git(fixture.repo, "add", "new-name.txt");
  const server = await launchDiffdeck(fixture.repo, ["--write", "--cached"]);
  try {
    await page.goto(`${server.baseURL}/`);
    const file = page.locator('[data-file-path="new-name.txt"]');
    await expect(file).toBeVisible();
    await expect(file.getByText("plus a new line", { exact: true })).toBeVisible();

    await file.getByRole("button", { name: "More actions for new-name.txt" }).click();
    await page.getByRole("button", { name: "Unstage whole file", exact: true }).click();
    await expect(page.getByText(/^Unstaged /).first()).toBeVisible();
    await expect(page.locator('[data-file-path="new-name.txt"]')).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "No diff to render" })).toBeVisible();
    expect(git(fixture.repo, "diff", "--cached", "--name-only").trim()).toBe("");
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("staged dependency files name the updated package or open the source diff", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const manifest = (script: string) =>
    `${JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: script } }, null, 2)}\n`;
  const lockfile = (version: string) =>
    `${JSON.stringify(
      {
        name: "app",
        lockfileVersion: 3,
        packages: {
          "": { name: "app" },
          "node_modules/left-pad": { version, integrity: `sha512-${version}` },
        },
      },
      null,
      2,
    )}\n`;
  const fixture = createRepo(
    { "package-lock.json": lockfile("1.0.0"), "package.json": manifest("jest") },
    { "package-lock.json": lockfile("1.3.0"), "package.json": manifest("vitest") },
  );
  git(fixture.repo, "add", "-A");
  const server = await launchDiffdeck(fixture.repo, ["--cached"]);
  try {
    await page.goto(`${server.baseURL}/?file=package-lock.json`);
    const summary = page.getByRole("region", {
      name: "Dependency changes for package-lock.json",
    });
    await expect(summary.getByText("left-pad", { exact: true })).toBeVisible();
    await expect(summary.getByText("1.0.0 → 1.3.0")).toBeVisible();
    await expect(summary.getByText("Dependency changes (1)")).toBeVisible();

    await page.goto(`${server.baseURL}/?file=package.json`);
    const file = page.locator('[data-file-path="package.json"]');
    await expect(file.locator("diffs-container")).toBeVisible();
    await file.getByRole("button", { name: "Show package summary" }).click();
    await expect(
      page.getByRole("region", { name: "Dependency changes for package.json" }),
    ).toContainText("No package version changes could be extracted.");
    await file.getByRole("button", { name: "Show source diff" }).click();
    await expect(file.locator("diffs-container")).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a conflict without text stays in the review with its next step", async ({ page }) => {
  // Deleted on one side and edited on the other: Git keeps the edit and prints no diff.
  const fixture = createRepo({ "kept.txt": "base\n" });
  const { repo } = fixture;
  git(repo, "checkout", "-qb", "incoming");
  git(repo, "rm", "-q", "kept.txt");
  git(repo, "commit", "-qm", "delete");
  git(repo, "checkout", "-q", "main");
  writeRepoFile(repo, "kept.txt", "current\n");
  git(repo, "commit", "-qam", "edit");
  try {
    git(repo, "merge", "incoming");
  } catch {
    // The conflict is the fixture.
  }
  const server = await launchDiffdeck(repo);
  try {
    await page.goto(`${server.baseURL}/`);
    const file = page.locator('[data-file-path="kept.txt"]');
    await expect(file.getByText("Conflict not decided")).toBeVisible();
    await expect(file.getByText("Keep or delete the file, then stage it.")).toBeVisible();
    await expect(file.getByRole("alert")).toHaveCount(0);
    await page.screenshot({});
  } finally {
    await server.stop();
    fixture.cleanup();
  }
});

test("merge conflicts render the unresolved file and gate the accessible patch", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createConflictRepo();
  const server = await launchDiffdeck(fixture.repo);
  try {
    await page.goto(`${server.baseURL}/`);
    const file = page.locator('[data-file-path="conflict.txt"]');
    await expect(file).toBeVisible();
    await expect(file.getByText(/<<<<<<</).first()).toBeVisible();
    await expect(file.getByText(/>>>>>>>/).first()).toBeVisible();

    await page.keyboard.press("a");
    const patch = page.getByRole("main", { name: /^Accessible patch for/ });
    await expect(patch).toBeVisible();
    await expect(patch.getByText(/conflict/i).first()).toBeVisible();
    await patch.getByRole("button", { name: "Return to rich diff" }).click();
    await expect(page.getByRole("main", { name: "Diff review workspace" })).toBeVisible();
    // The rich card refetches the unresolved file on return; let it land so
    // teardown navigation does not abort it mid-flight.
    await expect(file.getByText(/<<<<<<</).first()).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a commit range opens with the author's commit messages one tab away", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createRepo({ "retry.ts": "export const attempts = Infinity;\n" });
  const { repo } = fixture;
  git(repo, "checkout", "-qb", "feature");
  writeRepoFile(repo, "retry.ts", "export const attempts = 3;\n");
  git(repo, "commit", "-aqm", "Cap retries at three", "-m", "Unbounded retries hid outages.");
  writeRepoFile(repo, "README.md", "Retries stop after three attempts.\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "Document the retry budget");
  const server = await launchDiffdeck(repo, ["main...feature"]);
  try {
    // Loading an existing snapshot must not mix in newer commits.
    writeRepoFile(repo, "later.txt", "Not in this review yet.\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "Advance feature after startup");
    await page.goto(`${server.baseURL}/`);
    await expect(page.locator('[data-file-path="retry.ts"]')).toBeVisible();
    const sidebar = page.getByRole("complementary", { name: "Changed files and review controls" });
    await expect(sidebar.getByText("· 2 commits")).toBeVisible();

    // Arrow keys walk all three tabs, so the messages are reachable by keyboard.
    await sidebar.getByRole("tab", { name: /^Files/ }).focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    const commitsTab = sidebar.getByRole("tab", { name: "Commits 2" });
    await expect(commitsTab).toBeFocused();
    await expect(commitsTab).toHaveAttribute("aria-selected", "true");

    const commits = sidebar
      .getByRole("list", { name: "Commits in this diff" })
      .getByRole("listitem");
    await expect(commits).toHaveCount(2);
    await expect(commits.nth(0)).toContainText("Cap retries at three");
    await expect(commits.nth(0)).toContainText("Unbounded retries hid outages.");
    await expect(commits.nth(0)).toContainText("DiffDeck E2E");
    await expect(commits.nth(1)).toContainText("Document the retry budget");
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});
