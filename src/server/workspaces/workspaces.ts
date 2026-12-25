import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { WorkspaceView } from "#contracts/bridge-contract.ts";
export type { WorkspaceView } from "#contracts/bridge-contract.ts";

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 2_000;
const LOCKED_MESSAGE = "工作区记录正被其他 Pi 服务保存，请稍后重试；若确认没有其他 Pi 服务在使用此数据目录，请删除 pi-web/workspaces.json.lock 后重试";

export class WorkspaceUnavailableError extends Error {
  constructor() { super("工作区目录不可用，请恢复目录或从列表移除后重新添加"); }
}

/** Missing directories are expected; permission and I/O failures still propagate. */
export async function workspaceDirectory(path: string): Promise<string | null> {
  try {
    const canonical = await realpath(path);
    return (await stat(canonical)).isDirectory() ? canonical : null;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw cause;
  }
}

export async function requireWorkspaceDirectory(path: string): Promise<string> {
  const canonical = await workspaceDirectory(path);
  if (canonical === null) throw new WorkspaceUnavailableError();
  return canonical;
}

export class WorkspaceRegistry {
  private items: WorkspaceView[] = [];
  private hiddenPaths: string[] = [];
  private mutationChain: Promise<void> = Promise.resolve();
  private readonly pending = new Set<Promise<void>>();
  private readonly file: string;

  constructor(file: string) { this.file = file; }

  async load(): Promise<void> {
    const state = await this.read();
    if (state !== null) this.apply(state);
  }

  /** Read the registry from disk; null means no registry file exists yet. */
  private async read(): Promise<{ items: WorkspaceView[]; hiddenPaths: string[] } | null> {
    try {
      const value: unknown = JSON.parse(await readFile(this.file, "utf8"));
      let items: unknown;
      let hiddenPaths: unknown = [];
      if (Array.isArray(value)) items = value;
      else if (value && typeof value === "object" && "version" in value && value.version === 2 && "items" in value && "hiddenPaths" in value) {
        items = value.items;
        hiddenPaths = value.hiddenPaths;
      }
      if (!Array.isArray(items) || !Array.isArray(hiddenPaths)) throw new Error("工作区记录无效");
      return {
        items: items.filter((item): item is WorkspaceView =>
          typeof item === "object" && item !== null
          && typeof item.id === "string" && typeof item.path === "string" && typeof item.title === "string"),
        hiddenPaths: hiddenPaths.filter((path): path is string => typeof path === "string"),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
  }

  private apply(state: { items: WorkspaceView[]; hiddenPaths: string[] } | null): void {
    this.items = state?.items ?? [];
    this.hiddenPaths = state?.hiddenPaths ?? [];
  }

  list(): WorkspaceView[] { return [...this.items]; }

  get(id: string): WorkspaceView | undefined { return this.items.find((item) => item.id === id); }

  add(path: string, create = false): Promise<WorkspaceView> {
    return this.track((async () => {
      if (!isAbsolute(path) || path.includes("\0")) throw new Error("请输入完整的目录路径");
      if (create) await mkdir(path, { recursive: true });
      const canonical = await realpath(path);
      if (!(await stat(canonical)).isDirectory()) throw new Error("路径不是目录");
      return this.mutate(async () => {
        const hiddenPaths = this.hiddenPaths.filter((item) => item !== canonical);
        const existing = this.items.find((item) => item.path === canonical);
        if (existing) {
          if (hiddenPaths.length !== this.hiddenPaths.length) {
            await this.save(this.items, hiddenPaths);
            this.hiddenPaths = hiddenPaths;
          }
          return existing;
        }
        const workspace = { id: randomUUID(), path: canonical, title: basename(canonical) || canonical };
        const next = [workspace, ...this.items];
        await this.save(next, hiddenPaths);
        this.items = next;
        this.hiddenPaths = hiddenPaths;
        return workspace;
      });
    })());
  }

  /** Add directories found in Pi's saved sessions without undoing sidebar removals. */
  discover(paths: string[]): Promise<void> {
    return this.track((async () => {
      const canonical = (await Promise.all([...new Set(paths)].filter(isAbsolute).map(async (path) => {
        try {
          const resolved = await realpath(path);
          return (await stat(resolved)).isDirectory() ? resolved : null;
        } catch { return null; }
      }))).filter((path): path is string => path !== null);
      await this.mutate(async () => {
        const known = new Set([...this.items.map((item) => item.path), ...this.hiddenPaths]);
        const added: WorkspaceView[] = [];
        for (const path of canonical) {
          if (known.has(path)) continue;
          known.add(path);
          added.push({ id: randomUUID(), path, title: basename(path) || path });
        }
        if (added.length === 0) return;
        const next = [...this.items, ...added];
        await this.save(next, this.hiddenPaths);
        this.items = next;
      });
    })());
  }

  remove(id: string): Promise<void> {
    return this.track(this.mutate(async () => {
      const workspace = this.get(id);
      if (!workspace) throw new Error("工作区不存在");
      const next = this.items.filter((item) => item.id !== id);
      const hiddenPaths = [...new Set([...this.hiddenPaths, workspace.path])];
      await this.save(next, hiddenPaths);
      this.items = next;
      this.hiddenPaths = hiddenPaths;
    }));
  }

  /** Wait for every in-flight mutation (including async path validation) to settle. */
  async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
    await this.mutationChain;
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    let done!: Promise<void>;
    done = operation.then(() => {}, () => {}).finally(() => {
      this.pending.delete(done);
    });
    this.pending.add(done);
    return operation;
  }

  private mutate<T>(action: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const release = await this.lock();
      try {
        // Another service may have changed the registry since this instance last
        // read it; apply the mutation to the current file state while we hold the lock.
        this.apply(await this.read());
        return await action();
      } finally {
        await release();
      }
    };
    const result = this.mutationChain.then(run, run);
    this.mutationChain = result.then(() => {}, () => {});
    return result;
  }

  /** Exclusive cross-process lock for the short read-modify-write below. A leftover
   * lock is never stolen: stop the other service (or confirm none is running), then
   * delete `pi-web/workspaces.json.lock` before retrying. */
  private async lock(): Promise<() => Promise<void>> {
    await mkdir(dirname(this.file), { recursive: true });
    const lockFile = `${this.file}.lock`;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        const handle = await open(lockFile, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + "\n");
        } catch (error) {
          await handle.close().catch(() => {});
          await rm(lockFile, { force: true });
          throw error;
        }
        await handle.close();
        return () => rm(lockFile, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (Date.now() >= deadline) throw new Error(LOCKED_MESSAGE);
        await delay(LOCK_RETRY_MS);
      }
    }
  }

  private async save(items: WorkspaceView[], hiddenPaths: string[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ version: 2, items, hiddenPaths }, null, 2));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.file);
      let directory: Awaited<ReturnType<typeof open>> | undefined;
      try {
        directory = await open(dirname(this.file), "r");
        await directory.sync();
      } catch {
        // Directory fsync is not supported on every platform.
      } finally {
        await directory?.close();
      }
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

export function workspaceRegistryPath(agentDir: string): string {
  return join(agentDir, "pi-web", "workspaces.json");
}

/** Dedicated clean directory backing directory-free Quick Chats (isolated from project files and AGENTS.md). */
export function scratchWorkspacePath(agentDir: string): string {
  return join(agentDir, "pi-web", "scratch");
}

export async function ensureScratchWorkspaceDirectory(agentDir: string): Promise<string> {
  const dir = scratchWorkspacePath(agentDir);
  await mkdir(dir, { recursive: true });
  return realpath(dir);
}
