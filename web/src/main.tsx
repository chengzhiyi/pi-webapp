import { installBrowserTelemetry, reportError } from "#client/app/telemetry/telemetry.ts";

installBrowserTelemetry();
void import("#client/app/bootstrap.tsx").catch((cause) => reportError(cause, { stage: "startup" }));
