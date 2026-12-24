import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { describeNewFiles, formatNewFiles } from "../src/server/newFiles.js";

const describeIn = (folder: string, paths: string[]) =>
  describeNewFiles("/repo", folder, paths) ?? { command: "", count: 0, paths: [] };

describe("new files left out of the diff", () => {
  test("says nothing when there are none", () => {
    expect(describeNewFiles("/repo", "/repo", [])).toBeUndefined();
  });

  test("names every file and the command that includes them", () => {
    expect(formatNewFiles(describeIn("/repo", ["src/a.ts"]))).toBe(
      [
        "1 new file is not in this diff:",
        "  src/a.ts",
        "To include it, run:",
        "  git add -N -- src/a.ts",
      ].join("\n"),
    );
    expect(formatNewFiles(describeIn("/repo/src", ["README.md", "src/a.ts"]))).toBe(
      [
        "2 new files are not in this diff:",
        "  README.md",
        "  src/a.ts",
        "To include them, run:",
        "  git add -N -- ../README.md a.ts",
      ].join("\n"),
    );
  });

  test("caps a long list and says the command covers only the named files", () => {
    const paths = Array.from({ length: 12 }, (_, index) => `file-${index + 10}.ts`);
    const newFiles = describeIn("/repo", paths);
    expect(newFiles).toEqual({
      count: 12,
      paths: paths.slice(0, 10),
      command: `git add -N -- ${paths.slice(0, 10).join(" ")}`,
    });
    const text = formatNewFiles(newFiles);
    expect(text).toStartWith("12 new files are not in this diff:\n");
    expect(text).toContain("  and 2 more\nTo include the first 10, run:\n");
    expect(text).not.toContain("file-20.ts");
  });

  test("quotes names so the shell and Git both read them literally", () => {
    const pathspecs: Record<string, string> = {
      "-dash.ts": "-dash.ts",
      "two words.ts": "'two words.ts'",
      "it's.ts": "'it'\\''s.ts'",
      "$(touch owned).ts": "'$(touch owned).ts'",
      "app/[id].ts": "':(literal)app/[id].ts'",
      "back\\slash.ts": "':(literal)back\\slash.ts'",
      ":top.ts": "':(literal):top.ts'",
      "tab\there's.ts": "$'tab\\011here\\'s.ts'",
      "\u001b[31mred.ts": "$':(literal)\\033[31mred.ts'",
      "caf\u00e9\u009b.ts": "$'caf\u00e9\\302\\233.ts'",
      "\u202Egnp.ts": "$'\\342\\200\\256gnp.ts'",
    };
    for (const [path, pathspec] of Object.entries(pathspecs)) {
      const newFiles = describeIn("/repo", [path]);
      expect(newFiles.command).toBe(`git add -N -- ${pathspec}`);
      expect(formatNewFiles(newFiles).replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Bidi_C}]/u);

      const shell = spawnSync("bash", ["-c", `printf %s ${pathspec}`], { encoding: "utf8" });
      expect(shell.stdout.replace(/^:\(literal\)/, "")).toBe(path);
    }
  });
});
