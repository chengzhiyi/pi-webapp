import { createHash } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { createEnvironmentWebSocket } from "#shared/network/http-transport.mjs";

export interface VoiceRelayTarget {
  upstreamUrl: string;
  headers?: Record<string, string>;
}

export interface VoiceWsRelayOptions {
  /** Expected browser Origin (e.g. `http://127.0.0.1:4567`). Cross-origin upgrades are rejected with 403. */
  getExpectedOrigin(): string;
  /** Single-use cryptographic ticket consumer; returns upstream WS target or null if invalid/expired. */
  consumeTicket(ticket: string): VoiceRelayTarget | null;
  /** Optional factory for tests (defaults to Node built-in global WebSocket). */
  createUpstreamWs?(url: string): WebSocket;
  /** Periodic RFC 6455 Ping interval (ms) to detect dead/half-open loopback clients; 0 disables. Defaults to 25s. */
  keepaliveIntervalMs?: number;
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;
export const VOICE_REALTIME_WS_PATH = "/api/hosted-voice/realtime";

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* ignore */ }
  socket.destroy();
}

/**
 * Zero-dependency RFC 6455 loopback WebSocket relay for hosted realtime voice sessions.
 * Keeps upstream provider API keys strictly inside the local Node host while giving
 * browser/Electron frames sub-millisecond loopback audio streaming on `'self'`.
 */
export function installVoiceWsRelay(server: Server, options: VoiceWsRelayOptions): () => void {
  const activeSockets = new Set<Duplex>();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? "";
    let parsed: URL;
    try { parsed = new URL(rawUrl, "http://127.0.0.1"); } catch { rejectUpgrade(socket, 400, "Bad Request"); return; }
    if (parsed.pathname !== VOICE_REALTIME_WS_PATH) return;

    const expectedOrigin = options.getExpectedOrigin();
    const reqOrigin = req.headers.origin;
    if (expectedOrigin && reqOrigin && reqOrigin !== expectedOrigin) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    const ticket = parsed.searchParams.get("ticket") ?? "";
    const wsKey = req.headers["sec-websocket-key"];
    if (!ticket || typeof wsKey !== "string" || !wsKey) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    const target = options.consumeTicket(ticket);
    if (!target) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    const accept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
    if ("setNoDelay" in socket && typeof (socket as { setNoDelay?: (v: boolean) => void }).setNoDelay === "function") {
      (socket as { setNoDelay: (v: boolean) => void }).setNoDelay(true);
    }
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    activeSockets.add(socket);

    const upstream = options.createUpstreamWs
      ? options.createUpstreamWs(target.upstreamUrl)
      : createEnvironmentWebSocket(target.upstreamUrl);

    const pendingToUpstream: Array<string | ArrayBuffer> = [];
    const keepaliveMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
    let missedPongs = 0;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    const teardown = (code?: number, reason?: string) => {
      if (closed) return;
      closed = true;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      activeSockets.delete(socket);
      try {
        if (!socket.destroyed && code !== undefined) {
          const reasonBuf = Buffer.from((reason ?? "").slice(0, 120), "utf8");
          const closePayload = Buffer.alloc(2 + reasonBuf.length);
          closePayload.writeUInt16BE(code, 0);
          reasonBuf.copy(closePayload, 2);
          socket.write(encodeWsFrame(0x8, closePayload));
        }
      } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      try { if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close(); } catch { /* ignore */ }
    };

    if (keepaliveMs > 0) {
      keepaliveTimer = setInterval(() => {
        if (closed || socket.destroyed) { teardown(); return; }
        if (missedPongs >= 2) {
          teardown(1001, "Client keepalive timeout");
          return;
        }
        missedPongs++;
        try {
          socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
        } catch {
          teardown(1011, "Keepalive ping error");
        }
      }, keepaliveMs);
      keepaliveTimer.unref?.();
    }

    upstream.addEventListener("open", () => {
      while (pendingToUpstream.length && !closed) {
        const msg = pendingToUpstream.shift()!;
        try { upstream.send(msg); } catch { teardown(1011, "Upstream send error"); return; }
      }
    });

    upstream.addEventListener("message", async (ev: MessageEvent) => {
      if (closed || socket.destroyed) return;
      try {
        if (typeof ev.data === "string") {
          socket.write(encodeWsFrame(0x1, Buffer.from(ev.data, "utf8")));
        } else if (ev.data instanceof ArrayBuffer) {
          socket.write(encodeWsFrame(0x2, Buffer.from(ev.data)));
        } else if (ev.data && typeof (ev.data as Blob).arrayBuffer === "function") {
          const buf = Buffer.from(await (ev.data as Blob).arrayBuffer());
          socket.write(encodeWsFrame(0x1, buf));
        }
      } catch { teardown(1011, "Downstream write error"); }
    });

    upstream.addEventListener("close", (ev: CloseEvent) => {
      teardown(ev.code || 1000, ev.reason || "");
    });
    upstream.addEventListener("error", () => {
      teardown(1011, "Upstream connection error");
    });

    let rxBuf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
    const pumpClientFrames = () => {
      while (!closed && rxBuf.length >= 2) {
        const b0 = rxBuf[0]!;
        const b1 = rxBuf[1]!;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          const bigLen = rxBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_FRAME_BYTES)) { teardown(1009, "Message too big"); return; }
          payloadLen = Number(bigLen);
          offset = 10;
        }
        if (payloadLen > MAX_FRAME_BYTES) { teardown(1009, "Message too big"); return; }
        const maskLen = masked ? 4 : 0;
        if (rxBuf.length < offset + maskLen + payloadLen) return;

        let payload = rxBuf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const mask = rxBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i]! ^ mask[i & 3]!;
          payload = unmasked;
        }
        rxBuf = rxBuf.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x8) { teardown(1000, "Client closed"); return; }
        if (opcode === 0x9) { socket.write(encodeWsFrame(0xa, payload)); continue; } // Ping -> Pong
        if (opcode === 0xa) continue; // Pong
        if (opcode === 0x1 || opcode === 0x2) {
          const out: string | ArrayBuffer = opcode === 0x1
            ? payload.toString("utf8")
            : Uint8Array.from(payload).buffer;
          if (upstream.readyState === WebSocket.OPEN) {
            try { upstream.send(out); } catch { teardown(1011, "Upstream send error"); return; }
          } else if (upstream.readyState === WebSocket.CONNECTING) {
            pendingToUpstream.push(out);
          }
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      missedPongs = 0;
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
      pumpClientFrames();
    });
    socket.on("close", () => teardown());
    socket.on("error", () => teardown());
    if (rxBuf.length) pumpClientFrames();
  };

  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    for (const sock of activeSockets) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    activeSockets.clear();
  };
}
