const ENV_PREFIX = "PI_WEBAPP_";

/** Documented user and developer environment variables eligible for typo suggestions. */
export const PUBLIC_PI_WEBAPP_ENV_VARS = Object.freeze([
  "PI_WEBAPP_AUTO_OPEN",
  "PI_WEBAPP_LISTEN_HOST",
  "PI_WEBAPP_LISTEN_PORT",
  "PI_WEBAPP_PLUGIN_DEV_ROOTS",
  "PI_WEBAPP_HOSTED_DEV_ROOTS",
  "PI_WEBAPP_HOSTED_DEV_ARCHIVES",
  "PI_WEBAPP_GITHUB_CLIENT_ID",
  "PI_WEBAPP_CATALOG_URL",
  "PI_WEBAPP_PLUGIN_REGISTRY",
  "PI_WEBAPP_TOOLCHAIN_REGISTRY",
  "PI_WEBAPP_TOOLCHAIN_TARBALLS",
  "PI_WEBAPP_BROWSER_DOWNLOAD_HOST",
  "PI_WEBAPP_STARTUP_TRACE",
  "PI_WEBAPP_PI_CLI",
]);

/** Internal launcher, desktop-shell, and retired compatibility environment variables. */
export const INTERNAL_PI_WEBAPP_ENV_VARS = Object.freeze([
  "PI_WEBAPP_RUNTIME",
  "PI_WEBAPP_FOREGROUND",
  "PI_WEBAPP_LAUNCHER_NONCE",
  "PI_WEBAPP_LAUNCHER_VERSION",
  "PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL",
  "PI_WEBAPP_RESTART_PORT",
  "PI_WEBAPP_RESTART_TOKEN",
  "PI_WEBAPP_DESKTOP_VERSION",
  "PI_WEBAPP_DESKTOP_BUILD",
  "PI_WEBAPP_DESKTOP_PACKAGE_UPDATES",
  "PI_WEBAPP_PAUSE_PACKAGE_UPDATES",
  "PI_WEBAPP_DESKTOP_RELEASE_CHANNELS",
  "PI_WEBAPP_DESKTOP_UPDATE_CHECK",
  "PI_WEBAPP_DESKTOP_UPDATE_PRIVATE_KEY",
  "PI_WEBAPP_DESKTOP_TEST_HOOKS",
  "PI_WEBAPP_HOSTED_EXCALIDRAW",
  "PI_WEBAPP_WATCHDOG_INTERVAL_MS",
  "PI_WEBAPP_WATCHDOG_THRESHOLD",
  "PI_WEBAPP_WATCHDOG_PROBE_TIMEOUT_MS",
  "PI_WEBAPP_WATCHDOG_RESTART_HISTORY",
  "PI_WEBAPP_DISABLE_AUTO_STAGE",
]);

export const KNOWN_PI_WEBAPP_ENV_VARS = new Set([
  ...PUBLIC_PI_WEBAPP_ENV_VARS,
  ...INTERNAL_PI_WEBAPP_ENV_VARS,
]);

const SUFFIX_ALIASES = new Map([
  ["PORT", "PI_WEBAPP_LISTEN_PORT"],
  ["WEB_PORT", "PI_WEBAPP_LISTEN_PORT"],
  ["HOST", "PI_WEBAPP_LISTEN_HOST"],
  ["LISTEN_ADDRESS", "PI_WEBAPP_LISTEN_HOST"],
  ["BIND_HOST", "PI_WEBAPP_LISTEN_HOST"],
  ["AUTOOPEN", "PI_WEBAPP_AUTO_OPEN"],
]);

function editDistance(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp = Array.from({ length: rows }, (_, i) => {
    const row = new Array(cols).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j < cols; j++) dp[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}

/** Suggest the closest documented `PI_WEBAPP_*` variable for a misspelled name, if any. */
export function suggestPiWebappEnvVar(name) {
  if (!name.startsWith(ENV_PREFIX) || KNOWN_PI_WEBAPP_ENV_VARS.has(name)) return null;
  const suffix = name.slice(ENV_PREFIX.length).toUpperCase();
  if (!suffix) return null;
  const aliased = SUFFIX_ALIASES.get(suffix);
  if (aliased) return aliased;

  /** @type {string | null} */
  let best = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of PUBLIC_PI_WEBAPP_ENV_VARS) {
    const candidateSuffix = candidate.slice(ENV_PREFIX.length);
    const maxDistance = Math.max(2, Math.floor(candidateSuffix.length / 3));
    const distance = editDistance(suffix, candidateSuffix);
    if (distance <= maxDistance && distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** Return sorted, non-empty environment variables starting with `PI_WEBAPP_` that are not recognized. */
export function findUnrecognizedPiWebappEnvVars(env = process.env) {
  /** @type {Array<{ name: string; suggestion: string | null }>} */
  const unknown = [];
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(ENV_PREFIX) || value === undefined || value === "" || KNOWN_PI_WEBAPP_ENV_VARS.has(key)) continue;
    unknown.push({ name: key, suggestion: suggestPiWebappEnvVar(key) });
  }
  unknown.sort((a, b) => a.name.localeCompare(b.name));
  return unknown;
}

/** Format a non-fatal warning message for unrecognized `PI_WEBAPP_*` environment variables. */
export function formatUnrecognizedPiWebappEnvWarning(entries) {
  if (!entries.length) return null;
  const parts = entries.map(entry => (entry.suggestion ? `${entry.name} (did you mean ${entry.suggestion}?)` : entry.name));
  const label = entries.length === 1 ? "unrecognized environment variable" : "unrecognized environment variables";
  return `pi-webapp: ${label}: ${parts.join(", ")}`;
}
