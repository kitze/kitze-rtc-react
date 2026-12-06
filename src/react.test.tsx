import { act, render, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  PeerVideo,
  usePeerCall,
  usePeerMedia,
  type OutgoingRtcSignal,
  type RtcSignal,
  type RtcSignalingAdapter,
} from "./index";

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

  addedIceCandidates: RTCIceCandidateInit[] = [];
  senders: Array<{
    track: MediaStreamTrack | null;
    replaceTrack: ReturnType<typeof vi.fn>;
  }> = [];
  closed = false;
  offerCount = 0;
  answerCount = 0;

  constructor(config: RTCConfiguration) {
    this.config = config;
  }

  addTrack(track: MediaStreamTrack) {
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
    this.remoteDescription = desc;
    this.signalingState =
      desc.type === "offer" ? "have-remote-offer" : "stable";
  }

  async addIceCandidate(candidate: RTCIceCandidateInit) {
    this.addedIceCandidates.push(candidate);
  }

  emitConnectionState(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }

  emitIceCandidate(candidate: string) {
    this.onicecandidate?.({
      candidate: {
        candidate,
        sdpMid: "0",
        sdpMLineIndex: 0,
        toJSON: () => ({ candidate, sdpMid: "0", sdpMLineIndex: 0 }),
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
    expect(result.current.remoteStream).toBe(remoteStream);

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
});
