import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceRegistry, ensureScratchWorkspaceDirectory, scratchWorkspacePath } from "../../src/server/workspaces/workspaces.ts";

test("workspace records use canonical directory identity and survive reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-workspaces-"));
  try {
    const file = join(root, "registry", "workspaces.json");
    const registry = new WorkspaceRegistry(file);
    await registry.load();
    const project = join(root, "project");
    const added = await registry.add(project, true);
    assert.equal(added.path, await realpath(project));
    const alias = join(root, "alias");
    await symlink(project, alias);
    assert.equal((await registry.add(alias)).id, added.id);
    assert.equal(registry.list().length, 1);

    const loaded = new WorkspaceRegistry(file);
    await loaded.load();
    assert.deepEqual(loaded.list(), [added]);
    await loaded.remove(added.id);
    assert.deepEqual(loaded.list(), []);
    assert.equal((await stat(project)).isDirectory(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("discovers saved Pi workspaces without restoring ones removed from the sidebar", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-discovery-"));
  try {
    const first = join(root, "first");
    const second = join(root, "second");
    await Promise.all([mkdir(first), mkdir(second)]);
    const file = join(root, "workspaces.json");
    await writeFile(file, JSON.stringify([])); // Existing registry format.
    const registry = new WorkspaceRegistry(file);
    await registry.load();
    await registry.discover([first, second]);
    assert.deepEqual(registry.list().map((item) => item.path), [await realpath(first), await realpath(second)]);
    const removed = registry.list()[1]!;
    await registry.remove(removed.id);

    const reloaded = new WorkspaceRegistry(file);
    await reloaded.load();
    await reloaded.discover([first, second]);
    assert.deepEqual(reloaded.list().map((item) => item.path), [await realpath(first)]);
    await reloaded.add(second);
    assert.deepEqual(new Set(reloaded.list().map((item) => item.path)), new Set([await realpath(first), await realpath(second)]));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("registries sharing the file keep each other's changes and always release the lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-workspaces-shared-"));
  try {
    const first = join(root, "first");
    const second = join(root, "second");
    await Promise.all([mkdir(first), mkdir(second)]);
    const file = join(root, "registry", "workspaces.json");
    const one = new WorkspaceRegistry(file);
    const two = new WorkspaceRegistry(file);
    await one.load();
    await two.load();

    // Both registries loaded an empty list; concurrent adds must both survive.
    const [a, b] = await Promise.all([one.add(first), two.add(second)]);
    const loaded = new WorkspaceRegistry(file);
    await loaded.load();
    assert.deepEqual(new Set(loaded.list().map((item) => item.id)), new Set([a.id, b.id]));

    // A removal through one registry must start from the other registry's addition.
    await two.remove(a.id);
    const removed = new WorkspaceRegistry(file);
    await removed.load();
    assert.deepEqual(removed.list().map((item) => item.id), [b.id]);

    // A failed mutation still releases the lock for the next writer.
    await assert.rejects(one.remove("missing"), /工作区不存在/);
    assert.equal(existsSync(`${file}.lock`), false);
    assert.deepEqual(one.list().map((item) => item.id), [b.id]);
    assert.equal(await one.add(second).then((workspace) => workspace.id), b.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensures a dedicated canonical scratch workspace directory for quick chats", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-web-scratch-"));
  try {
    const expected = scratchWorkspacePath(agentDir);
    const created = await ensureScratchWorkspaceDirectory(agentDir);
    assert.equal(created, await realpath(expected));
    assert.equal((await stat(created)).isDirectory(), true);

    const registry = new WorkspaceRegistry(join(agentDir, "pi-web", "workspaces.json"));
    await registry.load();
    const first = await registry.add(created, false);
    const second = await registry.add(created, false);
    assert.equal(second.id, first.id);
    assert.equal(registry.list().length, 1);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("flush waits for in-flight mutations including their async path validation and ignores rejected operations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-workspaces-flush-"));
  try {
    const first = join(root, "first");
    const second = join(root, "second");
    await Promise.all([mkdir(first), mkdir(second)]);
    const file = join(root, "registry", "workspaces.json");
    const registry = new WorkspaceRegistry(file);
    await registry.load();
    await registry.flush();

    // Launch mutations without awaiting them; flush must drain even operations still in realpath/stat.
    const pendingAdd = registry.add(first);
    const pendingDiscover = registry.discover([second]);
    const pendingRemove = registry.remove("missing-id");
    pendingRemove.catch(() => {});

    await registry.flush();

    const saved = JSON.parse(await readFile(file, "utf8")) as { items: Array<{ path: string }> };
    assert.deepEqual(new Set(saved.items.map((item) => item.path)), new Set([await realpath(first), await realpath(second)]));
    await pendingAdd;
    await pendingDiscover;
    await assert.rejects(pendingRemove, /工作区不存在/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
