import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { api, ApiError } from "../src/client/lib/api.js";

const originalWindow = globalThis.window;
let requests: Array<{ url: string; method: string; body: unknown }> = [];
let response = () => Response.json({ ok: true });
let restoreFetch = () => {};

beforeEach(() => {
  requests = [];
  response = () => Response.json({ ok: true });
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string,
    init?: RequestInit,
  ) => {
    const body = init?.body == null ? null : JSON.parse(String(init.body));
    requests.push({ url, method: init?.method ?? "GET", body });
    return response();
  }) as never);
  restoreFetch = () => fetch.mockRestore();
});

afterEach(() => {
  restoreFetch();
  globalThis.window = originalWindow;
});

test("a rebuild carries the id of the page's event stream; a cached read does not", async () => {
  await api.session(true);
  await api.session(false);
  const [rebuild, cached] = requests.map(({ url }) => new URL(url, "http://diffdeck.test"));
  const events = new URL(api.eventsUrl(), "http://diffdeck.test");
  expect(rebuild!.searchParams.get("refresh")).toBe("1");
  expect(rebuild!.searchParams.get("clientId")).toBeTruthy();
  expect(rebuild!.searchParams.get("clientId")).toBe(events.searchParams.get("clientId"));
  expect(cached!.searchParams.has("refresh")).toBe(false);
});

test("file requests encode the path and writes send JSON", async () => {
  const path = "a b&c.txt";
  await api.fileDiff(path);
  await api.unresolvedFile(path);
  await api.imageSide(path, "old");
  await api.structural(path);
  await api.openInEditor(path, 2.7);
  await api.write({ action: "stage", path, snapshotId: "s" }, "Unable to stage.");
  await api.setWhitespaceMode("ignore-all");
  await api.sendReviewPacket('{"version":1}');

  const get = (url: string) => ({ url, method: "GET", body: null });
  const post = (url: string, body: unknown) => ({ url, method: "POST", body });
  expect(requests).toEqual([
    get("/api/file-diff?path=a+b%26c.txt"),
    get("/api/unresolved-file?path=a+b%26c.txt"),
    get("/api/image?path=a+b%26c.txt&side=old"),
    get("/api/structural?path=a+b%26c.txt"),
    post("/api/editor", { line: 2, path }),
    post("/api/write", { action: "stage", path, snapshotId: "s" }),
    post("/api/preferences", { whitespaceMode: "ignore-all" }),
    post("/api/review-packet", { version: 1 }),
  ]);
});

test("a remote page's capability token is sent with every address", async () => {
  globalThis.window = {
    location: { href: "http://remote.test/?token=secret", search: "?token=secret" },
  } as never;
  await api.fileDiff("a.txt");
  expect(requests[0]!.url).toBe("/api/file-diff?path=a.txt&token=secret");
  expect(api.reviewPacketDownloadUrl()).toBe("/api/review-packet/download?token=secret");
  expect(api.eventsUrl()).toEndWith("&token=secret");
});

test("failures prefer the server's message, then the action's, then the status", async () => {
  const failure = (request: Promise<unknown>) => request.catch((error: unknown) => error);
  response = () => Response.json({ error: "Snapshot changed." }, { status: 409 });
  const refused = await failure(api.structural("a.txt"));
  expect(refused).toBeInstanceOf(ApiError);
  expect(refused).toMatchObject({ message: "Snapshot changed.", status: 409 });

  response = () => new Response("<html>", { status: 502, statusText: "Bad Gateway" });
  expect(await failure(api.structural("a.txt"))).toMatchObject({
    message: "Structural diff failed.",
  });
  expect(await failure(api.session(true))).toMatchObject({
    message: "Request failed: 502 Bad Gateway",
  });
});
