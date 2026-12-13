import { StrictMode } from "react";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  PeerVideo,
  createHttpRtcSignalingAdapter,
  usePeerCall,
  usePeerMedia,
  type IceServersResponse,
  type OutgoingRtcSignal,
  type RtcSignal,
  type RtcSignalingAdapter,
} from "./index";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeTrack(kind: "audio" | "video", id: string, deviceId?: string) {
  const listeners = new Map<string, Set<() => void>>();
  let stopped = false;
  const track = {
    id,
    kind,
    enabled: true,
    readyState: "live",
    get stopped() {
      return stopped;
    },
    stop() {
      stopped = true;
      track.readyState = "ended";
    },
    getSettings() {
      return { deviceId };
    },
    addEventListener(type: string, cb: () => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(cb);
      listeners.set(type, set);
    },
    removeEventListener(type: string, cb: () => void) {
      listeners.get(type)?.delete(cb);
    },
    triggerEnded() {
      stopped = true;
      track.readyState = "ended";
      for (const cb of listeners.get("ended") ?? []) {
        cb();
      }
    },
  };
  return track as unknown as MediaStreamTrack & {
    stopped: boolean;
    triggerEnded: () => void;
  };
}

function createFakeStream(tracks: MediaStreamTrack[]) {
  const list = [...tracks];
  return {
    id: `stream_${Math.random().toString(36).slice(2)}`,
    active: true,
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((t) => t.kind === "audio"),
    getVideoTracks: () => list.filter((t) => t.kind === "video"),
    addTrack: (t: MediaStreamTrack) => {
      list.push(t);
    },
    removeTrack: (t: MediaStreamTrack) => {
      const i = list.indexOf(t);
      if (i >= 0) list.splice(i, 1);
    },
  } as unknown as MediaStream;
}

class MockPeerConnection {
  config: RTCConfiguration;
  signalingState: RTCSignalingState = "stable";
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;

  onicecandidate: ((event: { candidate: RTCIceCandidate | null }) => void) | null = null;
  ontrack: ((event: { track: MediaStreamTrack; streams: MediaStream[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;

  addedIceCandidates: RTCIceCandidateInit[] = [];
  senders: Array<{
    track: MediaStreamTrack | null;
    replaceTrack: ReturnType<typeof vi.fn>;
  }> = [];
  closed = false;
  offerCount = 0;
  answerCount = 0;
  createOfferImpl?: (options?: RTCOfferOptions) => Promise<RTCSessionDescriptionInit>;
  setRemoteDescriptionImpl?: (desc: RTCSessionDescriptionInit) => Promise<void>;
  addIceCandidateImpl?: (candidate: RTCIceCandidateInit) => Promise<void>;
  addTrackImpl?: (track: MediaStreamTrack) => void;

  constructor(config: RTCConfiguration) {
    this.config = config;
  }

  addTrack(track: MediaStreamTrack) {
    this.addTrackImpl?.(track);
    const sender: {
      track: MediaStreamTrack | null;
      replaceTrack: ReturnType<typeof vi.fn>;
    } = {
      track,
      replaceTrack: vi.fn(async (next: MediaStreamTrack | null) => {
        sender.track = next;
      }),
    };
    this.senders.push(sender);
    return sender;
  }

  getSenders() {
    return this.senders;
  }

  async createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    this.offerCount += 1;
    if (this.createOfferImpl) {
      return this.createOfferImpl(options);
    }
    return {
      type: "offer",
      sdp: `v=0\n${options?.iceRestart ? "a=ice-restart:1\n" : ""}a=fingerprint:sha-256 LOCAL_${this.offerCount}\n`,
    };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    this.answerCount += 1;
    return {
      type: "answer",
      sdp: `v=0\na=fingerprint:sha-256 ANSWER_${this.answerCount}\n`,
    };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    if (desc.type === "rollback") {
      this.localDescription = null;
      this.signalingState = "stable";
      return;
    }
    this.localDescription = desc;
    this.signalingState =
      desc.type === "offer" ? "have-local-offer" : "stable";
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    if (this.setRemoteDescriptionImpl) {
      await this.setRemoteDescriptionImpl(desc);
    }
    this.remoteDescription = desc;
    this.signalingState =
      desc.type === "offer" ? "have-remote-offer" : "stable";
  }

  async addIceCandidate(candidate: RTCIceCandidateInit) {
    if (this.addIceCandidateImpl) {
      await this.addIceCandidateImpl(candidate);
    }
    this.addedIceCandidates.push(candidate);
  }

  emitConnectionState(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }

  emitIceConnectionState(state: RTCIceConnectionState) {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }

  emitIceCandidate(candidate: string, usernameFragment?: string) {
    this.onicecandidate?.({
      candidate: {
        candidate,
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment,
        toJSON: () => ({
          candidate,
          sdpMid: "0",
          sdpMLineIndex: 0,
          ...(usernameFragment !== undefined ? { usernameFragment } : {}),
        }),
      } as unknown as RTCIceCandidate,
    });
  }

  emitRemoteTrack(track: MediaStreamTrack, stream: MediaStream) {
    this.ontrack?.({ track, streams: [stream] });
  }

  close() {
    this.closed = true;
    this.signalingState = "closed";
    this.connectionState = "closed";
  }
}

describe("@kitze/rtc-react/react", () => {
  it("manages camera/mic, toggles, device switch, screenshare recovery, and teardown in usePeerMedia", async () => {
    const cam1 = createFakeTrack("video", "v1", "cam-1");
    const cam2 = createFakeTrack("video", "v2", "cam-2");
    const mic1 = createFakeTrack("audio", "a1", "mic-1");
    const screen1 = createFakeTrack("video", "s1");

    const onVideoTrackChange = vi.fn();
    let getUserMediaCalls = 0;

    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        { deviceId: "mic-1", kind: "audioinput", label: "Built-in Mic" },
        { deviceId: "cam-1", kind: "videoinput", label: "FaceTime" },
        { deviceId: "cam-2", kind: "videoinput", label: "USB Cam" },
      ] as MediaDeviceInfo[]),
      getUserMedia: vi.fn(async () => {
        getUserMediaCalls += 1;
        if (getUserMediaCalls === 1) {
          return createFakeStream([mic1, cam1]);
        }
        return createFakeStream([cam2]);
      }),
      getDisplayMedia: vi.fn(async () => createFakeStream([screen1])),
    };

    const { result, unmount } = renderHook(() =>
      usePeerMedia({ mediaDevices, onVideoTrackChange }),
    );

    await act(async () => {
      await result.current.start();
    });

    expect(result.current.hasAudioTrack).toBe(true);
    expect(result.current.hasVideoTrack).toBe(true);
    expect(result.current.videoInputDevices).toHaveLength(2);
    expect(result.current.selectedVideoInputId).toBe("cam-1");

    act(() => {
      result.current.toggleAudio();
      result.current.toggleVideo();
    });
    expect(result.current.audioEnabled).toBe(false);
    expect(result.current.videoEnabled).toBe(false);
    expect(mic1.enabled).toBe(false);
    expect(cam1.enabled).toBe(false);

    // Switch camera device.
    await act(async () => {
      await result.current.switchVideoDevice("cam-2");
    });
    expect(cam1.stopped).toBe(true);
    expect(result.current.selectedVideoInputId).toBe("cam-2");
    expect(onVideoTrackChange).toHaveBeenCalledWith(cam2);

    // Start screen share, then simulate user clicking browser's Stop Sharing button.
    await act(async () => {
      await result.current.startScreenShare();
    });
    expect(result.current.isScreenSharing).toBe(true);
    expect(onVideoTrackChange).toHaveBeenCalledWith(screen1);

    await act(async () => {
      screen1.triggerEnded();
    });
    expect(result.current.isScreenSharing).toBe(false);
    expect(onVideoTrackChange).toHaveBeenLastCalledWith(cam2);

    // Unmount stops all remaining tracks cleanly.
    unmount();
    expect(mic1.stopped).toBe(true);
    expect(cam2.stopped).toBe(true);
  });

  it("buffers ICE candidates before remoteDescription, resolves glare, handles states, and hangs up cleanly", async () => {
    const sent: OutgoingRtcSignal[] = [];
    const peers: MockPeerConnection[] = [];
    let emitSignal: ((sig: RtcSignal) => void) | null = null;

    const adapter: RtcSignalingAdapter = {
      getIceServers: vi.fn(async () => ({
        hasTurn: true,
        iceServers: [
          { urls: ["turn:turn.cloudflare.com:3478"], username: "u", credential: "c" },
        ],
      })),
      sendSignal: vi.fn((_roomId, signal) => {
        sent.push(signal);
      }),
      subscribe: vi.fn((_roomId, onSignal) => {
        emitSignal = onSignal;
        return vi.fn();
      }),
      leave: vi.fn(),
    };

    // Polite peer (bob > alice): waits for offer, buffers early ICE, yields on glare.
    const { result } = renderHook(() =>
      usePeerCall({
        roomId: "room-42",
        localUserId: "bob",
        remotePeerId: "alice",
        adapter,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    expect(result.current.isPolite).toBe(true);
    expect(result.current.callState).toBe("idle");

    await act(async () => {
      await result.current.start();
    });

    expect(result.current.hasTurn).toBe(true);
    expect(result.current.callState).toBe("connecting");
    expect(peers).toHaveLength(1);

    // 1. ICE arrives BEFORE remoteDescription -> must be buffered!
    await act(async () => {
      emitSignal?.({
        id: "sig-ice-1",
        fromId: "alice",
        toId: "bob",
        kind: "ice-candidate",
        payload: { candidate: "candidate:early", sdpMid: "0", sdpMLineIndex: 0 },
      });
    });
    expect(peers[0]?.addedIceCandidates).toHaveLength(0);

    // 2. Simulate glare: polite peer somehow has local offer when remote offer arrives.
    peers[0]!.signalingState = "have-local-offer";

    await act(async () => {
      emitSignal?.({
        id: "sig-offer-1",
        fromId: "alice",
        toId: "bob",
        kind: "offer",
        payload: { type: "offer", sdp: "v=0\na=fingerprint:sha-256 REMOTE\n" },
      });
    });

    // Polite peer rolled back, applied remote offer, flushed buffered ICE, and sent answer!
    await waitFor(() => {
      expect(sent.some((s) => s.kind === "answer")).toBe(true);
    });
    expect(peers[0]?.addedIceCandidates).toHaveLength(1);
    expect(peers[0]?.addedIceCandidates[0]?.candidate).toBe("candidate:early");

    // 3. Remote track & connection state transitions.
    const remoteTrack = createFakeTrack("video", "remote-v1");
    const remoteStream = createFakeStream([remoteTrack]);
    act(() => {
      peers[0]?.emitRemoteTrack(remoteTrack, remoteStream);
      peers[0]?.emitConnectionState("connected");
    });
    expect(result.current.callState).toBe("connected");
    expect(result.current.remoteStream?.getTracks()).toEqual([remoteTrack]);

    act(() => {
      peers[0]?.emitConnectionState("disconnected");
    });
    expect(result.current.callState).toBe("reconnecting");

    act(() => {
      peers[0]?.emitConnectionState("failed");
    });
    expect(result.current.callState).toBe("failed");

    // 4. Hangup sends bye, calls leave, closes RTCPeerConnection, resets to idle.
    act(() => {
      result.current.hangup();
    });
    expect(sent.some((s) => s.kind === "bye")).toBe(true);
    expect(adapter.leave).toHaveBeenCalledWith("room-42", "bob");
    expect(peers[0]?.closed).toBe(true);
    expect(result.current.callState).toBe("idle");
    expect(result.current.remoteStream).toBeNull();
  });

  it("ignores colliding offers on the impolite peer and triggers ICE restart on failure", async () => {
    const sent: OutgoingRtcSignal[] = [];
    const peers: MockPeerConnection[] = [];
    let emitSignal: ((sig: RtcSignal) => void) | null = null;

    const adapter: RtcSignalingAdapter = {
      sendSignal: (_roomId, signal) => {
        sent.push(signal);
      },
      subscribe: (_roomId, onSignal) => {
        emitSignal = onSignal;
        return () => {};
      },
    };

    const { result } = renderHook(() =>
      usePeerCall({
        roomId: "room-99",
        localUserId: "alice",
        remotePeerId: "bob",
        adapter,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    expect(result.current.isPolite).toBe(false);

    await act(async () => {
      await result.current.start();
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.kind).toBe("offer");
    expect(peers[0]?.signalingState).toBe("have-local-offer");

    // Colliding offer from bob -> impolite peer ignores it (does NOT send answer).
    await act(async () => {
      emitSignal?.({
        id: "glare-offer",
        fromId: "bob",
        toId: "alice",
        kind: "offer",
        payload: { type: "offer", sdp: "v=0" },
      });
    });
    expect(sent.some((s) => s.kind === "answer")).toBe(false);

    // First failure on impolite peer triggers one-shot ICE restart offer.
    await act(async () => {
      peers[0]?.emitConnectionState("failed");
    });
    await waitFor(() => {
      expect(sent.filter((s) => s.kind === "offer")).toHaveLength(2);
    });
    expect(result.current.callState).toBe("reconnecting");
  });

  it("binds and cleans up srcObject safely in PeerVideo", () => {
    const stream = createFakeStream([createFakeTrack("video", "pv1")]);
    const playMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(HTMLMediaElement.prototype, "play", {
      configurable: true,
      writable: true,
      value: playMock,
    });

    const { container, rerender, unmount } = render(
      <PeerVideo stream={stream} muted mirror />,
    );

    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video.srcObject).toBe(stream);
    expect(video.muted).toBe(true);
    expect(video.playsInline).toBe(true);
    expect(video.style.transform).toBe("scaleX(-1)");
    expect(playMock).toHaveBeenCalledTimes(1);

    rerender(<PeerVideo stream={null} fallback={<span>No video</span>} />);
    expect(container.textContent).toContain("No video");

    unmount();
    expect(video.srcObject).toBeNull();
  });

  it("prevents concurrent start() and StrictMode from creating orphaned connections or subscriptions", async () => {
    const iceRequests: Array<ReturnType<typeof createDeferred<IceServersResponse>>> = [];
    const peers: MockPeerConnection[] = [];
    let activeSubscriptions = 0;
    const heartbeat = vi.fn();

    const adapter: RtcSignalingAdapter = {
      getIceServers: vi.fn(() => {
        const d = createDeferred<IceServersResponse>();
        iceRequests.push(d);
        return d.promise;
      }),
      sendSignal: vi.fn(),
      subscribe: vi.fn(() => {
        activeSubscriptions += 1;
        return () => {
          activeSubscriptions -= 1;
        };
      }),
      heartbeat,
    };

    const { result, unmount } = renderHook(() =>
      usePeerCall({
        roomId: "room-race",
        localUserId: "bob",
        remotePeerId: "alice",
        adapter,
        heartbeatIntervalMs: 1_000,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.start();
      p2 = result.current.start();
    });

    expect(iceRequests).toHaveLength(2);
    await act(async () => {
      iceRequests[0]!.resolve({ hasTurn: false, iceServers: [] });
      iceRequests[1]!.resolve({ hasTurn: false, iceServers: [] });
      await Promise.all([p1, p2]);
    });

    expect(peers.filter((p) => !p.closed)).toHaveLength(1);
    expect(activeSubscriptions).toBe(1);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    unmount();

    // Repeat under React 19 <StrictMode> with autoStart
    const strictIceRequests: Array<ReturnType<typeof createDeferred<IceServersResponse>>> = [];
    const strictPeers: MockPeerConnection[] = [];
    let strictSubs = 0;
    const strictHeartbeat = vi.fn();
    const strictAdapter: RtcSignalingAdapter = {
      getIceServers: vi.fn(() => {
        const d = createDeferred<IceServersResponse>();
        strictIceRequests.push(d);
        return d.promise;
      }),
      sendSignal: vi.fn(),
      subscribe: vi.fn(() => {
        strictSubs += 1;
        return () => {
          strictSubs -= 1;
        };
      }),
      heartbeat: strictHeartbeat,
    };

    const strictHook = renderHook(
      () =>
        usePeerCall({
          roomId: "room-strict",
          localUserId: "bob",
          remotePeerId: "alice",
          adapter: strictAdapter,
          autoStart: true,
          peerConnectionFactory: (cfg) => {
            const pc = new MockPeerConnection(cfg);
            strictPeers.push(pc);
            return pc as unknown as RTCPeerConnection;
          },
        }),
      { wrapper: StrictMode },
    );

    await act(async () => {
      for (const req of strictIceRequests) {
        req.resolve({ hasTurn: false, iceServers: [] });
      }
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(strictPeers.filter((p) => !p.closed)).toHaveLength(1);
    });
    expect(strictSubs).toBe(1);
    expect(strictHeartbeat).toHaveBeenCalledTimes(1);
    strictHook.unmount();
  });

  it("aborts and prevents connection creation when hung up or unmounted during ICE resolution", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const ice1 = createDeferred<IceServersResponse>();
    const ice2 = createDeferred<IceServersResponse>();
    const peers: MockPeerConnection[] = [];
    const subscribe = vi.fn(() => vi.fn());

    let callCount = 0;
    const adapter: RtcSignalingAdapter = {
      getIceServers: vi.fn((signal) => {
        signals.push(signal);
        callCount += 1;
        return callCount === 1 ? ice1.promise : ice2.promise;
      }),
      sendSignal: vi.fn(),
      subscribe,
    };

    const { result, unmount } = renderHook(() =>
      usePeerCall({
        roomId: "room-abort",
        localUserId: "alice",
        remotePeerId: "bob",
        adapter,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    // Hangup during pending ICE
    let start1!: Promise<void>;
    act(() => {
      start1 = result.current.start();
    });
    act(() => {
      result.current.hangup();
    });
    expect(signals[0]?.aborted).toBe(true);

    await act(async () => {
      ice1.resolve({ hasTurn: false, iceServers: [] });
      await start1;
    });
    expect(peers).toHaveLength(0);
    expect(subscribe).not.toHaveBeenCalled();

    // Unmount during pending ICE
    let start2!: Promise<void>;
    act(() => {
      start2 = result.current.start();
    });
    unmount();
    expect(signals[1]?.aborted).toBe(true);

    await act(async () => {
      ice2.resolve({ hasTurn: false, iceServers: [] });
      await start2;
    });
    expect(peers).toHaveLength(0);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("sends bye and leave to the previous room/peer/adapter when autoStart switches rooms", async () => {
    const sentA: Array<{ roomId: string; signal: OutgoingRtcSignal }> = [];
    const sentB: Array<{ roomId: string; signal: OutgoingRtcSignal }> = [];
    const leaveA = vi.fn();
    const leaveB = vi.fn();

    const adapterA: RtcSignalingAdapter = {
      sendSignal: vi.fn((roomId, signal) => {
        sentA.push({ roomId, signal });
      }),
      subscribe: vi.fn(() => vi.fn()),
      leave: leaveA,
    };
    const adapterB: RtcSignalingAdapter = {
      sendSignal: vi.fn((roomId, signal) => {
        sentB.push({ roomId, signal });
      }),
      subscribe: vi.fn(() => vi.fn()),
      leave: leaveB,
    };

    const { rerender, unmount } = renderHook(
      ({
        roomId,
        remotePeerId,
        adapter,
      }: {
        roomId: string;
        remotePeerId: string;
        adapter: RtcSignalingAdapter;
      }) =>
        usePeerCall({
          roomId,
          localUserId: "bob",
          remotePeerId,
          adapter,
          autoStart: true,
          peerConnectionFactory: (cfg) =>
            new MockPeerConnection(cfg) as unknown as RTCPeerConnection,
        }),
      {
        initialProps: {
          roomId: "room-A",
          remotePeerId: "peer-A",
          adapter: adapterA,
        },
      },
    );

    await waitFor(() => {
      expect(adapterA.subscribe).toHaveBeenCalledTimes(1);
    });

    rerender({
      roomId: "room-B",
      remotePeerId: "peer-B",
      adapter: adapterB,
    });

    await waitFor(() => {
      expect(adapterB.subscribe).toHaveBeenCalledTimes(1);
    });

    expect(
      sentA.filter(
        (s) =>
          s.roomId === "room-A" &&
          s.signal.kind === "bye" &&
          s.signal.toId === "peer-A",
      ),
    ).toHaveLength(1);
    expect(leaveA).toHaveBeenCalledTimes(1);
    expect(leaveA).toHaveBeenCalledWith("room-A", "bob");

    expect(sentB.filter((s) => s.signal.kind === "bye")).toHaveLength(0);
    expect(leaveB).not.toHaveBeenCalled();

    unmount();
  });

  it("scopes cursors, deduplication, and signal queues per session across room switches", async () => {
    const peers: MockPeerConnection[] = [];
    const afterSeqs: Array<{ roomId: string; afterSeq?: number }> = [];
    const emitters = new Map<string, (sig: RtcSignal) => void>();
    const sent: Array<{ roomId: string; signal: OutgoingRtcSignal }> = [];
    const blockRoomAOffer = createDeferred<void>();

    const adapter: RtcSignalingAdapter = {
      sendSignal: vi.fn((roomId, signal) => {
        sent.push({ roomId, signal });
      }),
      subscribe: vi.fn((roomId, onSignal, opts) => {
        afterSeqs.push({ roomId, afterSeq: opts?.afterSeq });
        emitters.set(roomId, onSignal);
        return vi.fn();
      }),
    };

    const { rerender, unmount } = renderHook(
      ({ roomId }: { roomId: string }) =>
        usePeerCall({
          roomId,
          localUserId: "bob",
          remotePeerId: "alice",
          adapter,
          autoStart: true,
          peerConnectionFactory: (cfg) => {
            const pc = new MockPeerConnection(cfg);
            if (peers.length === 0) {
              pc.setRemoteDescriptionImpl = async () => {
                await blockRoomAOffer.promise;
              };
            }
            peers.push(pc);
            return pc as unknown as RTCPeerConnection;
          },
        }),
      { initialProps: { roomId: "room-A" } },
    );

    await waitFor(() => {
      expect(emitters.has("room-A")).toBe(true);
    });

    // Deliver seq 500 with id "shared-id" in room A (paused inside setRemoteDescription)
    act(() => {
      emitters.get("room-A")?.({
        seq: 500,
        id: "shared-id",
        fromId: "alice",
        toId: "bob",
        kind: "offer",
        payload: { type: "offer", sdp: "v=0\na=fingerprint:sha-256 ROOM_A\n" },
      });
    });

    // Switch to room B before room A's queued offer resolves
    rerender({ roomId: "room-B" });
    await waitFor(() => {
      expect(emitters.has("room-B")).toBe(true);
    });

    // Room B MUST start with afterSeq=0, not 500
    expect(afterSeqs[1]).toEqual({ roomId: "room-B", afterSeq: 0 });

    // Resolve room A's delayed queue operation — must NOT send an answer or touch room B
    await act(async () => {
      blockRoomAOffer.resolve();
      await Promise.resolve();
    });
    expect(sent.filter((s) => s.signal.kind === "answer")).toHaveLength(0);

    // Deliver seq 1 with the SAME signal id "shared-id" in room B -> must be processed!
    await act(async () => {
      emitters.get("room-B")?.({
        seq: 1,
        id: "shared-id",
        fromId: "alice",
        toId: "bob",
        kind: "offer",
        payload: { type: "offer", sdp: "v=0\na=fingerprint:sha-256 ROOM_B\n" },
      });
    });

    await waitFor(() => {
      expect(
        sent.some((s) => s.roomId === "room-B" && s.signal.kind === "answer"),
      ).toBe(true);
    });

    unmount();
  });

  it("stops tracks from pending media acquisitions after stop/unmount and resolves reverse-order device switches", async () => {
    const startDeferred = createDeferred<MediaStream>();
    const switch1 = createDeferred<MediaStream>();
    const switch2 = createDeferred<MediaStream>();
    const screenDeferred = createDeferred<MediaStream>();

    const staleStartTrack = createFakeTrack("video", "stale-start");
    const cam1 = createFakeTrack("video", "cam1", "c1");
    const cam2 = createFakeTrack("video", "cam2", "c2");
    const cam3 = createFakeTrack("video", "cam3", "c3");
    const staleScreenTrack = createFakeTrack("video", "stale-screen");

    const onVideoTrackChange = vi.fn();
    let gumCalls = 0;

    const mediaDevices = {
      enumerateDevices: vi.fn(async () => []),
      getUserMedia: vi.fn(() => {
        gumCalls += 1;
        if (gumCalls === 1) return startDeferred.promise;
        if (gumCalls === 2) return Promise.resolve(createFakeStream([cam1]));
        if (gumCalls === 3) return switch1.promise;
        return switch2.promise;
      }),
      getDisplayMedia: vi.fn(() => screenDeferred.promise),
    };

    const { result, unmount } = renderHook(() =>
      usePeerMedia({ mediaDevices, onVideoTrackChange }),
    );

    // 1. start() interrupted by stop()
    let startPromise!: Promise<MediaStream | null>;
    act(() => {
      startPromise = result.current.start();
    });
    expect(result.current.isAcquiring).toBe(true);

    act(() => {
      result.current.stop();
    });
    expect(result.current.isAcquiring).toBe(false);

    await act(async () => {
      startDeferred.resolve(createFakeStream([staleStartTrack]));
      expect(await startPromise).toBeNull();
    });
    expect(staleStartTrack.stopped).toBe(true);
    expect(result.current.localStream).toBeNull();

    // 2. Start cleanly, then run two overlapping video device switches resolving out-of-order
    await act(async () => {
      await result.current.start();
    });

    let sw1!: Promise<MediaStreamTrack | null>;
    let sw2!: Promise<MediaStreamTrack | null>;
    act(() => {
      sw1 = result.current.switchVideoDevice("c2");
      sw2 = result.current.switchVideoDevice("c3");
    });

    // Newer switch (c3) resolves FIRST
    await act(async () => {
      switch2.resolve(createFakeStream([cam3]));
      expect(await sw2).toBe(cam3);
    });
    expect(result.current.selectedVideoInputId).toBe("c3");
    expect(onVideoTrackChange).toHaveBeenCalledWith(cam3);

    // Older switch (c2) resolves SECOND -> must be discarded and stopped
    await act(async () => {
      switch1.resolve(createFakeStream([cam2]));
      expect(await sw1).toBeNull();
    });
    expect(cam2.stopped).toBe(true);
    expect(result.current.selectedVideoInputId).toBe("c3");
    expect(onVideoTrackChange).toHaveBeenCalledTimes(1);

    // 3. Pending screen share interrupted by unmount
    let screenPromise!: Promise<MediaStreamTrack | null>;
    act(() => {
      screenPromise = result.current.startScreenShare();
    });
    unmount();

    await act(async () => {
      screenDeferred.resolve(createFakeStream([staleScreenTrack]));
      expect(await screenPromise).toBeNull();
    });
    expect(staleScreenTrack.stopped).toBe(true);
  });

  it("updates active usePeerCall senders when switching devices in usePeerMedia without manual callbacks", async () => {
    const mic1 = createFakeTrack("audio", "m1", "mic-1");
    const mic2 = createFakeTrack("audio", "m2", "mic-2");
    const cam1 = createFakeTrack("video", "v1", "cam-1");
    const cam2 = createFakeTrack("video", "v2", "cam-2");

    let gumCall = 0;
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => []),
      getUserMedia: vi.fn(async () => {
        gumCall += 1;
        if (gumCall === 1) return createFakeStream([mic1, cam1]);
        if (gumCall === 2) return createFakeStream([mic2]);
        return createFakeStream([cam2]);
      }),
      getDisplayMedia: vi.fn(),
    };

    const peers: MockPeerConnection[] = [];
    const adapter: RtcSignalingAdapter = {
      sendSignal: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
    };

    const { result } = renderHook(() => {
      const media = usePeerMedia({ mediaDevices });
      const call = usePeerCall({
        roomId: "room-sync",
        localUserId: "alice",
        remotePeerId: "bob",
        adapter,
        localStream: media.localStream,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      });
      return { media, call };
    });

    await act(async () => {
      await result.current.media.start();
    });
    await act(async () => {
      await result.current.call.start();
    });

    const pc = peers[0]!;
    expect(pc.senders).toHaveLength(2);

    await act(async () => {
      await result.current.media.switchAudioDevice("mic-2");
    });
    await waitFor(() => {
      expect(pc.senders[0]?.track).toBe(mic2);
    });

    await act(async () => {
      await result.current.media.switchVideoDevice("cam-2");
    });
    await waitFor(() => {
      expect(pc.senders[1]?.track).toBe(cam2);
    });
    expect(pc.senders).toHaveLength(2);
  });

  it("renegotiates automatically when adding a new track after initial negotiation and reuses senders after null replacement", async () => {
    const sent: OutgoingRtcSignal[] = [];
    const peers: MockPeerConnection[] = [];
    let emitSignal: ((sig: RtcSignal) => void) | null = null;

    const adapter: RtcSignalingAdapter = {
      sendSignal: (_roomId, signal) => {
        sent.push(signal);
      },
      subscribe: (_roomId, onSignal) => {
        emitSignal = onSignal;
        return () => {};
      },
    };

    const mic1 = createFakeTrack("audio", "a1");
    const mic2 = createFakeTrack("audio", "a2");
    const cam1 = createFakeTrack("video", "v1");
    const cam2 = createFakeTrack("video", "v2");

    const { result, rerender } = renderHook(
      ({ localStream }: { localStream: MediaStream | null }) =>
        usePeerCall({
          roomId: "room-reneg",
          localUserId: "alice",
          remotePeerId: "bob",
          adapter,
          localStream,
          peerConnectionFactory: (cfg) => {
            const pc = new MockPeerConnection(cfg);
            peers.push(pc);
            return pc as unknown as RTCPeerConnection;
          },
        }),
      { initialProps: { localStream: createFakeStream([mic1]) as MediaStream | null } },
    );

    await act(async () => {
      await result.current.start();
    });
    // Complete initial audio-only offer/answer handshake
    await act(async () => {
      emitSignal?.({
        id: "ans-1",
        fromId: "bob",
        toId: "alice",
        kind: "answer",
        payload: { type: "answer", sdp: "v=0\na=fingerprint:sha-256 BOB\n" },
      });
    });

    const pc = peers[0]!;
    expect(pc.signalingState).toBe("stable");
    expect(pc.senders).toHaveLength(1);
    expect(sent.filter((s) => s.kind === "offer")).toHaveLength(1);

    // Attach video after initial negotiation -> must addTrack AND send renegotiation offer!
    await act(async () => {
      await result.current.replaceVideoTrack(cam1);
    });
    await waitFor(() => {
      expect(sent.filter((s) => s.kind === "offer")).toHaveLength(2);
    });
    expect(pc.senders).toHaveLength(2);

    // Remove BOTH audio and video via localStream=null -> audio and video senders receive replaceTrack(null)
    rerender({ localStream: null });
    await waitFor(() => {
      expect(pc.senders[0]?.track).toBeNull();
      expect(pc.senders[1]?.track).toBeNull();
    });

    // Reattach new audio & video tracks -> must reuse original senders without growing sender count!
    rerender({ localStream: createFakeStream([mic2, cam2]) });
    await waitFor(() => {
      expect(pc.senders[0]?.track).toBe(mic2);
      expect(pc.senders[1]?.track).toBe(cam2);
    });
    expect(pc.senders).toHaveLength(2);
  });

  it("continues processing remaining buffered ICE candidates and sends answer when one candidate fails", async () => {
    const sent: OutgoingRtcSignal[] = [];
    const errors: Error[] = [];
    const peers: MockPeerConnection[] = [];
    let emitSignal: ((sig: RtcSignal) => void) | null = null;

    const adapter: RtcSignalingAdapter = {
      sendSignal: (_roomId, signal) => {
        sent.push(signal);
      },
      subscribe: (_roomId, onSignal) => {
        emitSignal = onSignal;
        return () => {};
      },
    };

    const { result } = renderHook(() =>
      usePeerCall({
        roomId: "room-ice-err",
        localUserId: "bob",
        remotePeerId: "alice",
        adapter,
        onError: (e) => errors.push(e),
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          let attempt = 0;
          pc.addIceCandidateImpl = async () => {
            attempt += 1;
            if (attempt === 1) {
              throw new Error("stale candidate rejected");
            }
          };
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    await act(async () => {
      for (const idx of [1, 2, 3]) {
        emitSignal?.({
          id: `ice-${idx}`,
          fromId: "alice",
          toId: "bob",
          kind: "ice",
          payload: { candidate: `candidate:${idx}`, sdpMid: "0", sdpMLineIndex: 0 },
        });
      }
      emitSignal?.({
        id: "offer-1",
        fromId: "alice",
        toId: "bob",
        kind: "offer",
        payload: { type: "offer", sdp: "v=0\na=fingerprint:sha-256 ALICE\n" },
      });
    });

    await waitFor(() => {
      expect(sent.some((s) => s.kind === "answer")).toBe(true);
    });
    expect(errors).toHaveLength(1);
    expect(peers[0]?.addedIceCandidates.map((c) => c.candidate)).toEqual([
      "candidate:2",
      "candidate:3",
    ]);
  });

  it("handles initialization failures cleanly without leaving stuck connecting state or unhandled rejections", async () => {
    const adapter1: RtcSignalingAdapter = {
      sendSignal: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
    };

    // 1. Factory throws
    const hook1 = renderHook(() =>
      usePeerCall({
        roomId: "room-fail-1",
        localUserId: "alice",
        remotePeerId: "bob",
        adapter: adapter1,
        autoStart: true,
        peerConnectionFactory: () => {
          throw new Error("factory boom");
        },
      }),
    );
    await waitFor(() => {
      expect(hook1.result.current.callState).toBe("failed");
    });
    expect(hook1.result.current.error?.message).toBe("factory boom");
    hook1.unmount();

    // 2. addTrack throws -> closes created PC and transitions to failed
    const peers2: MockPeerConnection[] = [];
    const hook2 = renderHook(() =>
      usePeerCall({
        roomId: "room-fail-2",
        localUserId: "alice",
        remotePeerId: "bob",
        adapter: adapter1,
        localStream: createFakeStream([createFakeTrack("audio", "a1")]),
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          pc.addTrackImpl = () => {
            throw new Error("addTrack boom");
          };
          peers2.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );
    await act(async () => {
      await hook2.result.current.start();
    });
    expect(hook2.result.current.callState).toBe("failed");
    expect(hook2.result.current.error?.message).toBe("addTrack boom");
    expect(peers2[0]?.closed).toBe(true);
    hook2.unmount();

    // 3. subscribe throws -> closes PC and transitions to failed
    const peers3: MockPeerConnection[] = [];
    const adapter3: RtcSignalingAdapter = {
      sendSignal: vi.fn(),
      subscribe: () => {
        throw new Error("subscribe boom");
      },
    };
    const hook3 = renderHook(() =>
      usePeerCall({
        roomId: "room-fail-3",
        localUserId: "alice",
        remotePeerId: "bob",
        adapter: adapter3,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers3.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );
    await act(async () => {
      await hook3.result.current.start();
    });
    expect(hook3.result.current.callState).toBe("failed");
    expect(hook3.result.current.error?.message).toBe("subscribe boom");
    expect(peers3[0]?.closed).toBe(true);
    hook3.unmount();
  });

  it("preserves ICE usernameFragment and filters stale and ignored-glare candidates", async () => {
    const sent: OutgoingRtcSignal[] = [];
    const peers: MockPeerConnection[] = [];
    let emitSignal: ((sig: RtcSignal) => void) | null = null;

    const adapter: RtcSignalingAdapter = {
      sendSignal: (_roomId, signal) => {
        sent.push(signal);
      },
      subscribe: (_roomId, onSignal) => {
        emitSignal = onSignal;
        return () => {};
      },
    };

    const { result } = renderHook(() =>
      usePeerCall({
        roomId: "room-ufrag",
        localUserId: "alice",
        remotePeerId: "bob",
        adapter,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    // Outgoing ICE preserves usernameFragment
    act(() => {
      peers[0]?.emitIceCandidate("candidate:local", "local-ufrag-1");
    });
    expect(sent.find((s) => s.kind === "ice")?.payload).toEqual({
      candidate: "candidate:local",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "local-ufrag-1",
    });

    // Colliding glare offer from bob with ufrag "glare-ufrag" is ignored by impolite alice
    await act(async () => {
      emitSignal?.({
        id: "glare-offer",
        fromId: "bob",
        toId: "alice",
        kind: "offer",
        payload: {
          type: "offer",
          sdp: "v=0\na=ice-ufrag:glare-ufrag\n",
        },
      });
      // Candidate belonging to ignored glare offer must be discarded!
      emitSignal?.({
        id: "glare-ice",
        fromId: "bob",
        toId: "alice",
        kind: "ice",
        payload: {
          candidate: "candidate:glare",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: "glare-ufrag",
        },
      });
    });

    // Answer arrives for generation 1 ("ufrag-1")
    await act(async () => {
      emitSignal?.({
        id: "ans-gen1",
        fromId: "bob",
        toId: "alice",
        kind: "answer",
        payload: {
          type: "answer",
          sdp: "v=0\na=ice-ufrag:ufrag-1\n",
        },
      });
    });
    expect(peers[0]?.addedIceCandidates).toHaveLength(0);

    // Now an ICE restart happens: candidate for "ufrag-2" arrives BEFORE "ufrag-2" answer!
    await act(async () => {
      await result.current.reconnect();
    });
    await act(async () => {
      emitSignal?.({
        id: "ice-gen2-early",
        fromId: "bob",
        toId: "alice",
        kind: "ice",
        payload: {
          candidate: "candidate:gen2",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: "ufrag-2",
        },
      });
    });
    // Still buffered while remoteDescription is ufrag-1
    expect(peers[0]?.addedIceCandidates).toHaveLength(0);

    // Answer for generation 2 arrives -> flushes ufrag-2 candidate and marks ufrag-1 stale
    await act(async () => {
      emitSignal?.({
        id: "ans-gen2",
        fromId: "bob",
        toId: "alice",
        kind: "answer",
        payload: {
          type: "answer",
          sdp: "v=0\na=ice-ufrag:ufrag-2\n",
        },
      });
      // Late old-generation candidate must be discarded!
      emitSignal?.({
        id: "ice-gen1-late",
        fromId: "bob",
        toId: "alice",
        kind: "ice",
        payload: {
          candidate: "candidate:gen1-late",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: "ufrag-1",
        },
      });
    });

    await waitFor(() => {
      expect(peers[0]?.addedIceCandidates.map((c) => c.candidate)).toEqual([
        "candidate:gen2",
      ]);
    });
  });

  it("coalesces duplicate ice+connection failure events and serializes concurrent offer creation", async () => {
    const sent: OutgoingRtcSignal[] = [];
    const peers: MockPeerConnection[] = [];
    const restartOfferDeferred = createDeferred<RTCSessionDescriptionInit>();

    const adapter: RtcSignalingAdapter = {
      sendSignal: (_roomId, signal) => {
        sent.push(signal);
      },
      subscribe: () => () => {},
    };

    const { result } = renderHook(() =>
      usePeerCall({
        roomId: "room-coalesce",
        localUserId: "alice",
        remotePeerId: "bob",
        adapter,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          pc.createOfferImpl = async (opts) => {
            if (opts?.iceRestart) {
              return restartOfferDeferred.promise;
            }
            return { type: "offer", sdp: "v=0\na=fingerprint:sha-256 INIT\n" };
          };
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    await act(async () => {
      await result.current.start();
    });
    expect(sent.filter((s) => s.kind === "offer")).toHaveLength(1);

    // Emit ICE failed and aggregate connection failed back-to-back while restart createOffer is pending
    // Plus invoke reconnect() twice concurrently!
    let r1!: Promise<void>;
    let r2!: Promise<void>;
    act(() => {
      peers[0]?.emitIceConnectionState("failed");
      peers[0]?.emitConnectionState("failed");
      r1 = result.current.reconnect();
      r2 = result.current.reconnect();
    });

    expect(result.current.callState).toBe("reconnecting");

    await act(async () => {
      restartOfferDeferred.resolve({
        type: "offer",
        sdp: "v=0\na=ice-restart:1\n",
      });
      await Promise.all([r1, r2]);
    });

    // Exactly ONE restart offer was created and sent (total offers = 1 initial + 1 restart = 2)
    expect(sent.filter((s) => s.kind === "offer")).toHaveLength(2);
    expect(result.current.callState).toBe("reconnecting");
  });

  it("stops transport, timers, and ignores late signals after receiving bye", async () => {
    vi.useFakeTimers();
    try {
      const peers: MockPeerConnection[] = [];
      let emitSignal: ((sig: RtcSignal) => void) | null = null;
      const unsub = vi.fn();
      const heartbeat = vi.fn();

      const adapter: RtcSignalingAdapter = {
        sendSignal: vi.fn(),
        subscribe: (_roomId, onSignal) => {
          emitSignal = onSignal;
          return unsub;
        },
        heartbeat,
      };

      const { result } = renderHook(() =>
        usePeerCall({
          roomId: "room-bye",
          localUserId: "bob",
          remotePeerId: "alice",
          adapter,
          heartbeatIntervalMs: 1_000,
          peerConnectionFactory: (cfg) => {
            const pc = new MockPeerConnection(cfg);
            peers.push(pc);
            return pc as unknown as RTCPeerConnection;
          },
        }),
      );

      await act(async () => {
        await result.current.start();
      });
      expect(heartbeat).toHaveBeenCalledTimes(1);

      await act(async () => {
        emitSignal?.({
          id: "bye-1",
          fromId: "alice",
          toId: "bob",
          kind: "bye",
          payload: {},
        });
        await Promise.resolve();
      });

      expect(result.current.callState).toBe("disconnected");
      expect(unsub).toHaveBeenCalledTimes(1);
      expect(peers[0]?.closed).toBe(true);

      // Advancing timers must not trigger more heartbeats
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(heartbeat).toHaveBeenCalledTimes(1);

      // Delayed ICE candidate must NOT recreate a peer connection
      await act(async () => {
        emitSignal?.({
          id: "late-ice",
          fromId: "alice",
          toId: "bob",
          kind: "ice",
          payload: { candidate: "candidate:late", sdpMid: "0", sdpMLineIndex: 0 },
        });
        await Promise.resolve();
      });
      expect(peers).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cleans up screen-share display audio and handles callback rejection or early ended in usePeerMedia", async () => {
    const cam1 = createFakeTrack("video", "cam-1");
    const screenVideo1 = createFakeTrack("video", "sv-1");
    const screenAudio1 = createFakeTrack("audio", "sa-1");
    const screenVideo2 = createFakeTrack("video", "sv-2");
    const screenAudio2 = createFakeTrack("audio", "sa-2");
    const screenVideo3 = createFakeTrack("video", "sv-3");
    const screenAudio3 = createFakeTrack("audio", "sa-3");

    let displayCall = 0;
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => []),
      getUserMedia: vi.fn(async () => createFakeStream([cam1])),
      getDisplayMedia: vi.fn(async () => {
        displayCall += 1;
        if (displayCall === 1) return createFakeStream([screenVideo1, screenAudio1]);
        if (displayCall === 2) return createFakeStream([screenVideo2, screenAudio2]);
        return createFakeStream([screenVideo3, screenAudio3]);
      }),
    };

    const pendingCallback = createDeferred<void>();
    let cbCall = 0;
    const onVideoTrackChange = vi.fn(async () => {
      cbCall += 1;
      if (cbCall === 1) {
        throw new Error("replaceTrack failed");
      }
      if (cbCall === 2) {
        await pendingCallback.promise;
      }
    });

    const { result } = renderHook(() =>
      usePeerMedia({ mediaDevices, onVideoTrackChange }),
    );
    await act(async () => {
      await result.current.start();
    });

    // 1. Callback rejects -> isScreenSharing stays false and ALL display tracks stopped
    await act(async () => {
      expect(await result.current.startScreenShare()).toBeNull();
    });
    expect(result.current.isScreenSharing).toBe(false);
    expect(screenVideo1.stopped).toBe(true);
    expect(screenAudio1.stopped).toBe(true);

    // 2. Track ends while callback is still pending -> stops all display tracks & restores camera
    let share2!: Promise<MediaStreamTrack | null>;
    await act(async () => {
      share2 = result.current.startScreenShare();
      await Promise.resolve();
    });
    act(() => {
      screenVideo2.triggerEnded();
    });
    await act(async () => {
      pendingCallback.resolve();
      expect(await share2).toBeNull();
    });
    expect(result.current.isScreenSharing).toBe(false);
    expect(screenVideo2.stopped).toBe(true);
    expect(screenAudio2.stopped).toBe(true);
    expect(onVideoTrackChange).toHaveBeenLastCalledWith(cam1);

    // 3. Normal share ended -> stops BOTH display video and display audio tracks
    await act(async () => {
      expect(await result.current.startScreenShare()).toBe(screenVideo3);
    });
    expect(result.current.isScreenSharing).toBe(true);
    await act(async () => {
      screenVideo3.triggerEnded();
    });
    expect(result.current.isScreenSharing).toBe(false);
    expect(screenVideo3.stopped).toBe(true);
    expect(screenAudio3.stopped).toBe(true);
  });

  it("uses latest enabled state and commits device switches transactionally in usePeerMedia", async () => {
    const mic1 = createFakeTrack("audio", "m1", "mic-1");
    const mic2 = createFakeTrack("audio", "m2", "mic-2");
    const mic3 = createFakeTrack("audio", "m3", "mic-3");
    const switchDeferred = createDeferred<MediaStream>();

    let gumCall = 0;
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => []),
      getUserMedia: vi.fn(() => {
        gumCall += 1;
        if (gumCall === 1) return Promise.resolve(createFakeStream([mic1]));
        if (gumCall === 2) return switchDeferred.promise;
        return Promise.resolve(createFakeStream([mic3]));
      }),
      getDisplayMedia: vi.fn(),
    };

    let shouldReject = false;
    const onAudioTrackChange = vi.fn(async () => {
      if (shouldReject) {
        throw new Error("publish rejected");
      }
    });

    const { result } = renderHook(() =>
      usePeerMedia({ mediaDevices, onAudioTrackChange }),
    );
    await act(async () => {
      await result.current.start({ audio: true, video: false });
    });

    // Begin async device switch, then toggle audio OFF while pending
    let sw!: Promise<MediaStreamTrack | null>;
    act(() => {
      sw = result.current.switchAudioDevice("mic-2");
    });
    act(() => {
      result.current.toggleAudio();
    });
    expect(result.current.audioEnabled).toBe(false);

    await act(async () => {
      switchDeferred.resolve(createFakeStream([mic2]));
      expect(await sw).toBe(mic2);
    });
    // Replacement track must match the toggled UI state (disabled)
    expect(mic2.enabled).toBe(false);

    // Rejected publication must stop new track and keep previous mic2 alive!
    shouldReject = true;
    await act(async () => {
      expect(await result.current.switchAudioDevice("mic-3")).toBeNull();
    });
    expect(mic3.stopped).toBe(true);
    expect(mic2.stopped).toBe(false);
    expect(result.current.localStream?.getAudioTracks()).toEqual([mic2]);
  });

  it("refreshes expired ICE TTLs and retries after transient ICE issuer failures", async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const getIceServers = vi.fn(async (): Promise<IceServersResponse> => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("issuer offline");
        }
        return {
          hasTurn: true,
          ttlSeconds: 60,
          iceServers: [
            { urls: ["turn:turn.example.com:3478"], username: "u", credential: "p" },
          ],
        };
      });

      const adapter: RtcSignalingAdapter = {
        getIceServers,
        sendSignal: vi.fn(),
        subscribe: () => () => {},
      };

      const { result } = renderHook(() =>
        usePeerCall({
          roomId: "room-ttl",
          localUserId: "bob",
          remotePeerId: "alice",
          adapter,
          peerConnectionFactory: (cfg) =>
            new MockPeerConnection(cfg) as unknown as RTCPeerConnection,
        }),
      );

      // 1. Initial failure falls back to STUN without permanently caching the failure
      await act(async () => {
        await result.current.start();
      });
      expect(result.current.hasTurn).toBe(false);
      expect(getIceServers).toHaveBeenCalledTimes(1);

      // 2. Subsequent start retries issuer and succeeds with TURN
      await act(async () => {
        await result.current.start();
      });
      expect(result.current.hasTurn).toBe(true);
      expect(getIceServers).toHaveBeenCalledTimes(2);

      // 3. Advancing past TTL triggers a fresh ICE fetch on next connection
      vi.advanceTimersByTime(61_000);
      await act(async () => {
        await result.current.start();
      });
      expect(getIceServers).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to serialized, abortable polling when EventSource is missing and advances cursor past irrelevant signals", async () => {
    vi.useFakeTimers();
    const originalEventSource = globalThis.EventSource;
    // @ts-expect-error simulating environment without EventSource
    delete globalThis.EventSource;

    try {
      const firstPoll = createDeferred<Response>();
      const signalsSeen: Array<AbortSignal | null | undefined> = [];
      const pollUrls: string[] = [];
      const sentBodies: unknown[] = [];

      let pollCount = 0;
      const fetchMock = vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          sentBodies.push(JSON.parse(String(init.body)));
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        }
        if (url.includes("/ice-servers")) {
          return Promise.resolve(new Response(JSON.stringify({ iceServers: [] }), { status: 200 }));
        }
        pollCount += 1;
        pollUrls.push(url);
        signalsSeen.push(init?.signal);
        if (pollCount === 1) {
          return firstPoll.promise;
        }
        if (pollCount === 2) {
          // Page 2: expected offer from alice at seq 11
          return Promise.resolve(
            new Response(
              JSON.stringify([
                {
                  seq: 11,
                  id: "offer-11",
                  fromId: "alice",
                  toId: "bob",
                  kind: "offer",
                  payload: { type: "offer", sdp: "v=0\na=fingerprint:sha-256 POLL\n" },
                },
              ]),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
      });

      const adapter = createHttpRtcSignalingAdapter("/api/rtc", {
        userId: "bob",
        fetchFn: fetchMock as unknown as typeof fetch,
      });

      const { result } = renderHook(() =>
        usePeerCall({
          roomId: "room-poll",
          localUserId: "bob",
          remotePeerId: "alice",
          adapter,
          pollIntervalMs: 500,
          peerConnectionFactory: (cfg) =>
            new MockPeerConnection(cfg) as unknown as RTCPeerConnection,
        }),
      );

      await act(async () => {
        await result.current.start();
      });

      // Hold first poll pending across multiple intervals -> must NOT overlap!
      act(() => {
        vi.advanceTimersByTime(2_500);
      });
      expect(pollCount).toBe(1);

      // Resolve page 1 containing ONLY unrelated signals (seq 10) -> cursor must advance to 10!
      await act(async () => {
        firstPoll.resolve(
          new Response(
            JSON.stringify([
              {
                seq: 10,
                id: "other-10",
                fromId: "charlie",
                toId: "dave",
                kind: "offer",
                payload: { type: "offer", sdp: "v=0" },
              },
            ]),
            { status: 200 },
          ),
        );
        await Promise.resolve();
      });

      // Advance one interval to trigger page 2 -> must request afterSeq=10 and process offer!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(pollUrls[1]).toContain("afterSeq=10");
      expect(sentBodies.some((b) => (b as { kind?: string }).kind === "answer")).toBe(true);

      // Hangup aborts active poll controller
      act(() => {
        result.current.hangup();
      });
      expect(signalsSeen[0]?.aborted).toBe(true);
    } finally {
      globalThis.EventSource = originalEventSource;
      vi.useRealTimers();
    }
  });

  it("aggregates separate incoming remote streams and removes ended tracks without interrupting siblings", async () => {
    const peers: MockPeerConnection[] = [];
    const adapter: RtcSignalingAdapter = {
      sendSignal: vi.fn(),
      subscribe: () => () => {},
    };

    const { result } = renderHook(() =>
      usePeerCall({
        roomId: "room-agg",
        localUserId: "bob",
        remotePeerId: "alice",
        adapter,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    const audioTrack = createFakeTrack("audio", "rem-a");
    const videoTrack = createFakeTrack("video", "rem-v");
    const streamA = createFakeStream([audioTrack]);
    const streamB = createFakeStream([videoTrack]);

    act(() => {
      peers[0]?.emitRemoteTrack(audioTrack, streamA);
      peers[0]?.emitRemoteTrack(videoTrack, streamB);
    });

    expect(result.current.remoteStream?.getTracks()).toEqual([
      audioTrack,
      videoTrack,
    ]);

    act(() => {
      audioTrack.triggerEnded();
    });
    expect(result.current.remoteStream?.getTracks()).toEqual([videoTrack]);
  });

  it("completes hangup and teardown cleanly even when adapter methods throw synchronously", async () => {
    const peers: MockPeerConnection[] = [];
    const adapter: RtcSignalingAdapter = {
      sendSignal: () => {
        throw new Error("sync sendSignal failure");
      },
      leave: () => {
        throw new Error("sync leave failure");
      },
      heartbeat: () => {
        throw new Error("sync heartbeat failure");
      },
      subscribe: () => () => {
        throw new Error("sync unsubscribe failure");
      },
    };

    const { result } = renderHook(() =>
      usePeerCall({
        roomId: "room-sync-throw",
        localUserId: "bob",
        remotePeerId: "alice",
        adapter,
        peerConnectionFactory: (cfg) => {
          const pc = new MockPeerConnection(cfg);
          peers.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    expect(() => {
      act(() => {
        result.current.hangup();
      });
    }).not.toThrow();

    expect(peers[0]?.closed).toBe(true);
    expect(result.current.callState).toBe("idle");
  });

  it("preserves React 19 callback-ref cleanup and ignores stale play() rejections in PeerVideo", async () => {
    const stream1 = createFakeStream([createFakeTrack("video", "s1")]);
    const stream2 = createFakeStream([createFakeTrack("video", "s2")]);
    const play1 = createDeferred<void>();
    const play2 = createDeferred<void>();

    let playCalls = 0;
    const playMock = vi.fn(() => {
      playCalls += 1;
      return playCalls === 1 ? play1.promise : play2.promise;
    });
    Object.defineProperty(HTMLMediaElement.prototype, "play", {
      configurable: true,
      writable: true,
      value: playMock,
    });

    const refCleanup = vi.fn();
    const callbackRef = vi.fn(() => refCleanup);
    const onPlayError = vi.fn();

    const { rerender, unmount } = render(
      <PeerVideo
        stream={stream1}
        ref={callbackRef}
        onPlayError={onPlayError}
        muted
      />,
    );

    expect(callbackRef).toHaveBeenCalledTimes(1);

    // Rerender with unchanged ref must NOT detach/reattach the ref
    rerender(
      <PeerVideo
        stream={stream1}
        ref={callbackRef}
        onPlayError={onPlayError}
        muted
      />,
    );
    expect(callbackRef).toHaveBeenCalledTimes(1);
    expect(refCleanup).not.toHaveBeenCalled();

    // Switch stream, then reject stream1's stale play() promise -> onPlayError must NOT fire!
    rerender(
      <PeerVideo
        stream={stream2}
        ref={callbackRef}
        onPlayError={onPlayError}
        muted
      />,
    );

    await act(async () => {
      play1.reject(new Error("AbortError from old stream"));
      await Promise.resolve();
    });
    expect(onPlayError).not.toHaveBeenCalled();

    // Unmount executes callback-ref cleanup once and ignores play2 rejection
    unmount();
    expect(refCleanup).toHaveBeenCalledTimes(1);

    await act(async () => {
      play2.reject(new Error("AbortError after unmount"));
      await Promise.resolve();
    });
    expect(onPlayError).not.toHaveBeenCalled();
  });
});
