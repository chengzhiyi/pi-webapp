import type { ServerResponse } from "node:http";
import type { ServerPlugin } from "../../../../host/server/plugins/server-plugin.ts";
import { metadata } from "../contract/manifest.ts";
import { TerminalRegistry } from "./terminals.ts";
import { terminalRoute } from "./terminal-routes.ts";
import { terminalAgentAction } from "./agent.ts";

export function createTerminalPlugin(): ServerPlugin {
  const registry = new TerminalRegistry();
  const streams = new Set<ServerResponse>();
  const clear = async () => {
    for (const stream of streams) stream.end();
    streams.clear();
    await registry.clear();
  };
  return {
    metadata,
    routes: ["create", "attach", "input", "resize", "close"].map(action => `/api/terminal/${action}`),
    agentAction: (_cwd, sessionId, action, input, signal) => terminalAgentAction(registry, sessionId, action, input, signal),
    handle: context => terminalRoute(context.path, context.body, context.res, context.sessionMeta ?? context.snapshot, registry, streams),
    restartBlocker: () => registry.size ? `有 ${registry.size} 个终端正在运行，升级会关闭它们` : null,
    releaseForRestart: clear,
    disable: clear,
    async close() { await clear(); await registry.close(); },
  };
}
