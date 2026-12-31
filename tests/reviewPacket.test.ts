import { describe, expect, test } from "bun:test";
import {
  createReviewPacket,
  formatReviewPacketJson,
  formatReviewPacketMarkdown,
} from "../src/client/lib/reviewPacket.js";

describe("ReviewPacket", () => {
  const packet = createReviewPacket({
    comments: [
      {
        body: "  Fix this  ",
        contextLines: [{ content: "const value = 1;\n", lineNumber: 3, target: true }],
        filePath: "src/a.ts",
        id: "one",
        lineNumber: 3,
        side: "additions",
      },
      {
        body: "  Split this module  ",
        contextLines: [],
        filePath: "src/b.ts",
        id: "file-note",
        lineNumber: 0,
        scope: "file",
        side: "additions",
      },
    ],
    diffArgs: ["--cached"],
    repoRoot: "/repo",
    snapshotId: "abc",
    totalFiles: 2,
    viewedFiles: 1,
  });

  test("normalizes context without duplicate blank lines", () => {
    const markdown = formatReviewPacketMarkdown(packet);
    expect(markdown).toContain("> 3 | const value = 1;\n```");
    expect(markdown).not.toContain("const value = 1;\n\n```");
    expect(markdown).toContain("src/b.ts (file-level note)");
    expect(markdown).toContain("(file-level note; no individual line selected)");
  });

  test("produces versioned deterministic JSON", () => {
    const parsed = JSON.parse(formatReviewPacketJson(packet));
    expect(parsed).toMatchObject({
      version: 2,
      repository: { snapshotId: "abc" },
      progress: { viewedFiles: 1 },
    });
    expect(parsed.comments[0]).toMatchObject({ body: "Fix this", status: "open" });
    expect(parsed.comments[0].scope).toBe("line");
    expect(parsed.comments[1]).toMatchObject({
      body: "Split this module",
      scope: "file",
      status: "open",
    });
  });

  test("labels blocking, nit and FYI notes and leaves unlabelled notes unchanged", () => {
    const labelled = createReviewPacket({
      comments: [
        { ...packet.comments[0]!, id: "b", intent: "blocking" },
        { ...packet.comments[1]!, id: "n", intent: "nit" },
        { ...packet.comments[0]!, id: "f", intent: "fyi" },
        { ...packet.comments[0]!, id: "x", intent: "urgent" as never },
      ],
      diffArgs: [],
      repoRoot: "/repo",
      snapshotId: "abc",
      totalFiles: 2,
      viewedFiles: 0,
    });
    const markdown = formatReviewPacketMarkdown(labelled);
    expect(markdown).toContain("1. src/a.ts:3 (new file) [blocking]\n");
    expect(markdown).toContain("2. src/b.ts (file-level note) [nit, optional]\n");
    expect(markdown).toContain("3. src/a.ts:3 (new file) [FYI, no change needed]\n");
    expect(markdown).toContain("4. src/a.ts:3 (new file)\n");

    const json = JSON.parse(formatReviewPacketJson(labelled));
    expect(json.version).toBe(2);
    expect(json.comments.map((item: { intent?: string }) => item.intent)).toEqual([
      "blocking",
      "nit",
      "fyi",
      undefined,
    ]);
    expect("intent" in json.comments[3]).toBe(false);
    for (const item of JSON.parse(formatReviewPacketJson(packet)).comments) {
      expect("intent" in item).toBe(false);
    }
    expect(formatReviewPacketMarkdown(packet)).not.toMatch(/\[(blocking|nit|FYI)/);
  });

  test("carries a trimmed summary ahead of the notes and omits a blank one", () => {
    const base = {
      comments: [],
      diffArgs: [],
      repoRoot: "/repo",
      snapshotId: "abc",
      totalFiles: 1,
      viewedFiles: 1,
    };
    const clean = createReviewPacket({ ...base, summary: "  Looks good.\n" });
    expect(clean.summary).toBe("Looks good.");
    expect(formatReviewPacketMarkdown(clean)).toEndWith("## Review summary\n\nLooks good.");

    const blank = JSON.parse(formatReviewPacketJson(createReviewPacket({ ...base, summary: " " })));
    expect(blank).toMatchObject({ version: 2, comments: [] });
    expect("summary" in blank).toBe(false);
    expect(formatReviewPacketMarkdown(createReviewPacket(base))).toEndWith("No review comments.");

    const mixed = formatReviewPacketMarkdown(
      createReviewPacket({ ...base, comments: packet.comments, summary: "Ship after fixes" }),
    );
    expect(mixed).toContain("## Review summary\n\nShip after fixes\n\nAddress these");
  });

  test("keeps every note in order and marks resolved and stale ones in Markdown", () => {
    const mixed = createReviewPacket({
      comments: [
        { ...packet.comments[0]!, id: "r", status: "resolved" },
        { ...packet.comments[0]!, id: "o", status: "open" },
        { ...packet.comments[1]!, id: "s", status: "stale" },
      ],
      diffArgs: [],
      repoRoot: "/repo",
      snapshotId: "abc",
      totalFiles: 2,
      viewedFiles: 0,
    });
    const markdown = formatReviewPacketMarkdown(mixed);
    expect(markdown).toContain("Address these diff review comments:\n");
    expect(markdown.split("\n").filter((line) => /^\d+\. /.test(line))).toEqual([
      "1. src/a.ts:3 (new file) [resolved, no change needed]",
      "2. src/a.ts:3 (new file)",
      "3. src/b.ts (file-level note) [stale, may be outdated]",
    ]);

    const json = JSON.parse(formatReviewPacketJson(mixed));
    expect(json.version).toBe(2);
    expect(json.comments.map((item: { status: string }) => item.status)).toEqual([
      "resolved",
      "open",
      "stale",
    ]);
  });

  test("hands off an unchecked note as open and says it was not checked", () => {
    const input = {
      comments: [
        { ...packet.comments[0]!, id: "u", intent: "blocking" as const, status: "stale" as const },
        { ...packet.comments[0]!, id: "s", status: "stale" as const },
        { ...packet.comments[0]!, id: "o" },
      ],
      diffArgs: [],
      repoRoot: "/repo",
      snapshotId: "abc",
      totalFiles: 2,
      unchecked: new Map([["u", "failed"] as const]),
      viewedFiles: 0,
    };
    const handoff = createReviewPacket(input);
    const markdown = formatReviewPacketMarkdown(handoff);
    expect(markdown.split("\n").filter((line) => /^\d+\. /.test(line))).toEqual([
      "1. src/a.ts:3 (new file) [blocking] [not checked against the latest diff]",
      "2. src/a.ts:3 (new file) [stale, may be outdated]",
      "3. src/a.ts:3 (new file)",
    ]);

    const json = JSON.parse(formatReviewPacketJson(handoff));
    expect(json.version).toBe(2);
    expect(json.comments[0]).toMatchObject({ id: "u", status: "open", unchecked: true });
    expect(json.comments[1].status).toBe("stale");
    expect("unchecked" in json.comments[1]).toBe(false);
    expect("unchecked" in json.comments[2]).toBe(false);
    // The review's own record is untouched, so the check can still settle it.
    expect(input.comments[0]!.status).toBe("stale");
  });
});
