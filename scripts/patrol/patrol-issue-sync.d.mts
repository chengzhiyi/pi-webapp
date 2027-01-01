export const PATROL_ISSUE_TITLE: string;
export const PATROL_ISSUE_LABEL: string;
export const PATROL_ISSUE_MARKER: string;
export const PATROL_FAILURE_MARKER: string;
export const PATROL_RECOVERY_MARKER: string;

export interface PlaywrightSummary {
  ok: boolean;
  total: number;
  passed: number;
  flaky: number;
  failed: number;
  skipped: number;
  globalErrors: number;
  failedTitles: string[];
}

export interface PatrolProbeEvaluation {
  id: string;
  name: string;
  ok: boolean;
  summary: string;
  errors: string[];
}

export interface PatrolEvaluation {
  overallOk: boolean;
  simulatedFailure: boolean;
  latestVersion: string | null;
  probes: PatrolProbeEvaluation[];
}

export interface PatrolMetadata {
  runUrl: string;
  eventName: string;
  timestamp: string;
  targetRef: string;
  targetSha: string;
}

export type PatrolActionKind =
  | "create_issue"
  | "comment_failure"
  | "comment_recovery"
  | "noop_already_recovered"
  | "noop_healthy";

export interface PatrolActionDecision {
  action: PatrolActionKind;
  issueNumber: number | null;
}

export interface PatrolSyncResult extends PatrolActionDecision {
  dryRun: boolean;
  executed: boolean;
  issueUrl: string | null;
  bodyPreview: string | null;
}

export function parseBoolEnv(value: unknown): boolean;
export function summarizePlaywrightReport(report: unknown): PlaywrightSummary;
export function evaluatePatrolRun(input: {
  simulateFailure?: boolean;
  probeAOutcome?: string;
  probeAReport?: { ok?: boolean; attempts?: number; version?: string | null; errors?: string[] } | null;
  mainDepsOutcome?: string;
  mainBrowserOutcome?: string;
  mainBuildOutcome?: string;
  probeBCoreOutcome?: string;
  probeBCoreReport?: unknown;
  probeBHostedOutcome?: string;
  probeBHostedReport?: unknown;
}): PatrolEvaluation;
export function findOpenPatrolIssue(issues: unknown): { number: number; state: string; title: string; body?: string; html_url?: string } | null;
export function latestPatrolCommentKind(comments: unknown): "recovery" | "failure" | null;
export function decidePatrolAction(input: {
  overallOk: boolean;
  openIssue: { number: number } | null;
  latestCommentKind?: "recovery" | "failure" | null;
}): PatrolActionDecision;
export function renderIssueBody(evaluation: PatrolEvaluation, metadata: PatrolMetadata): string;
export function renderFailureComment(evaluation: PatrolEvaluation, metadata: PatrolMetadata): string;
export function renderRecoveryComment(evaluation: PatrolEvaluation, metadata: PatrolMetadata): string;
export function renderStepSummary(evaluation: PatrolEvaluation, metadata: PatrolMetadata, result: PatrolSyncResult): string;
export function syncPatrolIssue(input: {
  apiBase?: string;
  repo: string;
  token: string;
  dryRun?: boolean;
  evaluation: PatrolEvaluation;
  metadata: PatrolMetadata;
  fetchImpl?: typeof fetch;
}): Promise<PatrolSyncResult>;
