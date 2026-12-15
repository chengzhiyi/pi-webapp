export interface RetryResult<T> {
  ok: boolean;
  attempts: number;
  value: T | null;
  attemptErrors: string[];
}

export interface ColdInstallHttpChecks {
  indexHtml: { status: number; bytes: number };
  appJs: { status: number; bytes: number };
  styleCss: { path: string; status: number; bytes: number };
  unauthenticatedAuthGate: { status: number };
  healthVersion: { status: number; current: string | null };
  sessionApi: { status: number };
  workspacesApi: { status: number; workspaceCount: number };
}

export interface ColdInstallReport {
  probe: "cold-install";
  spec: string;
  ok: boolean;
  attempts: number;
  maxAttempts: number;
  version: string | null;
  origin: string | null;
  durationMs: number;
  checks: (ColdInstallHttpChecks & { cliVersion: string; launcherStatus: string; postStopStatus: string }) | null;
  errors: string[];
}

export function sanitizeDiagnostics(text: string, secrets?: string[]): string;
export function runWithRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options?: { retries?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<RetryResult<T>>;
export function discoverPrimaryCssAsset(webDistDir: string): Promise<string>;
export function verifyColdInstallHttp(options: {
  origin: string;
  token: string;
  expectedVersion?: string;
  cssPath?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ColdInstallHttpChecks>;
export function runColdInstallSmoke(options?: {
  spec?: string;
  retries?: number;
  delayMs?: number;
  baseTempDir?: string;
  reportPath?: string | null;
}): Promise<ColdInstallReport>;
