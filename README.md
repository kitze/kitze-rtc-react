# @kitze/rtc-react

Zero-dependency React 19 WebRTC peer video and audio call hooks, polite/impolite offer glare resolution, ICE candidate buffering, dynamic ICE/TURN signaling adapter, camera/mic device picker with screen sharing, and `<PeerVideo />`.

Pairs 1:1 with [`kitze/laravel-go-rtc`](https://github.com/kitze/laravel-go-rtc) via `createHttpRtcSignalingAdapter`, or plug in any WebSocket, SSE, tRPC, or custom signaling backend.

## Features

- **Zero runtime dependencies:** Pure TypeScript and native browser WebRTC / MediaDevices / EventSource APIs. Zero lock-in to Next.js, tRPC, Inertia, or TanStack.
- **Local media management (`usePeerMedia`):** `getUserMedia` lifecycle, audio/video mute toggles, live device enumeration (`audioInputDevices`, `videoInputDevices`, `audioOutputDevices`), hot camera/mic switching (`switchAudioDevice`, `switchVideoDevice`), screen sharing (`startScreenShare` / `stopScreenShare` with automatic browser `"Stop sharing"` track restoration), and clean unmount teardown.
- **Resilient peer call state machine (`usePeerCall`):** Adapter-driven `RTCPeerConnection` lifecycle with deterministic polite/impolite glare handling, pre-`remoteDescription` ICE candidate buffering, DTLS fingerprint change detection, dynamic Cloudflare TURN / STUN fetching, one-shot ICE restart recovery, and explicit states (`idle`, `connecting`, `connected`, `reconnecting`, `disconnected`, `failed`).
- **Safe video binding (`<PeerVideo />`):** Binds `MediaStream` to `video.srcObject` cleanly with `playsInline`, `autoPlay`, `muted`, optional `mirror`, `fallback`, autoplay rejection handling, and unmount cleanup.
- **Built-in `laravel-go-rtc` adapter (`createHttpRtcSignalingAdapter`):** Connects directly to `GET /ice-servers`, `GET /rooms/{room}/stream` (SSE with `afterSeq` resume), `POST /rooms/{room}/signals`, `POST /rooms/{room}/heartbeat`, and `POST /rooms/{room}/leave`.

## Install

```bash
pnpm add @kitze/rtc-react
```

Peer dependencies: `react >= 19`, `react-dom >= 19`.

## Quick Start

### 1. Pair with `kitze/laravel-go-rtc`

```tsx
import { useMemo } from "react";
import {
  createHttpRtcSignalingAdapter,
  PeerVideo,
  usePeerCall,
  usePeerMedia,
} from "@kitze/rtc-react";

export function VideoCallRoom({
  roomId,
  localUserId,
  remotePeerId,
}: {
  roomId: string;
  localUserId: string;
  remotePeerId: string | null;
}) {
  const adapter = useMemo(
    () => createHttpRtcSignalingAdapter("/api/rtc", { userId: localUserId }),
    [localUserId],
  );

  const media = usePeerMedia();

  const call = usePeerCall({
    roomId,
    localUserId,
    remotePeerId,
    adapter,
    localStream: media.localStream,
    screenTrack: media.screenTrack,
  });

  const handleJoin = async () => {
    await media.start();
    await call.start();
  };

  const handleLeave = () => {
    call.hangup();
    media.stop();
  };

  return (
    <div>
      <p>
        Status: {call.callState} {call.hasTurn ? "(TURN enabled)" : "(STUN)"}
      </p>

      <PeerVideo stream={media.localStream} muted mirror />
      <PeerVideo
        stream={call.remoteStream}
        fallback={<p>Waiting for peer video...</p>}
      />

      <div>
        <button type="button" onClick={handleJoin}>
          Join Call
        </button>
        <button type="button" onClick={media.toggleAudio}>
          {media.audioEnabled ? "Mute Mic" : "Unmute Mic"}
        </button>
        <button type="button" onClick={media.toggleVideo}>
          {media.videoEnabled ? "Camera Off" : "Camera On"}
        </button>
        <button
          type="button"
          onClick={() =>
            media.isScreenSharing
              ? media.stopScreenShare()
              : media.startScreenShare()
          }
        >
          {media.isScreenSharing ? "Stop Share" : "Share Screen"}
        </button>
        <button type="button" onClick={handleLeave}>
          Hang Up
        </button>
      </div>
    </div>
  );
}
```

### 2. Laravel for Go backend setup (`laravel-go-rtc`)

```go
rtc.New(func(c *rtc.Config) {
    c.RoutePrefix = "/rtc"
})
```

`createHttpRtcSignalingAdapter("/api/rtc")` maps straight to `laravel-go-rtc`:

- `GET /api/rtc/ice-servers`: fetches ephemeral Cloudflare Calls TURN credentials (or public STUN fallback).
- `GET /api/rtc/rooms/{room}/stream`: subscribes to live SSE `event: signal` frames and automatically resumes with `?afterSeq=<seq>` on reconnect.
- `POST /api/rtc/rooms/{room}/signals`: relays `offer`, `answer`, `ice` / `ice-candidate`, and `bye` payloads.
- `POST /api/rtc/rooms/{room}/heartbeat` and `POST /api/rtc/rooms/{room}/leave`: keeps participant leases active and cleans up on hangup.

All paths are customizable via `options.paths` if your app mounts custom routes.

## API Reference

### `@kitze/rtc-react/core`

- `RtcSignalingAdapter`: Typed signaling contract (`getIceServers?`, `sendSignal`, `subscribe?`, `pollSignals?`, `heartbeat?`, `leave?`).
- `createHttpRtcSignalingAdapter(baseUrl, options?)`: HTTP + SSE adapter matching `laravel-go-rtc`.
- `DEFAULT_ICE_SERVERS`: Cloudflare + Google public STUN fallback servers.
- `isOfferer(localUserId, remoteUserId)` / `isPolitePeer(localUserId, remoteUserId)`.
- `normalizeIceServer`, `normalizeIceServersResponse`, `toSdpInit`, `toIceCandidateInit`, `extractDtlsFingerprint`, `hasDifferentDtlsFingerprint`.

### `@kitze/rtc-react` & `@kitze/rtc-react/react`

- `usePeerMedia(options?)`: Returns `{ localStream, screenStream, screenTrack, audioEnabled, videoEnabled, hasAudioTrack, hasVideoTrack, isScreenSharing, isAcquiring, error, devices, audioInputDevices, videoInputDevices, audioOutputDevices, selectedAudioInputId, selectedVideoInputId, start, stop, toggleAudio, toggleVideo, setAudioEnabled, setVideoEnabled, startScreenShare, stopScreenShare, refreshDevices, switchAudioDevice, switchVideoDevice }`.
- `usePeerCall(options)`: Returns `{ callState, remoteStream, hasTurn, isPolite, error, start, hangup, reconnect, replaceVideoTrack, replaceAudioTrack }`.
- `<PeerVideo stream muted? autoPlay? playsInline? mirror? fallback? onPlayError? />`.

## Verification

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
npm pack --dry-run
```

## License

MIT. See [LICENSE](LICENSE).
