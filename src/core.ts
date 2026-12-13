export type RtcSignalKind =
  | "offer"
  | "answer"
  | "ice"
  | "ice-candidate"
  | "bye";

export type PeerCallState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "failed";

export interface RtcSignal {
  seq?: number;
  id: string;
  roomId?: string;
  fromId: string;
  toId?: string;
  kind: RtcSignalKind;
  payload: unknown;
  createdAt?: string;
}

export interface OutgoingRtcSignal {
  toId?: string;
  kind: RtcSignalKind;
  payload: unknown;
}

export interface IceServersResponse {
  iceServers: RTCIceServer[];
  hasTurn: boolean;
  ttlSeconds?: number;
  source?: string;
  expiresAt?: string;
}

export interface RtcParticipant {
  userId: string;
  name?: string;
  avatarUrl?: string;
  audioEnabled?: boolean;
  videoEnabled?: boolean;
  screenSharing?: boolean;
  joinedAt?: string;
  lastSeenAt?: string;
  meta?: Record<string, unknown>;
}

export interface RtcSubscribeOptions {
  userId?: string;
  afterSeq?: number;
  onError?: (error: unknown) => void;
}

export interface RtcPollOptions {
  userId?: string;
  afterSeq?: number;
  signal?: AbortSignal;
}

/**
 * Backend-agnostic WebRTC signaling contract. Pairs 1:1 with
 * `kitze/laravel-go-rtc` via `createHttpRtcSignalingAdapter`, or wrap any
 * WebSocket, SSE, tRPC, or Supabase Realtime transport.
 */
export interface RtcSignalingAdapter {
  getIceServers?: (signal?: AbortSignal) => Promise<IceServersResponse>;
  sendSignal: (roomId: string, signal: OutgoingRtcSignal) => Promise<void> | void;
  subscribe?: (
    roomId: string,
    onSignal: (signal: RtcSignal) => void,
    options?: RtcSubscribeOptions,
  ) => () => void;
  pollSignals?: (
    roomId: string,
    options?: RtcPollOptions,
  ) => Promise<RtcSignal[]>;
  heartbeat?: (
    roomId: string,
    participant?: Partial<RtcParticipant>,
  ) => Promise<void> | void;
  leave?: (roomId: string, userId?: string) => Promise<void> | void;
}

/**
 * Public STUN fallback servers matching `laravel-go-rtc`'s
 * `DefaultFallbackICEServers()`.
 */
export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: ["stun:stun.cloudflare.com:3478"] },
  { urls: ["stun:stun.l.google.com:19302"] },
  { urls: ["stun:stun1.l.google.com:19302"] },
];

export function isIceSignalKind(kind: RtcSignalKind): boolean {
  return kind === "ice" || kind === "ice-candidate";
}

/**
 * Deterministic offerer tie-breaker matching `laravel-go-rtc`'s `IsOfferer`:
 * the lexicographically smaller user ID initiates the offer (impolite peer).
 */
export function isOfferer(localUserId: string, remoteUserId: string): boolean {
  return (
    localUserId.length > 0 &&
    remoteUserId.length > 0 &&
    localUserId < remoteUserId
  );
}

/**
 * Deterministic polite-peer tie-breaker for WebRTC glare collision resolution.
 */
export function isPolitePeer(
  localUserId: string,
  remoteUserId: string,
): boolean {
  return !isOfferer(localUserId, remoteUserId);
}

export function normalizeIceServer(server: {
  urls: string | string[];
  username?: string | null;
  credential?: string | null;
}): RTCIceServer {
  const normalized: RTCIceServer = {
    urls: server.urls,
  };
  if (typeof server.username === "string" && server.username.length > 0) {
    normalized.username = server.username;
  }
  if (typeof server.credential === "string" && server.credential.length > 0) {
    normalized.credential = server.credential;
  }
  return normalized;
}

function hasTurnUrl(servers: readonly RTCIceServer[]): boolean {
  for (const server of servers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    for (const url of urls) {
      if (typeof url === "string" && /^turns?:/i.test(url.trim())) {
        return true;
      }
    }
  }
  return false;
}

export function normalizeIceServersResponse(raw: unknown): IceServersResponse {
  if (!raw || typeof raw !== "object") {
    return {
      iceServers: [...DEFAULT_ICE_SERVERS],
      hasTurn: false,
      source: "fallback",
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawList = Array.isArray(obj["iceServers"]) ? obj["iceServers"] : [];
  const iceServers: RTCIceServer[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const candidate = item as Record<string, unknown>;
    const urls = candidate["urls"];
    let normalizedUrls: string | string[] | null = null;
    if (typeof urls === "string") {
      const trimmed = urls.trim();
      if (trimmed.length > 0) {
        normalizedUrls = trimmed;
      }
    } else if (Array.isArray(urls) && urls.length > 0) {
      const trimmedList: string[] = [];
      let allValid = true;
      for (const u of urls) {
        if (typeof u !== "string" || u.trim().length === 0) {
          allValid = false;
          break;
        }
        trimmedList.push(u.trim());
      }
      if (allValid && trimmedList.length > 0) {
        normalizedUrls = trimmedList;
      }
    }

    if (normalizedUrls !== null) {
      iceServers.push(
        normalizeIceServer({
          urls: normalizedUrls,
          username:
            typeof candidate["username"] === "string"
              ? candidate["username"]
              : undefined,
          credential:
            typeof candidate["credential"] === "string"
              ? candidate["credential"]
              : undefined,
        }),
      );
    }
  }

  const usedFallback = iceServers.length === 0;
  const finalServers = usedFallback ? [...DEFAULT_ICE_SERVERS] : iceServers;
  const source = typeof obj["source"] === "string" ? obj["source"] : undefined;

  return {
    iceServers: finalServers,
    hasTurn: usedFallback ? false : hasTurnUrl(finalServers),
    ttlSeconds:
      typeof obj["ttlSeconds"] === "number" ? obj["ttlSeconds"] : undefined,
    source: usedFallback ? (source ?? "fallback") : source,
    expiresAt:
      typeof obj["expiresAt"] === "string" ? obj["expiresAt"] : undefined,
  };
}

export function toSdpInit(payload: unknown): RTCSessionDescriptionInit | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const obj = payload as Record<string, unknown>;
  const type = obj["type"];
  const sdp = obj["sdp"];
  if (
    (type === "offer" || type === "answer" || type === "pranswer" || type === "rollback") &&
    (typeof sdp === "string" || type === "rollback")
  ) {
    return {
      type,
      ...(typeof sdp === "string" ? { sdp } : {}),
    };
  }
  return null;
}

export function toIceCandidateInit(
  payload: unknown,
): RTCIceCandidateInit | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const obj = payload as Record<string, unknown>;
  if (typeof obj["candidate"] !== "string") {
    return null;
  }
  const init: RTCIceCandidateInit = {
    candidate: obj["candidate"],
    sdpMid:
      typeof obj["sdpMid"] === "string" || obj["sdpMid"] === null
        ? obj["sdpMid"]
        : undefined,
    sdpMLineIndex:
      typeof obj["sdpMLineIndex"] === "number" || obj["sdpMLineIndex"] === null
        ? obj["sdpMLineIndex"]
        : undefined,
  };
  if (
    typeof obj["usernameFragment"] === "string" ||
    obj["usernameFragment"] === null
  ) {
    init.usernameFragment = obj["usernameFragment"];
  }
  return init;
}

export function extractIceUfrags(sdp?: string | null): Set<string> {
  const ufrags = new Set<string>();
  if (!sdp) {
    return ufrags;
  }
  const regex = /^a=ice-ufrag:(\S+)/gmu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(sdp)) !== null) {
    if (match[1]) {
      ufrags.add(match[1]);
    }
  }
  return ufrags;
}

export function extractDtlsFingerprint(sdp?: string | null): string | null {
  if (!sdp) {
    return null;
  }
  const match = /^a=fingerprint:(.+)$/mu.exec(sdp);
  return match?.[1]?.trim() ?? null;
}

export function hasDifferentDtlsFingerprint(
  prevSdp?: string | null,
  nextSdp?: string | null,
): boolean {
  const prev = extractDtlsFingerprint(prevSdp);
  const next = extractDtlsFingerprint(nextSdp);
  return Boolean(prev && next && prev !== next);
}

export interface HttpRtcSignalingPaths {
  iceServers?: string;
  stream?: (roomId: string) => string;
  signals?: (roomId: string) => string;
  heartbeat?: (roomId: string) => string;
  leave?: (roomId: string) => string;
}

export interface HttpRtcSignalingAdapterOptions {
  /** Default sender user ID sent when your server does not derive it from session cookies. */
  userId?: string;
  /** Extra HTTP headers merged onto `fetch` requests (for example Authorization or CSRF). */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Fetch credentials mode. Default: `"same-origin"`. */
  credentials?: RequestCredentials;
  /** EventSource `withCredentials`. Default: `false`. */
  withCredentials?: boolean;
  /** Customize endpoint paths relative to `baseUrl`. Defaults match `kitze/laravel-go-rtc`. */
  paths?: HttpRtcSignalingPaths;
  /** Signal kind used when posting ICE candidates. Default: `"ice"`. */
  iceSignalKind?: "ice" | "ice-candidate";
  /** Reconnect delay in ms after an SSE stream error. Default: `1500`. */
  streamRetryMs?: number;
  /** Optional custom `fetch` implementation. */
  fetchFn?: typeof fetch;
  /** Optional custom `EventSource` factory (useful for tests or polyfills). */
  eventSourceFactory?: (url: string, init?: EventSourceInit) => EventSource;
}

function joinUrl(baseUrl: string, path: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

function resolveHeaders(
  headers?: Record<string, string> | (() => Record<string, string>),
): Record<string, string> {
  return typeof headers === "function" ? headers() : (headers ?? {});
}

function parseSignalPayload(raw: unknown): RtcSignal | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj["id"] === "string"
      ? obj["id"]
      : typeof obj["seq"] === "number"
        ? String(obj["seq"])
        : null;
  const fromId = typeof obj["fromId"] === "string" ? obj["fromId"] : null;
  const kind = obj["kind"];
  if (
    !id ||
    !fromId ||
    (kind !== "offer" &&
      kind !== "answer" &&
      kind !== "ice" &&
      kind !== "ice-candidate" &&
      kind !== "bye")
  ) {
    return null;
  }

  return {
    seq: typeof obj["seq"] === "number" ? obj["seq"] : undefined,
    id,
    roomId: typeof obj["roomId"] === "string" ? obj["roomId"] : undefined,
    fromId,
    toId: typeof obj["toId"] === "string" ? obj["toId"] : undefined,
    kind,
    payload: obj["payload"],
    createdAt:
      typeof obj["createdAt"] === "string" ? obj["createdAt"] : undefined,
  };
}

/**
 * Creates a ready-to-use HTTP + SSE `RtcSignalingAdapter` matching
 * `kitze/laravel-go-rtc` endpoints out of the box:
 * - `GET  <baseUrl>/ice-servers`
 * - `GET  <baseUrl>/rooms/{room}/stream` (SSE `event: signal`)
 * - `POST <baseUrl>/rooms/{room}/signals`
 * - `GET  <baseUrl>/rooms/{room}/signals?afterSeq=...`
 * - `POST <baseUrl>/rooms/{room}/heartbeat`
 * - `POST <baseUrl>/rooms/{room}/leave`
 */
export function createHttpRtcSignalingAdapter(
  baseUrl: string,
  options: HttpRtcSignalingAdapterOptions = {},
): RtcSignalingAdapter {
  const {
    userId: defaultUserId,
    headers,
    credentials = "same-origin",
    withCredentials = false,
    paths,
    iceSignalKind,
    streamRetryMs = 1_500,
    fetchFn = globalThis.fetch,
    eventSourceFactory,
  } = options;

  const icePath = paths?.iceServers ?? "/ice-servers";
  const streamPath =
    paths?.stream ?? ((roomId: string) => `/rooms/${encodeURIComponent(roomId)}/stream`);
  const signalsPath =
    paths?.signals ?? ((roomId: string) => `/rooms/${encodeURIComponent(roomId)}/signals`);
  const heartbeatPath =
    paths?.heartbeat ?? ((roomId: string) => `/rooms/${encodeURIComponent(roomId)}/heartbeat`);
  const leavePath =
    paths?.leave ?? ((roomId: string) => `/rooms/${encodeURIComponent(roomId)}/leave`);

  const resolvedEventSourceFactory =
    eventSourceFactory ??
    (typeof EventSource !== "undefined"
      ? (u: string, init?: EventSourceInit) => new EventSource(u, init)
      : null);

  const subscribeImpl: RtcSignalingAdapter["subscribe"] = resolvedEventSourceFactory
    ? (
        roomId: string,
        onSignal: (signal: RtcSignal) => void,
        subOptions?: RtcSubscribeOptions,
      ): (() => void) => {
        let closed = false;
        let lastSeq = subOptions?.afterSeq ?? 0;
        let activeSource: EventSource | null = null;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;

        const buildUrl = () => {
          const target = joinUrl(baseUrl, streamPath(roomId));
          const params: string[] = [];
          const uid = subOptions?.userId ?? defaultUserId;
          if (uid) {
            params.push(`userId=${encodeURIComponent(uid)}`);
          }
          if (lastSeq > 0) {
            params.push(`afterSeq=${encodeURIComponent(String(lastSeq))}`);
          }
          if (params.length === 0) {
            return target;
          }
          return `${target}${target.includes("?") ? "&" : "?"}${params.join("&")}`;
        };

        const connect = () => {
          if (closed) {
            return;
          }
          const source = resolvedEventSourceFactory(buildUrl(), {
            withCredentials,
          });
          activeSource = source;

          const handleMessage = (event: Event) => {
            if (closed || activeSource !== source) {
              return;
            }
            const rawData = (event as MessageEvent<string>).data;
            if (typeof rawData !== "string") {
              return;
            }
            try {
              const parsed = parseSignalPayload(JSON.parse(rawData));
              if (!parsed) {
                return;
              }
              if (typeof parsed.seq === "number" && parsed.seq > lastSeq) {
                lastSeq = parsed.seq;
              }
              onSignal(parsed);
            } catch {
              // Ignore malformed SSE event payload.
            }
          };

          const handleError = (event: Event) => {
            if (closed || activeSource !== source) {
              return;
            }
            subOptions?.onError?.(event);
            source.close();
            activeSource = null;
            retryTimer = setTimeout(connect, streamRetryMs);
          };

          source.addEventListener("signal", handleMessage);
          source.addEventListener("message", handleMessage);
          source.addEventListener("error", handleError);
        };

        connect();

        return () => {
          closed = true;
          if (retryTimer !== undefined) {
            clearTimeout(retryTimer);
          }
          if (activeSource) {
            activeSource.close();
            activeSource = null;
          }
        };
      }
    : undefined;

  return {
    async getIceServers(signal?: AbortSignal): Promise<IceServersResponse> {
      const response = await fetchFn(joinUrl(baseUrl, icePath), {
        method: "GET",
        credentials,
        signal,
        headers: {
          Accept: "application/json",
          ...resolveHeaders(headers),
        },
      });
      if (!response.ok) {
        throw new Error(`Failed to fetch ICE servers (HTTP ${response.status}).`);
      }
      const data: unknown = await response.json();
      return normalizeIceServersResponse(data);
    },

    async sendSignal(roomId: string, outgoing: OutgoingRtcSignal): Promise<void> {
      const kind =
        isIceSignalKind(outgoing.kind) && iceSignalKind
          ? iceSignalKind
          : outgoing.kind;

      const response = await fetchFn(joinUrl(baseUrl, signalsPath(roomId)), {
        method: "POST",
        credentials,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...resolveHeaders(headers),
        },
        body: JSON.stringify({
          ...(defaultUserId ? { fromId: defaultUserId } : {}),
          ...(outgoing.toId ? { toId: outgoing.toId } : {}),
          kind,
          payload: outgoing.payload,
        }),
      });
      if (!response.ok) {
        throw new Error(`Failed to send RTC signal (HTTP ${response.status}).`);
      }
    },

    ...(subscribeImpl ? { subscribe: subscribeImpl } : {}),

    async pollSignals(
      roomId: string,
      pollOptions?: RtcPollOptions,
    ): Promise<RtcSignal[]> {
      const base = joinUrl(baseUrl, signalsPath(roomId));
      const params: string[] = [];
      const uid = pollOptions?.userId ?? defaultUserId;
      if (uid) {
        params.push(`userId=${encodeURIComponent(uid)}`);
      }
      if (pollOptions?.afterSeq !== undefined && pollOptions.afterSeq > 0) {
        params.push(`afterSeq=${encodeURIComponent(String(pollOptions.afterSeq))}`);
      }
      const target =
        params.length > 0
          ? `${base}${base.includes("?") ? "&" : "?"}${params.join("&")}`
          : base;

      const response = await fetchFn(target, {
        method: "GET",
        credentials,
        signal: pollOptions?.signal,
        headers: {
          Accept: "application/json",
          ...resolveHeaders(headers),
        },
      });
      if (!response.ok) {
        throw new Error(`Failed to poll RTC signals (HTTP ${response.status}).`);
      }
      const data: unknown = await response.json();
      const rawList = Array.isArray(data)
        ? data
        : data &&
            typeof data === "object" &&
            Array.isArray((data as Record<string, unknown>)["signals"])
          ? ((data as Record<string, unknown>)["signals"] as unknown[])
          : [];

      const signals: RtcSignal[] = [];
      for (const item of rawList) {
        const parsed = parseSignalPayload(item);
        if (parsed) {
          signals.push(parsed);
        }
      }
      return signals;
    },

    async heartbeat(
      roomId: string,
      participant?: Partial<RtcParticipant>,
    ): Promise<void> {
      const response = await fetchFn(joinUrl(baseUrl, heartbeatPath(roomId)), {
        method: "POST",
        credentials,
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          ...resolveHeaders(headers),
        },
        body: JSON.stringify({
          ...(defaultUserId ? { userId: defaultUserId } : {}),
          ...(participant ?? {}),
        }),
      });
      if (!response.ok) {
        throw new Error(
          `Failed to send RTC heartbeat (HTTP ${response.status}).`,
        );
      }
    },

    async leave(roomId: string, userId?: string): Promise<void> {
      const uid = userId ?? defaultUserId;
      const response = await fetchFn(joinUrl(baseUrl, leavePath(roomId)), {
        method: "POST",
        credentials,
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          ...resolveHeaders(headers),
        },
        body: JSON.stringify(uid ? { userId: uid } : {}),
      });
      if (!response.ok) {
        throw new Error(`Failed to leave RTC room (HTTP ${response.status}).`);
      }
    },
  };
}
