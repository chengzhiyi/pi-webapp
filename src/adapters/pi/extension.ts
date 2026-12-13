/** Pi loads this adapter; application startup and session ownership live in the host. */
export { default } from "../../server/bootstrap/pi-host.ts";
export { verifySentryNodeRelease, verifySentryDisabledRelease } from "../../platform/telemetry/sentry-verification.ts";
