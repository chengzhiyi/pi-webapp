import { createReadStream, existsSync, type Dirent, type Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir, type SessionInfo } from "@earendil-works/pi-coding-agent";

const MAX_CONCURRENT_DISCOVERY = 64;
const MAX_CONCURRENT_PARSE = 10;

interface CachedEntry {
  fingerprint: string;
  info: SessionInfo | null;
}

const fileCache = new Map<string, CachedEntry>();
let statsHits = 0;
let statsMisses = 0;

/** Test/diagnostic counters for verifying cache efficiency. */
export function sessionIndexStats(): { hits: number; misses: number; cachedFiles: number } {
  return { hits: statsHits, misses: statsMisses, cachedFiles: fileCache.size };
}

export function clearSessionIndexCache(): void {
  fileCache.clear();
  statsHits = 0;
  statsMisses = 0;
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string") {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join(" ");
}

function activityTimeOf(entry: Record<string, unknown>, message: Record<string, unknown>): number | undefined {
  const msgTimestamp = message.timestamp;
  if (typeof msgTimestamp === "number") return msgTimestamp;
  if (typeof entry.timestamp === "string") {
    const parsed = new Date(entry.timestamp).getTime();
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Stream-parse a single `.jsonl` session file for sidebar/discovery metadata only.
 * Skips full JSON.parse on lines that cannot affect header, session name, firstMessage,
 * or user/assistant activity timestamps (such as bulky toolResult payloads).
 */
async function readSessionMetadata(filePath: string, fileStats: Stats): Promise<SessionInfo | null> {
  try {
    let header: { id: string; cwd?: string; timestamp?: string; parentSession?: string } | null = null;
    let messageCount = 0;
    let firstMessage = "";
    let name: string | undefined;
    let lastActivityTime: number | undefined;
    const rl = createInterface({
      input: createReadStream(filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line) continue;
      if (!header) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
        if (parsed.type !== "session" || typeof parsed.id !== "string") return null;
        header = {
          id: parsed.id,
          cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
          timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : undefined,
          parentSession: typeof parsed.parentSession === "string" ? parsed.parentSession : undefined,
        };
        continue;
      }
      // Fast reject lines that cannot be session_info or user/assistant messages.
      const maybeSessionInfo = line.includes('"session_info"');
      const maybeMessage = !maybeSessionInfo && line.includes('"message"');
      if (!maybeSessionInfo && !maybeMessage) continue;
      if (maybeMessage && /"role"\s*:\s*"toolResult"/.test(line) && !/"role"\s*:\s*"(?:user|assistant)"/.test(line)) {
        messageCount++;
        continue;
      }
      let entry: Record<string, unknown>;
      try { entry = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (entry.type === "session_info") {
        name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
        continue;
      }
      if (entry.type !== "message") continue;
      messageCount++;
      const message = entry.message;
      if (!message || typeof message !== "object") continue;
      const record = message as Record<string, unknown>;
      if (record.role !== "user" && record.role !== "assistant") continue;
      const activityTime = activityTimeOf(entry, record);
      if (typeof activityTime === "number") {
        lastActivityTime = lastActivityTime === undefined ? activityTime : Math.max(lastActivityTime, activityTime);
      }
      if (!firstMessage && record.role === "user" && "content" in record) {
        const text = extractTextContent(record.content);
        if (text) firstMessage = text;
      }
    }
    if (!header) return null;
    const headerTime = header.timestamp ? new Date(header.timestamp).getTime() : Number.NaN;
    const modified = typeof lastActivityTime === "number" && lastActivityTime > 0
      ? new Date(lastActivityTime)
      : !Number.isNaN(headerTime)
        ? new Date(headerTime)
        : fileStats.mtime;
    return {
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name,
      parentSessionPath: header.parentSession,
      created: new Date(header.timestamp ?? fileStats.birthtimeMs),
      modified,
      messageCount,
      firstMessage: firstMessage || "(no messages)",
      allMessagesText: "",
    };
  } catch {
    return null;
  }
}

/**
 * List all Pi sessions across workspaces using an inode/size/mtime cache.
 * Unchanged `.jsonl` files are never re-read or re-parsed.
 */
export async function listAllSessions(agentDir = getAgentDir()): Promise<SessionInfo[]> {
  const sessionsDir = join(agentDir, "sessions");
  if (!existsSync(sessionsDir)) return [];
  let entries: Dirent[];
  try { entries = await readdir(sessionsDir, { withFileTypes: true }); }
  catch { return []; }
  const dirs = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(sessionsDir, entry.name));
  const dirFiles = await mapWithConcurrency(dirs, MAX_CONCURRENT_DISCOVERY, async (dir) => {
    try {
      return (await readdir(dir)).filter((file) => file.endsWith(".jsonl")).map((file) => join(dir, file));
    } catch {
      return [];
    }
  });
  const allFiles = dirFiles.flat();
  const seen = new Set(allFiles);
  // Prune cache entries for sessions that were deleted or moved to trash.
  for (const cachedPath of fileCache.keys()) {
    if (cachedPath.startsWith(sessionsDir) && !seen.has(cachedPath)) fileCache.delete(cachedPath);
  }
  const candidates = await mapWithConcurrency(allFiles, MAX_CONCURRENT_DISCOVERY, async (path) => {
    try { return { path, stats: await stat(path) }; }
    catch { return null; }
  });
  const validCandidates = candidates.filter((item): item is { path: string; stats: Stats } => Boolean(item?.stats.isFile()));
  validCandidates.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs || basename(b.path).localeCompare(basename(a.path)));

  const infos = await mapWithConcurrency(validCandidates, MAX_CONCURRENT_PARSE, async ({ path, stats }) => {
    const fingerprint = `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    const cached = fileCache.get(path);
    if (cached && cached.fingerprint === fingerprint) {
      statsHits++;
      return cached.info;
    }
    statsMisses++;
    const info = await readSessionMetadata(path, stats);
    fileCache.set(path, { fingerprint, info });
    return info;
  });

  return infos
    .filter((info): info is SessionInfo => info !== null)
    .sort((a, b) => b.modified.getTime() - a.modified.getTime());
}
