import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { DesktopConnectionError } from "../src/app/backend.mjs";
import { confirmStartupReset, connectBackend } from "../src/app/connect.mjs";
import { setDesktopLocale } from "../src/app/locale.mjs";

const address = `http://127.0.0.1:12345/#${"c".repeat(32)}`;
const incompatible = () => new DesktopConnectionError("version-incompatible", "已有服务版本不兼容", address);
const noStop = () => { throw new Error("recovery must never stop a service"); };

test("successful connection skips recovery and its module ships in ASAR", async () => {
  const require = createRequire(import.meta.url);
  assert.ok(require("../builder.cjs").files.includes("dist/main.mjs"));
  const state = { pid: 42 };
  assert.equal(await connectBackend({ connect: async () => state, stop: noStop }, { showMessageBox: noStop, openExternal: noStop }), state);
});

test("retry revalidates the existing backend without stopping it or opening a browser", async () => {
  let attempts = 0;
  const state = { pid: 42 };
  const backend = { connect: async () => { if (++attempts === 1) throw incompatible(); return state; }, stop: noStop };
  const result = await connectBackend(backend, { showMessageBox: async options => {
    assert.deepEqual(options.buttons, ["重新检查", "在浏览器继续使用", "退出"]);
    assert.equal(options.defaultId, 2);
    assert.equal(options.cancelId, 2);
    assert.ok(!JSON.stringify(options).includes(address), "dialog text must not reveal the token");
    return { response: 0 };
  }, openExternal: noStop });
  assert.equal(result, state);
  assert.equal(attempts, 2);
});

test("browser recovery opens only the authenticated existing service and does not claim ownership", async () => {
  const opened = [];
  const backend = { connect: async () => { throw incompatible(); }, stop: noStop, owned: false };
  assert.equal(await connectBackend(backend, { showMessageBox: async () => ({ response: 1 }), openExternal: async url => opened.push(url) }), null);
  assert.deepEqual(opened, [address]);
  assert.equal(backend.owned, false);
});

test("exit and authentication-failure dialogs never stop the service or open unverified URLs", async () => {
  for (const error of [incompatible(), new DesktopConnectionError("authentication-failed", "认证失败")]) {
    const backend = { connect: async () => { throw error; }, stop: noStop };
    assert.equal(await connectBackend(backend, { showMessageBox: async options => {
      if (!error.browserUrl) assert.deepEqual(options.buttons, ["重新检查", "退出"]);
      return { response: options.cancelId };
    }, openExternal: noStop }), null);
  }
  assert.throws(() => new DesktopConnectionError("unsafe", "", "https://example.com"));
});

test("recovery can check desktop updates without stopping/replacing the incompatible backend", async () => {
  let checks = 0; let attempts = 0;
  const state = { pid: 42 };
  const result = await connectBackend({ connect: async () => { if (++attempts === 1) throw incompatible(); return state; }, stop: noStop }, {
    showMessageBox: async options => {
      assert.deepEqual(options.buttons, ["重新检查", "在浏览器继续使用", "检查桌面更新", "退出"]);
      assert.ok(!JSON.stringify(options).includes(address));
      return { response: 2 };
    }, openExternal: noStop, checkDesktopUpdates: async () => checks++,
  });
  assert.equal(checks, 1); assert.equal(attempts, 2); assert.equal(result, state);
});

test("startup update install does not retry the backend or force app.exit before native relaunch", async () => {
  let installing = false; let attempts = 0;
  const result = await connectBackend({ connect: async () => { attempts++; throw incompatible(); }, stop: noStop }, {
    showMessageBox: async options => ({ response: options.buttons.indexOf("检查桌面更新") }), openExternal: noStop,
    checkDesktopUpdates: async () => { installing = true; }, isInstalling: () => installing,
  });
  assert.equal(result, null); assert.equal(attempts, 1);
});

test("unexpected startup failures are not silently treated as compatible or retried", async () => {
  const error = new Error("unexpected startup failure");
  await assert.rejects(connectBackend({ connect: async () => { throw error; }, stop: noStop }, { showMessageBox: noStop, openExternal: noStop }), value => value === error);
});

const identity = { version: "0.1.52", runtimeKind: "npm", pid: 4242, cwd: "/Users/me/pi-webapp-spike-pencil", stoppable: true };
const command = "'/App/node' '/App/pi-webapp.mjs' stop";
function hung(locale = "zh") {
  const error = new DesktopConnectionError("health-failed", locale === "zh" ? "已有本地服务在 5 秒内没有响应健康检查" : "did not answer within 5 seconds", undefined, "timeout");
  error.backend = identity;
  return error;
}

for (const [locale, labels] of [["zh", { recheck: "重新检查", copy: "复制停止命令", quit: "退出", backend: "后台：版本 0.1.52 · npm · PID 4242", cwd: "工作目录：/Users/me/pi-webapp-spike-pencil", force: "--force", lost: "未保存的插件编辑可能丢失", copied: "停止命令已复制到剪贴板" }],
  ["en", { recheck: "Check Again", copy: "Copy Stop Command", quit: "Quit", backend: "Backend: version 0.1.52 · npm · PID 4242", cwd: "Working directory: /Users/me/pi-webapp-spike-pencil", force: "--force", lost: "unsaved plugin edits may be lost", copied: "copied to the clipboard" }]]) {
  test(`${locale}: a hung backend names itself and offers its stop command only as copyable text`, async () => {
    setDesktopLocale(locale);
    try {
      let attempts = 0; const copied = []; const dialogs = [];
      const backend = { connect: async () => { attempts++; throw hung(locale); }, stop: noStop, stopCommand: ({ force } = {}) => { assert.equal(force, undefined); return command; } };
      const result = await connectBackend(backend, { showMessageBox: async options => {
        dialogs.push(options);
        assert.deepEqual(options.buttons, [labels.recheck, labels.copy, labels.quit]);
        assert.ok(!JSON.stringify(options).includes(address));
        return { response: dialogs.length === 1 ? 1 : options.cancelId };
      }, openExternal: noStop, copyText: text => copied.push(text) });
      assert.equal(result, null);
      assert.deepEqual(copied, [command]);
      assert.equal(attempts, 1, "copying must not re-probe the backend");
      const [first, second] = dialogs;
      for (const text of [labels.backend, labels.cwd, command, labels.force, labels.lost]) assert.ok(first.detail.includes(text), text);
      assert.ok(!first.detail.includes(labels.copied));
      assert.ok(second.detail.includes(labels.copied));
    } finally { setDesktopLocale("zh"); }
  });
}

test("check again stays non-destructive for a hung backend and the copy button needs a stoppable identity and clipboard", async () => {
  let attempts = 0; const state = { pid: 42 };
  const backend = { connect: async () => { if (++attempts === 1) throw hung(); return state; }, stop: noStop, stopCommand: () => command };
  assert.equal(await connectBackend(backend, { showMessageBox: async options => {
    assert.deepEqual(options.buttons, ["重新检查", "复制停止命令", "退出"]);
    return { response: 0 };
  }, openExternal: noStop, copyText: noStop }), state);
  assert.equal(attempts, 2);
  const cases = [[{ ...identity, stoppable: false }, text => text], [identity, undefined]];
  for (const [value, copyText] of cases) {
    const error = hung(); error.backend = value;
    await connectBackend({ connect: async () => { throw error; }, stop: noStop, stopCommand: () => command }, { showMessageBox: async options => {
      assert.deepEqual(options.buttons, ["重新检查", "退出"]);
      assert.ok(options.detail.includes("PID 4242"));
      assert.ok(!options.detail.includes(command));
      return { response: options.cancelId };
    }, openExternal: noStop, copyText });
  }
});

test("hung backend recovery offers explicit secondary-confirmed stop and force escalation", async () => {
  const stopCalls = [];
  // Non-health-failed errors never offer the stop button.
  await connectBackend({ connect: async () => { throw incompatible(); }, stop: noStop }, {
    showMessageBox: async options => {
      assert.ok(!options.buttons.includes("停止卡住的后台并重试…"));
      return { response: options.cancelId };
    },
    openExternal: noStop,
    stopHungBackend: async call => { stopCalls.push(call); },
  });
  assert.deepEqual(stopCalls, []);

  // Cancel in the secondary confirmation leaves the backend untouched.
  let step = 0;
  await connectBackend({ connect: async () => { throw hung(); }, stop: noStop }, {
    showMessageBox: async options => {
      step++;
      if (step === 1) {
        assert.ok(options.buttons.includes("停止卡住的后台并重试…"));
        return { response: options.buttons.indexOf("停止卡住的后台并重试…") };
      }
      if (step === 2) {
        assert.deepEqual(options.buttons, ["取消", "正常停止", "强制停止"]);
        assert.equal(options.defaultId, 0);
        return { response: 0 };
      }
      return { response: options.cancelId };
    },
    openExternal: noStop,
    stopHungBackend: async call => { stopCalls.push(call); },
  });
  assert.deepEqual(stopCalls, []);

  // Normal stop failure offers force-stop escalation, then reconnects cleanly.
  let attempts = 0;
  const recovered = { pid: 999 };
  const prompts = [];
  const result = await connectBackend({ connect: async () => { if (++attempts === 1) throw hung(); return recovered; }, stop: noStop }, {
    showMessageBox: async options => {
      prompts.push(options);
      if (prompts.length === 1) return { response: options.buttons.indexOf("停止卡住的后台并重试…") };
      if (prompts.length === 2) return { response: 1 }; // 正常停止
      assert.deepEqual(options.buttons, ["返回", "强制停止"]);
      return { response: 1 }; // 强制停止
    },
    openExternal: noStop,
    stopHungBackend: async call => {
      stopCalls.push(call);
      if (!call.force) throw new Error("停止后台超时，服务可能已卡住。");
    },
  });
  assert.equal(result, recovered);
  assert.equal(attempts, 2);
  assert.deepEqual(stopCalls, [{ pid: 4242, force: false }, { pid: 4242, force: true }]);

  // An io-stalled health failure surfaces force-stop guidance in the confirmation dialog.
  const ioStalled = () => Object.assign(new DesktopConnectionError("health-failed", "文件 I/O 已无响应", undefined, "io-stalled"), {
    backend: { version: "0.1.65", runtimeKind: "desktop", pid: 4242, cwd: "/work", stoppable: true },
  });
  const ioPrompts = [];
  await connectBackend({ connect: async () => { throw ioStalled(); }, stop: noStop }, {
    showMessageBox: async options => {
      ioPrompts.push(options);
      if (ioPrompts.length === 1) return { response: options.buttons.indexOf("停止卡住的后台并重试…") };
      if (ioPrompts.length === 2) return { response: 0 }; // 取消
      return { response: options.cancelId };
    },
    openExternal: noStop,
    stopHungBackend: async () => {},
  });
  assert.match(ioPrompts[1].detail, /文件 I\/O 已卡死/);
});

test("confirmStartupReset offers reset escape hatch only when runtime exists and retry is allowed", async () => {
  const prompts = [];
  const backend = { agentDir: "/tmp/agent", bundled: { version: "0.1.64" }, logPath: "/tmp/agent/pi-web/launcher.log" };
  assert.equal(await confirmStartupReset({
    appName: "pi", backend, error: new Error("broken state"),
    showMessageBox: async options => { prompts.push(options); return { response: 0 }; },
  }), true);
  assert.deepEqual(prompts[0].buttons, ["清理升级状态并重试", "退出"]);
  assert.equal(prompts[0].defaultId, 1);

  assert.equal(await confirmStartupReset({
    appName: "pi", backend, error: new Error("still failing"), allowReset: false,
    showMessageBox: async options => { prompts.push(options); return { response: 0 }; },
  }), false);
  assert.deepEqual(prompts[1].buttons, ["退出"]);

  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  assert.equal(await confirmStartupReset({
    appName: "pi", backend: undefined, error: missing,
    showMessageBox: async options => { prompts.push(options); return { response: 0 }; },
  }), false);
  assert.deepEqual(prompts[2].buttons, ["退出"]);
});
