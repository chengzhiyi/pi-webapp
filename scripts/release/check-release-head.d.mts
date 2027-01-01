export interface ReleaseHeadCheckResult {
  decision: "publish" | "skip-superseded";
  head: string;
  sourceCommit: string;
  codeFiles: string[];
}

export function isDocsOnlyPath(filename: string): boolean;
export function parseLsRemoteHead(stdout: string, expectedRef?: string): string;
export function resolveRemoteHead(
  ref: string,
  options?: { run?: (file: string, args: string[], opts: Record<string, unknown>) => string },
): string;
export function checkReleaseHead(options?: {
  ref?: string;
  sourceCommit?: string;
  repository?: string;
  token?: string;
  resolveHead?: (ref: string) => string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
}): Promise<ReleaseHeadCheckResult>;
