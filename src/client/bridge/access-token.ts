let cached: string | null | undefined;
let localGrant: string | null = null;
let listenerAttached = false;
const tokenKey = "pi-web-token";
const grantKey = "pi-web-local-files";

const LOCAL_GRANT_RE = /^([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/;
const TOKEN_ONLY_RE = /^[A-Za-z0-9_-]{32}$/;

export function parseTokenHash(rawHash: string): { token: string; grant: string | null } | null {
  const hash = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (!hash) return null;
  const local = LOCAL_GRANT_RE.exec(hash);
  if (local) return { token: local[1]!, grant: local[2]! };
  if (TOKEN_ONLY_RE.test(hash)) return { token: hash, grant: null };
  return null;
}

function persistToken(token: string, grant: string | null, storage?: Pick<Storage, "setItem" | "removeItem">): void {
  try {
    const store = storage ?? sessionStorage;
    store.setItem(tokenKey, token);
    if (grant) store.setItem(grantKey, grant);
    else store.removeItem(grantKey);
  } catch { /* Storage can be disabled in private browsing contexts. */ }
}

/**
 * Handles in-tab `#<token>` hash updates (e.g., pasting a restarted `/web` URL into an existing tab).
 * Ignores ordinary anchor hashes like `#section-1`; when a new valid access token arrives, persists it,
 * strips the fragment from the URL bar, and returns `true` so the caller reloads with the new session.
 */
export function applyTokenHashChange(
  rawHash: string,
  env?: {
    storage?: Pick<Storage, "setItem" | "removeItem">;
    stripHash?: () => void;
    reload?: () => void;
  },
): boolean {
  const parsed = parseTokenHash(rawHash);
  if (!parsed) return false;
  const changed = parsed.token !== cached || parsed.grant !== localGrant;
  cached = parsed.token;
  localGrant = parsed.grant;
  persistToken(parsed.token, parsed.grant, env?.storage);
  if (env?.stripHash) env.stripHash();
  else if (typeof history !== "undefined" && typeof location !== "undefined") {
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  }
  if (changed) {
    if (env?.reload) env.reload();
    else if (typeof location !== "undefined") location.reload();
  }
  return changed;
}

function ensureHashListener(): void {
  if (listenerAttached || typeof window === "undefined") return;
  listenerAttached = true;
  window.addEventListener("hashchange", () => {
    if (typeof location !== "undefined") applyTokenHashChange(location.hash);
  });
}

export function accessToken(): string | null {
  ensureHashListener();
  if (cached !== undefined) return cached;
  const hash = location.hash.slice(1);
  const local = LOCAL_GRANT_RE.exec(hash);
  const token = local?.[1] ?? hash;
  localGrant = local?.[2] ?? null;
  try {
    cached = token || sessionStorage.getItem(tokenKey);
    if (hash) {
      persistToken(token, localGrant);
    } else if (cached) {
      localGrant = sessionStorage.getItem(grantKey);
    }
  } catch {
    cached = token || null;
  }
  if (hash) history.replaceState(null, "", `${location.pathname}${location.search}`);
  return cached;
}

export function localFileGrant(): string | null {
  accessToken();
  return localGrant;
}

/** Test-only reset for isolated unit tests. */
export function resetAccessTokenCacheForTest(): void {
  cached = undefined;
  localGrant = null;
}
