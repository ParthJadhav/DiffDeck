import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { isCliEntrypoint } from "../src/server/cli.js";
import {
  formatCliHelp,
  getCliInformationalOutput,
  parseCliArgs,
  readPackageVersion,
} from "../src/server/cliOptions.js";
import { buildDiffSession } from "../src/server/git.js";

function runGit(repo: string, args: string[]): void {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}

describe("CLI parsing", () => {
  test("tracks an explicitly supplied default port", () => {
    expect(parseCliArgs(["--port", "4321"]).portExplicit).toBe(true);
    expect(parseCliArgs([]).portExplicit).toBe(false);
  });

  test("validates the complete TCP port range", () => {
    expect(parseCliArgs(["--port", "65535"]).port).toBe(65_535);
    expect(() => parseCliArgs(["--port", "65536"])).toThrow("Invalid port");
  });

  test("rejects summary-only Git modes", () => {
    for (const option of [
      "--stat",
      "--numstat",
      "--shortstat",
      "--name-only",
      "--name-status",
      "--summary",
      "--raw",
      "--dirstat",
      "--no-patch",
      "-s",
      "--check",
    ]) {
      expect(() => parseCliArgs([option])).toThrow("summary-only");
    }
  });

  test("formats informational help and version without consuming pathspec values", () => {
    // Asserted against package.json rather than a literal: the contract is that
    // the CLI reports the packaged version, and hardcoding it here fails every
    // release bump for no real defect.
    const packageVersion = packageJson.version;
    expect(packageVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(formatCliHelp()).toContain("diffdeck --repo ../my-repo -- -- '*.ts'");
    expect(readPackageVersion()).toBe(packageVersion);
    expect(getCliInformationalOutput(["--help"])).toBe(formatCliHelp());
    expect(getCliInformationalOutput(["-v"])).toBe(packageVersion);
    expect(getCliInformationalOutput(["--version"])).toBe(packageVersion);
    expect(getCliInformationalOutput(["--", "--help"])).toBeNull();
    expect(getCliInformationalOutput(["HEAD~1", "HEAD"])).toBeNull();
  });

  test("parses workflow, editor, structural, and write flags", () => {
    expect(
      parseCliArgs([
        "--watch",
        "--watch-interval",
        "200",
        "--editor",
        "code",
        "--structural",
        "--write",
      ]),
    ).toMatchObject({
      watch: true,
      watchInterval: 200,
      editor: "code",
      structural: true,
      write: true,
    });
  });

  test("parses repository, host, debug, browser, and pathspec options", () => {
    expect(
      parseCliArgs([
        "--repo",
        "../repo",
        "--host",
        "::1",
        "--no-open",
        "--debug",
        "--",
        "--",
        "*.ts",
      ]),
    ).toMatchObject({
      debug: true,
      diffArgs: ["--", "*.ts"],
      host: "::1",
      openBrowser: false,
      repo: "../repo",
    });
  });

  test("keeps the separator between Git arguments and paths", () => {
    const cases: [argv: string[], diffArgs: string[]][] = [
      [
        ["HEAD", "--", "old.ts"],
        ["HEAD", "--", "old.ts"],
      ],
      [
        ["--cached", "--", "old.ts"],
        ["--cached", "--", "old.ts"],
      ],
      [
        ["HEAD", "--", "--", "old.ts"],
        ["HEAD", "--", "old.ts"],
      ],
      [
        ["--", "--", "*.ts"],
        ["--", "*.ts"],
      ],
      [
        ["--repo", "x", "--", "HEAD~1", "HEAD"],
        ["HEAD~1", "HEAD"],
      ],
    ];
    for (const [argv, diffArgs] of cases) {
      expect(parseCliArgs(argv).diffArgs).toEqual(diffArgs);
    }
  });

  test.each([
    ["a deleted path", "old.ts", "deleted"],
    ["a path named like a branch", "feature", "modified"],
  ])("reviews only %s given after the separator", (_case, path, gitStatus) => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-cli-paths-"));
    try {
      runGit(repo, ["init", "-q"]);
      runGit(repo, ["config", "user.email", "test@example.com"]);
      runGit(repo, ["config", "user.name", "Test"]);
      for (const file of ["old.ts", "feature", "other.ts"]) {
        writeFileSync(join(repo, file), "before\n");
      }
      runGit(repo, ["add", "."]);
      runGit(repo, ["commit", "-qm", "initial"]);
      runGit(repo, ["branch", "feature"]);
      rmSync(join(repo, "old.ts"));
      writeFileSync(join(repo, "feature"), "after\n");
      writeFileSync(join(repo, "other.ts"), "after\n");

      const { diffArgs } = parseCliArgs(["HEAD", "--", path]);
      const { files } = buildDiffSession(repo, repo, diffArgs);
      expect(files.map((file) => [file.path, file.gitStatus])).toEqual([[path, gitStatus]]);
    } finally {
      rmSync(repo, { force: true, recursive: true });
    }
  });

  test("rejects missing and unsafe option values", () => {
    expect(() => parseCliArgs(["--repo"])).toThrow("Missing value for --repo");
    expect(() => parseCliArgs(["--host"])).toThrow("Missing value for --host");
    expect(() => parseCliArgs(["--port"])).toThrow("Missing value for --port");
    expect(() => parseCliArgs(["--port", "-1"])).toThrow("Invalid port");
    expect(() => parseCliArgs(["--watch-interval", "99"])).toThrow("Invalid watch interval");
    expect(() => parseCliArgs(["--watch-interval", "60001"])).toThrow("Invalid watch interval");
    expect(() => parseCliArgs(["--watch-interval"])).toThrow("Invalid watch interval");
    expect(() => parseCliArgs(["--editor", " "])).toThrow("Missing value for --editor");
  });

  test("recognizes an npm bin symlink as the CLI entrypoint", () => {
    const directory = mkdtempSync(join(tmpdir(), "diffdeck-cli-entrypoint-"));
    try {
      const modulePath = join(directory, "cli.js");
      const binPath = join(directory, "diffdeck");
      writeFileSync(modulePath, "");
      symlinkSync(modulePath, binPath);
      expect(isCliEntrypoint(binPath, modulePath)).toBe(true);
      expect(isCliEntrypoint(join(directory, "missing"), modulePath)).toBe(false);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});
