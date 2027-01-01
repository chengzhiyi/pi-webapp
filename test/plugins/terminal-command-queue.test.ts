import assert from "node:assert/strict";
import test from "node:test";
import { TerminalCommandQueue } from "../../src/plugins/builtin/terminal/client/terminal-command-queue.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("TerminalCommandQueue coalesces rapid keystrokes into a single follow-up request while a send is in flight", async () => {
  const sent: Array<{ action: string; value: { data?: string; cols?: number; rows?: number } }> = [];
  const firstGate = deferred<void>();
  let callIndex = 0;
  const lifetime = new AbortController();

  const queue = new TerminalCommandQueue({
    isAllowed: l => l === lifetime && !l.signal.aborted,
    send: async (action, value) => {
      sent.push({ action, value });
      callIndex += 1;
      if (callIndex === 1) await firstGate.promise;
    },
    onFatalError: () => assert.fail("unexpected fatal error"),
    onOverflow: () => assert.fail("unexpected overflow"),
  });

  // Simulate typing a 34-char command character-by-character over a slow Cloud Proxy RTT.
  const command = "echo CLOUD_PROXY_TERM_OK && pwd\r";
  for (const ch of command) {
    queue.enqueueInput(lifetime, ch);
  }

  // Only the first character should be in flight; the remaining 33 are coalesced.
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { action: "input", value: { data: "e" } });

  firstGate.resolve();
  await queue.idle();

  assert.equal(sent.length, 2);
  assert.equal(sent[0].value.data! + sent[1].value.data!, command);
});

test("TerminalCommandQueue supersedes intermediate resize events with the latest dimensions", async () => {
  const sent: Array<{ action: string; value: { data?: string; cols?: number; rows?: number } }> = [];
  const firstGate = deferred<void>();
  let callIndex = 0;
  const lifetime = new AbortController();

  const queue = new TerminalCommandQueue({
    isAllowed: l => l === lifetime && !l.signal.aborted,
    send: async (action, value) => {
      sent.push({ action, value });
      callIndex += 1;
      if (callIndex === 1) await firstGate.promise;
    },
    onFatalError: () => assert.fail("unexpected fatal error"),
    onOverflow: () => assert.fail("unexpected overflow"),
  });

  queue.enqueueResize(lifetime, { cols: 80, rows: 24 });
  queue.enqueueResize(lifetime, { cols: 90, rows: 28 });
  queue.enqueueResize(lifetime, { cols: 100, rows: 32 });
  queue.enqueueResize(lifetime, { cols: 44, rows: 36 });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { action: "resize", value: { cols: 80, rows: 24 } });

  firstGate.resolve();
  await queue.idle();

  assert.deepEqual(sent, [
    { action: "resize", value: { cols: 80, rows: 24 } },
    { action: "resize", value: { cols: 44, rows: 36 } },
  ]);
});

test("TerminalCommandQueue splits large chunks without breaking surrogate pairs and enforces overflow limit", async () => {
  const sent: string[] = [];
  let overflowed = false;
  const lifetime = new AbortController();

  const queue = new TerminalCommandQueue({
    maxInputChunkChars: 3,
    maxPendingInputBytes: 16,
    isAllowed: l => l === lifetime && !l.signal.aborted,
    send: async (_action, value) => {
      if (value.data) sent.push(value.data);
    },
    onFatalError: () => assert.fail("unexpected fatal error"),
    onOverflow: () => {
      overflowed = true;
    },
  });

  // 4 emoji code points (each is a UTF-16 surrogate pair of length 2 -> 8 UTF-16 units)
  queue.enqueueInput(lifetime, "🚀✨🔥🎉");
  await queue.idle();
  assert.deepEqual(sent, ["🚀✨🔥", "🎉"]);

  // Exceed maxPendingInputBytes while paused
  const gate = deferred<void>();
  let hold = true;
  const queue2 = new TerminalCommandQueue({
    maxPendingInputBytes: 8,
    isAllowed: l => l === lifetime && !l.signal.aborted,
    send: async () => {
      if (hold) {
        hold = false;
        await gate.promise;
      }
    },
    onFatalError: () => assert.fail("unexpected fatal error"),
    onOverflow: () => {
      overflowed = true;
    },
  });
  queue2.enqueueInput(lifetime, "a");
  queue2.enqueueInput(lifetime, "123456789");
  assert.equal(overflowed, true);
  gate.resolve();
  await queue2.idle();
});

test("TerminalCommandQueue drops buffered input on send failure instead of replaying after disconnect", async () => {
  const sent: string[] = [];
  let fatalCount = 0;
  const lifetime = new AbortController();

  const queue = new TerminalCommandQueue({
    isAllowed: l => l === lifetime && !l.signal.aborted,
    send: async (_action, value) => {
      sent.push(value.data ?? "");
      throw new Error("network dropped");
    },
    onFatalError: l => {
      fatalCount += 1;
      l.abort();
    },
    onOverflow: () => assert.fail("unexpected overflow"),
  });

  queue.enqueueInput(lifetime, "a");
  queue.enqueueInput(lifetime, "bcde");
  await queue.idle();

  assert.equal(fatalCount, 1);
  assert.deepEqual(sent, ["a"]);
});
