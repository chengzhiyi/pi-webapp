// Tests that exercise reporting supply their own config and mock transport.
// General bridge/extension fixtures must never send to the production default.
process.env.PI_WEB_TELEMETRY_ENABLED = "false";
process.env.PI_WEB_SENTRY_ENABLED = "false";

// Strip live host launcher variables when tests run inside an active pi-webapp session
// so unit tests never inherit the parent instance's port, token, or desktop runtime flags.
for (const key of [
  "PI_WEBAPP_LISTEN_HOST",
  "PI_WEBAPP_LISTEN_PORT",
  "PI_WEBAPP_PI_CLI",
  "PI_WEBAPP_AUTO_OPEN",
  "PI_WEBAPP_RESTART_PORT",
  "PI_WEBAPP_RESTART_TOKEN",
  "PI_WEBAPP_FOREGROUND",
  "PI_WEBAPP_RUNTIME",
  "PI_WEBAPP_LAUNCHER_NONCE",
  "PI_WEBAPP_LAUNCHER_VERSION",
  "PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL",
  "PI_WEBAPP_DESKTOP_VERSION",
  "PI_WEBAPP_DESKTOP_BUILD",
  "PI_WEBAPP_DESKTOP_PACKAGE_UPDATES",
  "PI_WEBAPP_DESKTOP_RELEASE_CHANNELS",
]) {
  delete process.env[key];
}
