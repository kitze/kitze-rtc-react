import { useCallback, useEffect, useRef, useState } from "react";

import {
  DEFAULT_ICE_SERVERS,
  extractIceUfrags,
  hasDifferentDtlsFingerprint,
  isIceSignalKind,
  isPolitePeer,
  toIceCandidateInit,
  toSdpInit,
  type IceServersResponse,
  type PeerCallState,
  type RtcSignal,
  type RtcSignalingAdapter,
} from "../core";

export interface UsePeerCallOptions {
  /** Room or call session identifier. */
  roomId: string;
  /** Authenticated local user ID. */
  localUserId: string;
  /** Remote peer user ID (`null` when waiting for a peer to join). */
  remotePeerId: string | null;
  /** Signaling transport adapter (`createHttpRtcSignalingAdapter` or custom). */
  adapter: RtcSignalingAdapter;
  /** Optional local camera/mic `MediaStream` to publish. */
  localStream?: MediaStream | null;
  /** Optional active screen-share track overriding the local camera video track. */
  screenTrack?: MediaStreamTrack | null;
  /** Explicit polite-peer role for glare resolution (defaults to deterministic ID ordering). */
  polite?: boolean;
  /** Automatically start signaling when `roomId` and `remotePeerId` are ready. Default: `false`. */
  autoStart?: boolean;
  /** Static ICE servers overriding `adapter.getIceServers()`. */
  iceServers?: RTCIceServer[];
  /** Polling interval in ms when adapter uses `pollSignals` instead of SSE `subscribe`. Default: `1500`. */
  pollIntervalMs?: number;
  /** Optional heartbeat interval in ms when adapter implements `heartbeat`. Default: `15000`. */
  heartbeatIntervalMs?: number;
  /** Optional `RTCPeerConnection` factory override for deterministic unit testing. */
  peerConnectionFactory?: (config: RTCConfiguration) => RTCPeerConnection;
  onStateChange?: (state: PeerCallState) => void;
  onError?: (error: Error) => void;
}

export interface UsePeerCallReturn {
  callState: PeerCallState;
  remoteStream: MediaStream | null;
  hasTurn: boolean;
  isPolite: boolean;
  error: Error | null;
  start: () => Promise<void>;
  hangup: () => void;
  reconnect: () => Promise<void>;
  replaceVideoTrack: (track: MediaStreamTrack | null) => Promise<void>;
  replaceAudioTrack: (track: MediaStreamTrack | null) => Promise<void>;
}

const MAX_PROCESSED_SIGNAL_IDS = 1_000;
const ICE_EXPIRY_SAFETY_MARGIN_MS = 30_000;
const DEFAULT_ICE_CACHE_TTL_MS = 5 * 60_000;

interface CachedIceConfig {
  adapter: RtcSignalingAdapter;
  iceServers: RTCIceServer[];
  hasTurn: boolean;
  expiresAtMs: number;
}

interface CallSession {
  readonly gen: number;
  readonly roomId: string;
  readonly localUserId: string;
  readonly remotePeerId: string;
  readonly adapter: RtcSignalingAdapter;
  readonly isPolite: boolean;
  readonly abortController: AbortController;
  started: boolean;
  lastSeq: number;
  processedSignalIds: Set<string>;
  processedSignalOrder: string[];
  signalQueue: Promise<void>;
  initPcPromise: Promise<RTCPeerConnection | null> | null;
  offerInFlight: Promise<void> | null;
  offerInFlightIsRestart: boolean;
  negotiationScheduled: boolean;
  pendingOfferRestart: boolean;
  pendingOfferNeeded: boolean;
  iceRestartInProgress: boolean;
  iceRetried: boolean;
  ignoredOfferUfrags: Set<string>;
  staleRemoteUfrags: Set<string>;
}

function createMediaStream(tracks: MediaStreamTrack[] = []): MediaStream {
  if (typeof MediaStream !== "undefined") {
    return new MediaStream(tracks);
  }
  const list = [...tracks];
  return {
    id: `stream_${Math.random().toString(36).slice(2)}`,
    active: true,
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((t) => t.kind === "audio"),
    getVideoTracks: () => list.filter((t) => t.kind === "video"),
    addTrack: (track: MediaStreamTrack) => {
      if (!list.includes(track)) {
        list.push(track);
      }
    },
    removeTrack: (track: MediaStreamTrack) => {
      const idx = list.indexOf(track);
      if (idx >= 0) {
        list.splice(idx, 1);
      }
    },
  } as unknown as MediaStream;
}

function wrapSessionDescription(
  init: RTCSessionDescriptionInit,
): RTCSessionDescriptionInit {
  if (typeof RTCSessionDescription === "function") {
    return new RTCSessionDescription(init);
  }
  return init;
}

function isPeerClosed(pc: RTCPeerConnection): boolean {
  return pc.signalingState === "closed";
}

function isPeerStable(pc: RTCPeerConnection): boolean {
  return pc.signalingState === "stable";
}

function wrapIceCandidate(init: RTCIceCandidateInit): RTCIceCandidateInit {
  if (typeof RTCIceCandidate === "function") {
    return new RTCIceCandidate(init);
  }
  return init;
}

function hasTurnInServers(servers: readonly RTCIceServer[]): boolean {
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

function computeIceExpiresAtMs(
  fetched: IceServersResponse,
  nowMs: number,
): number {
  if (fetched.expiresAt) {
    const parsed = Date.parse(fetched.expiresAt);
    if (Number.isFinite(parsed)) {
      const remaining = parsed - nowMs;
      const margin = Math.min(
        ICE_EXPIRY_SAFETY_MARGIN_MS,
        Math.max(0, Math.floor(remaining * 0.1)),
      );
      return parsed - margin;
    }
  }
  if (
    typeof fetched.ttlSeconds === "number" &&
    Number.isFinite(fetched.ttlSeconds) &&
    fetched.ttlSeconds > 0
  ) {
    const ttlMs = fetched.ttlSeconds * 1_000;
    const margin = Math.min(
      ICE_EXPIRY_SAFETY_MARGIN_MS,
      Math.floor(ttlMs * 0.1),
    );
    return nowMs + ttlMs - margin;
  }
  return nowMs + DEFAULT_ICE_CACHE_TTL_MS;
}

function recordProcessedSignalId(session: CallSession, id: string): boolean {
  if (session.processedSignalIds.has(id)) {
    return false;
  }
  session.processedSignalIds.add(id);
  session.processedSignalOrder.push(id);
  if (session.processedSignalOrder.length > MAX_PROCESSED_SIGNAL_IDS) {
    const oldest = session.processedSignalOrder.shift();
    if (oldest !== undefined) {
      session.processedSignalIds.delete(oldest);
    }
  }
  return true;
}

/**
 * Adapter-driven WebRTC 1:1 peer call hook with polite/impolite offer/answer
 * glare resolution, ICE candidate buffering until `remoteDescription` is set,
 * dynamic ICE/TURN fetching, one-shot ICE restart recovery, and full state
 * machine (`idle | connecting | connected | reconnecting | disconnected | failed`).
 */
export function usePeerCall(options: UsePeerCallOptions): UsePeerCallReturn {
  const {
    roomId,
    localUserId,
    remotePeerId,
    adapter,
    localStream = null,
    screenTrack = null,
    polite: politeOverride,
    autoStart = false,
    iceServers: staticIceServers,
    pollIntervalMs = 1_500,
    heartbeatIntervalMs = 15_000,
    peerConnectionFactory,
    onStateChange,
    onError,
  } = options;

  const isPolite =
    politeOverride ??
    (remotePeerId ? isPolitePeer(localUserId, remotePeerId) : true);

  const [callState, setCallState] = useState<PeerCallState>("idle");
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [hasTurn, setHasTurn] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const audioSenderRef = useRef<RTCRtpSender | null>(null);
  const videoSenderRef = useRef<RTCRtpSender | null>(null);
  const activeRef = useRef(false);
  const mountedRef = useRef(true);
  const callGenRef = useRef(0);
  const sessionRef = useRef<CallSession | null>(null);
  const makingOfferRef = useRef(false);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const remoteTracksRef = useRef<Map<string, MediaStreamTrack>>(new Map());
  const remoteTrackCleanupsRef = useRef<Map<string, () => void>>(new Map());
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const iceConfigRef = useRef<CachedIceConfig | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sendOfferRef = useRef<
    (
      session: CallSession,
      pc: RTCPeerConnection,
      offerOptions?: RTCOfferOptions,
    ) => Promise<void>
  >(async () => {});

  const latestRef = useRef({
    roomId,
    localUserId,
    remotePeerId,
    adapter,
    localStream,
    screenTrack,
    isPolite,
    staticIceServers,
    peerConnectionFactory,
    onStateChange,
    onError,
  });
  latestRef.current = {
    roomId,
    localUserId,
    remotePeerId,
    adapter,
    localStream,
    screenTrack,
    isPolite,
    staticIceServers,
    peerConnectionFactory,
    onStateChange,
    onError,
  };

  const isCurrentSession = useCallback((session: CallSession): boolean => {
    return (
      mountedRef.current &&
      activeRef.current &&
      sessionRef.current === session &&
      callGenRef.current === session.gen
    );
  }, []);

  const updateCallState = useCallback((next: PeerCallState) => {
    if (!mountedRef.current) {
      return;
    }
    setCallState(next);
    latestRef.current.onStateChange?.(next);
  }, []);

  const reportError = useCallback((caught: unknown) => {
    const err = caught instanceof Error ? caught : new Error(String(caught));
    if (mountedRef.current) {
      setError(err);
    }
    latestRef.current.onError?.(err);
  }, []);

  const invokeAdapter = useCallback(
    async (
      fn: () => Promise<void> | void,
      opts?: { report?: boolean },
    ): Promise<void> => {
      try {
        await fn();
      } catch (caught) {
        if (opts?.report) {
          reportError(caught);
        }
      }
    },
    [reportError],
  );

  const clearRemoteTrackListeners = useCallback(() => {
    for (const cleanup of remoteTrackCleanupsRef.current.values()) {
      try {
        cleanup();
      } catch {
        // ignore cleanup errors
      }
    }
    remoteTrackCleanupsRef.current.clear();
  }, []);

  const closePeerConnection = useCallback(() => {
    const pc = pcRef.current;
    pcRef.current = null;
    audioSenderRef.current = null;
    videoSenderRef.current = null;
    makingOfferRef.current = false;
    pendingIceRef.current = [];
    clearRemoteTrackListeners();
    remoteTracksRef.current.clear();
    remoteStreamRef.current = null;

    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.onnegotiationneeded = null;
      try {
        pc.close();
      } catch {
        // ignore close errors
      }
    }
    if (mountedRef.current) {
      setRemoteStream(null);
    }
  }, [clearRemoteTrackListeners]);

  const stopTransport = useCallback(() => {
    const unsub = unsubscribeRef.current;
    unsubscribeRef.current = null;
    if (unsub) {
      try {
        unsub();
      } catch (caught) {
        reportError(caught);
      }
    }
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (heartbeatTimerRef.current !== null) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }, [reportError]);

  const teardownLocal = useCallback(
    (nextState?: PeerCallState): CallSession | null => {
      const prevSession = sessionRef.current;
      callGenRef.current += 1;
      activeRef.current = false;
      sessionRef.current = null;
      if (prevSession) {
        try {
          prevSession.abortController.abort();
        } catch {
          // ignore abort errors
        }
      }
      try {
        stopTransport();
      } finally {
        closePeerConnection();
      }
      if (nextState !== undefined) {
        updateCallState(nextState);
      }
      return prevSession;
    },
    [closePeerConnection, stopTransport, updateCallState],
  );

  const resolveIceConfig = useCallback(
    async (
      session: CallSession,
    ): Promise<{ iceServers: RTCIceServer[]; hasTurn: boolean } | null> => {
      if (latestRef.current.staticIceServers) {
        const hasTurnStatic = hasTurnInServers(
          latestRef.current.staticIceServers,
        );
        if (isCurrentSession(session)) {
          setHasTurn(hasTurnStatic);
        }
        return {
          iceServers: latestRef.current.staticIceServers,
          hasTurn: hasTurnStatic,
        };
      }

      const cached = iceConfigRef.current;
      if (
        cached &&
        cached.adapter === session.adapter &&
        Date.now() < cached.expiresAtMs
      ) {
        if (isCurrentSession(session)) {
          setHasTurn(cached.hasTurn);
        }
        return {
          iceServers: cached.iceServers,
          hasTurn: cached.hasTurn,
        };
      }

      if (session.adapter.getIceServers) {
        try {
          const fetched = await session.adapter.getIceServers(
            session.abortController.signal,
          );
          if (!isCurrentSession(session)) {
            return null;
          }
          const resolvedServers =
            fetched.iceServers.length > 0
              ? fetched.iceServers
              : [...DEFAULT_ICE_SERVERS];
          const resolvedHasTurn =
            fetched.iceServers.length > 0 &&
            (fetched.hasTurn || hasTurnInServers(resolvedServers));
          const nowMs = Date.now();
          iceConfigRef.current = {
            adapter: session.adapter,
            iceServers: resolvedServers,
            hasTurn: resolvedHasTurn,
            expiresAtMs: computeIceExpiresAtMs(fetched, nowMs),
          };
          setHasTurn(resolvedHasTurn);
          return {
            iceServers: resolvedServers,
            hasTurn: resolvedHasTurn,
          };
        } catch {
          // Do not permanently cache a transient fallback failure so subsequent
          // connections can recover once the ICE issuer becomes reachable.
          if (iceConfigRef.current?.adapter === session.adapter) {
            iceConfigRef.current = null;
          }
          if (!isCurrentSession(session)) {
            return null;
          }
        }
      }

      const fallback = {
        iceServers: [...DEFAULT_ICE_SERVERS],
        hasTurn: false,
      };
      if (isCurrentSession(session)) {
        setHasTurn(false);
      }
      return fallback;
    },
    [isCurrentSession],
  );

  const findSender = useCallback(
    (pc: RTCPeerConnection, kind: "audio" | "video"): RTCRtpSender | null => {
      const senders =
        typeof pc.getSenders === "function" ? pc.getSenders() : [];
      const cached =
        kind === "audio" ? audioSenderRef.current : videoSenderRef.current;
      if (cached) {
        if (senders.length === 0 || senders.includes(cached)) {
          return cached;
        }
      }

      if (typeof pc.getTransceivers === "function") {
        const transceivers = pc.getTransceivers();
        for (const transceiver of transceivers) {
          const tKind =
            transceiver.sender?.track?.kind ??
            transceiver.receiver?.track?.kind ??
            (transceiver as { kind?: string }).kind;
          if (tKind === kind && transceiver.sender) {
            if (kind === "audio") {
              audioSenderRef.current = transceiver.sender;
            } else {
              videoSenderRef.current = transceiver.sender;
            }
            return transceiver.sender;
          }
        }
      }

      const byTrack = senders.find((s) => s.track?.kind === kind) ?? null;
      if (byTrack) {
        if (kind === "audio") {
          audioSenderRef.current = byTrack;
        } else {
          videoSenderRef.current = byTrack;
        }
      }
      return byTrack;
    },
    [],
  );

  const attachLocalTracks = useCallback(
    (pc: RTCPeerConnection) => {
      const stream = latestRef.current.localStream;
      const screen = latestRef.current.screenTrack;
      const audioTrack = stream?.getAudioTracks()[0] ?? null;
      const videoTrack = screen ?? stream?.getVideoTracks()[0] ?? null;

      const existingAudioSender = findSender(pc, "audio");
      const existingVideoSender = findSender(pc, "video");

      if (audioTrack && !existingAudioSender) {
        const sender = pc.addTrack(
          audioTrack,
          stream ?? createMediaStream([audioTrack]),
        );
        if (sender) {
          audioSenderRef.current = sender;
        }
      }
      if (videoTrack && !existingVideoSender) {
        const sender = pc.addTrack(
          videoTrack,
          stream ?? createMediaStream([videoTrack]),
        );
        if (sender) {
          videoSenderRef.current = sender;
        }
      }
    },
    [findSender],
  );

  const flushPendingIce = useCallback(
    async (session: CallSession, pc: RTCPeerConnection) => {
      const remoteUfrags = extractIceUfrags(pc.remoteDescription?.sdp);
      const queued = pendingIceRef.current.splice(0);
      const toApply: RTCIceCandidateInit[] = [];
      const toKeep: RTCIceCandidateInit[] = [];

      for (const candidate of queued) {
        const ufrag = candidate.usernameFragment;
        if (
          ufrag &&
          (session.ignoredOfferUfrags.has(ufrag) ||
            session.staleRemoteUfrags.has(ufrag))
        ) {
          continue;
        }
        if (ufrag && remoteUfrags.size > 0 && !remoteUfrags.has(ufrag)) {
          toKeep.push(candidate);
          continue;
        }
        toApply.push(candidate);
      }

      if (toKeep.length > 0) {
        pendingIceRef.current.unshift(...toKeep);
      }

      for (const candidate of toApply) {
        if (
          !isCurrentSession(session) ||
          pcRef.current !== pc ||
          isPeerClosed(pc)
        ) {
          break;
        }
        try {
          await pc.addIceCandidate(wrapIceCandidate(candidate));
        } catch (caught) {
          reportError(caught);
        }
      }
    },
    [isCurrentSession, reportError],
  );

  const sendOfferInternal = useCallback(
    async (
      session: CallSession,
      pc: RTCPeerConnection,
      offerOptions?: RTCOfferOptions,
    ): Promise<void> => {
      if (
        !isCurrentSession(session) ||
        pcRef.current !== pc ||
        isPeerClosed(pc)
      ) {
        return;
      }

      const isRestart = Boolean(offerOptions?.iceRestart);

      if (session.offerInFlight) {
        if (isRestart && !session.offerInFlightIsRestart) {
          session.pendingOfferRestart = true;
        } else if (!isRestart && !session.offerInFlightIsRestart) {
          session.pendingOfferNeeded = true;
        }
        return session.offerInFlight;
      }

      if (!isRestart && pc.signalingState !== "stable") {
        session.pendingOfferNeeded = true;
        return;
      }

      makingOfferRef.current = true;
      session.offerInFlightIsRestart = isRestart;
      let offerPromise: Promise<void> | null = null;
      offerPromise = (async () => {
        updateCallState(isRestart ? "reconnecting" : "connecting");
        try {
          const offer = offerOptions
            ? await pc.createOffer(offerOptions)
            : await pc.createOffer();
          if (
            !isCurrentSession(session) ||
            pcRef.current !== pc ||
            isPeerClosed(pc)
          ) {
            return;
          }
          if (!isRestart && pc.signalingState !== "stable") {
            session.pendingOfferNeeded = true;
            return;
          }
          await pc.setLocalDescription(offer);
          if (
            !isCurrentSession(session) ||
            pcRef.current !== pc ||
            isPeerClosed(pc)
          ) {
            return;
          }
          await session.adapter.sendSignal(session.roomId, {
            toId: session.remotePeerId,
            kind: "offer",
            payload: {
              type: offer.type,
              sdp: offer.sdp ?? "",
            },
          });
        } catch (caught) {
          if (
            isCurrentSession(session) &&
            pcRef.current === pc &&
            !isPeerClosed(pc)
          ) {
            session.iceRestartInProgress = false;
            reportError(caught);
            updateCallState("failed");
          }
        } finally {
          if (session.offerInFlight === offerPromise) {
            session.offerInFlight = null;
            session.offerInFlightIsRestart = false;
            makingOfferRef.current = false;
          }
        }

        if (
          isCurrentSession(session) &&
          pcRef.current === pc &&
          !isPeerClosed(pc)
        ) {
          if (session.pendingOfferRestart) {
            session.pendingOfferRestart = false;
            session.pendingOfferNeeded = false;
            await sendOfferRef.current(session, pc, { iceRestart: true });
          } else if (
            session.pendingOfferNeeded &&
            pc.signalingState === "stable"
          ) {
            session.pendingOfferNeeded = false;
            await sendOfferRef.current(session, pc);
          }
        }
      })();

      session.offerInFlight = offerPromise;
      return offerPromise;
    },
    [isCurrentSession, reportError, updateCallState],
  );

  sendOfferRef.current = sendOfferInternal;

  const scheduleNegotiation = useCallback(
    (session: CallSession, pc: RTCPeerConnection) => {
      if (
        !isCurrentSession(session) ||
        pcRef.current !== pc ||
        isPeerClosed(pc)
      ) {
        return;
      }
      if (session.negotiationScheduled) {
        return;
      }
      session.negotiationScheduled = true;
      queueMicrotask(() => {
        session.negotiationScheduled = false;
        if (
          !isCurrentSession(session) ||
          pcRef.current !== pc ||
          isPeerClosed(pc)
        ) {
          return;
        }
        if (pc.signalingState !== "stable" || session.offerInFlight) {
          session.pendingOfferNeeded = true;
          return;
        }
        void sendOfferRef.current(session, pc);
      });
    },
    [isCurrentSession],
  );

  const ensurePeerConnection = useCallback(
    async (session: CallSession): Promise<RTCPeerConnection | null> => {
      if (!isCurrentSession(session)) {
        return null;
      }
      if (pcRef.current && !isPeerClosed(pcRef.current)) {
        return pcRef.current;
      }
      if (session.initPcPromise) {
        return session.initPcPromise;
      }

      const initPromise = (async (): Promise<RTCPeerConnection | null> => {
        const ice = await resolveIceConfig(session);
        if (!ice || !isCurrentSession(session)) {
          return null;
        }
        if (pcRef.current && !isPeerClosed(pcRef.current)) {
          return pcRef.current;
        }

        const factory =
          latestRef.current.peerConnectionFactory ??
          ((config: RTCConfiguration) => new RTCPeerConnection(config));

        const pc = factory({ iceServers: ice.iceServers });
        if (!isCurrentSession(session)) {
          try {
            pc.close();
          } catch {
            // ignore
          }
          return null;
        }

        pcRef.current = pc;
        audioSenderRef.current = null;
        videoSenderRef.current = null;
        pendingIceRef.current = [];
        clearRemoteTrackListeners();
        remoteTracksRef.current.clear();
        remoteStreamRef.current = null;

        try {
          attachLocalTracks(pc);
        } catch (caught) {
          closePeerConnection();
          throw caught;
        }

        pc.onnegotiationneeded = () => {
          if (
            !isCurrentSession(session) ||
            pcRef.current !== pc ||
            isPeerClosed(pc)
          ) {
            return;
          }
          // Avoid premature initial offers before start() finishes or from the
          // polite peer before an initial description has been negotiated.
          if (
            !session.started ||
            (pc.localDescription === null && pc.remoteDescription === null)
          ) {
            return;
          }
          scheduleNegotiation(session, pc);
        };

        pc.onicecandidate = (event) => {
          if (
            !event.candidate ||
            !isCurrentSession(session) ||
            pcRef.current !== pc
          ) {
            return;
          }
          const json =
            typeof event.candidate.toJSON === "function"
              ? event.candidate.toJSON()
              : {
                  candidate: event.candidate.candidate,
                  sdpMid: event.candidate.sdpMid,
                  sdpMLineIndex: event.candidate.sdpMLineIndex,
                  usernameFragment: event.candidate.usernameFragment,
                };
          const payload: RTCIceCandidateInit = {
            candidate: json.candidate ?? "",
            sdpMid: json.sdpMid ?? null,
            sdpMLineIndex: json.sdpMLineIndex ?? null,
            ...(json.usernameFragment !== undefined
              ? { usernameFragment: json.usernameFragment }
              : {}),
          };
          void invokeAdapter(() =>
            session.adapter.sendSignal(session.roomId, {
              toId: session.remotePeerId,
              kind: "ice",
              payload,
            }),
          );
        };

        pc.ontrack = (event) => {
          if (!isCurrentSession(session) || pcRef.current !== pc) {
            return;
          }
          const incomingTracks: MediaStreamTrack[] = [];
          if (event.track) {
            incomingTracks.push(event.track);
          }
          if (event.streams && event.streams[0]) {
            for (const t of event.streams[0].getTracks()) {
              if (!incomingTracks.includes(t)) {
                incomingTracks.push(t);
              }
            }
          }
          if (incomingTracks.length === 0) {
            return;
          }

          let aggregate = remoteStreamRef.current;
          if (!aggregate) {
            aggregate = createMediaStream();
            remoteStreamRef.current = aggregate;
          }

          for (const track of incomingTracks) {
            if (remoteTracksRef.current.has(track.id)) {
              continue;
            }
            remoteTracksRef.current.set(track.id, track);
            aggregate.addTrack(track);

            const handleTrackRemoved = () => {
              if (pcRef.current !== pc) {
                return;
              }
              remoteTracksRef.current.delete(track.id);
              const cleanup = remoteTrackCleanupsRef.current.get(track.id);
              if (cleanup) {
                remoteTrackCleanupsRef.current.delete(track.id);
                cleanup();
              }
              if (remoteStreamRef.current) {
                remoteStreamRef.current.removeTrack(track);
              }
            };

            if (typeof track.addEventListener === "function") {
              track.addEventListener("ended", handleTrackRemoved);
              remoteTrackCleanupsRef.current.set(track.id, () => {
                track.removeEventListener?.("ended", handleTrackRemoved);
              });
            }
          }

          if (mountedRef.current) {
            setRemoteStream(aggregate);
          }
        };

        const handleFailure = () => {
          if (
            !isCurrentSession(session) ||
            pcRef.current !== pc ||
            isPeerClosed(pc)
          ) {
            return;
          }
          if (session.iceRestartInProgress) {
            // Coalesce duplicate iceConnectionState + connectionState failures
            // belonging to the same recovery attempt.
            return;
          }
          if (!session.iceRetried && !session.isPolite) {
            session.iceRetried = true;
            session.iceRestartInProgress = true;
            updateCallState("reconnecting");
            void sendOfferRef.current(session, pc, { iceRestart: true });
            return;
          }
          updateCallState("failed");
        };

        pc.oniceconnectionstatechange = () => {
          if (
            !isCurrentSession(session) ||
            pcRef.current !== pc ||
            isPeerClosed(pc)
          ) {
            return;
          }
          const state = pc.iceConnectionState;
          if (state === "connected" || state === "completed") {
            session.iceRetried = false;
            session.iceRestartInProgress = false;
            // Prefer aggregate connectionState when DTLS is still connecting.
            if (
              typeof pc.connectionState !== "string" ||
              pc.connectionState === "new" ||
              pc.connectionState === "connected"
            ) {
              updateCallState("connected");
            }
          } else if (state === "checking") {
            if (session.iceRestartInProgress && !session.offerInFlight) {
              session.iceRestartInProgress = false;
            }
            if (!session.iceRetried) {
              updateCallState("connecting");
            }
          } else if (state === "disconnected") {
            updateCallState("reconnecting");
          } else if (state === "failed") {
            handleFailure();
          } else if (state === "closed") {
            updateCallState("disconnected");
          }
        };

        pc.onconnectionstatechange = () => {
          if (
            !isCurrentSession(session) ||
            pcRef.current !== pc ||
            isPeerClosed(pc)
          ) {
            return;
          }
          const state = pc.connectionState;
          if (state === "connected") {
            session.iceRetried = false;
            session.iceRestartInProgress = false;
            updateCallState("connected");
          } else if (state === "connecting") {
            if (session.iceRestartInProgress && !session.offerInFlight) {
              session.iceRestartInProgress = false;
            }
            if (!session.iceRetried) {
              updateCallState("connecting");
            }
          } else if (state === "disconnected") {
            updateCallState("reconnecting");
          } else if (state === "failed") {
            handleFailure();
          } else if (state === "closed") {
            updateCallState("disconnected");
          }
        };

        return pc;
      })();

      session.initPcPromise = initPromise;
      try {
        return await initPromise;
      } finally {
        if (session.initPcPromise === initPromise) {
          session.initPcPromise = null;
        }
      }
    },
    [
      attachLocalTracks,
      clearRemoteTrackListeners,
      closePeerConnection,
      invokeAdapter,
      isCurrentSession,
      resolveIceConfig,
      scheduleNegotiation,
      updateCallState,
    ],
  );

  const applyRemoteDescription = useCallback(
    async (
      session: CallSession,
      pc: RTCPeerConnection,
      desc: RTCSessionDescriptionInit,
    ) => {
      const prevUfrags = extractIceUfrags(pc.remoteDescription?.sdp);
      const nextUfrags = extractIceUfrags(desc.sdp);
      for (const oldUfrag of prevUfrags) {
        if (!nextUfrags.has(oldUfrag)) {
          session.staleRemoteUfrags.add(oldUfrag);
        }
      }
      for (const nextUfrag of nextUfrags) {
        session.ignoredOfferUfrags.delete(nextUfrag);
        session.staleRemoteUfrags.delete(nextUfrag);
      }

      await pc.setRemoteDescription(wrapSessionDescription(desc));
    },
    [],
  );

  const handleIncomingSignal = useCallback(
    (session: CallSession, signal: RtcSignal) => {
      if (!isCurrentSession(session)) {
        return;
      }
      if (typeof signal.seq === "number" && signal.seq > session.lastSeq) {
        session.lastSeq = signal.seq;
      }
      if (signal.fromId !== session.remotePeerId) {
        return;
      }
      if (signal.toId && signal.toId !== session.localUserId) {
        return;
      }
      if (!recordProcessedSignalId(session, signal.id)) {
        return;
      }

      // Serialize signaling operations per session so SDP & ICE apply in order.
      session.signalQueue = session.signalQueue.then(async () => {
        if (!isCurrentSession(session)) {
          return;
        }
        try {
          if (signal.kind === "bye") {
            teardownLocal("disconnected");
            return;
          }

          if (signal.kind === "offer") {
            const desc = toSdpInit(signal.payload);
            if (!desc) {
              return;
            }
            let pc = pcRef.current;
            const offerCollision = Boolean(
              pc &&
                (makingOfferRef.current || pc.signalingState !== "stable"),
            );

            if (offerCollision) {
              if (!session.isPolite) {
                // Impolite peer wins glare: ignore colliding remote offer and
                // discard candidates belonging to its ICE generation.
                const ignoredUfrags = extractIceUfrags(desc.sdp);
                for (const ufrag of ignoredUfrags) {
                  session.ignoredOfferUfrags.add(ufrag);
                }
                if (ignoredUfrags.size > 0) {
                  pendingIceRef.current = pendingIceRef.current.filter(
                    (c) =>
                      !c.usernameFragment ||
                      !ignoredUfrags.has(c.usernameFragment),
                  );
                }
                return;
              }
              // Polite peer yields: rollback or recreate cleanly.
              if (pc && pc.signalingState === "have-local-offer") {
                try {
                  await pc.setLocalDescription({ type: "rollback" });
                } catch {
                  closePeerConnection();
                  pc = null;
                }
              } else {
                closePeerConnection();
                pc = null;
              }
            } else if (
              pc &&
              (pc.signalingState === "closed" ||
                hasDifferentDtlsFingerprint(
                  pc.remoteDescription?.sdp,
                  desc.sdp,
                ))
            ) {
              closePeerConnection();
              pc = null;
            }

            if (!isCurrentSession(session)) {
              return;
            }

            pc = pc ?? (await ensurePeerConnection(session));
            if (!pc || !isCurrentSession(session) || pcRef.current !== pc) {
              return;
            }

            updateCallState("connecting");
            await applyRemoteDescription(session, pc, desc);
            if (!isCurrentSession(session) || pcRef.current !== pc) {
              return;
            }

            await flushPendingIce(session, pc);
            if (
              !isCurrentSession(session) ||
              pcRef.current !== pc ||
              isPeerClosed(pc)
            ) {
              return;
            }

            const answer = await pc.createAnswer();
            if (
              !isCurrentSession(session) ||
              pcRef.current !== pc ||
              isPeerClosed(pc)
            ) {
              return;
            }
            await pc.setLocalDescription(answer);
            if (!isCurrentSession(session) || pcRef.current !== pc) {
              return;
            }
            await session.adapter.sendSignal(session.roomId, {
              toId: session.remotePeerId,
              kind: "answer",
              payload: {
                type: answer.type,
                sdp: answer.sdp ?? "",
              },
            });
            return;
          }

          if (signal.kind === "answer") {
            const desc = toSdpInit(signal.payload);
            const pc = pcRef.current;
            if (!desc || !pc || pc.signalingState !== "have-local-offer") {
              return;
            }
            await applyRemoteDescription(session, pc, desc);
            if (!isCurrentSession(session) || pcRef.current !== pc) {
              return;
            }
            if (session.iceRestartInProgress) {
              session.iceRestartInProgress = false;
            }
            await flushPendingIce(session, pc);
            if (
              isCurrentSession(session) &&
              pcRef.current === pc &&
              !isPeerClosed(pc) &&
              session.pendingOfferNeeded &&
              isPeerStable(pc) &&
              !session.offerInFlight
            ) {
              session.pendingOfferNeeded = false;
              void sendOfferRef.current(session, pc);
            }
            return;
          }

          if (isIceSignalKind(signal.kind)) {
            const candidate = toIceCandidateInit(signal.payload);
            if (!candidate) {
              return;
            }
            const ufrag = candidate.usernameFragment;
            if (
              ufrag &&
              (session.ignoredOfferUfrags.has(ufrag) ||
                session.staleRemoteUfrags.has(ufrag))
            ) {
              return;
            }
            const pc = await ensurePeerConnection(session);
            if (
              !pc ||
              !isCurrentSession(session) ||
              pcRef.current !== pc ||
              isPeerClosed(pc)
            ) {
              return;
            }
            if (pc.remoteDescription) {
              const remoteUfrags = extractIceUfrags(pc.remoteDescription.sdp);
              if (ufrag && remoteUfrags.size > 0 && !remoteUfrags.has(ufrag)) {
                pendingIceRef.current.push(candidate);
                return;
              }
              try {
                await pc.addIceCandidate(wrapIceCandidate(candidate));
              } catch (caught) {
                reportError(caught);
              }
            } else {
              pendingIceRef.current.push(candidate);
            }
          }
        } catch (caught) {
          if (isCurrentSession(session)) {
            reportError(caught);
          }
        }
      });
    },
    [
      applyRemoteDescription,
      closePeerConnection,
      ensurePeerConnection,
      flushPendingIce,
      isCurrentSession,
      reportError,
      teardownLocal,
      updateCallState,
    ],
  );

  const start = useCallback(async () => {
    const currentRoomId = latestRef.current.roomId;
    const currentLocalUserId = latestRef.current.localUserId;
    const currentRemotePeerId = latestRef.current.remotePeerId;
    const currentAdapter = latestRef.current.adapter;
    const currentIsPolite = latestRef.current.isPolite;

    if (!currentRoomId || !currentRemotePeerId) {
      return;
    }

    teardownLocal();

    const gen = ++callGenRef.current;
    const session: CallSession = {
      gen,
      roomId: currentRoomId,
      localUserId: currentLocalUserId,
      remotePeerId: currentRemotePeerId,
      adapter: currentAdapter,
      isPolite: currentIsPolite,
      abortController: new AbortController(),
      started: false,
      lastSeq: 0,
      processedSignalIds: new Set<string>(),
      processedSignalOrder: [],
      signalQueue: Promise.resolve(),
      initPcPromise: null,
      offerInFlight: null,
      offerInFlightIsRestart: false,
      negotiationScheduled: false,
      pendingOfferRestart: false,
      pendingOfferNeeded: false,
      iceRestartInProgress: false,
      iceRetried: false,
      ignoredOfferUfrags: new Set<string>(),
      staleRemoteUfrags: new Set<string>(),
    };

    sessionRef.current = session;
    activeRef.current = true;
    if (mountedRef.current) {
      setError(null);
    }
    updateCallState("connecting");

    try {
      const pc = await ensurePeerConnection(session);
      if (!pc || !isCurrentSession(session)) {
        return;
      }

      if (session.adapter.subscribe) {
        const unsub = session.adapter.subscribe(
          session.roomId,
          (sig) => {
            handleIncomingSignal(session, sig);
          },
          {
            userId: session.localUserId,
            afterSeq: session.lastSeq,
            onError: () => {
              if (
                isCurrentSession(session) &&
                pcRef.current?.connectionState !== "connected"
              ) {
                updateCallState("reconnecting");
              }
            },
          },
        );
        if (!isCurrentSession(session)) {
          try {
            unsub();
          } catch {
            // ignore
          }
          return;
        }
        unsubscribeRef.current = unsub;
      } else if (session.adapter.pollSignals) {
        const pollSignalsFn = session.adapter.pollSignals;
        const poll = async () => {
          if (!isCurrentSession(session)) {
            return;
          }
          try {
            const batch = await pollSignalsFn.call(
              session.adapter,
              session.roomId,
              {
                userId: session.localUserId,
                afterSeq: session.lastSeq,
                signal: session.abortController.signal,
              },
            );
            if (!isCurrentSession(session)) {
              return;
            }
            for (const sig of batch) {
              if (
                typeof sig.seq === "number" &&
                sig.seq > session.lastSeq
              ) {
                session.lastSeq = sig.seq;
              }
              handleIncomingSignal(session, sig);
            }
          } catch {
            // Best-effort poll; next tick retries unless torn down.
          } finally {
            if (isCurrentSession(session)) {
              pollTimerRef.current = setTimeout(() => {
                pollTimerRef.current = null;
                void poll();
              }, pollIntervalMs);
            }
          }
        };
        void poll();
      } else {
        throw new Error(
          "RTC signaling adapter must implement subscribe() or pollSignals().",
        );
      }

      if (session.adapter.heartbeat && heartbeatIntervalMs > 0) {
        const heartbeatFn = session.adapter.heartbeat;
        void invokeAdapter(() =>
          heartbeatFn.call(session.adapter, session.roomId, {
            userId: session.localUserId,
          }),
        );
        heartbeatTimerRef.current = setInterval(() => {
          if (isCurrentSession(session)) {
            void invokeAdapter(() =>
              heartbeatFn.call(session.adapter, session.roomId, {
                userId: session.localUserId,
              }),
            );
          }
        }, heartbeatIntervalMs);
      }

      session.started = true;

      if (!isCurrentSession(session)) {
        return;
      }

      // Impolite peer (offerer) initiates negotiation immediately.
      if (!session.isPolite) {
        await sendOfferInternal(session, pc);
      }
    } catch (caught) {
      if (isCurrentSession(session)) {
        teardownLocal("failed");
        reportError(caught);
      }
    }
  }, [
    ensurePeerConnection,
    handleIncomingSignal,
    heartbeatIntervalMs,
    invokeAdapter,
    isCurrentSession,
    pollIntervalMs,
    reportError,
    sendOfferInternal,
    teardownLocal,
    updateCallState,
  ]);

  const hangup = useCallback(() => {
    const prevSession = teardownLocal("idle");
    if (!prevSession) {
      return;
    }

    void invokeAdapter(() =>
      prevSession.adapter.sendSignal(prevSession.roomId, {
        toId: prevSession.remotePeerId,
        kind: "bye",
        payload: {},
      }),
    );
    if (prevSession.adapter.leave) {
      const leaveFn = prevSession.adapter.leave;
      void invokeAdapter(() =>
        leaveFn.call(
          prevSession.adapter,
          prevSession.roomId,
          prevSession.localUserId,
        ),
      );
    }
  }, [invokeAdapter, teardownLocal]);

  const reconnect = useCallback(async () => {
    const session = sessionRef.current;
    const pc = pcRef.current;
    if (
      session &&
      pc &&
      isCurrentSession(session) &&
      !isPeerClosed(pc)
    ) {
      session.iceRetried = false;
      session.iceRestartInProgress = true;
      updateCallState("reconnecting");
      await sendOfferInternal(session, pc, { iceRestart: true });
      return;
    }
    await start();
  }, [isCurrentSession, sendOfferInternal, start, updateCallState]);

  const replaceTrackByKind = useCallback(
    async (kind: "audio" | "video", track: MediaStreamTrack | null) => {
      const pc = pcRef.current;
      if (!pc || isPeerClosed(pc)) {
        return;
      }
      const sender = findSender(pc, kind);
      if (sender) {
        await sender.replaceTrack(track);
        return;
      }
      if (!track) {
        return;
      }
      const newSender = pc.addTrack(
        track,
        latestRef.current.localStream ?? createMediaStream([track]),
      );
      if (newSender) {
        if (kind === "audio") {
          audioSenderRef.current = newSender;
        } else {
          videoSenderRef.current = newSender;
        }
      }
      const session = sessionRef.current;
      if (
        session &&
        isCurrentSession(session) &&
        session.started &&
        (pc.localDescription !== null || pc.remoteDescription !== null)
      ) {
        scheduleNegotiation(session, pc);
      }
    },
    [findSender, isCurrentSession, scheduleNegotiation],
  );

  const replaceVideoTrack = useCallback(
    async (track: MediaStreamTrack | null) => {
      await replaceTrackByKind("video", track);
    },
    [replaceTrackByKind],
  );

  const replaceAudioTrack = useCallback(
    async (track: MediaStreamTrack | null) => {
      await replaceTrackByKind("audio", track);
    },
    [replaceTrackByKind],
  );

  // Track mount lifecycle before auto-start so React 19 StrictMode remounts
  // restore mountedRef.current = true before auto-start invokes start().
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      teardownLocal();
    };
  }, [teardownLocal]);

  // Sync live screenTrack or localStream changes onto an active PeerConnection.
  useEffect(() => {
    const pc = pcRef.current;
    if (!pc || !activeRef.current || isPeerClosed(pc)) {
      return;
    }
    const videoTrack = screenTrack ?? localStream?.getVideoTracks()[0] ?? null;
    const audioTrack = localStream?.getAudioTracks()[0] ?? null;
    void replaceVideoTrack(videoTrack).catch(reportError);
    void replaceAudioTrack(audioTrack).catch(reportError);
  }, [localStream, screenTrack, replaceVideoTrack, replaceAudioTrack, reportError]);

  // Auto-start when enabled and room/peer are available.
  useEffect(() => {
    if (!autoStart) {
      return;
    }
    if (!roomId || !remotePeerId) {
      return;
    }
    void start().catch(reportError);
    return () => {
      hangup();
    };
  }, [autoStart, roomId, localUserId, remotePeerId, adapter, start, hangup, reportError]);

  return {
    callState,
    remoteStream,
    hasTurn,
    isPolite,
    error,
    start,
    hangup,
    reconnect,
    replaceVideoTrack,
    replaceAudioTrack,
  };
}
