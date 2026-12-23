import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { bindWindowStateEvents, installWindowStateIpc } from "../src/app/window-state.mjs";

const token = "b".repeat(32);
const backendUrl = `http://127.0.0.1:4567/#${token}`;

function createHarness(initialFullscreen = false) {
  const handlers = new Map();
  const sent = [];
  const frame = { url: backendUrl };
  const contents = {
    mainFrame: frame,
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    send(channel, payload) { sent.push([channel, payload]); },
  };
  const win = Object.assign(new EventEmitter(), {
    fullscreen: initialFullscreen,
    destroyed: false,
    webContents: contents,
    isDestroyed() { return this.destroyed; },
    isFullScreen() { return this.fullscreen; },
  });
  const state = { win, backendUrl };
  installWindowStateIpc({
    ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn); } },
    getWindow: () => state.win,
    getBackendUrl: () => state.backendUrl,
  });
  bindWindowStateEvents(win, () => state.backendUrl);
  const event = { sender: contents, senderFrame: frame };
  return {
    win, contents, frame, state, sent,
    getState: (source = event) => handlers.get("window-state:get")(source),
  };
}

test("window-state IPC returns fullscreen state only to the trusted main frame", () => {
  const app = createHarness(true);
  assert.deepEqual(app.getState(), { fullscreen: true });

  app.win.fullscreen = false;
  assert.deepEqual(app.getState(), { fullscreen: false });

  app.win.fullscreen = true;
  assert.deepEqual(app.getState({ sender: {}, senderFrame: app.frame }), { fullscreen: false });
  assert.deepEqual(app.getState({ sender: app.contents, senderFrame: { url: backendUrl } }), { fullscreen: false });
  app.frame.url = "https://external.example/";
  assert.deepEqual(app.getState(), { fullscreen: false });
  app.frame.url = backendUrl;
  app.state.backendUrl = undefined;
  assert.deepEqual(app.getState(), { fullscreen: false });
  app.state.backendUrl = backendUrl;
  app.win.destroyed = true;
  assert.deepEqual(app.getState(), { fullscreen: false });
});

test("window-state events push fullscreen transitions only to the live trusted main frame", () => {
  const app = createHarness(false);
  app.win.emit("enter-full-screen");
  app.win.emit("leave-full-screen");
  assert.deepEqual(app.sent, [
    ["window-state:change", { fullscreen: true }],
    ["window-state:change", { fullscreen: false }],
  ]);

  app.sent.length = 0;
  app.frame.url = "https://external.example/";
  app.win.emit("enter-full-screen");
  app.frame.url = backendUrl;
  app.state.backendUrl = undefined;
  app.win.emit("enter-full-screen");
  app.state.backendUrl = backendUrl;
  app.contents.destroyed = true;
  app.win.emit("enter-full-screen");
  app.contents.destroyed = false;
  app.win.destroyed = true;
  app.win.emit("enter-full-screen");
  assert.deepEqual(app.sent, []);
});

test("preload exposes piDesktopWindow only on the main frame and cleans up change listeners", async () => {
  const script = readFileSync(new URL("../src/preview/web-preview-preload.cjs", import.meta.url), "utf8");
  for (const isMainFrame of [true, false]) {
    const exposed = {};
    const listeners = new Map();
    const invokes = [];
    runInNewContext(script, {
      process: { platform: "darwin", isMainFrame },
      require: () => ({
        contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
        ipcRenderer: {
          invoke: async (...args) => { invokes.push(args); return { fullscreen: true }; },
          on: (channel, fn) => { listeners.set(channel, [...(listeners.get(channel) ?? []), fn]); },
          removeListener: (channel, fn) => {
            listeners.set(channel, (listeners.get(channel) ?? []).filter(entry => entry !== fn));
          },
        },
      }),
    });
    const api = exposed.piDesktopWindow;
    if (!isMainFrame) { assert.equal(api, undefined); continue; }
    assert.deepEqual(Object.keys(api), ["getState", "onChange"]);
    assert.deepEqual(await api.getState(), { fullscreen: true });
    assert.deepEqual(invokes, [["window-state:get"]]);

    const received = [];
    const unsubscribe = api.onChange(next => received.push(next));
    for (const fn of listeners.get("window-state:change") ?? []) fn({}, { fullscreen: true });
    assert.deepEqual(received, [{ fullscreen: true }]);
    unsubscribe();
    assert.equal((listeners.get("window-state:change") ?? []).length, 0);
  }
});
