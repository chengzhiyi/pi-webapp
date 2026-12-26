import type {
  HostedSessionActivityEvent,
  HostedSessionActivityKind,
  HostedSessionActivityQuery,
  HostedSessionActivityResult,
} from "#contracts/voice-companion.ts";

interface SessionTrack {
  nextSeq: number;
  state: HostedSessionActivityResult["currentState"];
  activeTools: number;
  events: HostedSessionActivityEvent[];
}

export interface SessionActivityRecordInput {
  type: HostedSessionActivityKind;
  toolName?: string;
  toolCallId?: string;
  textPreview?: string;
  errorCode?: string;
}

const MAX_EVENTS_PER_SESSION = 200;
const MAX_SESSIONS = 64;

function sanitizeShort(value: string | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

/**
 * Host-owned, read-only, sanitized session activity bus for hosted plugins declaring `session.events`.
 * Never stores credentials, prompts, or full tool arguments.
 */
export class SessionActivityBus {
  private readonly tracks = new Map<string, SessionTrack>();
  private readonly listeners = new Set<(event: HostedSessionActivityEvent) => void>();

  subscribe(listener: (event: HostedSessionActivityEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  record(sessionId: string, input: SessionActivityRecordInput): HostedSessionActivityEvent | null {
    const sid = sanitizeShort(sessionId, 200);
    if (!sid) return null;
    let track = this.tracks.get(sid);
    if (!track) {
      if (this.tracks.size >= MAX_SESSIONS) {
        const oldest = this.tracks.keys().next().value;
        if (oldest) this.tracks.delete(oldest);
      }
      track = { nextSeq: 1, state: "idle", activeTools: 0, events: [] };
      this.tracks.set(sid, track);
    }

    if (input.type === "thinking") track.state = "thinking";
    else if (input.type === "tool_start") { track.activeTools++; track.state = "working"; }
    else if (input.type === "tool_end") { track.activeTools = Math.max(0, track.activeTools - 1); track.state = track.activeTools > 0 ? "working" : "thinking"; }
    else if (input.type === "interaction_pending") track.state = "waiting_user";
    else if (input.type === "error") { track.activeTools = 0; track.state = "error"; }
    else if (input.type === "idle") { track.activeTools = 0; track.state = "idle"; }

    const toolName = sanitizeShort(input.toolName, 128);
    const toolCallId = sanitizeShort(input.toolCallId, 128);
    const textPreview = sanitizeShort(input.textPreview, 240);
    const errorCode = sanitizeShort(input.errorCode, 80);

    const event: HostedSessionActivityEvent = {
      seq: track.nextSeq++,
      ts: Date.now(),
      sessionId: sid,
      type: input.type,
      ...(toolName ? { toolName } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      ...(textPreview ? { textPreview } : {}),
      ...(errorCode ? { errorCode } : {}),
    };
    track.events.push(event);
    if (track.events.length > MAX_EVENTS_PER_SESSION) {
      track.events.splice(0, track.events.length - MAX_EVENTS_PER_SESSION);
    }

    for (const listener of this.listeners) {
      try { listener(event); } catch { /* Subscriber failure never disrupts the host session. */ }
    }
    return event;
  }

  query(sessionId: string, query?: HostedSessionActivityQuery): HostedSessionActivityResult {
    const track = this.tracks.get(sessionId);
    if (!track) return { events: [], next: 0, currentState: "idle" };
    const after = typeof query?.after === "number" && Number.isSafeInteger(query.after) && query.after >= 0 ? query.after : 0;
    const limit = typeof query?.limit === "number" && Number.isSafeInteger(query.limit) && query.limit > 0 ? Math.min(query.limit, 100) : 50;
    const filtered = track.events.filter(event => event.seq > after).slice(0, limit);
    const next = filtered.length ? filtered[filtered.length - 1]!.seq : Math.max(after, track.nextSeq - 1);
    return { events: filtered, next, currentState: track.state };
  }

  forget(sessionId: string): void {
    this.tracks.delete(sessionId);
  }
}
