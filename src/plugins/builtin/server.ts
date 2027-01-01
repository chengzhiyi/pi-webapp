import { gitPlugin } from "./git/server/plugin.ts";
import { filesPlugin } from "./files/server/plugin.ts";
import { createHubPlugin, type HubPluginOptions } from "./hub/server/plugin.ts";
import { createHubPeerAccessPolicy } from "./hub/server/state-store.ts";
import { createTerminalPlugin } from "./terminal/server/plugin.ts";
import { terminalTools, type TerminalToolHost } from "./terminal/server/tools.ts";
import { hashWorkspaceInputFile, peerTools, PeerTrustStore, type PeerToolHost } from "./peers/server/tools.ts";
import { BUILTIN_IDS } from "../../contracts/plugins.ts";
import type { ServerPlugin } from "../../server/plugins/registry/server-plugin.ts";
import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";

export { createHubPeerAccessPolicy, hashWorkspaceInputFile, PeerTrustStore, type HubPluginOptions, type PeerToolHost };

export interface BuiltinToolHost {
  /** Run a builtin plugin's agent action; rejects while the Web bridge is closed or the plugin is disabled. */
  run(pluginId: string, cwd: string, sessionId: string, action: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
  ask(request: WebInteraction, signal?: AbortSignal): Promise<unknown>;
  /** Present only when a local peer adapter is configured; single-machine sessions receive zero peer tools. */
  peers?: Omit<PeerToolHost, "ask">;
  /** True for peer-delegated background sessions (`hop <= 1`), which must never receive `peer_delegate`. */
  delegated?: boolean;
}

/** Same definitions for the foreground extension and retained SDK sessions. */
export function builtinAgentTools(host: BuiltinToolHost) {
  const terminal: TerminalToolHost = { run: (...args) => host.run(BUILTIN_IDS.terminal, ...args), ask: host.ask };
  const tools = terminalTools(terminal);
  if (host.peers) {
    tools.push(...peerTools({ ...host.peers, ask: host.ask }, { allowDelegate: !host.delegated }));
  }
  return tools;
}

/** Drawings belong exclusively to the optional official hosted plugin. */
export function builtinServerPlugins(options?: { hub?: HubPluginOptions }): ServerPlugin[] {
  return [filesPlugin, createTerminalPlugin(), gitPlugin, createHubPlugin(options?.hub)];
}
