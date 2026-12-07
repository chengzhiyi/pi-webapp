import { installBrowserTelemetry, reportError } from "#host-client/telemetry.ts";

installBrowserTelemetry();
void import("#host-client/app.tsx").catch((cause) => reportError(cause, { stage: "startup" }));
