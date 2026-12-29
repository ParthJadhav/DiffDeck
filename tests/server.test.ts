import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { startServer, type RunningServer } from "../src/server/server.js";
import { buildDiffSession } from "../src/server/git.js";
import { createGitDiffSource, type DiffSource } from "../src/server/diffSource.js";
import type { DiffWhitespaceMode, SessionPayload } from "../src/server/protocol.js";
import type { DiffSession } from "../src/server/types.js";

function createSession(name: string): DiffSession {
  return {
    snapshotId: `snapshot-${name}`,
    repoRoot: `/repo/${name}`,
    currentDirectory: `/repo/${name}`,
    diffArgs: [],
    commits: [],
    files: [
      {
        path: `${name}.txt`,
        diffId: `diff-${name}`,
        changeType: "change",
        gitStatus: "modified",
        additions: 1,
        deletions: 0,
      },
    ],
    fileDiffs: new Map(),
    unresolvedFiles: new Map(),
    rawDiff: name,
  };
}

/** A source that serves fixed sessions; individual operations can be overridden. */
function fakeSource(initial: DiffSession, overrides: Partial<DiffSource> = {}): DiffSource {
  let mode: DiffWhitespaceMode = "normal";
  return {
    current: () => initial,
    whitespaceMode: () => mode,
    refresh: () => initial,
    setWhitespaceMode: (next) => {
      mode = next;
      return initial;
    },
    poll: async () => null,
    ...overrides,
  };
}

function gitSource(repo: string, diffArgs: string[] = []): DiffSource {
  return createGitDiffSource({ repoRoot: repo, currentDirectory: repo, diffArgs, debug: false });
}

const servers: RunningServer[] = [];
const repos: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

describe("server capabilities", () => {
  test("validates and applies server-owned whitespace preferences", async () => {
    let mode: DiffWhitespaceMode = "normal";
    let session = createSession(mode);
    const server = await startServer(
      fakeSource(session, {
        current: () => session,
        whitespaceMode: () => mode,
        setWhitespaceMode: (nextMode) => {
          mode = nextMode;
          session = createSession(mode);
          return session;
        },
      }),
      0,
      "127.0.0.1",
    );
    servers.push(server);

    const invalid = await fetch(`${server.url}api/preferences`, {
      body: JSON.stringify({ whitespaceMode: "--ignore-all-space" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(invalid.status).toBe(400);

    const changed = await fetch(`${server.url}api/preferences`, {
      body: JSON.stringify({ whitespaceMode: "ignore-all" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({
      preferences: { whitespaceMode: "ignore-all" },
      snapshotId: "snapshot-ignore-all",
    });
    expect(await (await fetch(`${server.url}api/session`)).json()).toMatchObject({
      preferences: { whitespaceMode: "ignore-all" },
    });
  });

  test("requires the configured token for JSON and terminal routes", async () => {
    const server = await startServer(fakeSource(createSession("secure")), 0, "127.0.0.1", {
      capabilityToken: "secret",
    });
    servers.push(server);
    const base = server.url.replace(/\?token=.*/, "").replace(/\/$/, "");
    expect((await fetch(`${base}/api/session`)).status).toBe(401);
    expect((await fetch(`${base}/api/session?token=wrong`)).status).toBe(401);
    expect((await fetch(`${base}/api/session?token=secret&token=secret`)).status).toBe(401);
    expect((await fetch(`${base}/api/session?token=secret`)).status).toBe(200);
    expect(
      (
        await fetch(`${base}/api/session`, {
          headers: { authorization: "Bearer secret" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${base}/api/review-packet?token=secret`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: 1 }),
        })
      ).status,
    ).toBe(202);
    const download = await fetch(`${base}/api/review-packet/download?token=secret`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        packet: JSON.stringify({ repository: { snapshotId: "snapshot-secure" }, version: 1 }),
      }),
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment");
  });

  test("validates every read and packet route without exposing unauthorized data", async () => {
    const repo = createWritableRepo();
    const server = await startServer(gitSource(repo), 0, "127.0.0.1");
    servers.push(server);

    expect((await fetch(`${server.url}api/file-diff`)).status).toBe(400);
    expect((await fetch(`${server.url}api/file-diff?path=missing.txt`)).status).toBe(404);
    expect((await fetch(`${server.url}api/file-diff?path=a.txt`)).status).toBe(200);
    expect((await fetch(`${server.url}api/unresolved-file`)).status).toBe(400);
    expect((await fetch(`${server.url}api/unresolved-file?path=a.txt`)).status).toBe(404);
    expect((await fetch(`${server.url}api/image?path=a.txt&side=new`)).status).toBe(404);
    expect((await fetch(`${server.url}api/image?path=a.txt&side=elsewhere`)).status).toBe(400);
    expect(
      (
        await fetch(`${server.url}api/editor`, {
          body: JSON.stringify({ path: "a.txt" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
      ).status,
    ).toBe(501);
    expect((await fetch(`${server.url}api/structural?path=a.txt`)).status).toBe(403);

    const missingPacket = await fetch(`${server.url}api/review-packet/download`, {
      body: "",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    expect(missingPacket.status).toBe(400);
    const malformedPacket = await fetch(`${server.url}api/review-packet/download`, {
      body: new URLSearchParams({ packet: "not-json" }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    expect(malformedPacket.status).toBe(400);
    expect(
      (
        await fetch(`${server.url}api/review-packet`, {
          body: JSON.stringify("not-an-object"),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
      ).status,
    ).toBe(400);
    const shell = await fetch(`${server.url}deep/link/route`);
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toContain("text/html");
  });

  test("bounds request bodies and reports preference rebuild failures", async () => {
    const server = await startServer(
      fakeSource(createSession("preference-error"), {
        setWhitespaceMode: () => {
          throw "rebuild failed";
        },
      }),
      0,
      "127.0.0.1",
    );
    servers.push(server);
    const failedPreference = await fetch(`${server.url}api/preferences`, {
      body: JSON.stringify({ whitespaceMode: "ignore-all" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(failedPreference.status).toBe(500);
    expect(await failedPreference.json()).toEqual({ error: "rebuild failed" });

    const oversized = await fetch(`${server.url}api/review-packet`, {
      body: JSON.stringify({ value: "x".repeat(1_100_000) }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(oversized.status).toBe(413);
  });

  test("rejects editor traversal, symlink escape, and invalid configuration", async () => {
    const repo = createWritableRepo();
    const outside = mkdtempSync(join(tmpdir(), "diffdeck-outside-"));
    repos.push(outside);
    writeFileSync(join(outside, "secret.txt"), "outside\n");
    symlinkSync(join(outside, "secret.txt"), join(repo, "escape.txt"));

    const session = buildDiffSession(repo, repo, []);
    session.files.push({
      additions: 1,
      changeType: "change",
      deletions: 0,
      diffId: "escape",
      gitStatus: "modified",
      path: "escape.txt",
    });
    session.files.push({
      additions: 1,
      changeType: "change",
      deletions: 0,
      diffId: "traversal",
      gitStatus: "modified",
      path: "../secret.txt",
    });
    const server = await startServer(fakeSource(session), 0, "127.0.0.1", { editor: "true" });
    servers.push(server);
    for (const path of ["escape.txt", "../secret.txt"]) {
      const response = await fetch(`${server.url}api/editor`, {
        body: JSON.stringify({ path }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      expect(response.status).toBe(400);
    }
    expect(
      (
        await fetch(`${server.url}api/editor`, {
          body: JSON.stringify({ path: "not-authorized.txt" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
      ).status,
    ).toBe(404);

    const invalidServer = await startServer(fakeSource(session), 0, "127.0.0.1", {
      editor: "   ",
    });
    servers.push(invalidServer);
    expect(
      (
        await fetch(`${invalidServer.url}api/editor`, {
          body: JSON.stringify({ path: "a.txt" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
      ).status,
    ).toBe(500);
  });

  test("keeps writes absent by default and rejects stale snapshots in write mode", async () => {
    const repo = createWritableRepo();
    const git = gitSource(repo);
    let refreshCount = 0;
    const source: DiffSource = {
      ...git,
      refresh: () => {
        refreshCount += 1;
        return git.refresh();
      },
    };
    const initial = source.current();
    const readOnly = await startServer(source, 0, "127.0.0.1");
    servers.push(readOnly);
    expect(
      (
        await fetch(`${readOnly.url}api/write`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    const writable = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(writable);
    expect(
      (
        await fetch(`${writable.url}api/write`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "stage", path: "a.txt", snapshotId: "stale" }),
        })
      ).status,
    ).toBe(409);
    const success = await fetch(`${writable.url}api/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "stage", path: "a.txt", snapshotId: initial.snapshotId }),
    });
    expect(success.status).toBe(200);
    expect(refreshCount).toBe(2);
    expect((await fetch(`${writable.url}api/session`)).status).toBe(200);
    expect(refreshCount).toBe(2);
    expect(runGit(repo, ["diff", "--cached", "--name-only"]).trim()).toBe("a.txt");
  });

  test("rejects unseen disk changes before stage or revert without watch mode", async () => {
    for (const action of ["stage", "revert"]) {
      const repo = createWritableRepo();
      const source = gitSource(repo, []);
      const initial = source.current();
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);
      writeFileSync(join(repo, "a.txt"), "unreviewed contents\n");
      const response = await fetch(`${server.url}api/write`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, path: "a.txt", snapshotId: initial.snapshotId }),
      });
      expect(response.status).toBe(409);
      expect(runGit(repo, ["diff", "--cached"])).toBe("");
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("unreviewed contents\n");
    }
  });

  test("reverts a cached rename across both index entries and worktree paths", async () => {
    const repo = createWritableRepo();
    runGit(repo, ["restore", "a.txt"]);
    runGit(repo, ["mv", "a.txt", "renamed.txt"]);
    const source = gitSource(repo, ["--cached"]);
    const initial = source.current();
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);
    const response = await fetch(`${server.url}api/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "revert",
        path: "renamed.txt",
        snapshotId: initial.snapshotId,
      }),
    });
    expect(response.status).toBe(200);
    expect(runGit(repo, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("old\n");
  });

  test("rejects unauthorized write shapes and stale hunk boundaries", async () => {
    const repo = createWritableRepo();
    const source = gitSource(repo, []);
    const initial = source.current();
    const writable = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(writable);
    for (const payload of [
      { action: "delete", path: "a.txt", snapshotId: initial.snapshotId },
      { action: "stage", path: "missing.txt", snapshotId: initial.snapshotId },
    ]) {
      const response = await fetch(`${writable.url}api/write`, {
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      expect(response.status).toBe(400);
    }
    for (const hunkIndex of [-1, 1.5, "0", 99]) {
      const response = await fetch(`${writable.url}api/write`, {
        body: JSON.stringify({
          action: "stage",
          hunkIndex,
          path: "a.txt",
          snapshotId: initial.snapshotId,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      expect(response.status).toBe(422);
    }
    const unavailable = await fetch(`${writable.url}api/write`, {
      body: JSON.stringify({
        action: "unstage",
        path: "a.txt",
        snapshotId: initial.snapshotId,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(unavailable.status).toBe(422);
    expect(await unavailable.json()).toEqual({
      error: "Unstage is unavailable in a working-tree review.",
    });
  });

  test("stages exactly one selected hunk", async () => {
    const repo = createMultiHunkRepo();
    const source = gitSource(repo, []);
    const initial = source.current();
    const writable = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(writable);
    const response = await fetch(`${writable.url}api/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "stage",
        hunkIndex: 0,
        path: "many.txt",
        snapshotId: initial.snapshotId,
      }),
    });
    expect(response.status).toBe(200);
    expect(runGit(repo, ["diff", "--cached"]).match(/^@@/gm)).toHaveLength(1);
    expect(runGit(repo, ["diff"]).match(/^@@/gm)).toHaveLength(1);
  });

  for (const [action, cached, options] of [
    ["stage", false, ["-U0"]],
    ["stage", false, ["-U-0"]],
    ["unstage", true, ["-U3", "--unified=-0"]],
    ["stage", false, ["-U3", "-pU0"]],
    ["unstage", true, ["--unified=0"]],
    ["revert", false, ["-U3", "--unified=0", "--", "many.txt", "-U3"]],
    ["revert", true, ["-U0"]],
  ] as const) {
    test(`${action} one zero-context hunk in a ${cached ? "cached" : "worktree"} diff (${options.join(" ")})`, async () => {
      const repo = createMultiHunkRepo();
      const path = "many.txt";
      const original = runGit(repo, ["show", ":" + path]);
      const edited = readFileSync(join(repo, path), "utf8");
      const firstOnly = original.replace("line 2\n", "changed near start\n");
      const secondOnly = original.replace("line 28\n", "changed near end\n");
      if (cached) runGit(repo, ["add", path]);
      const source = gitSource(repo, cached ? ["--cached", ...options] : [...options]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const response = await postWrite(server, source, { action, hunkIndex: 1, path });
      expect(response.status).toBe(200);
      expect(runGit(repo, ["show", ":" + path])).toBe(
        cached ? firstOnly : action === "stage" ? secondOnly : original,
      );
      expect(readFileSync(join(repo, path), "utf8")).toBe(action === "revert" ? firstOnly : edited);
    });
  }

  for (const option of ["-W", "--function-context", "-pW"]) {
    test(`reverts only the first function with -U0 ${option}`, async () => {
      const repo = createWritableRepo();
      const path = "a.txt";
      const original = "function one() {\n  return 1;\n}\n\nfunction two() {\n  return 2;\n}\n";
      const secondOnly = original.replace("return 2", "return 20");
      writeFileSync(join(repo, path), original);
      runGit(repo, ["add", path]);
      writeFileSync(join(repo, path), secondOnly.replace("return 1", "return 10"));
      const source = gitSource(repo, ["-U0", option]);
      expect(source.current().rawDiff.match(/^@@/gm)).toHaveLength(2);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const response = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
      expect(response.status).toBe(200);
      expect(runGit(repo, ["show", ":" + path])).toBe(original);
      expect(readFileSync(join(repo, path), "utf8")).toBe(secondOnly);
    });
  }

  for (const options of [
    ["-W", "--histogram"],
    ["-W", "--diff-algorithm=histogram"],
  ]) {
    test(`reverts one zero-context hunk chosen with ${options.join(" ")}`, async () => {
      const repo = createWritableRepo();
      const path = "a.txt";
      const original = "one {\n  a\n  b\n  c\n  a\n  b\n  b\n  a\n}\n\ntwo {\n  old\n}\n";
      const secondOnly = original.replace("two {\n  old", "two {\n  new");
      const edited = secondOnly.replace(/one \{[^}]*\}/, "one {\n  c\n  b\n  a\n  b\n  a\n  c\n}");
      writeFileSync(join(repo, path), original);
      runGit(repo, ["add", path]);
      writeFileSync(join(repo, path), edited);
      const source = gitSource(repo, ["-U0", ...options]);
      // The default algorithm must pair these lines differently, or this proves nothing.
      const hunks = (diff: string) => diff.slice(diff.indexOf("\n@@"));
      const plain = gitSource(repo, ["-U0", ...options.slice(0, -1), "--diff-algorithm=myers"]);
      expect(hunks(source.current().rawDiff)).not.toBe(hunks(plain.current().rawDiff));
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const response = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
      expect(response.status, await response.text()).toBe(200);
      expect(readFileSync(join(repo, path), "utf8")).toBe(secondOnly);
      expect(runGit(repo, ["show", ":" + path])).toBe(original);
    });
  }

  for (const options of [["-M10%"], ["-C", "--find-copies-harder"]]) {
    test(`unstages one zero-context hunk of a file matched by ${options.join(" ")}`, async () => {
      const repo = createMultiHunkRepo();
      const original = runGit(repo, ["show", ":many.txt"]);
      runGit(repo, ["checkout", "--", "many.txt"]);
      const rewritten = options[0] === "-M10%" ? /line [5-9]|line 1\d|line 2[0-5]/g : /line 5/g;
      const firstOnly = original.replace(rewritten, (line) => `new ${line}`);
      const staged = firstOnly.replace("line 28", "changed near end");
      if (options[0] === "-M10%") rmSync(join(repo, "many.txt"));
      writeFileSync(join(repo, "other.txt"), staged);
      runGit(repo, ["add", "-A"]);
      const source = gitSource(repo, ["--cached", "-U0", ...options]);
      expect(source.current().files).toMatchObject([{ path: "other.txt", prevPath: "many.txt" }]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const response = await postWrite(server, source, {
        action: "unstage",
        hunkIndex: 1,
        path: "other.txt",
      });
      expect(response.status, await response.text()).toBe(200);
      expect(runGit(repo, ["show", ":other.txt"])).toBe(firstOnly);
      expect(readFileSync(join(repo, "other.txt"), "utf8")).toBe(staged);
    });
  }

  test("reverting zero-context lines added at the end keeps the original final newline", async () => {
    const repo = createWritableRepo();
    const path = "a.txt";
    const original = "first\nsame\n";
    writeFileSync(join(repo, path), original);
    runGit(repo, ["add", path]);
    writeFileSync(join(repo, path), "first\nsame\nsame\nsame");
    const source = gitSource(repo, ["-U0"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
    expect(response.status).toBe(200);
    expect(readFileSync(join(repo, path), "utf8")).toBe(original);
  });

  test("rejects a filtered zero-context hunk that matches a different block", async () => {
    const repo = createWritableRepo();
    const path = "a.txt";
    const original = "start\nA\nB\nC\ngap\nA\n  B\nC\ngap\nlast\nend\n";
    const firstOnly = original.replace("A\nB\nC", "X\n  B\nY");
    const edited = firstOnly.replace("last", "changed");
    writeFileSync(join(repo, path), original);
    runGit(repo, ["add", path]);
    writeFileSync(join(repo, path), edited);
    const options = ["-U0", "--inter-hunk-context=1"];
    const source = gitSource(repo, [...options, "-w"]);
    expect(source.current().rawDiff).toContain("-A\n+X\n   B\n-C\n+Y");
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);
    const write = { action: "stage", hunkIndex: 0, path };
    const refused = await postWrite(server, source, write);
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
    expect(refused.status).toBe(422);

    const raw = gitSource(repo, options);
    const retry = await startServer(raw, 0, "127.0.0.1", { write: true });
    servers.push(retry);
    expect((await postWrite(retry, raw, write)).status).toBe(200);
    expect(runGit(repo, ["show", ":" + path])).toBe(firstOnly);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
  });

  test("staging a zero-context hunk leaves the executable bit unstaged", async () => {
    const repo = createMultiHunkRepo();
    runGit(repo, ["config", "core.fileMode", "true"]);
    const path = "many.txt";
    const file = join(repo, path);
    const original = runGit(repo, ["show", ":" + path]);
    const edited = readFileSync(file, "utf8");
    chmodSync(file, 0o755);
    const source = gitSource(repo, ["-U0"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "stage", hunkIndex: 1, path });
    expect(response.status).toBe(200);
    expect(runGit(repo, ["ls-files", "--stage", "--", path])).toStartWith("100644 ");
    expect(runGit(repo, ["show", ":" + path])).toBe(
      original.replace("line 28\n", "changed near end\n"),
    );
    expect(statSync(file).mode & 0o777).toBe(0o755);
    expect(readFileSync(file, "utf8")).toBe(edited);
  });

  for (const change of ["deletion", "edit"]) {
    test(`rejects a cached zero-context hunk revert after an unstaged ${change} and allows retry`, async () => {
      const repo = createMultiHunkRepo();
      const path = "many.txt";
      const file = join(repo, path);
      const staged = readFileSync(file, "utf8");
      const unstaged = staged.replace("line 15", "local edit");
      runGit(repo, ["add", path]);
      const source = gitSource(repo, ["--cached", "-U0"]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);
      const write = { action: "revert", hunkIndex: 1, path };

      if (change === "deletion") rmSync(file);
      else writeFileSync(file, unstaged);
      expect((await postWrite(server, source, write)).status).toBe(422);
      expect(runGit(repo, ["show", ":" + path])).toBe(staged);
      if (change === "deletion") expect(existsSync(file)).toBe(false);
      else expect(readFileSync(file, "utf8")).toBe(unstaged);

      writeFileSync(file, staged);
      utimesSync(file, 1, 1);
      const retry = await postWrite(server, source, write);
      expect(retry.status, await retry.text()).toBe(200);
      const firstOnly = staged.replace("changed near end", "line 28");
      expect(runGit(repo, ["show", ":" + path])).toBe(firstOnly);
      expect(readFileSync(file, "utf8")).toBe(firstOnly);
    });
  }

  for (const options of [[], ["-U0"]]) {
    test(`reverts one cached hunk of a file left out by a sparse checkout (${options.join(" ") || "default context"})`, async () => {
      const repo = createMultiHunkRepo();
      const path = "many.txt";
      const file = join(repo, path);
      const staged = readFileSync(file, "utf8");
      runGit(repo, ["add", path]);
      runGit(repo, ["sparse-checkout", "set", "--no-cone", "/other/"]);
      expect(existsSync(file)).toBe(false);
      expect(runGit(repo, ["ls-files", "-v", path])).toBe(`S ${path}\n`);
      const source = gitSource(repo, ["--cached", ...options]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const response = await postWrite(server, source, { action: "revert", hunkIndex: 1, path });
      expect(response.status, await response.text()).toBe(200);
      const firstOnly = staged.replace("changed near end", "line 28");
      expect(runGit(repo, ["show", ":" + path])).toBe(firstOnly);
      expect(readFileSync(file, "utf8")).toBe(firstOnly);
    });
  }

  test("refuses a cached hunk revert after a deletion hidden by assume-unchanged", async () => {
    const repo = createMultiHunkRepo();
    const path = "many.txt";
    const staged = readFileSync(join(repo, path), "utf8");
    runGit(repo, ["add", path]);
    runGit(repo, ["update-index", "--assume-unchanged", path]);
    rmSync(join(repo, path));
    const source = gitSource(repo, ["--cached", "-U0"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const refused = await postWrite(server, source, { action: "revert", hunkIndex: 1, path });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("many.txt has unstaged changes");
    expect(runGit(repo, ["show", ":" + path])).toBe(staged);
    expect(existsSync(join(repo, path))).toBe(false);
  });

  test("stages one interior hunk when bare GIT_DIFF_OPTS=-u overrides -U3", async () => {
    const repo = createMultiHunkRepo();
    const path = "many.txt";
    const edited = readFileSync(join(repo, path), "utf8");
    const previous = process.env.GIT_DIFF_OPTS;
    process.env.GIT_DIFF_OPTS = "-u";
    try {
      const source = gitSource(repo, ["-U3"]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);
      const response = await postWrite(server, source, { action: "stage", hunkIndex: 1, path });
      expect(response.status).toBe(200);
      expect(runGit(repo, ["show", ":" + path])).toBe(
        edited.replace("changed near start", "line 2"),
      );
      expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
    } finally {
      if (previous == null) delete process.env.GIT_DIFF_OPTS;
      else process.env.GIT_DIFF_OPTS = previous;
    }
  });

  test("refuses a relative path that shadows a modified root file", async () => {
    const repo = createWritableRepo();
    mkdirSync(join(repo, "dir"));
    const original = "A\nB\nC\nD\nE\n";
    const root = "A\nroot\nC\nother\nE\n";
    const nested = "A\nnested\nC\nchange\nE\n";
    for (const path of ["a.txt", "dir/a.txt"]) writeFileSync(join(repo, path), original);
    runGit(repo, ["add", "."]);
    writeFileSync(join(repo, "a.txt"), root);
    writeFileSync(join(repo, "dir/a.txt"), nested);
    const source = gitSource(repo, ["-U0", "--relative=dir/"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, {
      action: "revert",
      hunkIndex: 0,
      path: "a.txt",
    });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe(root);
    expect(readFileSync(join(repo, "dir/a.txt"), "utf8")).toBe(nested);
    expect(runGit(repo, ["show", ":a.txt"])).toBe(original);
    expect(runGit(repo, ["show", ":dir/a.txt"])).toBe(original);
    expect(response.status).toBe(422);
  });

  for (const literal of ["--cached", "--staged"]) {
    test(`keeps a worktree review when -S consumes ${literal}`, async () => {
      const repo = createWritableRepo();
      const path = "a.txt";
      const original = `A\nold\nC\nflag ${literal}\nD\nE\nF\n`;
      const firstOnly = original.replace("old", `flag ${literal}`);
      const edited = firstOnly.replace("E", "other");
      writeFileSync(join(repo, path), original);
      runGit(repo, ["add", path]);
      writeFileSync(join(repo, path), edited);
      const source = gitSource(repo, ["-U0", "-S", literal]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const rejected = await postWrite(server, source, { action: "unstage", hunkIndex: 0, path });
      expect(runGit(repo, ["show", ":" + path])).toBe(original);
      expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
      expect(rejected.status).toBe(422);

      const staged = await postWrite(server, source, { action: "stage", hunkIndex: 0, path });
      expect(staged.status).toBe(200);
      expect(runGit(repo, ["show", ":" + path])).toBe(firstOnly);
      expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
    });
  }

  test("rejects a bundled reverse flag before reverting a matching line elsewhere", async () => {
    const repo = createWritableRepo();
    const path = "a.txt";
    const original = "A\nB\nC\nB\nD\nE\nF\n";
    const edited = "A\nX\nC\nB\nD\nY\nF\n";
    writeFileSync(join(repo, path), original);
    runGit(repo, ["add", path]);
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, ["-pRU0", "--src-prefix=b/", "--dst-prefix=a/"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(response.status).toBe(422);
    const session = await fetch(`${server.url}api/session`);
    expect(await session.json()).toMatchObject({
      capabilities: { write: false, writeActions: [] },
    });
  });

  test("rejects swapped output indicators before reverting an unrelated line", async () => {
    const repo = createWritableRepo();
    const path = "a.txt";
    const original = "A\nB\nC\nB\nD\nE\nF\n";
    const edited = "A\nX\nC\nB\nD\nY\nF\n";
    writeFileSync(join(repo, path), original);
    runGit(repo, ["add", path]);
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, ["-U0", "--output-indicator-new=-", "--output-indicator-old=+"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(response.status).toBe(422);
  });

  test("reverts only the nested file in a zero-context diff without prefixes", async () => {
    const repo = createWritableRepo();
    const path = "dir/file.txt";
    const original = "A\nB\nC\nD\nE\n";
    const edited = "A\nX\nC\nY\nE\n";
    mkdirSync(join(repo, "dir"));
    writeFileSync(join(repo, path), original);
    writeFileSync(join(repo, "file.txt"), edited);
    runGit(repo, ["add", path, "file.txt"]);
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, ["-U0", "--no-prefix", "--", path]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
    expect(response.status).toBe(200);
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe(edited);
    expect(readFileSync(join(repo, path), "utf8")).toBe(original.replace("D", "Y"));
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(runGit(repo, ["show", ":file.txt"])).toBe(edited);
  });

  test("stages an ordinary hunk when textconv changes only its function heading", async () => {
    const repo = createWritableRepo();
    const path = "a.txt";
    const original = "xxFunction\n  a\n  b\n  c\n  d\n  old\n  end\n";
    const edited = original.replace("old", "new");
    writeFileSync(join(repo, ".gitattributes"), "a.txt diff=strip\n");
    runGit(repo, ["config", "diff.strip.textconv", "sed 's/^xx//'"]);
    writeFileSync(join(repo, path), original);
    runGit(repo, ["add", path]);
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, ["--", path]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "stage", hunkIndex: 0, path });
    expect(response.status).toBe(200);
    expect(runGit(repo, ["show", ":" + path])).toBe(edited);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
  });

  test("stages a plain hunk when textconv changes only another hunk", async () => {
    const repo = createMultiHunkRepo();
    const path = "many.txt";
    const original = runGit(repo, ["show", ":" + path]).replace("line 2\n", "xxold\n");
    const staged = original.replace("line 28", "changed near end");
    const edited = staged.replace("xxold", "xxnew");
    writeFileSync(join(repo, ".gitattributes"), "many.txt diff=strip\n");
    runGit(repo, ["config", "diff.strip.textconv", "sed 's/^xx//'"]);
    writeFileSync(join(repo, path), original);
    runGit(repo, ["add", path]);
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, ["--", path]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "stage", hunkIndex: 1, path });
    expect(response.status).toBe(200);
    expect(runGit(repo, ["show", ":" + path])).toBe(staged);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
  });

  test("rejects a textconv hunk that would revert an unrelated matching line", async () => {
    const repo = createWritableRepo();
    const path = "a.txt";
    const original = "A\nxxold\nB\nnew\nC\n";
    const edited = original.replace("xxold", "xxnew");
    writeFileSync(join(repo, ".gitattributes"), "a.txt diff=strip\n");
    runGit(repo, ["config", "diff.strip.textconv", "sed 's/^xx//'"]);
    writeFileSync(join(repo, path), original);
    runGit(repo, ["add", path]);
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, ["-U0", "--textconv", "--", path]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const write = { action: "revert", hunkIndex: 0, path };
    const response = await postWrite(server, source, write);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(response.status).toBe(422);

    const raw = gitSource(repo, ["-U0", "--no-textconv", "--", path]);
    const retry = await startServer(raw, 0, "127.0.0.1", { write: true });
    servers.push(retry);
    expect((await postWrite(retry, raw, write)).status).toBe(200);
    expect(readFileSync(join(repo, path), "utf8")).toBe(original);
  });

  test("reverting a zero-context hunk restores the original Latin-1 bytes", async () => {
    const repo = createMultiHunkRepo();
    const path = "many.txt";
    const file = join(repo, path);
    const edited = readFileSync(file, "utf8");
    const original = runGit(repo, ["show", ":" + path]).replace("line 2\n", "café\n");
    writeFileSync(file, original, "latin1");
    runGit(repo, ["commit", "-qam", "Latin-1 text"]);
    writeFileSync(file, edited);
    const source = gitSource(repo, ["-U0"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
    expect(response.status).toBe(200);
    expect(readFileSync(file)).toEqual(
      Buffer.from(edited.replace("changed near start", "café"), "latin1"),
    );
    expect(runGit(repo, ["diff", "--cached"])).toBe("");
  });

  for (const hidden of [false, true]) {
    for (const action of ["stage", "unstage", "revert"] as const) {
      test(`${action} targets the right repeated line after an ${hidden ? "ignored" : "omitted"} insertion`, async () => {
        const repo = createMultiHunkRepo();
        const path = "many.txt";
        const original = runGit(repo, ["show", ":" + path]).replace("line 21", "line 20");
        writeFileSync(join(repo, path), original);
        runGit(repo, ["commit", "-qam", "repeat original line"]);
        const inserted = original.replace("line 2\n", hidden ? "\nline 2\n" : "extra\nline 2\n");
        const edited = inserted.replace("line 20", "line 19");
        writeFileSync(join(repo, path), edited);
        const cached = action === "unstage";
        if (cached) runGit(repo, ["add", path]);
        const options = cached ? ["--cached", "-U0"] : ["-U0"];
        if (hidden) options.push("--ignore-blank-lines");
        const source = gitSource(repo, options);
        const server = await startServer(source, 0, "127.0.0.1", { write: true });
        servers.push(server);

        const response = await postWrite(server, source, {
          action,
          hunkIndex: hidden ? 0 : 1,
          path,
        });
        expect(response.status).toBe(200);
        expect(runGit(repo, ["show", ":" + path])).toBe(
          cached
            ? inserted
            : action === "stage"
              ? original.replace("line 20", "line 19")
              : original,
        );
        expect(readFileSync(join(repo, path), "utf8")).toBe(
          action === "revert" ? inserted : edited,
        );
      });
    }
  }

  for (const [search, literal] of [
    ["-S", "-U3"],
    ["-S", "-U0"],
    ["-pS", "-U0"],
    ["-pG", "-U3"],
  ] as const) {
    test(`treats ${literal} after ${search} as search text when staging`, async () => {
      const repo = createMultiHunkRepo();
      const path = "many.txt";
      const original = runGit(repo, ["show", ":" + path]);
      const edited = original.replace("line 2\n", literal + "\n").replace("line 28", literal);
      writeFileSync(join(repo, path), edited);
      const explicit = literal === "-U3";
      if (!explicit) runGit(repo, ["config", "diff.context", "0"]);
      const source = gitSource(repo, explicit ? ["-U0", search, literal] : [search, literal]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const response = await postWrite(server, source, { action: "stage", hunkIndex: 1, path });
      expect(response.status).toBe(explicit ? 200 : 422);
      expect(runGit(repo, ["show", ":" + path])).toBe(
        explicit ? original.replace("line 28", literal) : original,
      );
      expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
    });
  }

  for (const options of [["--relative=dir/", "--no-relative"], ["--relative="]]) {
    test(`stages the whole file when ${options.join(" ")} preserves root paths`, async () => {
      const repo = createMultiHunkRepo();
      const source = gitSource(repo, options);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const response = await postWrite(server, source, { action: "stage", path: "many.txt" });
      expect(response.status).toBe(200);
      expect(runGit(repo, ["show", ":many.txt"])).toBe(
        readFileSync(join(repo, "many.txt"), "utf8"),
      );
    });
  }

  async function stageOffsetHunk(options: string[]) {
    const repo = createMultiHunkRepo();
    const path = "many.txt";
    const original = runGit(repo, ["show", ":" + path]);
    const edited = original.replace("line 15", "changed");
    writeFileSync(join(repo, ".gitattributes"), "many.txt diff=strip\n");
    runGit(repo, ["config", "diff.strip.textconv", "sed '1d'"]);
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, [...options, "--", path]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const response = await postWrite(server, source, { action: "stage", hunkIndex: 0, path });
    expect(response.status).toBe(200);
    expect(runGit(repo, ["show", ":" + path])).toBe(edited);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);
  }

  test("stages an ordinary hunk at an offset after textconv removes a line", async () => {
    await stageOffsetHunk([]);
  });

  for (const override of ["--unified=3", "-u3"]) {
    test(`stages an offset hunk when GIT_DIFF_OPTS=${override} overrides -U0`, async () => {
      const previous = process.env.GIT_DIFF_OPTS;
      process.env.GIT_DIFF_OPTS = override;
      try {
        await stageOffsetHunk(["-U0"]);
      } finally {
        if (previous == null) delete process.env.GIT_DIFF_OPTS;
        else process.env.GIT_DIFF_OPTS = previous;
      }
    });
  }

  for (const override of ["-pU3", "-U+3", "--unified=+3", "-U 3", "--unified= 3"]) {
    test(`stages an offset hunk when ${override} overrides -U0`, async () => {
      await stageOffsetHunk(["-U0", override]);
    });
  }

  test("rejects a zero-context patch without an explicit context option", async () => {
    const repo = createMultiHunkRepo();
    runGit(repo, ["config", "diff.context", "0"]);
    const original = runGit(repo, ["show", ":many.txt"]);
    const edited = readFileSync(join(repo, "many.txt"), "utf8");
    const source = gitSource(repo, ["--", "many.txt", "-U0"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const write = { action: "stage", hunkIndex: 1, path: "many.txt" };
    const response = await postWrite(server, source, write);
    expect(response.status).toBe(422);
    expect(runGit(repo, ["show", ":many.txt"])).toBe(original);
    expect(readFileSync(join(repo, "many.txt"), "utf8")).toBe(edited);

    const withContext = gitSource(repo, ["-U0", "--unified=3"]);
    const retry = await startServer(withContext, 0, "127.0.0.1", { write: true });
    servers.push(retry);
    const result = await postWrite(retry, withContext, write);
    expect(result.status).toBe(200);
    expect(runGit(repo, ["show", ":many.txt"])).toBe(
      original.replace("line 28", "changed near end"),
    );
    expect(readFileSync(join(repo, "many.txt"), "utf8")).toBe(edited);
  });

  test("reverts cached whole-file changes from both the index and worktree", async () => {
    const repo = createWritableRepo();
    runGit(repo, ["add", "a.txt"]);
    const source = gitSource(repo, ["--cached"]);
    const initial = source.current();
    const writable = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(writable);

    const sessionResponse = await fetch(`${writable.url}api/session`);
    expect(await sessionResponse.json()).toMatchObject({
      capabilities: { write: true, writeActions: ["unstage", "revert"] },
    });
    const response = await fetch(`${writable.url}api/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "revert",
        path: "a.txt",
        snapshotId: initial.snapshotId,
      }),
    });
    expect(response.status).toBe(200);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("old\n");
    expect(runGit(repo, ["diff", "--cached"])).toBe("");
    expect(runGit(repo, ["diff"])).toBe("");
  });

  test("refuses to revert a staged file that was edited again without staging", async () => {
    const repo = createWritableRepo();
    writeFileSync(join(repo, "other.txt"), "old\n");
    runGit(repo, ["add", "other.txt"]);
    runGit(repo, ["commit", "-qm", "other"]);
    runGit(repo, ["add", "a.txt"]);
    writeFileSync(join(repo, "a.txt"), "new\nunstaged\n");
    writeFileSync(join(repo, "other.txt"), "unstaged elsewhere\n");
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const refused = await postWrite(server, source, { action: "revert", path: "a.txt" });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("a.txt has unstaged changes");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("new\nunstaged\n");
    expect(runGit(repo, ["show", ":a.txt"])).toBe("new\n");

    // Without its own unstaged edit the file reverts; other files do not block it.
    writeFileSync(join(repo, "a.txt"), "new\n");
    const reverted = await postWrite(server, source, { action: "revert", path: "a.txt" });
    expect(reverted.status).toBe(200);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("old\n");
    expect(readFileSync(join(repo, "other.txt"), "utf8")).toBe("unstaged elsewhere\n");
  });

  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    test(`refuses to revert a staged file whose later edit is hidden by ${flag}`, async () => {
      const repo = createWritableRepo();
      runGit(repo, ["add", "a.txt"]);
      runGit(repo, ["update-index", `--${flag}`, "a.txt"]);
      writeFileSync(join(repo, "a.txt"), "new\nhidden\n");
      const index = runGit(repo, ["ls-files", "-v", "--stage"]);
      const source = gitSource(repo, ["--cached"]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const refused = await postWrite(server, source, { action: "revert", path: "a.txt" });
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain("a.txt has unstaged changes");
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("new\nhidden\n");
      expect(runGit(repo, ["ls-files", "-v", "--stage"])).toBe(index);
    });
  }

  test("reverts a staged file marked assume-unchanged that has no later edit", async () => {
    const repo = createWritableRepo();
    runGit(repo, ["add", "a.txt"]);
    runGit(repo, ["update-index", "--assume-unchanged", "a.txt"]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const reverted = await postWrite(server, source, { action: "revert", path: "a.txt" });
    expect(reverted.status).toBe(200);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("old\n");
  });

  test("reverts a flagged clean file beside an undecodable path without a temp directory", async () => {
    const repo = createWritableRepo();
    const path = "\uFFFD.txt";
    writeFileSync(join(repo, path), "old\n");
    runGit(repo, ["add", path]);
    // This tracked path is the raw byte 0xFF, which decodes to the name above.
    const blob = runGit(repo, ["rev-parse", "HEAD:a.txt"]).trim();
    const entry = [Buffer.from(`100755 ${blob}\t`), Buffer.from([0xff]), Buffer.from(".txt\0")];
    const added = spawnSync("git", ["-C", repo, "update-index", "-z", "--index-info"], {
      input: Buffer.concat(entry),
    });
    expect(added.status).toBe(0);
    runGit(repo, ["commit", "-qm", "undecodable path"]);
    writeFileSync(join(repo, path), "new\n");
    runGit(repo, ["add", path]);
    runGit(repo, ["update-index", "--assume-unchanged", path]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const tempDirectory = process.env.TMPDIR;
    process.env.TMPDIR = join(repo, "missing");
    try {
      const reverted = await postWrite(server, source, { action: "revert", path });
      expect(reverted.status).toBe(200);
    } finally {
      if (tempDirectory == null) delete process.env.TMPDIR;
      else process.env.TMPDIR = tempDirectory;
    }
    expect(readFileSync(join(repo, path), "utf8")).toBe("old\n");
    expect(readdirSync(join(repo, ".git")).join("\n")).not.toContain("diffdeck-index-");
  });

  for (const kind of ["symlink", "pipe"] as const) {
    // A pipe would block the server if its content were read; Windows has neither.
    test.skipIf(process.platform === "win32")(
      `refuses to revert a staged file marked assume-unchanged that became a ${kind}`,
      async () => {
        const repo = createWritableRepo();
        const file = join(repo, "a.txt");
        // The symlink has the same bytes as the staged file; only its type differs.
        writeFileSync(file, kind === "symlink" ? "target.txt" : Buffer.from([0, 1, 2]));
        runGit(repo, ["add", "a.txt"]);
        runGit(repo, ["update-index", "--assume-unchanged", "a.txt"]);
        rmSync(file);
        if (kind === "symlink") symlinkSync("target.txt", file);
        else expect(spawnSync("mkfifo", [file]).status).toBe(0);
        const index = runGit(repo, ["ls-files", "-v", "--stage"]);
        const source = gitSource(repo, ["--cached"]);
        const server = await startServer(source, 0, "127.0.0.1", { write: true });
        servers.push(server);

        const refused = await postWrite(server, source, { action: "revert", path: "a.txt" });
        expect(refused.status).toBe(422);
        expect(await refused.text()).toContain("a.txt has unstaged changes");
        const stats = lstatSync(file);
        expect(kind === "symlink" ? stats.isSymbolicLink() : stats.isFIFO()).toBe(true);
        expect(runGit(repo, ["ls-files", "-v", "--stage"])).toBe(index);
      },
    );
  }

  test("reverts a staged submodule pointer marked assume-unchanged", async () => {
    const repo = createWritableRepo();
    const submodule = createWritableRepo();
    runGit(submodule, ["restore", "a.txt"]);
    runGit(repo, ["clone", "-q", submodule, "sub"]);
    runGit(repo, ["add", "sub"]);
    runGit(repo, ["commit", "-qm", "submodule"]);
    const committed = runGit(repo, ["rev-parse", "HEAD:sub"]);
    const checkout = join(repo, "sub");
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
    runGit(checkout, [...identity, "commit", "-q", "--allow-empty", "-m", "next"]);
    const checkedOut = runGit(checkout, ["rev-parse", "HEAD"]);
    runGit(repo, ["add", "sub"]);
    runGit(repo, ["update-index", "--assume-unchanged", "sub"]);
    const source = gitSource(repo, ["--cached", "--submodule=short"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const reverted = await postWrite(server, source, { action: "revert", path: "sub" });
    expect(reverted.status).toBe(200);
    expect(runGit(repo, ["rev-parse", ":sub"])).toBe(committed);
    expect(runGit(checkout, ["rev-parse", "HEAD"])).toBe(checkedOut);
  });

  for (const ignored of [false, true]) {
    const kind = ignored ? "ignored" : "untracked";
    test(`refuses to revert a staged rename over an ${kind} file at the old path`, async () => {
      const repo = createWritableRepo();
      runGit(repo, ["restore", "a.txt"]);
      runGit(repo, ["mv", "a.txt", "renamed.txt"]);
      writeFileSync(join(repo, "a.txt"), "recreated\n");
      if (ignored) writeFileSync(join(repo, ".git/info/exclude"), "a.txt\n");
      const index = runGit(repo, ["ls-files", "--stage"]);
      const source = gitSource(repo, ["--cached"]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);

      const response = await postWrite(server, source, { action: "revert", path: "renamed.txt" });
      expect(response.status).toBe(422);
      expect(await response.text()).toContain("a.txt has unstaged changes");
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("recreated\n");
      expect(readFileSync(join(repo, "renamed.txt"), "utf8")).toBe("old\n");
      expect(runGit(repo, ["ls-files", "--stage"])).toBe(index);
    });
  }

  test("protects a file recreated with different capitalization only where it is the same file", async () => {
    const repo = createWritableRepo();
    // The volume decides whether both names are one file, whatever this setting says.
    const caseInsensitive = existsSync(join(repo, "A.txt"));
    runGit(repo, ["config", "core.ignorecase", String(!caseInsensitive)]);
    runGit(repo, ["restore", "a.txt"]);
    runGit(repo, ["mv", "a.txt", "renamed.txt"]);
    writeFileSync(join(repo, "A.txt"), "recreated\n");
    const index = runGit(repo, ["ls-files", "--stage"]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    if (caseInsensitive) {
      const refused = await postWrite(server, source, { action: "revert", path: "renamed.txt" });
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain("a.txt has unstaged changes");
      expect(readFileSync(join(repo, "A.txt"), "utf8")).toBe("recreated\n");
      expect(runGit(repo, ["ls-files", "--stage"])).toBe(index);
      rmSync(join(repo, "A.txt"));
    }
    const reverted = await postWrite(server, source, { action: "revert", path: "renamed.txt" });
    expect(reverted.status).toBe(200);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("old\n");
    if (!caseInsensitive) {
      expect(readFileSync(join(repo, "A.txt"), "utf8")).toBe("recreated\n");
    }
  });

  test("refuses to revert a staged rename over a file whose name the disk treats as the old one", async () => {
    const repo = createWritableRepo();
    writeFileSync(join(repo, "t\u017Fc.txt"), "old\n");
    // Some volumes fold the long s into "s"; Git's own case folding does not.
    if (!existsSync(join(repo, "tsc.txt"))) return;
    runGit(repo, ["add", "t\u017Fc.txt"]);
    runGit(repo, ["commit", "-qm", "long s"]);
    runGit(repo, ["mv", "t\u017Fc.txt", "renamed.txt"]);
    writeFileSync(join(repo, "tsc.txt"), "recreated\n");
    const index = runGit(repo, ["ls-files", "--stage"]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const refused = await postWrite(server, source, { action: "revert", path: "renamed.txt" });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("t\u017Fc.txt has unstaged changes");
    expect(readFileSync(join(repo, "tsc.txt"), "utf8")).toBe("recreated\n");
    expect(runGit(repo, ["ls-files", "--stage"])).toBe(index);
  });

  test("refuses to revert a staged rename over an untracked file where the old folder was", async () => {
    const repo = createWritableRepo();
    mkdirSync(join(repo, "folder"));
    writeFileSync(join(repo, "folder/b.txt"), "moved\n");
    runGit(repo, ["add", "folder"]);
    runGit(repo, ["commit", "-qm", "folder"]);
    runGit(repo, ["mv", "folder/b.txt", "renamed.txt"]);
    rmSync(join(repo, "folder"), { recursive: true, force: true });
    writeFileSync(join(repo, "folder"), "untracked\n");
    const index = runGit(repo, ["ls-files", "--stage"]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const refused = await postWrite(server, source, { action: "revert", path: "renamed.txt" });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("folder has unstaged changes");
    expect(readFileSync(join(repo, "folder"), "utf8")).toBe("untracked\n");
    expect(runGit(repo, ["ls-files", "--stage"])).toBe(index);
  });

  test("reverts a staged rename that replaced its own folder", async () => {
    const repo = createWritableRepo();
    mkdirSync(join(repo, "folder"));
    writeFileSync(join(repo, "folder/b.txt"), "moved\n");
    runGit(repo, ["add", "folder"]);
    runGit(repo, ["commit", "-qm", "folder"]);
    rmSync(join(repo, "folder"), { recursive: true });
    writeFileSync(join(repo, "folder"), "moved\n");
    runGit(repo, ["add", "-A", "folder"]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const reverted = await postWrite(server, source, { action: "revert", path: "folder" });
    expect(reverted.status).toBe(200);
    expect(readFileSync(join(repo, "folder/b.txt"), "utf8")).toBe("moved\n");
  });

  test("refuses to revert a capitalization rename over a separate file at the old path", async () => {
    const repo = createWritableRepo();
    if (existsSync(join(repo, "A.txt"))) return; // Both names are one file here.
    runGit(repo, ["config", "core.ignorecase", "true"]);
    runGit(repo, ["restore", "a.txt"]);
    runGit(repo, ["mv", "a.txt", "A.txt"]);
    writeFileSync(join(repo, "a.txt"), "recreated\n");
    const index = runGit(repo, ["ls-files", "--stage"]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const refused = await postWrite(server, source, { action: "revert", path: "A.txt" });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("a.txt has unstaged changes");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("recreated\n");
    expect(runGit(repo, ["ls-files", "--stage"])).toBe(index);
  });

  test("reverts a staged rename that only changes capitalization", async () => {
    const repo = createWritableRepo();
    runGit(repo, ["config", "core.ignorecase", "true"]);
    runGit(repo, ["restore", "a.txt"]);
    runGit(repo, ["mv", "a.txt", "A.txt"]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const reverted = await postWrite(server, source, { action: "revert", path: "A.txt" });
    expect(reverted.status).toBe(200);
    expect(runGit(repo, ["diff", "--cached"])).toBe("");
  });

  test("reverts exactly one displayed cached hunk from the index and worktree", async () => {
    const repo = createMultiHunkRepo();
    runGit(repo, ["add", "many.txt"]);
    const source = gitSource(repo, ["--cached"]);
    const initial = source.current();
    const writable = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(writable);

    const response = await fetch(`${writable.url}api/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "revert",
        hunkIndex: 0,
        path: "many.txt",
        snapshotId: initial.snapshotId,
      }),
    });
    expect(response.status).toBe(200);
    expect(runGit(repo, ["diff", "--cached"]).match(/^@@/gm)).toHaveLength(1);
    expect(runGit(repo, ["diff"])).toBe("");
    const lines = readFileSync(join(repo, "many.txt"), "utf8").split("\n");
    expect(lines[1]).toBe("line 2");
    expect(lines[27]).toBe("changed near end");
  });

  test("keeps commit and range reviews read-only even when write mode is enabled", async () => {
    const repo = createWritableRepo();
    runGit(repo, ["add", "a.txt"]);
    runGit(repo, ["commit", "-qm", "second"]);
    const source = gitSource(repo, ["HEAD~1", "HEAD"]);
    const initial = source.current();
    const writable = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(writable);

    const sessionResponse = await fetch(`${writable.url}api/session`);
    expect(await sessionResponse.json()).toMatchObject({
      capabilities: { write: false, writeActions: [] },
    });
    const response = await fetch(`${writable.url}api/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "revert",
        path: "a.txt",
        snapshotId: initial.snapshotId,
      }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: "Write actions are unavailable for commit and range diffs.",
    });
  });

  test("serves only authorized image sides with MIME metadata", async () => {
    const repo = createImageRepo();
    const server = await startServer(gitSource(repo), 0, "127.0.0.1");
    servers.push(server);
    const response = await fetch(`${server.url}api/image?path=logo.png&side=new`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      mimeType: "image/png",
      path: "logo.png",
      side: "new",
    });
    expect((await fetch(`${server.url}api/image?path=../secret.png&side=new`)).status).toBe(404);
    expect((await fetch(`${server.url}api/image?path=logo.png&side=invalid`)).status).toBe(400);
  });

  test("resolves image blobs from a symmetric revision range", async () => {
    const { repo, before, after } = createImageRangeRepo();
    const server = await startServer(gitSource(repo, ["HEAD~1...HEAD"]), 0, "127.0.0.1");
    servers.push(server);

    const oldResponse = await fetch(`${server.url}api/image?path=logo.png&side=old`);
    const newResponse = await fetch(`${server.url}api/image?path=logo.png&side=new`);
    expect(oldResponse.status).toBe(200);
    expect(newResponse.status).toBe(200);
    const oldPayload = (await oldResponse.json()) as { data: string };
    const newPayload = (await newResponse.json()) as { data: string };
    expect(Buffer.from(oldPayload.data, "base64")).toEqual(before);
    expect(Buffer.from(newPayload.data, "base64")).toEqual(after);
  });

  for (const diffArgs of [[], ["HEAD"], ["--cached"], ["--cached", "-R"]]) {
    test(`serves the images on each side of every binary change in "git diff ${diffArgs.join(" ")}"`, async () => {
      const image = (label: string) =>
        Buffer.concat([Buffer.from([137, 80, 78, 71, 0]), Buffer.from(label.repeat(200))]);
      const repo = createImageRepo();
      const write = (path: string, label: string) => writeFileSync(join(repo, path), image(label));
      const accented = "écran d'accueil/my logo.png";
      mkdirSync(join(repo, dirname(accented)));
      for (const path of ["logo.png", "gone.png", "mode.png", "from.png", accented]) {
        write(path, `${path} before`);
      }
      runGit(repo, ["add", "."]);
      runGit(repo, ["commit", "-qm", "images"]);
      for (const path of ["logo.png", "mode.png", accented]) write(path, `${path} after`);
      write("added.png", "added.png after");
      chmodSync(join(repo, "mode.png"), 0o755);
      rmSync(join(repo, "gone.png"));
      rmSync(join(repo, "from.png"));
      const moved = Buffer.concat([image("from.png before"), Buffer.from("!")]);
      writeFileSync(join(repo, "to.png"), moved);
      runGit(repo, [
        "add",
        ...(diffArgs.includes("--cached") ? ["-A"] : ["-N", "added.png", "to.png"]),
      ]);

      const source = gitSource(repo, diffArgs);
      const server = await startServer(source, 0, "127.0.0.1");
      servers.push(server);
      const side = async (path: string, name: string) => {
        const query = new URLSearchParams({ path, side: name });
        const response = await fetch(`${server.url}api/image?${query}`);
        if (!response.ok) return null;
        return Buffer.from(((await response.json()) as { data: string }).data, "base64");
      };

      const reversed = diffArgs.includes("-R");
      const expected: Array<[string, string, Buffer | null, Buffer | null]> = [
        ["added.png", reversed ? "deleted" : "added", null, image("added.png after")],
        ["gone.png", reversed ? "added" : "deleted", image("gone.png before"), null],
        [reversed ? "from.png" : "to.png", "renamed", image("from.png before"), moved],
        ...["logo.png", "mode.png", accented].map((path): [string, string, Buffer, Buffer] => [
          path,
          "modified",
          image(`${path} before`),
          image(`${path} after`),
        ]),
      ];
      expect(source.current().files).toHaveLength(expected.length);
      for (const [path, gitStatus, before, after] of expected) {
        expect(source.current().files.find((file) => file.path === path)).toMatchObject({
          gitStatus,
          isBinary: true,
        });
        if (before) expect(await side(path, reversed ? "new" : "old")).toEqual(before);
        if (after) expect(await side(path, reversed ? "old" : "new")).toEqual(after);
      }
    });
  }

  test("stages, unstages and reverts a whole binary file", async () => {
    const repo = createImageRepo();
    const read = () => readFileSync(join(repo, "logo.png"));
    const after = read();
    const act = async (action: string, diffArgs: string[]) => {
      const source = gitSource(repo, diffArgs);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);
      expect((await postWrite(server, source, { action, path: "logo.png" })).status).toBe(200);
      return runGit(repo, ["status", "--porcelain"]);
    };

    expect(await act("stage", [])).toBe("M  logo.png\n");
    expect(await act("unstage", ["--cached"])).toBe(" M logo.png\n");
    expect(read()).toEqual(after);
    expect(await act("revert", [])).toBe("");
    writeFileSync(join(repo, "logo.png"), after);
    runGit(repo, ["add", "."]);
    expect(await act("revert", ["--cached"])).toBe("");
    expect(read()).not.toEqual(after);
  });

  test("reports unavailable structural and editor executables", async () => {
    const repo = createWritableRepo();
    const server = await startServer(gitSource(repo), 0, "127.0.0.1", {
      editor: "definitely-missing-diffdeck-editor",
      structural: true,
      structuralCommand: "definitely-missing-difft",
    });
    servers.push(server);
    expect((await fetch(`${server.url}api/structural?path=a.txt`)).status).toBe(501);
    expect(
      (
        await fetch(`${server.url}api/editor`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "a.txt" }),
        })
      ).status,
    ).toBe(501);
  });

  test("launches the editor at the requested file and a normalized line", async () => {
    const repo = createWritableRepo();
    const record = join(repo, "editor-args.txt");
    const editor = join(repo, "fake-editor");
    writeFileSync(editor, `#!/bin/sh\necho "$@" >> "${record}"\n`);
    chmodSync(editor, 0o755);
    const server = await startServer(gitSource(repo), 0, "127.0.0.1", { editor });
    servers.push(server);
    const launched: string[] = [];
    for (const line of [7.9, 0, "invalid"]) {
      const response = await fetch(`${server.url}api/editor`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "a.txt", line }),
      });
      expect(response.status).toBe(202);
      for (let attempt = 0; attempt < 100 && launched.length === 0; attempt += 1) {
        await Bun.sleep(20);
        const output = existsSync(record) ? readFileSync(record, "utf8").trim() : "";
        if (output.length > 0) launched.push(...output.split("\n"));
      }
      rmSync(record, { force: true });
      expect(launched.pop()).toBe(`${join(repo, "a.txt")}:${line === 7.9 ? 7 : 1}`);
    }
  });

  test("bounds structural adapter execution and returns successful output", async () => {
    const repo = createWritableRepo();
    const command = join(repo, "fake-difft");
    writeFileSync(command, "#!/bin/sh\necho structural-success\n");
    chmodSync(command, 0o755);
    const source = gitSource(repo);
    const successServer = await startServer(source, 0, "127.0.0.1", {
      structural: true,
      structuralCommand: command,
    });
    servers.push(successServer);
    const success = await fetch(`${successServer.url}api/structural?path=a.txt`);
    expect(success.status).toBe(200);
    expect(await success.json()).toMatchObject({ output: "structural-success\n" });

    writeFileSync(command, "#!/bin/sh\nsleep 1\n");
    const timeoutServer = await startServer(source, 0, "127.0.0.1", {
      structural: true,
      structuralCommand: command,
      structuralTimeoutMs: 20,
    });
    servers.push(timeoutServer);
    expect((await fetch(`${timeoutServer.url}api/structural?path=a.txt`)).status).toBe(504);
  });

  describe("structural comparison inputs", () => {
    const numbered = (changes: Record<number, string> = {}) =>
      Array.from(
        { length: 60 },
        (_, index) => `${changes[index + 1] ?? `line ${index + 1}`}\n`,
      ).join("");
    const base = numbered();
    const edited = numbered({ 2: "changed near start", 58: "changed near end" });

    function createLongFileRepo(): string {
      const repo = createWritableRepo();
      runGit(repo, ["checkout", "--", "a.txt"]);
      writeFileSync(join(repo, "long.txt"), base);
      runGit(repo, ["add", "."]);
      runGit(repo, ["commit", "-qm", "long file"]);
      return repo;
    }

    /** Starts a review whose stand-in for Difftastic keeps a copy of the two files it is given. */
    async function compareIn(repo: string, diffArgs: string[]) {
      const output = mkdtempSync(join(tmpdir(), "diffdeck-difft-"));
      repos.push(output);
      const command = join(output, "fake-difft");
      writeFileSync(
        command,
        `#!/bin/sh\nwhile [ $# -gt 2 ]; do shift; done\ncp "$1" "${output}/before"\ncp "$2" "${output}/after"\n`,
      );
      chmodSync(command, 0o755);
      const server = await startServer(gitSource(repo, diffArgs), 0, "127.0.0.1", {
        structural: true,
        structuralCommand: command,
      });
      servers.push(server);
      const received = (side: string) => {
        const path = join(output, side);
        return existsSync(path) ? readFileSync(path, "utf8") : undefined;
      };
      return {
        refresh: () => fetch(`${server.url}api/session?refresh=1`),
        compare: async (path: string) => {
          rmSync(join(output, "before"), { force: true });
          rmSync(join(output, "after"), { force: true });
          const response = await fetch(
            `${server.url}api/structural?${new URLSearchParams({ path })}`,
          );
          const { error } = (await response.json()) as { error?: string };
          return {
            status: response.status,
            error,
            before: received("before"),
            after: received("after"),
          };
        },
      };
    }

    const complete = (before: string, after: string) => ({
      status: 200,
      error: undefined,
      before,
      after,
    });

    for (const diffArgs of [
      [],
      ["--cached"],
      ["--cached", "-R"],
      ["HEAD"],
      ["HEAD", "-R"],
      ["HEAD~1", "HEAD"],
    ]) {
      test(`uses both complete files for: git diff ${diffArgs.join(" ")}`, async () => {
        const repo = createLongFileRepo();
        writeFileSync(join(repo, "long.txt"), edited);
        if (diffArgs.includes("--cached")) {
          runGit(repo, ["add", "."]);
          // A staged review must not pick up later edits from the working tree.
          writeFileSync(join(repo, "long.txt"), "unstaged\n");
        }
        if (diffArgs.includes("HEAD~1")) runGit(repo, ["commit", "-qam", "edit"]);
        const { compare } = await compareIn(repo, diffArgs);
        expect(await compare("long.txt")).toEqual(
          diffArgs.includes("-R") ? complete(edited, base) : complete(base, edited),
        );
      });
    }

    test("uses an empty side for added and deleted files, and the old name for a rename", async () => {
      const repo = createLongFileRepo();
      writeFileSync(join(repo, "added.txt"), "added\n");
      runGit(repo, ["rm", "-q", "a.txt"]);
      runGit(repo, ["mv", "long.txt", "renamed.txt"]);
      writeFileSync(join(repo, "renamed.txt"), edited);
      runGit(repo, ["add", "."]);

      const staged = await compareIn(repo, ["--cached"]);
      expect(await staged.compare("added.txt")).toEqual(complete("", "added\n"));
      expect(await staged.compare("a.txt")).toEqual(complete("old\n", ""));
      expect(await staged.compare("renamed.txt")).toEqual(complete(base, edited));

      // Reversed, the old side is the file on disk, which Git has not stored yet.
      const unstored = edited.replace("line 30", "unstaged");
      writeFileSync(join(repo, "renamed.txt"), unstored);
      const reversed = await compareIn(repo, ["HEAD", "-R"]);
      expect(await reversed.compare("long.txt")).toEqual(complete(unstored, base));
    });

    test("refuses a file edited after the review loaded until it is refreshed", async () => {
      const repo = createLongFileRepo();
      writeFileSync(join(repo, "long.txt"), edited);
      const { compare, refresh } = await compareIn(repo, ["HEAD"]);
      const later = edited.replace("line 30", "edited later");
      writeFileSync(join(repo, "long.txt"), later);

      const refused = await compare("long.txt");
      expect(refused).toMatchObject({ status: 422, before: undefined, after: undefined });
      expect(refused.error).toContain("complete file could not be loaded");
      expect(refused.error).toContain("Refresh");

      rmSync(join(repo, "long.txt"));
      expect(await compare("long.txt")).toMatchObject({ status: 422, before: undefined });

      writeFileSync(join(repo, "long.txt"), later);
      await refresh();
      expect(await compare("long.txt")).toEqual(complete(base, later));
    });

    const conversions: Record<
      string,
      { config: string[]; attributes: string; stored: string; onDisk: Buffer }
    > = {
      // Like Git LFS: only a short pointer is stored, whatever the size of the real file.
      "a clean filter": {
        config: ["filter.pointer.clean", "printf 'pointer\\nsize '; wc -c | tr -d ' '"],
        attributes: "long.txt filter=pointer\n",
        stored: `pointer\nsize ${edited.length}\n`,
        onDisk: Buffer.from(edited),
      },
      "CRLF line endings": {
        config: ["core.autocrlf", "true"],
        attributes: "",
        stored: edited,
        onDisk: Buffer.from(edited.replaceAll("\n", "\r\n")),
      },
      "a strict line ending check": {
        config: ["core.safecrlf", "true"],
        attributes: "long.txt text eol=crlf\n",
        stored: edited,
        onDisk: Buffer.from(edited.replace("\n", "\r\n")),
      },
      "an expanded ident": {
        config: ["core.autocrlf", "false"],
        attributes: "long.txt ident\n",
        stored: `$Id$\n${edited}`,
        onDisk: Buffer.from(`$Id: 1234 $\n${edited}`),
      },
      "a working tree encoding": {
        config: ["core.autocrlf", "false"],
        attributes: "long.txt working-tree-encoding=UTF-16LE\n",
        stored: edited,
        onDisk: Buffer.from(edited, "utf16le"),
      },
    };
    for (const [name, { config, attributes, stored, onDisk }] of Object.entries(conversions)) {
      test(`compares an unstaged file in the form Git stores it, with ${name}`, async () => {
        const repo = createLongFileRepo();
        runGit(repo, ["config", ...config]);
        writeFileSync(join(repo, ".gitattributes"), attributes);
        writeFileSync(join(repo, "long.txt"), onDisk);
        const objectsBefore = runGit(repo, ["count-objects"]);

        for (const options of [[], ["--no-textconv"]]) {
          const review = await compareIn(repo, [...options, "HEAD"]);
          expect(await review.compare("long.txt")).toEqual(complete(base, stored));
          const reversed = await compareIn(repo, [...options, "-R", "HEAD"]);
          expect(await reversed.compare("long.txt")).toEqual(complete(stored, base));
        }
        // Comparing must not add the unstaged version to the repository.
        expect(runGit(repo, ["count-objects"])).toBe(objectsBefore);
      });
    }

    test("compares a link by its target", async () => {
      const repo = createLongFileRepo();
      const outside = mkdtempSync(join(tmpdir(), "diffdeck-outside-"));
      repos.push(outside);
      writeFileSync(join(outside, "secret.txt"), "secret\n");
      rmSync(join(repo, "a.txt"));
      symlinkSync(join(outside, "secret.txt"), join(repo, "a.txt"));

      const { compare } = await compareIn(repo, ["HEAD"]);
      expect(await compare("a.txt")).toEqual(complete("old\n", join(outside, "secret.txt")));
    });

    test("accepts an unchanged working file whose stored version already has CRLF endings", async () => {
      const repo = createLongFileRepo();
      const [storedCrlf, editedCrlf] = [base, edited].map((text) => text.replaceAll("\n", "\r\n"));
      runGit(repo, ["config", "core.autocrlf", "false"]);
      writeFileSync(join(repo, "long.txt"), storedCrlf);
      runGit(repo, ["commit", "-qam", "CRLF endings"]);
      // Git leaves these endings alone in a diff because the indexed file has them too.
      runGit(repo, ["config", "core.autocrlf", "true"]);
      writeFileSync(join(repo, "long.txt"), editedCrlf);

      const review = await compareIn(repo, ["HEAD"]);
      expect(await review.compare("long.txt")).toEqual(complete(storedCrlf, editedCrlf));
      const reversed = await compareIn(repo, ["HEAD", "-R"]);
      expect(await reversed.compare("long.txt")).toEqual(complete(editedCrlf, storedCrlf));

      writeFileSync(join(repo, "long.txt"), editedCrlf.replace("line 30", "edited later"));
      expect(await review.compare("long.txt")).toMatchObject({ status: 422, before: undefined });
    });

    test("compares the converted text a review shows for files with a textconv driver", async () => {
      const repo = createLongFileRepo();
      const raw = (text: string) => text.replace(/^/gm, "xx").replace(/xx$/, "");
      writeFileSync(join(repo, ".gitattributes"), "* diff=strip\n");
      runGit(repo, ["config", "diff.strip.textconv", "sed 's/^xx//'"]);
      writeFileSync(join(repo, "long.txt"), raw(base));
      symlinkSync("xxold", join(repo, "link"));
      runGit(repo, ["add", "."]);
      runGit(repo, ["commit", "-qm", "converted file"]);
      writeFileSync(join(repo, "long.txt"), raw(edited));
      rmSync(join(repo, "link"));
      symlinkSync("xxnew", join(repo, "link"));

      // The new side is only on disk at first, then stored by Git once it is staged.
      const unstaged = await compareIn(repo, ["HEAD"]);
      expect(await unstaged.compare("long.txt")).toEqual(complete(base, edited));
      expect(await unstaged.compare("link")).toEqual(complete("xxold", "xxnew"));
      runGit(repo, ["add", "."]);
      const staged = await compareIn(repo, ["--cached"]);
      expect(await staged.compare("long.txt")).toEqual(complete(base, edited));
      expect(await staged.compare("link")).toEqual(complete("xxold", "xxnew"));
      const unconverted = await compareIn(repo, ["--cached", "--no-textconv"]);
      expect(await unconverted.compare("long.txt")).toEqual(complete(raw(base), raw(edited)));

      runGit(repo, ["config", "diff.strip.textconv", "false"]);
      expect(await staged.compare("long.txt")).toMatchObject({ status: 422, before: undefined });
      expect(await unstaged.compare("long.txt")).toMatchObject({ status: 422, before: undefined });
    });

    test("loads files inside a submodule from that submodule", async () => {
      const source = createLongFileRepo();
      mkdirSync(join(source, "src"));
      writeFileSync(join(source, "src/gone.txt"), base);
      runGit(source, ["add", "."]);
      runGit(source, ["commit", "-qm", "nested file"]);
      const repo = createLongFileRepo();
      mkdirSync(join(repo, "lib"));
      writeFileSync(join(repo, "lib/before.txt"), "from the main repository\n");
      runGit(repo, ["add", "."]);
      runGit(repo, ["commit", "-qm", "plain folder"]);
      runGit(repo, ["rm", "-rq", "lib"]);
      runGit(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "lib"]);

      // A file from before the folder became a submodule is still in the main repository.
      const replaced = await compareIn(repo, ["--cached"]);
      expect(await replaced.compare("lib/before.txt")).toEqual(
        complete("from the main repository\n", ""),
      );
      runGit(repo, ["commit", "-qm", "add submodule"]);

      const submodule = join(repo, "lib");
      writeFileSync(join(submodule, "long.txt"), edited);
      rmSync(join(submodule, "src"), { recursive: true });
      for (const diffArgs of [[], ["HEAD"]]) {
        const { compare } = await compareIn(repo, diffArgs);
        expect(await compare("lib/long.txt")).toEqual(complete(base, edited));
        expect(await compare("lib/src/gone.txt")).toEqual(complete(base, ""));
      }

      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
      runGit(submodule, [...identity, "commit", "-qam", "edit"]);
      runGit(repo, ["add", "lib"]);
      writeFileSync(join(submodule, "long.txt"), "unstaged\n");
      const staged = await compareIn(repo, ["--cached"]);
      expect(await staged.compare("lib/long.txt")).toEqual(complete(base, edited));
    });

    test("loads files of a submodule whose folder was deleted", async () => {
      const source = createLongFileRepo();
      // Only the submodule's own repository stores this version.
      writeFileSync(join(source, "long.txt"), edited);
      runGit(source, ["commit", "-qam", "own version"]);
      const repo = createLongFileRepo();
      runGit(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "lib"]);
      runGit(repo, ["commit", "-qm", "add submodule"]);
      rmSync(join(repo, "lib"), { recursive: true });

      for (const diffArgs of [[], ["HEAD"]]) {
        const { compare } = await compareIn(repo, diffArgs);
        expect(await compare("lib/long.txt")).toEqual(complete(edited, ""));
      }
    });

    test("finds files a relative review lists without their folder", async () => {
      const repo = createLongFileRepo();
      mkdirSync(join(repo, "dir"));
      writeFileSync(join(repo, "dir/long.txt"), base);
      writeFileSync(join(repo, "dir/old.txt"), base.replaceAll("line", "row"));
      runGit(repo, ["add", "."]);
      runGit(repo, ["commit", "-qm", "nested files"]);
      writeFileSync(join(repo, "long.txt"), "another file with the same displayed name\n");
      writeFileSync(join(repo, "dir/long.txt"), edited);

      for (const diffArgs of [
        ["--relative=dir/"],
        ["HEAD", "--relative=dir/"],
        ["--relative=dir/", "--no-relative", "--relative=dir", "HEAD"],
        ["--relative=dir/", "HEAD", "--", "dir"],
      ]) {
        const { compare } = await compareIn(repo, diffArgs);
        expect(await compare("long.txt")).toEqual(complete(base, edited));
      }
      const absolute = await compareIn(repo, ["--relative=dir/", "--no-relative"]);
      expect(await absolute.compare("dir/long.txt")).toEqual(complete(base, edited));

      runGit(repo, ["mv", "dir/old.txt", "dir/new.txt"]);
      const renamed = edited.replaceAll("line", "row");
      writeFileSync(join(repo, "dir/new.txt"), renamed);
      const review = await compareIn(repo, ["HEAD", "--relative=dir/"]);
      expect(await review.compare("new.txt")).toEqual(
        complete(base.replaceAll("line", "row"), renamed),
      );
    });

    test("includes the changes that options leave out of the review", async () => {
      const repo = createLongFileRepo();
      const changed = edited.replace("line 20\n", "  line 20\n").replace("line 59\n", "note\n");
      writeFileSync(join(repo, "long.txt"), changed);
      rmSync(join(repo, "a.txt"));
      for (const option of ["-w", "-bU1", "--ignore-all-space", "-I^note|^line", "-D"]) {
        const { compare } = await compareIn(repo, [option, "HEAD"]);
        expect(await compare("long.txt")).toEqual(complete(base, changed));
        expect(await compare("a.txt")).toEqual(complete("old\n", ""));
      }
      const separate = await compareIn(repo, ["-I", "^note|^line", "HEAD"]);
      expect(await separate.compare("long.txt")).toEqual(complete(base, changed));
    });

    test("keeps file bytes, a missing final newline and empty files", async () => {
      const repo = createLongFileRepo();
      writeFileSync(join(repo, "long.txt"), edited.trimEnd());
      writeFileSync(join(repo, "añadido.txt"), "é\r\nlast");
      writeFileSync(join(repo, "empty.txt"), "");
      runGit(repo, ["add", "."]);
      const { compare } = await compareIn(repo, ["--cached"]);
      expect(await compare("long.txt")).toEqual(complete(base, edited.trimEnd()));
      expect(await compare("añadido.txt")).toEqual(complete("", "é\r\nlast"));
      expect(await compare("empty.txt")).toEqual(complete("", ""));
    });

    test("compares a resolved conflict with the committed version", async () => {
      const repo = createLongFileRepo();
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
      runGit(repo, ["checkout", "-qb", "theirs"]);
      writeFileSync(join(repo, "long.txt"), numbered({ 2: "theirs" }));
      runGit(repo, [...identity, "commit", "-qam", "theirs"]);
      runGit(repo, ["checkout", "-qb", "ours", "HEAD~1"]);
      writeFileSync(join(repo, "long.txt"), numbered({ 2: "ours" }));
      runGit(repo, [...identity, "commit", "-qam", "ours"]);
      spawnSync("git", ["-C", repo, ...identity, "merge", "-q", "theirs"]);
      writeFileSync(join(repo, "long.txt"), edited);

      const { compare } = await compareIn(repo, []);
      expect(await compare("long.txt")).toEqual(complete(numbered({ 2: "ours" }), edited));
    });

    test("says when a rename changed no content", async () => {
      const repo = createLongFileRepo();
      runGit(repo, ["mv", "long.txt", "renamed.txt"]);
      const { compare } = await compareIn(repo, ["--cached"]);
      const refused = await compare("renamed.txt");
      expect(refused).toMatchObject({ status: 422, before: undefined, after: undefined });
      expect(refused.error).toContain("no content changes");
    });
  });

  test("watch polling installs an asynchronously prepared session without rebuilding it", async () => {
    const initial = createSession("watch-initial");
    const refreshed = createSession("watch-refreshed");
    let current = initial;
    let pendingSession: DiffSession | null = null;
    let activePolls = 0;
    let maxActivePolls = 0;
    let pollCount = 0;
    let refreshCount = 0;
    const server = await startServer(
      fakeSource(initial, {
        current: () => current,
        poll: async () => {
          pollCount += 1;
          activePolls += 1;
          maxActivePolls = Math.max(maxActivePolls, activePolls);
          await Bun.sleep(30);
          const next = pendingSession;
          pendingSession = null;
          if (next != null) current = next;
          activePolls -= 1;
          return next;
        },
        refresh: () => {
          refreshCount += 1;
          return refreshed;
        },
      }),
      0,
      "127.0.0.1",
      { watch: true, watchInterval: 20 },
    );
    servers.push(server);
    await Bun.sleep(75);
    expect(pollCount).toBeGreaterThan(0);
    expect(maxActivePolls).toBe(1);
    expect(refreshCount).toBe(0);
    pendingSession = refreshed;
    await Bun.sleep(75);
    expect(refreshCount).toBe(0);
    expect(await (await fetch(`${server.url}api/session`)).json()).toMatchObject({
      snapshotId: refreshed.snapshotId,
    });
  });
});

describe("client files", () => {
  async function startWithClient(): Promise<{ base: string; clientDir: string }> {
    const clientDir = mkdtempSync(join(tmpdir(), "diffdeck-client-"));
    repos.push(clientDir);
    mkdirSync(join(clientDir, "assets"));
    writeFileSync(join(clientDir, "index.html"), "<!doctype html><title>one</title>");
    writeFileSync(join(clientDir, "assets", "index-a1b2c3d4.js"), "export {};\n");
    const server = await startServer(fakeSource(createSession("client")), 0, "127.0.0.1", {
      clientDir,
    });
    servers.push(server);
    return { base: server.url.replace(/\/$/, ""), clientDir };
  }

  test("lets browsers keep hashed assets without checking them again", async () => {
    const { base } = await startWithClient();
    const asset = await fetch(`${base}/assets/index-a1b2c3d4.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  test("compresses full assets and preserves byte ranges", async () => {
    const { base, clientDir } = await startWithClient();
    const script = "export {};\n".repeat(200);
    writeFileSync(join(clientDir, "assets", "index-a1b2c3d4.js"), script);
    const url = `${base}/assets/index-a1b2c3d4.js`;
    const headers = { "accept-encoding": "gzip" };
    const asset = await fetch(url, { headers });
    expect(asset.headers.get("content-encoding")).toBe("gzip");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(await asset.text()).toBe(script);

    const etag = asset.headers.get("etag") ?? "";
    const unchanged = await fetch(url, { headers: { ...headers, "if-none-match": etag } });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("vary")).toContain("Accept-Encoding");

    const partial = await fetch(url, { headers: { ...headers, range: "bytes=0-1499" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-encoding")).toBeNull();
    expect(await partial.text()).toBe(script.slice(0, 1500));
  });

  test("reports a missing asset instead of serving the page or caching it", async () => {
    const { base } = await startWithClient();
    for (const path of ["/assets/index-00000000.js", "/assets/"]) {
      const missing = await fetch(`${base}${path}`);
      expect(missing.status).toBe(404);
      expect(missing.headers.get("cache-control")).toBeNull();
      expect(await missing.text()).not.toContain("<!doctype html>");
    }
  });

  test("revalidates the page by content on every path", async () => {
    const { base, clientDir } = await startWithClient();
    const index = join(clientDir, "index.html");
    const { atime, mtime } = statSync(index);
    const etags: string[] = [];
    for (const path of ["/", "/some/deep/link?file=a.txt"]) {
      const page = await fetch(`${base}${path}`);
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-cache");
      expect(await page.text()).toContain("<title>one</title>");
      const etag = page.headers.get("etag") ?? "";
      const unchanged = await fetch(`${base}${path}`, { headers: { "if-none-match": etag } });
      expect(unchanged.status).toBe(304);
      etags.push(etag);
    }

    // A new version with the same size and mtime must still replace the cached page.
    writeFileSync(index, "<!doctype html><title>two</title>");
    utimesSync(index, atime, mtime);
    const upgraded = await fetch(`${base}/`, { headers: { "if-none-match": etags[0] ?? "" } });
    expect(upgraded.status).toBe(200);
    expect(await upgraded.text()).toContain("<title>two</title>");
  });
});

describe("response compression", () => {
  test("negotiates compression for diff data and skips very large responses", async () => {
    const session = createSession("review");
    const contents = "const value = 1;\n".repeat(500);
    session.unresolvedFiles.set("review.txt", contents);
    session.unresolvedFiles.set("large.txt", "x".repeat(10 * 1024 * 1024));
    const server = await startServer(fakeSource(session), 0, "127.0.0.1");
    servers.push(server);
    const get = (path: string, encoding: string) =>
      fetch(`${server.url}api/unresolved-file?path=${path}`, {
        headers: { "accept-encoding": encoding },
      });

    const plain = await get("review.txt", "identity");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toContain("Accept-Encoding");
    const expected = await plain.json();
    expect(expected).toMatchObject({ contents });
    for (const encoding of ["gzip", "br"]) {
      const compressed = await get("review.txt", encoding);
      expect(compressed.headers.get("content-encoding")).toBe(encoding);
      expect(await compressed.json()).toEqual(expected);
    }

    const large = await get("large.txt", "gzip");
    expect(large.status).toBe(200);
    expect(large.headers.get("content-encoding")).toBeNull();
    await large.body?.cancel();
  });

  test("delivers watch events immediately without compression", async () => {
    const server = await startServer(fakeSource(createSession("first")), 0, "127.0.0.1");
    servers.push(server);
    const events = await fetch(`${server.url}api/events`, {
      headers: { "accept-encoding": "gzip, br" },
      signal: AbortSignal.timeout(2000),
    });
    const reader = events.body!.getReader();
    try {
      expect(events.headers.get("content-encoding")).toBeNull();
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toContain("event: ready");
    } finally {
      await reader.cancel();
    }
  });
});

describe("git diff source", () => {
  test("a session refresh announces edits to connected watchers before the next poll", async () => {
    const repo = createWritableRepo();
    const source = gitSource(repo);
    const server = await startServer(source, 0, "127.0.0.1", {
      watch: true,
      watchInterval: 60_000,
    });
    servers.push(server);
    const events = await fetch(`${server.url}api/events`, { signal: AbortSignal.timeout(2000) });
    const reader = events.body!.getReader();
    const decoder = new TextDecoder();
    try {
      expect(decoder.decode((await reader.read()).value)).toContain("event: ready");
      writeFileSync(join(repo, "a.txt"), "edited before poll\n");
      const response = await fetch(`${server.url}api/session?refresh=1`);
      const { snapshotId } = (await response.json()) as SessionPayload;
      expect(await source.poll()).toBeNull();
      const event = decoder.decode((await reader.read()).value);
      expect(event).toContain("event: snapshot");
      expect(event).toContain(JSON.stringify({ snapshotId, reason: "watch" }));
    } finally {
      await reader.cancel();
    }
  });

  test("a watching tab receives another tab's refresh but not its own", async () => {
    let current = createSession("initial");
    const source = fakeSource(current, {
      current: () => current,
      refresh: () => {
        current = createSession(current.snapshotId);
        return current;
      },
    });
    const server = await startServer(source, 0, "127.0.0.1", {
      watch: true,
      watchInterval: 60_000,
    });
    servers.push(server);
    const events = await fetch(`${server.url}api/events?clientId=a`, {
      signal: AbortSignal.timeout(2000),
    });
    const reader = events.body!.getReader();
    const decoder = new TextDecoder();
    try {
      expect(decoder.decode((await reader.read()).value)).toContain("event: ready");
      const refresh = async (clientId: string) => {
        const response = await fetch(`${server.url}api/session?refresh=1&clientId=${clientId}`);
        return (await response.json()) as SessionPayload;
      };
      const own = await refresh("a");
      const other = await refresh("b");
      const event = decoder.decode((await reader.read()).value);
      expect(event).not.toContain(JSON.stringify(own.snapshotId));
      expect(event).toContain(JSON.stringify(other.snapshotId));
    } finally {
      await reader.cancel();
    }
  });

  test("a refresh reports files created since startup without announcing a new diff", async () => {
    const repo = createWritableRepo();
    const source = gitSource(repo);
    const server = await startServer(source, 0, "127.0.0.1");
    servers.push(server);
    const load = async (query = "") =>
      (await (await fetch(`${server.url}api/session${query}`)).json()) as SessionPayload;
    const initial = await load();
    expect(initial).not.toHaveProperty("newFiles");

    writeFileSync(join(repo, "created.txt"), "new\n");
    expect(await source.poll()).toBeNull();
    expect(await load("?refresh=1")).toEqual({
      ...initial,
      newFiles: {
        count: 1,
        paths: ["created.txt"],
        command: "git add -N -- created.txt",
      },
    });

    spawnSync("git", ["-C", repo, "add", "-N", "created.txt"]);
    const included = await load("?refresh=1");
    expect(included).not.toHaveProperty("newFiles");
    expect(included.files.map((file) => file.path)).toContain("created.txt");
  });

  for (const operation of ["refresh", "preferences"] as const) {
    test(`discards a watch poll superseded by ${operation}`, async () => {
      const repo = createWritableRepo();
      const source = gitSource(repo);
      const initial = source.current();
      writeFileSync(join(repo, "a.txt"), "polled\n");
      const poll = source.poll();
      writeFileSync(join(repo, "a.txt"), "newer\n");
      const latest =
        operation === "refresh" ? source.refresh() : source.setWhitespaceMode("ignore-eol");
      expect(latest.snapshotId).not.toBe(initial.snapshotId);
      expect(await poll).toBeNull();
      expect(source.current()).toBe(latest);
    });
  }

  test("a poll notices a conflict resolved differently", async () => {
    const repo = createWritableRepo();
    const write = (contents: string) => writeFileSync(join(repo, "a.txt"), contents);
    runGit(repo, ["commit", "-qam", "base"]);
    const base = runGit(repo, ["branch", "--show-current"]).trim();
    runGit(repo, ["checkout", "-qb", "incoming"]);
    write("incoming\n");
    runGit(repo, ["commit", "-qam", "incoming"]);
    runGit(repo, ["checkout", "-q", base]);
    write("current\n");
    runGit(repo, ["commit", "-qam", "current"]);
    spawnSync("git", ["-C", repo, "merge", "incoming"]);
    write("incoming\n");
    const source = gitSource(repo);
    expect(source.current().files).toMatchObject([{ path: "a.txt", additions: 1, deletions: 1 }]);
    expect(await source.poll()).toBeNull();

    // Neither byte is valid UTF-8 on its own, so decoding would make them look alike.
    for (const byte of [0x80, 0x81]) {
      writeFileSync(join(repo, "a.txt"), Buffer.from([byte, 0]));
      expect(await source.poll()).not.toBeNull();
    }

    // Taking the other side leaves nothing to review against HEAD, only the decision to stage.
    write("current\n");
    expect((await source.poll())?.files).toMatchObject([{ additions: 0, deletions: 0 }]);
  });

  test("a poll publishes a changed diff once and ignores an unchanged one", async () => {
    const repo = createWritableRepo();
    const source = gitSource(repo);
    expect(await source.poll()).toBeNull();
    writeFileSync(join(repo, "a.txt"), "changed again\n");
    const next = await source.poll();
    expect(next?.snapshotId).not.toBeUndefined();
    expect(source.current()).toBe(next!);
    expect(await source.poll()).toBeNull();
  });

  test("a poll notices one changed byte in a binary of the same size", async () => {
    const repo = createImageRepo();
    const source = gitSource(repo);
    const contents = readFileSync(join(repo, "logo.png"));
    for (const byte of [5, 6]) {
      contents[6] = byte;
      writeFileSync(join(repo, "logo.png"), contents);
      expect((await source.poll())?.files).toMatchObject([{ path: "logo.png", isBinary: true }]);
      expect(await source.poll()).toBeNull();
    }
  });

  test("hunk writes count hunks on the diff shown in the active whitespace mode", async () => {
    const repo = createMultiHunkRepo();
    const lines = readFileSync(join(repo, "many.txt"), "utf8").split("\n");
    lines[14] = "line 15   ";
    writeFileSync(join(repo, "many.txt"), lines.join("\n"));
    const source = gitSource(repo);
    source.setWhitespaceMode("ignore-eol");
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);
    const response = await fetch(`${server.url}api/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "stage",
        hunkIndex: 1,
        path: "many.txt",
        snapshotId: source.current().snapshotId,
      }),
    });
    expect(response.status).toBe(200);
    const staged = runGit(repo, ["diff", "--cached"]);
    expect(staged).toContain("+changed near end");
    expect(staged).not.toContain("line 15");
    expect(staged).not.toContain("changed near start");
  });

  test("stages a hunk whose context hides a whitespace change in the active mode", async () => {
    const repo = createMultiHunkRepo();
    const lines = readFileSync(join(repo, "many.txt"), "utf8").split("\n");
    lines[26] = "line 27   ";
    writeFileSync(join(repo, "many.txt"), lines.join("\n"));
    const source = gitSource(repo);
    source.setWhitespaceMode("ignore-eol");
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);
    const response = await fetch(`${server.url}api/write`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "stage",
        hunkIndex: 1,
        path: "many.txt",
        snapshotId: source.current().snapshotId,
      }),
    });
    expect(response.status).toBe(200);
    const staged = runGit(repo, ["diff", "--cached"]);
    expect(staged).toContain("+changed near end");
    expect(staged).not.toContain("changed near start");
  });

  test("refuses a hunk write that whitespace changes would merge with another hunk", async () => {
    const repo = createMultiHunkRepo();
    const lines = readFileSync(join(repo, "many.txt"), "utf8").split("\n");
    lines[9] = "changed A";
    lines[14] = "line  15";
    lines[19] = "changed B";
    writeFileSync(join(repo, "many.txt"), lines.join("\n"));
    const before = readFileSync(join(repo, "many.txt"), "utf8");
    const source = gitSource(repo);
    source.setWhitespaceMode("ignore-space-change");
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);
    for (const action of ["stage", "revert"]) {
      const response = await postWrite(server, source, { action, hunkIndex: 1, path: "many.txt" });
      expect(response.status).toBe(422);
    }
    expect(runGit(repo, ["diff", "--cached"])).toBe("");
    expect(readFileSync(join(repo, "many.txt"), "utf8")).toBe(before);
  });

  test("refuses a zero-context revert that would discard hidden indentation", async () => {
    const repo = createMultiHunkRepo();
    const path = "many.txt";
    const original = runGit(repo, ["show", ":" + path]);
    const edited = original
      .replace("line 11", "  line 11")
      .replace("line 12", "changed")
      .replace("line 28", "another edit");
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, ["-U0"]);
    source.setWhitespaceMode("ignore-all");
    expect(source.current().rawDiff).toContain("@@ -12 +12 @@");
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const refused = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
    expect(refused.status).toBe(422);
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);

    const reverted = await postWrite(server, source, { action: "revert", hunkIndex: 1, path });
    expect(reverted.status).toBe(200);
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited.replace("another edit", "line 28"));
  });

  test("refuses hidden indentation inside a zero-context hunk with matching ranges", async () => {
    const repo = createMultiHunkRepo();
    const path = "many.txt";
    const original = runGit(repo, ["show", ":" + path]);
    const edited = original
      .replace("line 2", "first edit")
      .replace("line 3", "  line 3")
      .replace("line 4", "second edit")
      .replace("line 8", "another edit");
    writeFileSync(join(repo, path), edited);
    const source = gitSource(repo, ["-U0", "--inter-hunk-context=1"]);
    expect(source.current().rawDiff).toContain("@@ -2,3 +2,3 @@");
    source.setWhitespaceMode("ignore-all");
    expect(source.current().rawDiff).toContain("@@ -2,3 +2,3 @@");
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);

    const refused = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
    expect(refused.status).toBe(422);
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(readFileSync(join(repo, path), "utf8")).toBe(edited);

    source.setWhitespaceMode("normal");
    const reverted = await postWrite(server, source, { action: "revert", hunkIndex: 0, path });
    expect(reverted.status).toBe(200);
    expect(runGit(repo, ["show", ":" + path])).toBe(original);
    expect(readFileSync(join(repo, path), "utf8")).toBe(original.replace("line 8", "another edit"));
  });

  test("unstages one hunk of a staged rename without dropping the other", async () => {
    const repo = createMultiHunkRepo();
    runGit(repo, ["add", "many.txt"]);
    runGit(repo, ["mv", "many.txt", "moved.txt"]);
    const source = gitSource(repo, ["--cached"]);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);
    const response = await postWrite(server, source, {
      action: "unstage",
      hunkIndex: 0,
      path: "moved.txt",
    });
    expect(response.status).toBe(200);
    const staged = runGit(repo, ["diff", "--cached"]);
    expect(staged).toContain("+changed near end");
    expect(staged).not.toContain("changed near start");
    expect(runGit(repo, ["ls-files"])).toBe("moved.txt\n");
    expect(readFileSync(join(repo, "moved.txt"), "utf8")).toContain("changed near start");
  });

  // Git ends the "---" and "+++" lines of a name containing a space with a tab.
  for (const target of ["moved.txt", "moved file.txt"]) {
    test(`reverts one hunk of a staged rename to "${target}" without moving it back`, async () => {
      const repo = createMultiHunkRepo();
      runGit(repo, ["add", "many.txt"]);
      runGit(repo, ["mv", "many.txt", target]);
      const source = gitSource(repo, ["--cached"]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);
      const response = await postWrite(server, source, {
        action: "revert",
        hunkIndex: 0,
        path: target,
      });
      expect(response.status).toBe(200);
      expect(runGit(repo, ["ls-files"])).toBe(`${target}\n`);
      expect(runGit(repo, ["diff"])).toBe("");
      expect(existsSync(join(repo, "many.txt"))).toBe(false);
      const lines = readFileSync(join(repo, target), "utf8").split("\n");
      expect(lines[1]).toBe("line 2");
      expect(lines[27]).toBe("changed near end");
    });
  }

  test("leaves the executable change unstaged until the whole file is staged", async () => {
    const repo = createMultiHunkRepo();
    chmodSync(join(repo, "many.txt"), 0o755);
    const source = gitSource(repo);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);
    const stage = { action: "stage", path: "many.txt" };
    const modeChange = "old mode 100644\nnew mode 100755\n";

    const hunk = await postWrite(server, source, { ...stage, hunkIndex: 0 });
    expect(hunk.status).toBe(200);
    const staged = runGit(repo, ["diff", "--cached"]);
    expect(staged).toContain("+changed near start");
    expect(staged).not.toContain("changed near end");
    expect(staged).not.toContain(modeChange);
    const remaining = runGit(repo, ["diff"]);
    expect(remaining).toContain(modeChange);
    expect(remaining).toContain("+changed near end");
    expect(remaining).not.toContain("changed near start");

    const file = await postWrite(server, source, stage);
    expect(file.status).toBe(200);
    const full = runGit(repo, ["diff", "--cached"]);
    expect(full).toContain(modeChange);
    expect(full).toContain("+changed near start");
    expect(full).toContain("+changed near end");
    expect(runGit(repo, ["diff"])).toBe("");
  });

  for (const [name, diffArgs, action] of [
    ["unstages", ["--cached"], "unstage"],
    ["reverts", [], "revert"],
  ] as const) {
    test(`${name} one hunk of a file made executable without undoing its mode`, async () => {
      const repo = createMultiHunkRepo();
      chmodSync(join(repo, "many.txt"), 0o755);
      if (diffArgs.length > 0) runGit(repo, ["add", "many.txt"]);
      const source = gitSource(repo, [...diffArgs]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);
      const response = await postWrite(server, source, { action, hunkIndex: 0, path: "many.txt" });
      expect(response.status).toBe(200);
      const remaining = runGit(repo, ["diff", ...diffArgs]);
      expect(remaining).toContain("old mode 100644\nnew mode 100755\n");
      expect(remaining).toContain("+changed near end");
      expect(remaining).not.toContain("changed near start");
    });
  }

  // Git reads "[id]" as a glob that also matches the sibling route "i".
  for (const [name, diffArgs, action, hunkIndex] of [
    ["stages a file", [], "stage", undefined],
    ["stages a hunk", [], "stage", 0],
    ["reverts a file", [], "revert", undefined],
    ["unstages a file", ["--cached"], "unstage", undefined],
    ["reverts a staged file", ["--cached"], "revert", undefined],
  ] as const) {
    test(`${name} in a bracketed route without touching its sibling`, async () => {
      const repo = createWritableRepo();
      const route = "app/[id]/page.tsx";
      const sibling = "app/i/page.tsx";
      for (const path of [route, sibling]) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), "old\n");
      }
      runGit(repo, ["add", "app"]);
      runGit(repo, ["commit", "-qm", "routes"]);
      for (const path of [route, sibling]) writeFileSync(join(repo, path), "new\n");
      if (diffArgs.length > 0) runGit(repo, ["add", "app"]);
      const state = (path: string) => [
        readFileSync(join(repo, path), "utf8"),
        runGit(repo, ["show", `:${path}`]),
      ];
      const before = { route: state(route), sibling: state(sibling) };

      const source = gitSource(repo, [...diffArgs]);
      const server = await startServer(source, 0, "127.0.0.1", { write: true });
      servers.push(server);
      const response = await postWrite(server, source, { action, path: route, hunkIndex });
      expect(response.status).toBe(200);
      expect(state(route)).not.toEqual(before.route);
      expect(state(sibling)).toEqual(before.sibling);
    });
  }

  test("stages one hunk of a CRLF file byte for byte", async () => {
    const repo = createMultiHunkRepo();
    const crlf = (text: string) => text.replace(/\n/g, "\r\n");
    const original = runGit(repo, ["show", "HEAD:many.txt"]);
    writeFileSync(join(repo, "many.txt"), crlf(original));
    runGit(repo, ["commit", "-qam", "crlf"]);
    const lines = original.split("\n");
    lines[1] = "changed near start";
    lines[27] = "changed near end";
    writeFileSync(join(repo, "many.txt"), crlf(lines.join("\n")));
    const source = gitSource(repo);
    const server = await startServer(source, 0, "127.0.0.1", { write: true });
    servers.push(server);
    const response = await postWrite(server, source, {
      action: "stage",
      hunkIndex: 1,
      path: "many.txt",
    });
    expect(response.status).toBe(200);
    const indexed = runGit(repo, ["show", ":many.txt"]);
    expect(indexed).toContain("changed near end\r\n");
    expect(indexed).not.toContain("changed near start");
  });
});

function postWrite(
  server: RunningServer,
  source: DiffSource,
  body: { action: string; hunkIndex?: number; path: string },
): Promise<Response> {
  return fetch(`${server.url}api/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, snapshotId: source.current().snapshotId }),
  });
}

function createWritableRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "diffdeck-server-"));
  repos.push(repo);
  runGit(repo, ["init", "-q"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "a.txt"), "old\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "initial"]);
  writeFileSync(join(repo, "a.txt"), "new\n");
  return repo;
}

function createMultiHunkRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "diffdeck-hunks-"));
  repos.push(repo);
  runGit(repo, ["init", "-q"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "user.name", "Test"]);
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  writeFileSync(join(repo, "many.txt"), `${lines.join("\n")}\n`);
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "initial"]);
  lines[1] = "changed near start";
  lines[27] = "changed near end";
  writeFileSync(join(repo, "many.txt"), `${lines.join("\n")}\n`);
  return repo;
}

function createImageRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "diffdeck-image-"));
  repos.push(repo);
  runGit(repo, ["init", "-q"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "logo.png"), Buffer.from([137, 80, 78, 71, 0, 1, 2]));
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "initial"]);
  writeFileSync(join(repo, "logo.png"), Buffer.from([137, 80, 78, 71, 0, 3, 4]));
  return repo;
}

function createImageRangeRepo(): { repo: string; before: Buffer; after: Buffer } {
  const repo = mkdtempSync(join(tmpdir(), "diffdeck-image-range-"));
  repos.push(repo);
  runGit(repo, ["init", "-q"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "user.name", "Test"]);
  const before = Buffer.from([137, 80, 78, 71, 0, 10, 11, 12]);
  const after = Buffer.from([137, 80, 78, 71, 0, 20, 21, 22]);
  writeFileSync(join(repo, "logo.png"), before);
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "initial"]);
  writeFileSync(join(repo, "logo.png"), after);
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "update image"]);
  return { repo, before, after };
}

function runGit(repo: string, args: string[]): string {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
}
