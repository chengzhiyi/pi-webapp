export interface ActiveDocMeta {
  path: string;
  id: string;
  title: string;
  layer: "design" | "architecture" | "domain" | "runbook" | "guide";
  triggers: string[];
  updated: string;
  status: "active" | "draft" | "archived";
}

export interface KnowledgeGuardResult {
  ok: boolean;
  l0Lines: number;
  maxL0Lines: number;
  docCount: number;
  indexInSync: boolean;
  errors: string[];
}

export function parseFrontmatter(markdown: string):
  | { ok: true; data: Omit<ActiveDocMeta, "path"> }
  | { ok: false; error: string };

export function collectActiveDocs(rootDir: string): {
  docs: ActiveDocMeta[];
  errors: string[];
};

export function renderIndexMarkdown(docs: ActiveDocMeta[]): string;

export function checkL0LineBudget(
  rootDir: string,
  maxLines?: number,
): { ok: boolean; lines: number; maxLines: number; error?: string };

export function checkBrokenLinks(rootDir: string): string[];

export function checkPublicLeaks(rootDir: string): string[];

export function runKnowledgeGuard(
  rootDir: string,
  options?: { write?: boolean; maxL0Lines?: number },
): KnowledgeGuardResult;
