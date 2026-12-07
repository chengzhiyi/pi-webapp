import { realpath } from "node:fs/promises";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import { requireWorkspaceDirectory } from "../workspaces/workspaces.ts";
import { listAllSessions } from "./session-index.ts";

/** Pi's encoded session directory can be shared by different cwd paths. */
export async function sessionsForWorkspace(
  path: string,
  allSessions?: SessionInfo[],
  cwdCache: Map<string, Promise<string | null>> = new Map(),
) {
  const canonical = await requireWorkspaceDirectory(path);
  const saved = allSessions ?? await listAllSessions();
  const resolveCwd = (cwd: string): Promise<string | null> => {
    let resolved = cwdCache.get(cwd);
    if (!resolved) {
      resolved = realpath(cwd).catch(() => null);
      cwdCache.set(cwd, resolved);
    }
    return resolved;
  };
  const belongs = await Promise.all(saved.map(async (session) =>
    session.cwd !== "" && await resolveCwd(session.cwd) === canonical));
  return saved.filter((_, index) => belongs[index]);
}
