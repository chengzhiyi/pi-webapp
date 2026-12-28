import type { HostedDevInfo } from "#contracts/hosted-plugins.ts";

export type DevSourceInfo = HostedDevInfo["sources"][number];
export type DevNoticeInfo = HostedDevInfo["notices"][number];

export interface ClassifiedDevProblems {
  /** Configuration issues from hosted-dev.json or PI_WEBAPP_HOSTED_DEV_ROOTS / ARCHIVES. */
  configProblems: DevNoticeInfo[];
  /** Runtime build/package/load failures while syncing a configured dev directory. */
  buildErrors: DevSourceInfo[];
  /** Runtime switch blocks caused by unacknowledged or still-open plugin views. */
  viewBarriers: DevSourceInfo[];
  /** Host storage/ownership recovery blocks that cannot be fixed by rebuilding source code. */
  recoveryErrors: DevSourceInfo[];
}

const RECOVERY_ERROR_CODES = new Set(["gc_recovery_required", "runtime_owned", "invalid_storage"]);

export function isDevViewBarrier(source: Pick<DevSourceInfo, "state" | "code" | "message">): boolean {
  if (source.state !== "error") return false;
  if (source.code === "view_barrier") return true;
  return typeof source.message === "string" && source.message.includes("(view_barrier)");
}

export function isDevRecoveryError(source: Pick<DevSourceInfo, "state" | "code" | "message">): boolean {
  if (source.state !== "error") return false;
  if (source.code && RECOVERY_ERROR_CODES.has(source.code)) return true;
  return typeof source.message === "string" && /\((?:gc_recovery_required|runtime_owned|invalid_storage)\)/.test(source.message);
}

export function classifyDevProblems(dev: HostedDevInfo | undefined): ClassifiedDevProblems {
  if (!dev) return { configProblems: [], buildErrors: [], viewBarriers: [], recoveryErrors: [] };
  const configProblems = dev.notices.filter(item => item.level !== "info");
  const viewBarriers: DevSourceInfo[] = [];
  const recoveryErrors: DevSourceInfo[] = [];
  const buildErrors: DevSourceInfo[] = [];
  for (const source of dev.sources) {
    if (source.state !== "error") continue;
    if (isDevViewBarrier(source)) viewBarriers.push(source);
    else if (isDevRecoveryError(source)) recoveryErrors.push(source);
    else buildErrors.push(source);
  }
  return { configProblems, buildErrors, viewBarriers, recoveryErrors };
}
