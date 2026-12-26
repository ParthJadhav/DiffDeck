import { expect, test } from "bun:test";
import { parseIndexBatch } from "../src/server/indexBatch.js";

const first = { path: "one", objectId: "a".repeat(40) };
const second = { path: "two", objectId: "b".repeat(40) };
const record = `${first.objectId} blob 3\n前\n`;

test("parses byte lengths, missing paths and empty blobs without shifting the next file", () => {
  const requests = [
    { ...first, objectId: first.objectId.slice(0, 7) },
    { path: "gone", objectId: "c".repeat(40) },
    second,
  ];
  const output = Buffer.from(`${record}:gone missing\n${second.objectId} blob 0\n\n`);
  expect(parseIndexBatch(requests, output)).toEqual(
    new Map([
      ["one", "前"],
      ["two", ""],
    ]),
  );
});

test("rejects the entire batch on a mismatched, truncated or unexpected record", () => {
  const id = second.objectId;
  for (const tail of [
    record,
    "",
    ":wrong missing\n",
    `${id} tree 1\nx\n`,
    `${id} blob 3\nx\n`,
    `${id} blob 1\nx`,
    `${id} blob 1\nx\nextra`,
  ]) {
    expect(parseIndexBatch([first, second], Buffer.from(record + tail))).toBeNull();
  }
});
