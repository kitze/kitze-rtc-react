import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_ICE_SERVERS,
  createHttpRtcSignalingAdapter,
  extractDtlsFingerprint,
  extractIceUfrags,
  hasDifferentDtlsFingerprint,
  isOfferer,
  isPolitePeer,
  normalizeIceServersResponse,
  toIceCandidateInit,
  toSdpInit,
  type RtcSignal,
} from "./core";

class MockEventSource {
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: EventListener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  close() {
    this.closed = true;
  }

  emit(type: string, data?: unknown) {
    const evt =
      data !== undefined
        ? new MessageEvent(type, { data: JSON.stringify(data) })
        : new Event(type);
    for (const listener of this.listeners.get(type) ?? []) {
      listener(evt);
    }
  }
}

describe("@kitze/rtc-react/core", () => {
  it("computes deterministic offerer and polite-peer roles", () => {
    expect(isOfferer("alice", "bob")).toBe(true);
    expect(isOfferer("bob", "alice")).toBe(false);
    expect(isPolitePeer("alice", "bob")).toBe(false);
    expect(isPolitePeer("bob", "alice")).toBe(true);
  });

  it("normalizes ICE server responses and detects TURN availability", () => {
    const fallback = normalizeIceServersResponse({});
    expect(fallback.iceServers).toEqual(DEFAULT_ICE_SERVERS);
    expect(fallback.hasTurn).toBe(false);

    const turn = normalizeIceServersResponse({
      source: "cloudflare",
      ttlSeconds: 3600,
      iceServers: [
        {
          urls: ["stun:stun.cloudflare.com:3478", "turn:turn.cloudflare.com:3478"],
          username: "u",
          credential: "c",
        },
      ],
    });
    expect(turn.hasTurn).toBe(true);
    expect(turn.iceServers[0]?.username).toBe("u");
  });

  it("validates SDP, ICE candidate, and DTLS fingerprint changes", () => {
    expect(toSdpInit({ type: "offer", sdp: "v=0" })).toEqual({
      type: "offer",
      sdp: "v=0",
    });
    expect(toSdpInit({ type: "bad" })).toBeNull();

    expect(
      toIceCandidateInit({ candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 }),
    ).toEqual({
      candidate: "candidate:1",
      sdpMid: "0",
      sdpMLineIndex: 0,
    });
    expect(toIceCandidateInit({})).toBeNull();

    const sdpA = "v=0\na=fingerprint:sha-256 AA:BB\n";
    const sdpB = "v=0\na=fingerprint:sha-256 CC:DD\n";
    expect(extractDtlsFingerprint(sdpA)).toBe("sha-256 AA:BB");
    expect(hasDifferentDtlsFingerprint(sdpA, sdpB)).toBe(true);
    expect(hasDifferentDtlsFingerprint(sdpA, sdpA)).toBe(false);
  });

  it("pairs with laravel-go-rtc HTTP and SSE endpoints in createHttpRtcSignalingAdapter", async () => {
    vi.useFakeTimers();
    const sources: MockEventSource[] = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith("/ice-servers")) {
        return new Response(
          JSON.stringify({
            source: "cloudflare",
            ttlSeconds: 3600,
            iceServers: [
              { urls: ["turn:turn.cloudflare.com:3478"], username: "u", credential: "p" },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const adapter = createHttpRtcSignalingAdapter("/api/rtc", {
      userId: "alice",
      fetchFn: fetchMock,
      streamRetryMs: 500,
      eventSourceFactory: (url) => {
        const src = new MockEventSource(url);
        sources.push(src);
        return src as unknown as EventSource;
      },
    });

    const ice = await adapter.getIceServers?.();
    expect(ice?.hasTurn).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/rtc/ice-servers",
      expect.objectContaining({ method: "GET" }),
    );

    await adapter.sendSignal("room-1", {
      toId: "bob",
      kind: "offer",
      payload: { type: "offer", sdp: "v=0" },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/rtc/rooms/room-1/signals",
      expect.objectContaining({ method: "POST" }),
    );

    const received: RtcSignal[] = [];
    const unsubscribe = adapter.subscribe?.("room-1", (sig) => received.push(sig), {
      userId: "alice",
    });

    expect(sources[0]?.url).toBe("/api/rtc/rooms/room-1/stream?userId=alice");

    sources[0]?.emit("signal", {
      seq: 7,
      id: "sig-7",
      roomId: "room-1",
      fromId: "bob",
      toId: "alice",
      kind: "answer",
      payload: { type: "answer", sdp: "v=0" },
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.seq).toBe(7);

    // Reconnect should resume with afterSeq=7.
    sources[0]?.emit("error");
    vi.advanceTimersByTime(500);
    expect(sources).toHaveLength(2);
    expect(sources[1]?.url).toBe("/api/rtc/rooms/room-1/stream?userId=alice&afterSeq=7");

    unsubscribe?.();
    expect(sources[1]?.closed).toBe(true);

    await adapter.heartbeat?.("room-1", { audioEnabled: true });
    await adapter.leave?.("room-1");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/rtc/rooms/room-1/heartbeat",
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/rtc/rooms/room-1/leave",
      expect.objectContaining({ method: "POST" }),
    );

    vi.useRealTimers();
  });

  it("never reports hasTurn=true on fallback or empty/invalid ICE URL entries", () => {
    const emptyCloudflare = normalizeIceServersResponse({
      source: "cloudflare",
      iceServers: [],
    });
    expect(emptyCloudflare.iceServers).toEqual(DEFAULT_ICE_SERVERS);
    expect(emptyCloudflare.hasTurn).toBe(false);

    const explicitFlagEmpty = normalizeIceServersResponse({
      hasTurn: true,
      iceServers: [],
    });
    expect(explicitFlagEmpty.iceServers).toEqual(DEFAULT_ICE_SERVERS);
    expect(explicitFlagEmpty.hasTurn).toBe(false);

    const emptyUrlArray = normalizeIceServersResponse({
      iceServers: [{ urls: [] }, { urls: "" }, { urls: ["  "] }],
    });
    expect(emptyUrlArray.iceServers).toEqual(DEFAULT_ICE_SERVERS);
    expect(emptyUrlArray.hasTurn).toBe(false);

    const stunOnly = normalizeIceServersResponse({
      source: "cloudflare",
      hasTurn: true,
      iceServers: [{ urls: "stun:stun.example.com:3478" }],
    });
    expect(stunOnly.iceServers).toEqual([
      { urls: "stun:stun.example.com:3478" },
    ]);
    expect(stunOnly.hasTurn).toBe(false);
  });

  it("preserves usernameFragment in toIceCandidateInit and extracts ice-ufrag from SDP", () => {
    expect(
      toIceCandidateInit({
        candidate: "candidate:1",
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: "ufrag123",
      }),
    ).toEqual({
      candidate: "candidate:1",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag123",
    });

    const ufrags = extractIceUfrags(
      "v=0\na=ice-ufrag:alpha\nm=audio 9 UDP/TLS/RTP/SAVPF 111\na=ice-ufrag:beta\n",
    );
    expect(Array.from(ufrags)).toEqual(["alpha", "beta"]);
  });

  it("omits subscribe() when EventSource is unavailable so callers fall back to polling", () => {
    const originalEventSource = globalThis.EventSource;
    // @ts-expect-error simulating environment without EventSource
    delete globalThis.EventSource;
    try {
      const adapter = createHttpRtcSignalingAdapter("/api/rtc", {
        fetchFn: vi.fn(),
      });
      expect(adapter.subscribe).toBeUndefined();
      expect(typeof adapter.pollSignals).toBe("function");
    } finally {
      globalThis.EventSource = originalEventSource;
    }
  });

  it("rejects heartbeat() and leave() on non-OK HTTP statuses and resolves on 200/204", async () => {
    for (const status of [403, 429, 500]) {
      const fetchFail = vi.fn(async () => new Response(null, { status }));
      const adapter = createHttpRtcSignalingAdapter("/api/rtc", {
        fetchFn: fetchFail,
      });
      await expect(adapter.heartbeat?.("room-1")).rejects.toThrow(
        `HTTP ${status}`,
      );
      await expect(adapter.leave?.("room-1")).rejects.toThrow(`HTTP ${status}`);
    }

    for (const status of [200, 204]) {
      const fetchOk = vi.fn(async () => new Response(null, { status }));
      const adapter = createHttpRtcSignalingAdapter("/api/rtc", {
        fetchFn: fetchOk,
      });
      await expect(adapter.heartbeat?.("room-1")).resolves.toBeUndefined();
      await expect(adapter.leave?.("room-1")).resolves.toBeUndefined();
    }
  });
});
