export const TASTE_LIMITS = {
  maxRuleLength: 240,
  maxTriggerLength: 120,
  maxSummaryLength: 160,
  maxEvidencePerTaste: 6,
  maxTastesPerScope: 60,
  maxVersionsPerScope: 30,
  maxInjectedTastes: 8,
  activationConfidence: 0.6,
  autoSkillMinActive: 2,
  autoSkillHighConfidence: 0.8,
  overrideWindowMs: 10 * 60_000,
} as const;

export const TASTE_SKILL_NAMES = {
  workspace: "colayer-workspace-taste",
  global: "colayer-global-taste",
} as const;

export const TASTE_MANAGED_MARKER = "<!-- managed-by: colayer-taste -->" as const;

export type TasteScope = "workspace" | "global";
export type TasteStatus = "candidate" | "active" | "promoted" | "dismissed";
export type TasteSignalKind = "revert" | "human_override" | "manual" | "agent";
export type TasteVersionActor = "auto" | "human" | "agent" | "revert";

export interface TasteEvidence {
  kind: TasteSignalKind;
  at: number;
  entityId?: string;
  revId?: string;
  summary: string;
}

export interface TasteRecord {
  id: string;
  scope: TasteScope;
  plugin: string;
  trigger: string;
  rule: string;
  confidence: number;
  occurrences: number;
  status: TasteStatus;
  evidence: TasteEvidence[];
  promotedSkillPath?: string;
  createdAt: number;
  updatedAt: number;
}

export interface TasteVersionEntry {
  seq: number;
  actor: TasteVersionActor;
  summary: string;
  createdAt: number;
  tasteCount: number;
  activeCount: number;
  skillPath?: string;
  skillSynced: boolean;
}

export interface TastePromptItem {
  id: string;
  scope: TasteScope;
  plugin: string;
  trigger: string;
  rule: string;
  confidence: number;
}

export interface TasteListResponse {
  cwd: string;
  workspaceHash: string;
  workspaceSkillPath: string;
  globalSkillPath: string;
  tastes: TasteRecord[];
  workspaceVersionSeq: number;
  globalVersionSeq: number;
}

export interface TasteContextResponse {
  cwd: string;
  plugin: string;
  items: TastePromptItem[];
  promptBlock: string;
}

export type HostedTasteOperation = "upsert" | "dismiss" | "promote" | "sync-skill" | "undo" | "restore";

export function isTasteScope(value: unknown): value is TasteScope {
  return value === "workspace" || value === "global";
}
