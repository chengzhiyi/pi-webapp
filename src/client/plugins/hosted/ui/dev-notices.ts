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
}

export function isDevViewBarrier(source: Pick<DevSourceInfo, "state" | "code" | "message">): boolean {
  if (source.state !== "error") return false;
  if (source.code === "view_barrier") return true;
  return typeof source.message === "string" && source.message.includes("(view_barrier)");
}

export function classifyDevProblems(dev: HostedDevInfo | undefined): ClassifiedDevProblems {
  if (!dev) return { configProblems: [], buildErrors: [], viewBarriers: [] };
  const configProblems = dev.notices.filter(item => item.level !== "info");
  const viewBarriers: DevSourceInfo[] = [];
  const buildErrors: DevSourceInfo[] = [];
  for (const source of dev.sources) {
    if (source.state !== "error") continue;
    if (isDevViewBarrier(source)) viewBarriers.push(source);
    else buildErrors.push(source);
  }
  return { configProblems, buildErrors, viewBarriers };
}
