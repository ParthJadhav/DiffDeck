import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { createSolidPng } from "../scripts/_make-png.mjs";
import { createRepo, git, launchDiffdeck, writeRepoFile } from "./harness.js";
import { expect, test } from "./test.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("diffdeck-e2e-initialized") === "true") return;
    localStorage.clear();
    sessionStorage.setItem("diffdeck-e2e-initialized", "true");
  });
});

const background = (locator: Locator) =>
  locator.evaluate((element) => getComputedStyle(element).backgroundColor);

test("labelled buttons keep their own text size on every surface", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/?file=assets%2Flogo.png");
  const image = page.locator('[data-file-path="assets/logo.png"]');
  await expect(image.getByRole("button", { name: "Mark assets/logo.png viewed" })).toHaveCSS(
    "font-size",
    "11.5px",
  );
  await expect(image.getByRole("button", { name: "Overlay" })).toHaveCSS("font-size", "11px");

  await page.goto("/?file=src%2Fapp.ts");
  await expect(
    page
      .locator('[data-file-path="src/app.ts"]')
      .getByRole("button", { name: "Mark src/app.ts viewed" }),
  ).toHaveCSS("font-size", "11.5px");
});

test("file headers show the folder and the same counts as the list", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/?file=src%2Fapp.ts");
  const header = page.locator('[data-file-path="src/app.ts"] .app-file-header');
  await expect(header.locator(".app-path-label")).toHaveText("src/app.ts");
  await expect(header).toContainText("+4−3Viewed");
  const colors = await header
    .locator(".app-path-segment")
    .evaluateAll((segments) => segments.map((segment) => getComputedStyle(segment).color));
  expect(colors[0]).not.toBe(colors[1]);

  // Large files start collapsed, before their diff is loaded.
  await page.goto("/?file=large.txt");
  const large = page.locator('[data-file-path="large.txt"]');
  await expect(large.getByRole("button", { name: "Expand large.txt" })).toBeVisible();
  await expect(large.locator(".app-file-header")).toContainText("+1,200Viewed");
});

test("a phone-width header wraps instead of cutting the file name off", async ({ page }) => {
  const conflicted = "src/session.test.ts";
  const ordinary = "src/authenticationService.test.ts";
  const fixture = createRepo({ [conflicted]: "base\n", [ordinary]: "base\n" });
  const { repo } = fixture;
  // Deleted on one side and edited on the other, which shows the conflict badge.
  git(repo, "checkout", "-qb", "incoming");
  git(repo, "rm", "-q", conflicted);
  git(repo, "commit", "-qm", "delete");
  git(repo, "checkout", "-q", "main");
  writeRepoFile(repo, conflicted, "current\n");
  git(repo, "commit", "-qam", "edit");
  try {
    git(repo, "merge", "incoming");
  } catch {
    // The conflict is the fixture.
  }
  writeRepoFile(repo, ordinary, "changed\n");
  const server = await launchDiffdeck(repo);
  try {
    await page.setViewportSize({ height: 812, width: 375 });
    for (const path of [conflicted, ordinary]) {
      await page.goto(`${server.baseURL}/?file=${encodeURIComponent(path)}`);
      const header = page.locator(`[data-file-path="${path}"] .app-file-header`);
      await expect(header.getByText("Conflict")).toHaveCount(path === conflicted ? 1 : 0);
      // The line of its own has room for the folder too.
      await expect(header.locator(".app-path-label")).toHaveText(path);
      const cutOff = await header
        .locator(".app-path-token")
        .evaluateAll((tokens) => tokens.some((token) => token.scrollWidth > token.clientWidth));
      expect(cutOff).toBe(false);
      const chevron = await header.getByRole("button", { name: `Collapse ${path}` }).boundingBox();
      expect(chevron?.width).toBe(28);
    }
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("collapsed controls and large counts fit a 320px phone with enlarged text", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 812 });
  await page.route("**/api/session**", async (route) => {
    const response = await route.fetch();
    const session = await response.json();
    const large = session.files.find((file: { path: string }) => file.path === "large.txt");
    Object.assign(large, { additions: 12_000, deletions: 12_000 });
    await route.fulfill({ response, json: session });
  });
  // Select the adjacent file so the deep link leaves large.txt collapsed.
  await page.goto("/?file=src%2Fapp.ts");
  await page.addStyleTag({ content: "html { font-size: 24px !important }" });
  const header = page.locator('[data-file-path="large.txt"] .app-file-header');
  await expect(header).toContainText("+12,000−12,000Viewed");
  await expect(header.getByRole("button", { name: "Expand large.txt" })).toBeVisible();
  await header.hover();
  const clipped = await header.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return Array.from(element.querySelectorAll("button, .text-diff-added, .text-diff-deleted"))
      .filter((control) => {
        const rect = control.getBoundingClientRect();
        return rect.left < bounds.left || rect.right > Math.min(bounds.right, innerWidth);
      })
      .map((control) => control.getAttribute("aria-label") ?? control.textContent);
  });
  expect(clipped).toEqual([]);
});

test("the selected image mode is lighter than its track in the dark theme", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.addInitScript(() => {
    localStorage.setItem("diffdeck.settings.themeType", JSON.stringify("dark"));
  });
  await page.goto("/?file=assets%2Flogo.png");
  const modes = page.getByRole("group", { name: "Image comparison mode" });
  const lightness = async (locator: Locator) =>
    Number(/oklch\(([\d.]+)/.exec(await background(locator))?.[1]);
  const selected = modes.getByRole("button", { name: "Side by side" });
  await expect(selected).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () => (await lightness(selected)) - (await lightness(modes)))
    .toBeGreaterThan(0.08);
});

test("viewed looks the same in the file header and the list", async ({ diagnostics, page }) => {
  void diagnostics;
  await page.goto("/?file=src%2Fapp.ts");
  const button = page
    .locator('[data-file-path="src/app.ts"]')
    .getByRole("button", { name: "Mark src/app.ts viewed" });
  await button.click();
  const listMark = page
    .getByRole("complementary", { name: "Changed files and review controls" })
    .getByRole("button", { name: "Mark src/app.ts unviewed" });
  const headerMark = page.locator('[data-file-path="src/app.ts"] .app-viewed-mark');
  await expect(headerMark.locator("svg")).toBeVisible();
  await expect.poll(() => background(headerMark)).toMatch(/^oklch/);
  await expect.poll(() => background(headerMark)).toBe(await settledBackground(listMark));
});

/** The fill fades in, so read it once its transition has finished. */
async function settledBackground(locator: Locator): Promise<string> {
  await locator.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  return await background(locator);
}

for (const width of [1280, 350]) {
  test(`the package toggle stays put under the file header and keeps focus at ${width}px`, async ({
    diagnostics,
    page,
  }) => {
    void diagnostics;
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/?file=package.json");
    const file = page.locator('[data-file-path="package.json"]');
    const header = file.locator(".app-file-header");
    const showSource = file.getByRole("button", { name: "Show source diff" });
    await expect(showSource).toBeVisible();
    await expectPackageTogglePosition(showSource);

    const widthBefore = (await showSource.boundingBox())!.width;
    await showSource.click();
    const showSummary = file.getByRole("button", { name: "Show package summary" });
    await expect(showSummary).toBeFocused();
    await expect(file.locator("diffs-container")).toBeVisible();
    await expect(header).toHaveCount(1);
    // The sticky header must cover code scrolling underneath it.
    await expect(file).toHaveAttribute("data-selected", "true");
    await expect(header).toHaveCSS("background-color", /^(?:oklch|color|rgb)\([^/]+\)$/);

    await expectPackageTogglePosition(showSummary);
    expect((await showSummary.boundingBox())!.width).toBe(widthBefore);
  });
}

test("the package count uses the same thousands separator as the line counts", async ({ page }) => {
  const manifest = (version: string) =>
    `${JSON.stringify(
      {
        name: "app",
        dependencies: Object.fromEntries(
          Array.from({ length: 1_200 }, (_, index) => [`package-${index}`, version]),
        ),
      },
      null,
      2,
    )}\n`;
  const fixture = createRepo(
    { "package.json": manifest("1.0.0") },
    { "package.json": manifest("2.0.0") },
  );
  const server = await launchDiffdeck(fixture.repo);
  try {
    await page.goto(`${server.baseURL}/?file=package.json`);
    const file = page.locator('[data-file-path="package.json"]');
    await expect(file.locator(".app-file-header")).toContainText("+1,200−1,200");
    await expect(file.getByText("Dependency changes (1,200)")).toBeVisible();
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

async function expectPackageTogglePosition(control: Locator) {
  // Read both boxes in one frame while Virtuoso settles the selected file.
  await expect
    .poll(() =>
      control.evaluate((button) => {
        const header = button.closest("[data-file-path]")!.querySelector(".app-file-header")!;
        const outer = header.getBoundingClientRect();
        const inner = button.getBoundingClientRect();
        return { top: inner.top - outer.bottom, right: outer.right - inner.right };
      }),
    )
    .toEqual({ top: 12, right: 12 });
}

test("new and deleted images show one full-width panel", async ({ page }) => {
  const fixture = createRepo({ "README.md": "# Images\n" });
  const image = (path: string, blue: number) => {
    writeRepoFile(fixture.repo, path, "");
    writeFileSync(join(fixture.repo, path), createSolidPng(16, 16, 40, 90, blue));
  };
  image("assets/old.png", 80);
  image("assets/logo.png", 120);
  git(fixture.repo, "add", "-A");
  git(fixture.repo, "commit", "-qm", "images");
  rmSync(join(fixture.repo, "assets/old.png"));
  image("assets/logo.png", 200);
  image("assets/new.png", 160);
  git(fixture.repo, "add", "-N", "assets/new.png");
  const server = await launchDiffdeck(fixture.repo);
  try {
    await page.goto(`${server.baseURL}/?file=assets%2Fold.png`);
    const deleted = page.getByRole("region", { name: "Image diff for assets/old.png" });
    await expect(deleted.getByRole("img", { name: "Before version" })).toBeVisible();
    await expect(deleted.getByRole("figure")).toHaveCount(1);
    await expect(deleted.getByRole("figure")).toHaveText(/^Deleted16×16 · \d+ B$/);

    await page.goto(`${server.baseURL}/?file=assets%2Fnew.png`);
    const added = page.getByRole("region", { name: "Image diff for assets/new.png" });
    await expect(added.getByRole("img", { name: "After version" })).toBeVisible();
    await expect(added.getByRole("figure")).toHaveCount(1);
    await expect(added.getByRole("figure")).toHaveText(/^Added16×16 · \d+ B$/);
  } finally {
    await page.goto("about:blank");
    await server.stop();
    fixture.cleanup();
  }
});

test("a modified image with an unreadable side keeps both panels", async ({ page }) => {
  await page.route(
    (url) => url.pathname === "/api/image" && url.searchParams.get("side") === "old",
    (route) =>
      route.fulfill({
        body: JSON.stringify({ error: "Image side not found." }),
        contentType: "application/json",
        status: 404,
      }),
  );
  await page.goto("/?file=assets%2Flogo.png");
  const imageDiff = page.getByRole("region", { name: "Image diff for assets/logo.png" });
  await expect(imageDiff.getByRole("figure")).toHaveCount(2);
  await expect(imageDiff.getByText("No before image")).toBeVisible();
  await expect(imageDiff.locator("figcaption").last()).toHaveText(/^After32×32 · \d+ B$/);
});

test("filtering out every file says so instead of claiming there is no diff", async ({
  diagnostics,
  page,
}) => {
  void diagnostics;
  await page.goto("/");
  await page.getByRole("button", { name: /^Filter review, showing/ }).click();
  await page
    .getByRole("textbox", { name: "Filter changed files by path" })
    .fill("no-such-file-anywhere");
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Every file is hidden" })).toBeVisible();
  await expect(main.getByText(/^The review filters hide all \d+ files\.$/)).toBeVisible();
  await expect(main.getByText("No diff to render")).toHaveCount(0);

  await page.keyboard.press("Escape");
  await page.setViewportSize({ height: 844, width: 390 });
  await expect(main.getByRole("heading", { name: "Every file is hidden" })).toBeVisible();
});
