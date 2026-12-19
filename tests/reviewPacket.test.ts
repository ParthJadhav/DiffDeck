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
    expect(formatReviewPacketMarkdown(clean)).toEndWith(
      "## Review summary\n\nLooks good.\n\nNo review comments.",
    );

    const blank = JSON.parse(formatReviewPacketJson(createReviewPacket({ ...base, summary: " " })));
    expect(blank).toMatchObject({ version: 2, comments: [] });
    expect("summary" in blank).toBe(false);
    expect(formatReviewPacketMarkdown(createReviewPacket(base))).not.toContain("Review summary");

    const mixed = formatReviewPacketMarkdown(
      createReviewPacket({ ...base, comments: packet.comments, summary: "Ship after fixes" }),
    );
    expect(mixed).toContain("## Review summary\n\nShip after fixes\n\nAddress these");
  });
});
