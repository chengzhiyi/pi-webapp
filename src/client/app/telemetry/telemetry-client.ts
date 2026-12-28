import {
  ErrorReporter,
  type DiagnosticEventPayload,
  type TelemetryConfig,
} from "../../../contracts/telemetry.ts";

/** Lightweight zero-dependency browser reporter forwarding scrubbed events to loopback /api/telemetry/report. */
export function createBrowserReporter(config: TelemetryConfig, token: string): ErrorReporter {
  return new ErrorReporter("browser", config.release, config.buildId, (event: DiagnosticEventPayload) => {
    void fetch("/api/telemetry/report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(event),
      keepalive: true,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(3000),
    }).then(response => {
      void response.body?.cancel().catch(() => {});
    }).catch(() => {
      /* Lossy by design: diagnostics never interrupt the workbench UI. */
    });
  });
}
