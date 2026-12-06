import { useCallback, useEffect, useRef, useState } from "react";

import {
  DEFAULT_ICE_SERVERS,
  hasDifferentDtlsFingerprint,
  isIceSignalKind,
  isPolitePeer,
  toIceCandidateInit,
  toSdpInit,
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

function wrapIceCandidate(init: RTCIceCandidateInit): RTCIceCandidateInit {
  if (typeof RTCIceCandidate === "function") {
    return new RTCIceCandidate(init);
  }
  return init;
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
  const activeRef = useRef(false);
  const mountedRef = useRef(true);
  const makingOfferRef = useRef(false);
  const iceRetriedRef = useRef(false);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const remoteTracksRef = useRef<Map<string, MediaStreamTrack>>(new Map());
  const processedSignalIdsRef = useRef<Set<string>>(new Set());
  const lastSeqRef = useRef(0);
  const signalQueueRef = useRef<Promise<void>>(Promise.resolve());
  const iceConfigRef = useRef<{
    iceServers: RTCIceServer[];
    hasTurn: boolean;
  } | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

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

  const closePeerConnection = useCallback(() => {
    const pc = pcRef.current;
    pcRef.current = null;
    makingOfferRef.current = false;
    pendingIceRef.current = [];
    remoteTracksRef.current.clear();

    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // ignore close errors
      }
    }
    if (mountedRef.current) {
      setRemoteStream(null);
    }
  }, []);

  const stopTransport = useCallback(() => {
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (heartbeatTimerRef.current !== null) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }, []);

  const resolveIceConfig = useCallback(async () => {
    if (latestRef.current.staticIceServers) {
      const hasTurnStatic = latestRef.current.staticIceServers.some((s) => {
        const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
        return urls.some((u) => /^turns?:/i.test(u));
      });
      if (mountedRef.current) {
        setHasTurn(hasTurnStatic);
      }
      return {
        iceServers: latestRef.current.staticIceServers,
        hasTurn: hasTurnStatic,
      };
    }

    if (iceConfigRef.current) {
      return iceConfigRef.current;
    }

    if (latestRef.current.adapter.getIceServers) {
      try {
        const fetched = await latestRef.current.adapter.getIceServers();
        iceConfigRef.current = {
          iceServers:
            fetched.iceServers.length > 0
              ? fetched.iceServers
              : [...DEFAULT_ICE_SERVERS],
          hasTurn: fetched.hasTurn,
        };
        if (mountedRef.current) {
          setHasTurn(fetched.hasTurn);
        }
        return iceConfigRef.current;
      } catch {
        // Fallback to public STUN if TURN issuer is unreachable.
      }
    }

    const fallback = {
      iceServers: [...DEFAULT_ICE_SERVERS],
      hasTurn: false,
    };
    iceConfigRef.current = fallback;
    if (mountedRef.current) {
      setHasTurn(false);
    }
    return fallback;
  }, []);

  const attachLocalTracks = useCallback((pc: RTCPeerConnection) => {
    const stream = latestRef.current.localStream;
    const screen = latestRef.current.screenTrack;
    const audioTrack = stream?.getAudioTracks()[0] ?? null;
    const videoTrack = screen ?? stream?.getVideoTracks()[0] ?? null;

    const existingSenders =
      typeof pc.getSenders === "function" ? pc.getSenders() : [];
    const hasAudioSender = existingSenders.some(
      (s) => s.track?.kind === "audio",
    );
    const hasVideoSender = existingSenders.some(
      (s) => s.track?.kind === "video",
    );

    if (audioTrack && !hasAudioSender) {
      pc.addTrack(audioTrack, stream ?? createMediaStream([audioTrack]));
    }
    if (videoTrack && !hasVideoSender) {
      pc.addTrack(videoTrack, stream ?? createMediaStream([videoTrack]));
    }
  }, []);

  const flushPendingIce = useCallback(async (pc: RTCPeerConnection) => {
    const queued = pendingIceRef.current.splice(0);
    for (const candidate of queued) {
      if (pc.signalingState === "closed") {
        break;
      }
      await pc.addIceCandidate(wrapIceCandidate(candidate));
    }
  }, []);

  const sendOfferInternal = useCallback(
    async (pc: RTCPeerConnection, offerOptions?: RTCOfferOptions) => {
      const peerId = latestRef.current.remotePeerId;
      if (!peerId || isPeerClosed(pc)) {
        return;
      }
      makingOfferRef.current = true;
      updateCallState(offerOptions?.iceRestart ? "reconnecting" : "connecting");
      try {
        const offer = offerOptions
          ? await pc.createOffer(offerOptions)
          : await pc.createOffer();
        if (pcRef.current !== pc || isPeerClosed(pc)) {
          return;
        }
        await pc.setLocalDescription(offer);
        await latestRef.current.adapter.sendSignal(latestRef.current.roomId, {
          toId: peerId,
          kind: "offer",
          payload: {
            type: offer.type,
            sdp: offer.sdp ?? "",
          },
        });
      } catch (caught) {
        reportError(caught);
        updateCallState("failed");
      } finally {
        makingOfferRef.current = false;
      }
    },
    [reportError, updateCallState],
  );

  const ensurePeerConnection = useCallback(async (): Promise<RTCPeerConnection> => {
    if (pcRef.current && pcRef.current.signalingState !== "closed") {
      return pcRef.current;
    }

    const ice = await resolveIceConfig();
    const factory =
      latestRef.current.peerConnectionFactory ??
      ((config: RTCConfiguration) => new RTCPeerConnection(config));

    const pc = factory({ iceServers: ice.iceServers });
    pcRef.current = pc;
    pendingIceRef.current = [];
    remoteTracksRef.current.clear();

    attachLocalTracks(pc);

    pc.onicecandidate = (event) => {
      if (!event.candidate || !latestRef.current.remotePeerId) {
        return;
      }
      const json =
        typeof event.candidate.toJSON === "function"
          ? event.candidate.toJSON()
          : {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid,
              sdpMLineIndex: event.candidate.sdpMLineIndex,
            };
      void Promise.resolve(
        latestRef.current.adapter.sendSignal(latestRef.current.roomId, {
          toId: latestRef.current.remotePeerId,
          kind: "ice",
          payload: {
            candidate: json.candidate ?? "",
            sdpMid: json.sdpMid ?? null,
            sdpMLineIndex: json.sdpMLineIndex ?? null,
          },
        }),
      ).catch(() => {
        // Ignore transient ICE trickle network failures.
      });
    };

    pc.ontrack = (event) => {
      if (pcRef.current !== pc) {
        return;
      }
      if (event.streams && event.streams[0]) {
        for (const track of event.streams[0].getTracks()) {
          remoteTracksRef.current.set(track.id, track);
        }
        if (mountedRef.current) {
          setRemoteStream(event.streams[0]);
        }
        return;
      }
      if (event.track) {
        remoteTracksRef.current.set(event.track.id, event.track);
        const combined = createMediaStream(
          Array.from(remoteTracksRef.current.values()),
        );
        if (mountedRef.current) {
          setRemoteStream(combined);
        }
      }
    };

    const handleFailure = () => {
      if (pcRef.current !== pc || pc.signalingState === "closed") {
        return;
      }
      if (!iceRetriedRef.current && !latestRef.current.isPolite) {
        iceRetriedRef.current = true;
        updateCallState("reconnecting");
        void sendOfferInternal(pc, { iceRestart: true });
        return;
      }
      updateCallState("failed");
    };

    pc.oniceconnectionstatechange = () => {
      if (pcRef.current !== pc || pc.signalingState === "closed") {
        return;
      }
      const state = pc.iceConnectionState;
      if (state === "connected" || state === "completed") {
        iceRetriedRef.current = false;
        updateCallState("connected");
      } else if (state === "checking") {
        updateCallState("connecting");
      } else if (state === "disconnected") {
        updateCallState("reconnecting");
      } else if (state === "failed") {
        handleFailure();
      } else if (state === "closed") {
        updateCallState("disconnected");
      }
    };

    pc.onconnectionstatechange = () => {
      if (pcRef.current !== pc || pc.signalingState === "closed") {
        return;
      }
      const state = pc.connectionState;
      if (state === "connected") {
        iceRetriedRef.current = false;
        updateCallState("connected");
      } else if (state === "connecting") {
        updateCallState("connecting");
      } else if (state === "disconnected") {
        updateCallState("reconnecting");
      } else if (state === "failed") {
        handleFailure();
      } else if (state === "closed") {
        updateCallState("disconnected");
      }
    };

    return pc;
  }, [attachLocalTracks, resolveIceConfig, sendOfferInternal, updateCallState]);

  const handleIncomingSignal = useCallback(
    (signal: RtcSignal) => {
      const peerId = latestRef.current.remotePeerId;
      if (!activeRef.current || !peerId) {
        return;
      }
      if (signal.fromId !== peerId) {
        return;
      }
      if (signal.toId && signal.toId !== latestRef.current.localUserId) {
        return;
      }
      if (processedSignalIdsRef.current.has(signal.id)) {
        return;
      }
      processedSignalIdsRef.current.add(signal.id);
      if (typeof signal.seq === "number" && signal.seq > lastSeqRef.current) {
        lastSeqRef.current = signal.seq;
      }

      // Serialize signaling operations per call so SDP & ICE apply in order.
      signalQueueRef.current = signalQueueRef.current.then(async () => {
        if (!activeRef.current) {
          return;
        }
        try {
          if (signal.kind === "bye") {
            closePeerConnection();
            updateCallState("disconnected");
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
                (makingOfferRef.current ||
                  pc.signalingState !== "stable"),
            );

            if (offerCollision) {
              if (!latestRef.current.isPolite) {
                // Impolite peer wins glare: ignore colliding remote offer.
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
                hasDifferentDtlsFingerprint(pc.remoteDescription?.sdp, desc.sdp))
            ) {
              closePeerConnection();
              pc = null;
            }

            pc = pc ?? (await ensurePeerConnection());
            updateCallState("connecting");
            await pc.setRemoteDescription(wrapSessionDescription(desc));
            await flushPendingIce(pc);

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await latestRef.current.adapter.sendSignal(latestRef.current.roomId, {
              toId: peerId,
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
            await pc.setRemoteDescription(wrapSessionDescription(desc));
            await flushPendingIce(pc);
            return;
          }

          if (isIceSignalKind(signal.kind)) {
            const candidate = toIceCandidateInit(signal.payload);
            if (!candidate) {
              return;
            }
            const pc = await ensurePeerConnection();
            if (pc.remoteDescription) {
              await pc.addIceCandidate(wrapIceCandidate(candidate));
            } else {
              pendingIceRef.current.push(candidate);
            }
          }
        } catch (caught) {
          reportError(caught);
        }
      });
    },
    [
      closePeerConnection,
      ensurePeerConnection,
      flushPendingIce,
      reportError,
      updateCallState,
    ],
  );

  const start = useCallback(async () => {
    const peerId = latestRef.current.remotePeerId;
    if (!latestRef.current.roomId || !peerId) {
      return;
    }

    stopTransport();
    closePeerConnection();
    setError(null);
    activeRef.current = true;
    iceRetriedRef.current = false;
    updateCallState("connecting");

    const pc = await ensurePeerConnection();
    if (!activeRef.current) {
      return;
    }

    const currentAdapter = latestRef.current.adapter;
    if (currentAdapter.subscribe) {
      unsubscribeRef.current = currentAdapter.subscribe(
        latestRef.current.roomId,
        handleIncomingSignal,
        {
          userId: latestRef.current.localUserId,
          afterSeq: lastSeqRef.current,
          onError: () => {
            if (activeRef.current && pcRef.current?.connectionState !== "connected") {
              updateCallState("reconnecting");
            }
          },
        },
      );
    } else if (currentAdapter.pollSignals) {
      const poll = async () => {
        if (!activeRef.current || !currentAdapter.pollSignals) {
          return;
        }
        try {
          const batch = await currentAdapter.pollSignals(
            latestRef.current.roomId,
            {
              userId: latestRef.current.localUserId,
              afterSeq: lastSeqRef.current,
            },
          );
          for (const sig of batch) {
            handleIncomingSignal(sig);
          }
        } catch {
          // Best-effort poll; next tick retries.
        }
      };
      void poll();
      pollTimerRef.current = setInterval(() => {
        void poll();
      }, pollIntervalMs);
    }

    if (currentAdapter.heartbeat && heartbeatIntervalMs > 0) {
      void Promise.resolve(
        currentAdapter.heartbeat(latestRef.current.roomId, {
          userId: latestRef.current.localUserId,
        }),
      ).catch(() => {});
      heartbeatTimerRef.current = setInterval(() => {
        if (activeRef.current && currentAdapter.heartbeat) {
          void Promise.resolve(
            currentAdapter.heartbeat(latestRef.current.roomId, {
              userId: latestRef.current.localUserId,
            }),
          ).catch(() => {});
        }
      }, heartbeatIntervalMs);
    }

    // Impolite peer (offerer) initiates negotiation immediately.
    if (!latestRef.current.isPolite) {
      await sendOfferInternal(pc);
    }
  }, [
    closePeerConnection,
    ensurePeerConnection,
    handleIncomingSignal,
    heartbeatIntervalMs,
    pollIntervalMs,
    sendOfferInternal,
    stopTransport,
    updateCallState,
  ]);

  const hangup = useCallback(() => {
    const wasActive = activeRef.current;
    activeRef.current = false;
    stopTransport();

    const peerId = latestRef.current.remotePeerId;
    if (wasActive && peerId) {
      void Promise.resolve(
        latestRef.current.adapter.sendSignal(latestRef.current.roomId, {
          toId: peerId,
          kind: "bye",
          payload: {},
        }),
      ).catch(() => {});
    }
    if (wasActive && latestRef.current.adapter.leave) {
      void Promise.resolve(
        latestRef.current.adapter.leave(
          latestRef.current.roomId,
          latestRef.current.localUserId,
        ),
      ).catch(() => {});
    }

    closePeerConnection();
    updateCallState("idle");
  }, [closePeerConnection, stopTransport, updateCallState]);

  const reconnect = useCallback(async () => {
    const pc = pcRef.current;
    if (pc && activeRef.current && pc.signalingState !== "closed") {
      iceRetriedRef.current = false;
      updateCallState("reconnecting");
      await sendOfferInternal(pc, { iceRestart: true });
      return;
    }
    await start();
  }, [sendOfferInternal, start, updateCallState]);

  const replaceVideoTrack = useCallback(
    async (track: MediaStreamTrack | null) => {
      const pc = pcRef.current;
      if (!pc || pc.signalingState === "closed") {
        return;
      }
      const senders = typeof pc.getSenders === "function" ? pc.getSenders() : [];
      const videoSender = senders.find((s) => s.track?.kind === "video");
      if (videoSender) {
        await videoSender.replaceTrack(track);
      } else if (track) {
        pc.addTrack(
          track,
          latestRef.current.localStream ?? createMediaStream([track]),
        );
      }
    },
    [],
  );

  const replaceAudioTrack = useCallback(
    async (track: MediaStreamTrack | null) => {
      const pc = pcRef.current;
      if (!pc || pc.signalingState === "closed") {
        return;
      }
      const senders = typeof pc.getSenders === "function" ? pc.getSenders() : [];
      const audioSender = senders.find((s) => s.track?.kind === "audio");
      if (audioSender) {
        await audioSender.replaceTrack(track);
      } else if (track) {
        pc.addTrack(
          track,
          latestRef.current.localStream ?? createMediaStream([track]),
        );
      }
    },
    [],
  );

  // Sync live screenTrack or localStream changes onto an active PeerConnection.
  useEffect(() => {
    const pc = pcRef.current;
    if (!pc || !activeRef.current || pc.signalingState === "closed") {
      return;
    }
    const videoTrack = screenTrack ?? localStream?.getVideoTracks()[0] ?? null;
    const audioTrack = localStream?.getAudioTracks()[0] ?? null;
    void replaceVideoTrack(videoTrack);
    if (audioTrack) {
      void replaceAudioTrack(audioTrack);
    }
  }, [localStream, screenTrack, replaceVideoTrack, replaceAudioTrack]);

  // Auto-start when enabled and room/peer are available.
  useEffect(() => {
    if (!autoStart) {
      return;
    }
    if (!roomId || !remotePeerId) {
      return;
    }
    void start();
    return () => {
      hangup();
    };
  }, [autoStart, roomId, remotePeerId, start, hangup]);

  // Clean unmount teardown.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeRef.current = false;
      stopTransport();
      closePeerConnection();
    };
  }, [closePeerConnection, stopTransport]);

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
