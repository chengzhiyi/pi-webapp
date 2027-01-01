import { useCallback, useEffect, useRef } from "react";

export const EMBEDDED_STAGE_PROTOCOL_VERSION = 1 as const;

export interface EmbeddedStageConfig {
  parentOrigin: string;
  initialWorkspaceId?: string;
  initialSessionId?: string;
}

export type PiStageParentMessage =
  | { type: "pi-stage:select-session"; workspaceId: string; sessionId: string; path: string | null }
  | { type: "pi-stage:new-session"; workspaceId: string }
  | { type: "pi-stage:set-theme"; theme: "light" | "dark" }
  | { type: "pi-stage:set-locale"; locale: "zh" | "en" };

export type PiStageChildMessage =
  | { type: "pi-stage:ready"; protocolVersion: 1; sessionId: string | null; title: string; idle: boolean }
  | { type: "pi-stage:state"; workspaceId: string | null; sessionId: string | null; title: string; idle: boolean; pendingApprovalCount: number }
  | { type: "pi-stage:open-external"; url: string };

export interface EmbeddedStageMessageEventLike {
  origin: string;
  source: unknown;
  data: unknown;
}

export interface EmbeddedStageBridgeState {
  connected: boolean;
  workspaceId: string | null;
  sessionId: string | null;
  title: string;
  idle: boolean;
  pendingApprovalCount: number;
}

export interface EmbeddedStageBridgeHandlers {
  onSelectSession(workspaceId: string, sessionId: string, path: string | null): void;
  onNewSession(workspaceId: string): void;
  onSetTheme(theme: "light" | "dark"): void;
  onSetLocale(locale: "zh" | "en"): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNullableNonEmptyString(value: unknown): value is string | null {
  return value === null || isNonEmptyString(value);
}

function parseLoopbackParentOrigin(raw: string | null): string | null {
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.port) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (parsed.origin !== raw) return null;
  return parsed.origin;
}

function isSafeExternalUrl(raw: unknown): raw is string {
  if (!isNonEmptyString(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function parseEmbeddedStageConfig(href: string, isFramed: boolean): EmbeddedStageConfig | null {
  if (!isFramed) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.searchParams.get("embedded") !== "1") return null;
  const parentOrigin = parseLoopbackParentOrigin(url.searchParams.get("parentOrigin"));
  if (!parentOrigin) return null;
  const initialWorkspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
  const initialSessionId = url.searchParams.get("sessionId")?.trim() || undefined;
  return {
    parentOrigin,
    ...(initialWorkspaceId ? { initialWorkspaceId } : {}),
    ...(initialSessionId ? { initialSessionId } : {}),
  };
}

export function parseParentMessage(data: unknown): PiStageParentMessage | null {
  if (!isRecord(data) || typeof data.type !== "string") return null;
  if (data.type === "pi-stage:select-session") {
    if (!isNonEmptyString(data.workspaceId) || !isNonEmptyString(data.sessionId)) return null;
    if (data.path !== null && typeof data.path !== "string") return null;
    return {
      type: "pi-stage:select-session",
      workspaceId: data.workspaceId,
      sessionId: data.sessionId,
      path: data.path,
    };
  }
  if (data.type === "pi-stage:new-session") {
    if (!isNonEmptyString(data.workspaceId)) return null;
    return { type: "pi-stage:new-session", workspaceId: data.workspaceId };
  }
  if (data.type === "pi-stage:set-theme") {
    if (data.theme !== "light" && data.theme !== "dark") return null;
    return { type: "pi-stage:set-theme", theme: data.theme };
  }
  if (data.type === "pi-stage:set-locale") {
    if (data.locale !== "zh" && data.locale !== "en") return null;
    return { type: "pi-stage:set-locale", locale: data.locale };
  }
  return null;
}

export function parseChildMessage(data: unknown): PiStageChildMessage | null {
  if (!isRecord(data) || typeof data.type !== "string") return null;
  if (data.type === "pi-stage:ready") {
    if (data.protocolVersion !== EMBEDDED_STAGE_PROTOCOL_VERSION) return null;
    if (!isNullableNonEmptyString(data.sessionId)) return null;
    if (typeof data.title !== "string" || typeof data.idle !== "boolean") return null;
    return {
      type: "pi-stage:ready",
      protocolVersion: EMBEDDED_STAGE_PROTOCOL_VERSION,
      sessionId: data.sessionId,
      title: data.title,
      idle: data.idle,
    };
  }
  if (data.type === "pi-stage:state") {
    if (!isNullableNonEmptyString(data.workspaceId) || !isNullableNonEmptyString(data.sessionId)) return null;
    if (typeof data.title !== "string" || typeof data.idle !== "boolean") return null;
    if (typeof data.pendingApprovalCount !== "number" || !Number.isInteger(data.pendingApprovalCount) || data.pendingApprovalCount < 0) return null;
    return {
      type: "pi-stage:state",
      workspaceId: data.workspaceId,
      sessionId: data.sessionId,
      title: data.title,
      idle: data.idle,
      pendingApprovalCount: data.pendingApprovalCount,
    };
  }
  if (data.type === "pi-stage:open-external") {
    if (!isSafeExternalUrl(data.url)) return null;
    return { type: "pi-stage:open-external", url: data.url };
  }
  return null;
}

export function dispatchEmbeddedStageMessage(
  event: EmbeddedStageMessageEventLike,
  parentOrigin: string,
  expectedSource: unknown,
  onMessage: (message: PiStageParentMessage) => void,
): boolean {
  if (event.origin !== parentOrigin) return false;
  if (event.source !== expectedSource) return false;
  const parsed = parseParentMessage(event.data);
  if (!parsed) return false;
  onMessage(parsed);
  return true;
}

export function useEmbeddedStageBridge(
  config: EmbeddedStageConfig | null,
  state: EmbeddedStageBridgeState,
  handlers: EmbeddedStageBridgeHandlers,
): { postExternalUrl: (url: string) => boolean } {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const sentReadyOriginRef = useRef<string | null>(null);
  const parentOrigin = config?.parentOrigin ?? null;

  useEffect(() => {
    if (!parentOrigin || typeof window === "undefined") return;
    const listener = (event: MessageEvent) => {
      dispatchEmbeddedStageMessage(event, parentOrigin, window.parent, (message) => {
        const current = handlersRef.current;
        if (message.type === "pi-stage:select-session") {
          current.onSelectSession(message.workspaceId, message.sessionId, message.path);
        } else if (message.type === "pi-stage:new-session") {
          current.onNewSession(message.workspaceId);
        } else if (message.type === "pi-stage:set-theme") {
          current.onSetTheme(message.theme);
        } else if (message.type === "pi-stage:set-locale") {
          current.onSetLocale(message.locale);
        }
      });
    };
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
    };
  }, [parentOrigin]);

  useEffect(() => {
    if (!parentOrigin || !state.connected || typeof window === "undefined") return;
    if (sentReadyOriginRef.current !== parentOrigin) {
      const readyMessage: PiStageChildMessage = {
        type: "pi-stage:ready",
        protocolVersion: EMBEDDED_STAGE_PROTOCOL_VERSION,
        sessionId: state.sessionId,
        title: state.title,
        idle: state.idle,
      };
      window.parent.postMessage(readyMessage, parentOrigin);
      sentReadyOriginRef.current = parentOrigin;
    }
    const stateMessage: PiStageChildMessage = {
      type: "pi-stage:state",
      workspaceId: state.workspaceId,
      sessionId: state.sessionId,
      title: state.title,
      idle: state.idle,
      pendingApprovalCount: state.pendingApprovalCount,
    };
    window.parent.postMessage(stateMessage, parentOrigin);
  }, [
    parentOrigin,
    state.connected,
    state.workspaceId,
    state.sessionId,
    state.title,
    state.idle,
    state.pendingApprovalCount,
  ]);

  const postExternalUrl = useCallback((url: string): boolean => {
    if (!parentOrigin || typeof window === "undefined") return false;
    const message = parseChildMessage({ type: "pi-stage:open-external", url });
    if (!message) return false;
    window.parent.postMessage(message, parentOrigin);
    return true;
  }, [parentOrigin]);

  return { postExternalUrl };
}
