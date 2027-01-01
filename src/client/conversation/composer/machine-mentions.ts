import type { FleetSnapshotView, PeerFleetMachineView } from "#contracts/fleet.ts";

export interface MachineMentionMatch {
  start: number;
  query: string;
}

const TRAILING_MENTION_PATTERN = /(^|\s)@([^\s@]*)$/;

export function detectMachineMention(draft: string): MachineMentionMatch | null {
  const match = TRAILING_MENTION_PATTERN.exec(draft);
  if (!match) return null;
  const prefix = match[1] ?? "";
  return {
    start: match.index + prefix.length,
    query: match[2] ?? "",
  };
}

export function filterMentionableMachines(
  fleet: FleetSnapshotView | undefined,
  query: string,
): PeerFleetMachineView[] {
  if (!fleet?.configured) return [];
  const needle = query.trim().toLowerCase();
  return fleet.machines
    .filter((machine) => {
      if (!machine.online) return false;
      if (!needle) return true;
      if (machine.name.toLowerCase().includes(needle)) return true;
      if (machine.tags.some((tag) => tag.toLowerCase().includes(needle))) return true;
      return Boolean(machine.os?.toLowerCase().includes(needle));
    })
    .sort((a, b) => {
      const rttA = typeof a.rttMs === "number" && Number.isFinite(a.rttMs) ? a.rttMs : Number.POSITIVE_INFINITY;
      const rttB = typeof b.rttMs === "number" && Number.isFinite(b.rttMs) ? b.rttMs : Number.POSITIVE_INFINITY;
      if (rttA !== rttB) return rttA - rttB;
      return a.name.localeCompare(b.name);
    });
}

export function applyMachineMention(
  draft: string,
  mentionStart: number,
  machine: PeerFleetMachineView,
): string {
  const start = Math.max(0, Math.min(mentionStart, draft.length));
  const before = draft.slice(0, start);
  const after = draft.slice(start).replace(/^@[^\s@]*/, "");
  const spacer = after.startsWith(" ") ? "" : " ";
  return `${before}@${machine.name}${spacer}${after}`;
}
