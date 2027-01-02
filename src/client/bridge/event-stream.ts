import type { BridgeEvent } from "../../contracts/bridge-contract.ts";
import { parseBridgeEvent, UnsupportedStreamEventError } from "../../contracts/bridge-events.ts";
import type { DiagnosticFields, ErrorCorrelation } from "../../contracts/telemetry.ts";
import { isBridgeTransportFailure, type CorrelatedResponse } from "../app/telemetry/telemetry-fetch.ts";

export interface PageLifecycleEvent {
  persisted?: boolean;
}

export interface PageLifecycleTarget {
  addEventListener(type: "pagehide" | "pageshow", listener: (event: PageLifecycleEvent) => void): void;
  removeEventListener(type: "pagehide" | "pageshow", listener: (event: PageLifecycleEvent) => void): void;
}

export interface BridgeEventStreamOptions {
  connect(signal: AbortSignal): Promise<CorrelatedResponse>;
  readErrorResponse(result: CorrelatedResponse): Promise<unknown>;
  onConnected(signal: AbortSignal, acceptsWorkspaceBootstrap: () => boolean): void;
  onEvent(event: BridgeEvent): void;
  onConnectionChange(state: "connecting" | "connected" | "disconnected"): void;
  onTelemetryState(state: DiagnosticFields): void;
  onBreadcrumb(category: string, data?: DiagnosticFields): void;
  onReportError(cause: unknown, context: DiagnosticFields): void;
  onError(message: string): void;
  onDisconnected(): void;
  onReload(): void;
  messages: {
    invalidToken: () => string;
    connectFailed: () => string;
    serviceStopped: () => string;
    connectionClosed: () => string;
  };
  lifecycleTarget?: PageLifecycleTarget | null;
  reconnectDelayMs?: number;
  plannedRestartGraceMs?: number;
}

interface StreamRun {
  alive: boolean;
  controller: AbortController;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Maintain the long-lived `/api/events` NDJSON stream with automatic reconnect
 * and clean teardown on unmount, `plugins_changed` reloads, and `pagehide`.
 */
export function startBridgeEventStream(options: BridgeEventStreamOptions): () => void {
  const lifecycleTarget =
    options.lifecycleTarget === undefined
      ? typeof window !== "undefined"
        ? window
        : null
      : options.lifecycleTarget;
  const reconnectDelayMs = options.reconnectDelayMs ?? 1500;
  const plannedRestartGraceMs = options.plannedRestartGraceMs ?? 60_000;
  let mounted = true;
  let pausedByPageHide = false;
  let current: StreamRun | null = null;

  const stopRun = (run: StreamRun | null) => {
    if (!run) return;
    run.alive = false;
    run.controller.abort();
    const reader = run.reader;
    run.reader = undefined;
    if (reader) void reader.cancel().catch(() => {});
    if (run.timer !== undefined) {
      clearTimeout(run.timer);
      run.timer = undefined;
    }
    if (current === run) current = null;
  };

  const follow = async (run: StreamRun) => {
    let plannedRestartUntil: number | null = null;
    while (run.alive) {
      // Bootstrap belongs to this stream attempt, not the rendered connection state.
      // Once the stream supplies a list, it is authoritative for this attempt.
      let acceptsWorkspaceBootstrap = true;
      let correlation: ErrorCorrelation | undefined;
      let stage = "stream_connect";
      try {
        options.onConnectionChange("connecting");
        const followed = await options.connect(run.controller.signal);
        if (!run.alive) return;
        const { response } = followed;
        correlation = followed.correlation;
        if (!response.ok) await options.readErrorResponse(followed);
        if (!response.body) {
          throw new Error(response.status === 401 ? options.messages.invalidToken() : options.messages.connectFailed());
        }
        plannedRestartUntil = null;
        options.onConnectionChange("connected");
        options.onTelemetryState({ connection: "connected" });
        options.onBreadcrumb("stream_connected", { ...correlation });
        options.onError("");
        const reader = response.body.getReader();
        run.reader = reader;
        options.onConnected(run.controller.signal, () => run.alive && acceptsWorkspaceBootstrap);
        const decoder = new TextDecoder();
        let pending = "";
        let plannedRestart = false;
        let notedIgnoredEvent = false;
        while (run.alive && !plannedRestart) {
          stage = "stream_read";
          const { done, value } = await reader.read();
          if (!run.alive) return;
          if (done) break;
          stage = "stream_event";
          pending += decoder.decode(value, { stream: true });
          let end = pending.indexOf("\n");
          while (end !== -1) {
            const line = pending.slice(0, end);
            pending = pending.slice(end + 1);
            if (line) {
              let event: BridgeEvent;
              try {
                event = parseBridgeEvent(JSON.parse(line));
              } catch (cause) {
                if (cause instanceof UnsupportedStreamEventError) {
                  // Forward-compatibility: ignore unknown additive event types from a newer backend
                  // instead of disconnecting the live stream or reporting an ndjson_parse failure.
                  if (!notedIgnoredEvent) {
                    notedIgnoredEvent = true;
                    options.onBreadcrumb("stream_event_ignored", { ...correlation });
                  }
                  end = pending.indexOf("\n");
                  continue;
                }
                // JSON SyntaxError messages may contain conversation or credential fragments.
                const diagnostic = cause instanceof SyntaxError ? new Error("Invalid event JSON") : cause;
                options.onReportError(diagnostic, { ...correlation, stage: "ndjson_parse" });
                throw diagnostic;
              }
              if (event.type === "shutdown") {
                run.reader = undefined;
                void reader.cancel().catch(() => {});
                if (event.reconnect === true) {
                  plannedRestart = true;
                  plannedRestartUntil = Date.now() + plannedRestartGraceMs;
                  options.onTelemetryState({ connection: "disconnected" });
                  options.onBreadcrumb("bridge_restarting", { ...correlation, route: "/api/events" });
                  options.onConnectionChange("disconnected");
                  options.onDisconnected();
                  break;
                }
                stopRun(run);
                options.onConnectionChange("disconnected");
                options.onTelemetryState({ connection: "disconnected" });
                options.onBreadcrumb("bridge_shutdown");
                options.onError(options.messages.serviceStopped());
                return;
              }
              if (event.type === "plugins_changed") {
                // Legacy v1 resource changes reload the page; tear down the stream first so
                // navigation does not abort reader.read() as an unexpected network error.
                stopRun(run);
                options.onReload();
                return;
              }
              if (event.type === "workspaces") acceptsWorkspaceBootstrap = false;
              options.onEvent(event);
            }
            end = pending.indexOf("\n");
          }
        }
        if (!plannedRestart) {
          stage = "stream_end";
          throw new Error(options.messages.connectionClosed());
        }
      } catch (cause) {
        const reader = run.reader;
        run.reader = undefined;
        if (reader) void reader.cancel().catch(() => {});
        if (!run.alive) return;
        const inPlannedRestartGrace = plannedRestartUntil !== null && Date.now() < plannedRestartUntil;
        if (plannedRestartUntil !== null && !inPlannedRestartGrace) plannedRestartUntil = null;
        options.onTelemetryState({ connection: "disconnected" });
        const context = { ...correlation, route: "/api/events", stage, connection: "disconnected" };
        if (!inPlannedRestartGrace) options.onReportError(cause, context);
        options.onBreadcrumb(inPlannedRestartGrace ? "bridge_restarting" : "stream_disconnected", context);
        options.onConnectionChange("disconnected");
        options.onDisconnected();
        if (!inPlannedRestartGrace) {
          options.onError(stage === "stream_read" || stage === "stream_end"
            ? options.messages.connectionClosed()
            : isBridgeTransportFailure(cause) || !(cause instanceof Error) ? options.messages.connectFailed() : cause.message);
        }
      } finally {
        acceptsWorkspaceBootstrap = false;
      }
      if (!run.alive) return;
      await new Promise<void>((resolve) => {
        run.timer = setTimeout(() => {
          run.timer = undefined;
          resolve();
        }, reconnectDelayMs);
      });
    }
  };

  const start = () => {
    if (!mounted || current) return;
    const run: StreamRun = { alive: true, controller: new AbortController() };
    current = run;
    void follow(run);
  };

  const onPageHide = () => {
    if (!current) return;
    pausedByPageHide = true;
    stopRun(current);
  };

  const onPageShow = (event: PageLifecycleEvent) => {
    if (!event.persisted || !mounted || !pausedByPageHide) return;
    pausedByPageHide = false;
    start();
  };

  lifecycleTarget?.addEventListener("pagehide", onPageHide);
  lifecycleTarget?.addEventListener("pageshow", onPageShow);
  start();

  return () => {
    mounted = false;
    pausedByPageHide = false;
    lifecycleTarget?.removeEventListener("pagehide", onPageHide);
    lifecycleTarget?.removeEventListener("pageshow", onPageShow);
    stopRun(current);
  };
}
