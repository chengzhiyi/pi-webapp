import assert from "node:assert/strict";
import test from "node:test";
import { directoryPickerKind, isRemoteDirectoryRequest, pickNativeDirectory } from "../../src/server/workspaces/native-directory-picker.ts";

test("uses the native chooser for an attended local macOS launch", () => {
  assert.equal(directoryPickerKind("darwin", {}), "native");
  assert.equal(directoryPickerKind("darwin", { SSH_CONNECTION: "remote" }), "browse");
  assert.equal(directoryPickerKind("linux", { DISPLAY: ":0", PATH: "" }), "browse");
});

test("treats proxied, tunneled, and non-loopback requests as remote so native OS pickers never open on the host", () => {
  assert.equal(isRemoteDirectoryRequest({}, "127.0.0.1"), false);
  assert.equal(isRemoteDirectoryRequest({}, "::1"), false);
  assert.equal(isRemoteDirectoryRequest({}, "::ffff:127.0.0.1"), false);
  assert.equal(isRemoteDirectoryRequest({ "x-forwarded-for": "112.32.118.210" }, "127.0.0.1"), true);
  assert.equal(isRemoteDirectoryRequest({ via: "1.1 pi-link" }, "127.0.0.1"), true);
  assert.equal(isRemoteDirectoryRequest({ forwarded: "for=198.51.100.1" }, "127.0.0.1"), true);
  assert.equal(isRemoteDirectoryRequest({}, "192.168.1.25"), true);
});

test("the macOS native picker returns a selected folder and treats cancellation as no selection", async () => {
  const commands: string[] = [];
  const selected = await pickNativeDirectory(new AbortController().signal, "darwin", async (command, args) => {
    commands.push(`${command}:${args.join(" ")}`);
    return { stdout: "/Users/example/project/\n", stderr: "" };
  });
  assert.equal(selected, "/Users/example/project/");
  assert.match(commands[0]!, /^osascript:/);
  const cancelled = await pickNativeDirectory(new AbortController().signal, "darwin", async () => {
    throw Object.assign(new Error("cancelled"), { code: 1, stderr: "User canceled. (-128)" });
  });
  assert.equal(cancelled, null);
});
