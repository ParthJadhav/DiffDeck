import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as React from "react";
import { renderToString } from "react-dom/server";
import { toast } from "sonner";
import { useSession } from "../src/client/hooks/useSession.js";
import { api } from "../src/client/lib/api.js";
import type { SessionPayload } from "../src/server/protocol.js";

let cleanup: Array<() => void> = [];
let requests: Array<{ url: URL; resolve: (response: Response) => void }> = [];

beforeEach(() => {
  requests = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    ((url: string) =>
      new Promise<Response>((resolve) => {
        requests.push({ url: new URL(url, "http://diffdeck.test"), resolve });
      })) as never,
  );
  cleanup = [() => fetch.mockRestore()];
});

afterEach(() => {
  for (const undo of cleanup) undo();
});

/** Runs the real hook with working state and effects; call the result to render again. */
function mountSession() {
  const slots: Array<{ value?: unknown; deps?: readonly unknown[] }> = [];
  let cursor = 0;
  let effects: Array<() => void> = [];
  const slot = (create: () => unknown, deps: readonly unknown[] = []) => {
    const current = (slots[cursor++] ??= {});
    const previous = current.deps;
    if (!previous || deps.some((dep, index) => !Object.is(dep, previous[index]))) {
      current.value = create();
      current.deps = deps;
    }
    return current;
  };
  const mocks = [
    spyOn(React, "useCallback").mockImplementation(
      ((callback: unknown, deps: unknown[]) => slot(() => callback, deps).value) as never,
    ),
    spyOn(React, "useRef").mockImplementation(
      ((current: unknown) => slot(() => ({ current })).value) as never,
    ),
    spyOn(React, "useEffect").mockImplementation(((effect: () => void, deps: unknown[]) => {
      slot(() => effects.push(effect), deps);
    }) as never),
    spyOn(React, "useState").mockImplementation(((initial: unknown) => {
      const state = slot(() => initial);
      const update = (next: unknown) => {
        state.value = typeof next === "function" ? next(state.value) : next;
      };
      return [state.value, update];
    }) as never),
    spyOn(React, "useReducer").mockImplementation(((
      reduce: (state: unknown, action: unknown) => unknown,
      initial: unknown,
    ) => {
      const state = slot(() => initial);
      const dispatch = (action: unknown) => {
        state.value = reduce(state.value, action);
      };
      return [state.value, dispatch];
    }) as never),
  ];
  cleanup.push(...mocks.map((mock) => () => mock.mockRestore()));
  const render = () => {
    cursor = 0;
    effects = [];
    const result = useSession();
    for (const effect of effects) effect();
    return result;
  };
  render();
  return render;
}

async function respond(index: number, body: unknown, status = 200) {
  requests[index]!.resolve(Response.json(body, { status }));
  await Bun.sleep(0);
}

const snapshot = (snapshotId: string) => ({ snapshotId }) as SessionPayload;
const rebuilds = () => requests.map(({ url }) => url.searchParams.get("refresh") === "1");

test("mounting a review requests a fresh Git session", () => {
  function Review() {
    useSession();
    return null;
  }

  // Server rendering supplies the hook state but leaves mount effects to us.
  const effects = spyOn(React, "useEffect");
  const session = spyOn(api, "session").mockRejectedValue(new Error("Offline"));
  try {
    renderToString(React.createElement(Review));
    for (const [mount] of effects.mock.calls) mount();
    expect(session).toHaveBeenCalledWith(true);
  } finally {
    session.mockRestore();
    effects.mockRestore();
  }
});

test("opening a page takes the server's snapshot while reloading it reads Git", () => {
  let type = "navigate";
  const entries = spyOn(performance, "getEntriesByType").mockImplementation(((kind: string) =>
    kind === "navigation" ? [{ type }] : []) as never);
  cleanup.push(() => entries.mockRestore());
  mountSession();
  type = "reload";
  mountSession();
  expect(rebuilds()).toEqual([false, true]);
});

test("retrying a failed load shows the loading screen and reads Git again", async () => {
  const render = mountSession();
  expect(render().loading).toBe(true);
  await respond(0, { error: "Repository is unavailable." }, 500);
  expect(render()).toMatchObject({
    session: null,
    loading: false,
    error: "Repository is unavailable.",
  });

  render().retry();
  expect(render()).toMatchObject({ loading: true, refreshing: false, error: null });
  await respond(1, snapshot("current"));
  expect(render()).toMatchObject({ session: snapshot("current"), loading: false, error: null });
  expect(rebuilds()).toEqual([true, true]);
});

test("a manual refresh rebuilds while a reload takes the server's snapshot", async () => {
  const render = mountSession();
  await respond(0, snapshot("first"));
  const { revision } = render();

  render().refresh();
  expect(render()).toMatchObject({ loading: false, refreshing: true, session: snapshot("first") });
  await respond(1, snapshot("second"));
  render().reload();
  await respond(2, snapshot("third"));
  expect(render()).toMatchObject({
    session: snapshot("third"),
    refreshing: false,
    revision: revision + 2,
  });
  expect(rebuilds()).toEqual([true, true, false]);
});

test("a late response does not replace a newer session", async () => {
  const render = mountSession();
  render().refresh();
  await respond(1, snapshot("newer"));
  await respond(0, snapshot("older"));
  expect(render()).toMatchObject({ session: snapshot("newer"), loading: false, refreshing: false });
});

test("a failed refresh or whitespace change keeps the open review", async () => {
  const notify = spyOn(toast, "error").mockReturnValue("toast");
  cleanup.push(() => notify.mockRestore());
  const render = mountSession();
  await respond(0, snapshot("open"));

  render().refresh();
  render();
  await respond(1, { error: "Git failed." }, 500);
  expect(render()).toMatchObject({ session: snapshot("open"), refreshing: false, error: null });

  const failed = render().setWhitespaceMode("ignore-all");
  await respond(2, { error: "Git failed." }, 500);
  await failed;
  expect(render()).toMatchObject({ session: snapshot("open"), refreshing: false, error: null });
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    "Unable to refresh the diff",
    "Unable to change whitespace mode",
  ]);

  const changed = render().setWhitespaceMode("ignore-all");
  await respond(3, snapshot("ignoring whitespace"));
  await changed;
  expect(render().session).toEqual(snapshot("ignoring whitespace"));
});
