import { test } from "node:test";
import { strict as assert } from "node:assert";
import { subscribeDesktopFullscreen, type DesktopWindowBridge, type DesktopWindowState } from "../../src/ui/layout/desktop-client.ts";

test("subscribeDesktopFullscreen reads initial state, receives live changes, and ignores stale initial reads", async () => {
  let resolveInitial!: (state: DesktopWindowState) => void;
  const listeners = new Set<(state: DesktopWindowState) => void>();
  let unsubscribed = false;
  const bridge: DesktopWindowBridge = {
    getState: () => new Promise(resolve => { resolveInitial = resolve; }),
    onChange: callback => {
      listeners.add(callback);
      return () => { unsubscribed = true; listeners.delete(callback); };
    },
  };
  const emit = (state: DesktopWindowState) => { for (const fn of listeners) fn(state); };
  const seen: boolean[] = [];
  const stop = subscribeDesktopFullscreen(next => seen.push(next), { bridge });

  // Live event arrives before the async getState() resolves; stale initial value must not overwrite it.
  emit({ fullscreen: true });
  resolveInitial({ fullscreen: false });
  await Promise.resolve();
  assert.deepEqual(seen, [true]);

  emit({ fullscreen: false });
  assert.deepEqual(seen, [true, false]);

  stop();
  assert.equal(unsubscribed, true);
  assert.equal(listeners.size, 0);
});

test("subscribeDesktopFullscreen applies initial getState when no live change arrived first", async () => {
  const bridge: DesktopWindowBridge = {
    getState: async () => ({ fullscreen: true }),
    onChange: () => () => {},
  };
  const seen: boolean[] = [];
  const stop = subscribeDesktopFullscreen(next => seen.push(next), { bridge });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(seen, [true]);
  stop();
});

test("subscribeDesktopFullscreen falls back to display-mode: fullscreen media query when preload bridge is absent", () => {
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const query = {
    matches: false,
    addEventListener: (_type: "change", listener: (event: { matches: boolean }) => void) => { listeners.add(listener); },
    removeEventListener: (_type: "change", listener: (event: { matches: boolean }) => void) => { listeners.delete(listener); },
  };
  const seen: boolean[] = [];
  const stop = subscribeDesktopFullscreen(next => seen.push(next), {
    bridge: undefined,
    matchMedia: expr => {
      assert.equal(expr, "(display-mode: fullscreen)");
      return query;
    },
  });
  assert.deepEqual(seen, [false]);
  query.matches = true;
  for (const listener of listeners) listener({ matches: true });
  assert.deepEqual(seen, [false, true]);
  stop();
  assert.equal(listeners.size, 0);
});
