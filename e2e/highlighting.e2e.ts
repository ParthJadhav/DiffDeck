import type { Page } from "@playwright/test";
import { createConflictRepo, createRepo, launchDiffdeck, writeRepoFile } from "./harness.js";
import { expect, test } from "./test.js";

/** A keyword stands alone in its own colored span only once its line is highlighted. */
function keyword(page: Page, path: string, word: string) {
  return page
    .locator(`[data-file-path="${path}"] [data-line] span[style*="--diffs-token"]`)
    .filter({ hasText: new RegExp(`^\\s*${word}\\s*$`) })
    .first();
}

test("a review loads only the grammars it needs, including after a refresh", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const fixture = createRepo(
    { "app.py": "def total():\n    return 1\n", "later.ts": "export const later = 1;\n" },
    { "app.py": "def total():\n    return 2\n" },
  );
  const server = await launchDiffdeck(fixture.repo);
  const grammars = new Set<string>();
  page.on("request", (request) => {
    const name =
      /\/assets\/(python|typescript|javascript|tsx|jsx|json|yaml|css|html|markdown)-/.exec(
        request.url(),
      )?.[1];
    if (name != null) grammars.add(name);
  });
  try {
    await page.goto(`${server.baseURL}/`);
    await expect(keyword(page, "app.py", "return")).toBeVisible();
    expect([...grammars]).toEqual(["python"]);
    expect(page.workers()).toHaveLength(1);

    writeRepoFile(fixture.repo, "later.ts", "export const later = 2;\n");
    await page.getByRole("button", { name: "Refresh diff" }).click();
    await expect(keyword(page, "later.ts", "export")).toBeVisible();
    expect([...grammars]).toEqual(["python", "typescript"]);
    expect(page.workers()).toHaveLength(1);
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a merge conflict is highlighted", async ({ diagnostics, page }) => {
  void diagnostics;
  const fixture = createConflictRepo(
    "conflict.ts",
    (side) => `export const side: string = "${side}";\n`,
  );
  const server = await launchDiffdeck(fixture.repo);
  try {
    await page.goto(`${server.baseURL}/`);
    await expect(keyword(page, "conflict.ts", "export")).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("an empty review can highlight several files after a refresh", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  const names = ["a.ts", "b.ts", "c.ts"];
  const fixture = createRepo(
    Object.fromEntries(names.map((name) => [name, "export const n = 0;\n"])),
  );
  const server = await launchDiffdeck(fixture.repo);
  try {
    await page.goto(server.baseURL);
    await expect(page.getByText("No diff to render")).toBeVisible();
    for (const name of names) writeRepoFile(fixture.repo, name, "export const n = 1;\n");
    await page.getByRole("button", { name: "Refresh diff" }).click();
    for (const name of names) await expect(keyword(page, name, "export")).toBeVisible();
    expect(page.workers()).toHaveLength(1);
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});
