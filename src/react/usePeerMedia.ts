import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface UsePeerMediaOptions {
  /** Default `getUserMedia` constraints. Default: `{ audio: true, video: true }`. */
  constraints?: MediaStreamConstraints;
  /** Called whenever the active outgoing video track changes (camera switch or screen share start/stop). */
  onVideoTrackChange?: (track: MediaStreamTrack | null) => Promise<void> | void;
  /** Called whenever the active outgoing audio track changes (microphone switch). */
  onAudioTrackChange?: (track: MediaStreamTrack | null) => Promise<void> | void;
  /** Optional `mediaDevices` override for tests. */
  mediaDevices?: Pick<
    MediaDevices,
    "getUserMedia" | "enumerateDevices" | "getDisplayMedia"
  > &
    Partial<Pick<MediaDevices, "addEventListener" | "removeEventListener">>;
}

export interface UsePeerMediaReturn {
  localStream: MediaStream | null;
  screenStream: MediaStream | null;
  screenTrack: MediaStreamTrack | null;
  audioEnabled: boolean;
  videoEnabled: boolean;
  hasAudioTrack: boolean;
  hasVideoTrack: boolean;
  isScreenSharing: boolean;
  isAcquiring: boolean;
  error: Error | null;
  devices: MediaDeviceInfo[];
  audioInputDevices: MediaDeviceInfo[];
  videoInputDevices: MediaDeviceInfo[];
  audioOutputDevices: MediaDeviceInfo[];
  selectedAudioInputId: string | null;
  selectedVideoInputId: string | null;
  start: (constraints?: MediaStreamConstraints) => Promise<MediaStream | null>;
  stop: () => void;
  toggleAudio: () => boolean;
  toggleVideo: () => boolean;
  setAudioEnabled: (enabled: boolean) => boolean;
  setVideoEnabled: (enabled: boolean) => boolean;
  startScreenShare: (
    constraints?: DisplayMediaStreamOptions,
  ) => Promise<MediaStreamTrack | null>;
  stopScreenShare: () => Promise<void>;
  refreshDevices: () => Promise<MediaDeviceInfo[]>;
  switchAudioDevice: (deviceId: string) => Promise<MediaStreamTrack | null>;
  switchVideoDevice: (deviceId: string) => Promise<MediaStreamTrack | null>;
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

function stopStream(stream: MediaStream | null): void {
  if (!stream) {
    return;
  }
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

function getDefaultMediaDevices(): UsePeerMediaOptions["mediaDevices"] | null {
  if (typeof navigator === "undefined" || !navigator.mediaDevices) {
    return null;
  }
  return navigator.mediaDevices;
}

/**
 * Manages local camera/microphone `getUserMedia`, media device enumeration &
 * hot-switching, audio/video muting, screen sharing with automatic browser
 * stop-sharing recovery, and clean track teardown on unmount.
 */
export function usePeerMedia(
  options: UsePeerMediaOptions = {},
): UsePeerMediaReturn {
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [screenTrack, setScreenTrack] = useState<MediaStreamTrack | null>(null);
  const [audioEnabled, setAudioEnabledState] = useState(true);
  const [videoEnabled, setVideoEnabledState] = useState(true);
  const [hasAudioTrack, setHasAudioTrack] = useState(false);
  const [hasVideoTrack, setHasVideoTrack] = useState(false);
  const [isAcquiring, setIsAcquiring] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedAudioInputId, setSelectedAudioInputId] = useState<
    string | null
  >(null);
  const [selectedVideoInputId, setSelectedVideoInputId] = useState<
    string | null
  >(null);

  const localStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenTrackRef = useRef<MediaStreamTrack | null>(null);
  const audioEnabledRef = useRef(true);
  const videoEnabledRef = useRef(true);
  const localGenRef = useRef(0);
  const audioSwitchGenRef = useRef(0);
  const videoSwitchGenRef = useRef(0);
  const screenGenRef = useRef(0);
  const mountedRef = useRef(true);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const getDevicesApi = useCallback(
    () => optionsRef.current.mediaDevices ?? getDefaultMediaDevices(),
    [],
  );

  const refreshDevices = useCallback(async (): Promise<MediaDeviceInfo[]> => {
    const api = getDevicesApi();
    if (!api || typeof api.enumerateDevices !== "function") {
      return [];
    }
    try {
      const list = await api.enumerateDevices();
      if (mountedRef.current) {
        setDevices(list);
      }
      return list;
    } catch {
      return [];
    }
  }, [getDevicesApi]);

  useEffect(() => {
    mountedRef.current = true;
    const api = getDevicesApi();
    const onDeviceChange = () => {
      void refreshDevices();
    };
    api?.addEventListener?.("devicechange", onDeviceChange);
    void refreshDevices();

    return () => {
      mountedRef.current = false;
      localGenRef.current += 1;
      audioSwitchGenRef.current += 1;
      videoSwitchGenRef.current += 1;
      screenGenRef.current += 1;
      api?.removeEventListener?.("devicechange", onDeviceChange);
      stopStream(localStreamRef.current);
      localStreamRef.current = null;
      stopStream(screenStreamRef.current);
      screenStreamRef.current = null;
      screenTrackRef.current = null;
    };
  }, [getDevicesApi, refreshDevices]);

  const start = useCallback(
    async (
      constraints?: MediaStreamConstraints,
    ): Promise<MediaStream | null> => {
      const api = getDevicesApi();
      if (!api || typeof api.getUserMedia !== "function") {
        const err = new Error("Media devices are not available in this browser.");
        setError(err);
        return null;
      }

      const resolvedConstraints =
        constraints ??
        optionsRef.current.constraints ?? {
          audio: true,
          video: true,
        };

      const gen = ++localGenRef.current;
      audioSwitchGenRef.current += 1;
      videoSwitchGenRef.current += 1;
      setIsAcquiring(true);
      setError(null);
      try {
        const stream = await api.getUserMedia(resolvedConstraints);
        if (!mountedRef.current || gen !== localGenRef.current) {
          stopStream(stream);
          return null;
        }

        stopStream(localStreamRef.current);
        localStreamRef.current = stream;

        const audioTracks = stream.getAudioTracks();
        const videoTracks = stream.getVideoTracks();
        const firstAudio = audioTracks[0] ?? null;
        const firstVideo = videoTracks[0] ?? null;
        const nextAudioEnabled = firstAudio ? firstAudio.enabled : false;
        const nextVideoEnabled = firstVideo ? firstVideo.enabled : false;
        audioEnabledRef.current = nextAudioEnabled;
        videoEnabledRef.current = nextVideoEnabled;

        setLocalStream(stream);
        setHasAudioTrack(audioTracks.length > 0);
        setHasVideoTrack(videoTracks.length > 0);
        setAudioEnabledState(nextAudioEnabled);
        setVideoEnabledState(nextVideoEnabled);
        setSelectedAudioInputId(firstAudio?.getSettings?.().deviceId ?? null);
        setSelectedVideoInputId(firstVideo?.getSettings?.().deviceId ?? null);

        void refreshDevices();
        return stream;
      } catch (caught) {
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        if (mountedRef.current && gen === localGenRef.current) {
          setError(err);
        }
        return null;
      } finally {
        if (mountedRef.current && gen === localGenRef.current) {
          setIsAcquiring(false);
        }
      }
    },
    [getDevicesApi, refreshDevices],
  );

  const stopScreenShare = useCallback(async () => {
    screenGenRef.current += 1;
    const activeScreen = screenStreamRef.current;
    const activeTrack = screenTrackRef.current;
    screenStreamRef.current = null;
    screenTrackRef.current = null;
    if (activeTrack) {
      try {
        activeTrack.stop();
      } catch {
        // ignore
      }
    }
    stopStream(activeScreen);

    if (mountedRef.current) {
      setScreenStream(null);
      setScreenTrack(null);
    }

    const cameraTrack = localStreamRef.current?.getVideoTracks()[0] ?? null;
    await optionsRef.current.onVideoTrackChange?.(cameraTrack);
  }, []);

  const stop = useCallback(() => {
    localGenRef.current += 1;
    audioSwitchGenRef.current += 1;
    videoSwitchGenRef.current += 1;
    screenGenRef.current += 1;

    stopStream(localStreamRef.current);
    localStreamRef.current = null;
    stopStream(screenStreamRef.current);
    screenStreamRef.current = null;
    screenTrackRef.current = null;
    audioEnabledRef.current = true;
    videoEnabledRef.current = true;

    if (mountedRef.current) {
      setLocalStream(null);
      setScreenStream(null);
      setScreenTrack(null);
      setHasAudioTrack(false);
      setHasVideoTrack(false);
      setAudioEnabledState(true);
      setVideoEnabledState(true);
      setIsAcquiring(false);
      setError(null);
    }
  }, []);

  const setAudioEnabled = useCallback((enabled: boolean): boolean => {
    const stream = localStreamRef.current;
    const tracks = stream?.getAudioTracks() ?? [];
    if (tracks.length === 0) {
      return false;
    }
    for (const track of tracks) {
      track.enabled = enabled;
    }
    audioEnabledRef.current = enabled;
    setAudioEnabledState(enabled);
    return enabled;
  }, []);

  const setVideoEnabled = useCallback((enabled: boolean): boolean => {
    const stream = localStreamRef.current;
    const tracks = stream?.getVideoTracks() ?? [];
    if (tracks.length === 0) {
      return false;
    }
    for (const track of tracks) {
      track.enabled = enabled;
    }
    videoEnabledRef.current = enabled;
    setVideoEnabledState(enabled);
    return enabled;
  }, []);

  const toggleAudio = useCallback(
    () => setAudioEnabled(!audioEnabledRef.current),
    [setAudioEnabled],
  );

  const toggleVideo = useCallback(
    () => setVideoEnabled(!videoEnabledRef.current),
    [setVideoEnabled],
  );

  const startScreenShare = useCallback(
    async (
      constraints: DisplayMediaStreamOptions = { video: true, audio: false },
    ): Promise<MediaStreamTrack | null> => {
      const api = getDevicesApi();
      if (!api || typeof api.getDisplayMedia !== "function") {
        const err = new Error("Screen sharing is not supported in this browser.");
        setError(err);
        return null;
      }

      const gen = ++screenGenRef.current;
      setError(null);
      let displayStream: MediaStream | null = null;
      let track: MediaStreamTrack | null = null;
      let handleEnded: (() => void) | null = null;
      try {
        displayStream = await api.getDisplayMedia(constraints);
        if (!mountedRef.current || gen !== screenGenRef.current) {
          stopStream(displayStream);
          return null;
        }
        track = displayStream.getVideoTracks()[0] ?? null;
        if (!track) {
          stopStream(displayStream);
          return null;
        }

        const acquiredStream = displayStream;
        const acquiredTrack = track;
        let endedDuringSetup = acquiredTrack.readyState === "ended";
        let committed = false;

        const cleanupAcquired = () => {
          stopStream(acquiredStream);
          if (screenStreamRef.current === acquiredStream) {
            screenStreamRef.current = null;
          }
          if (screenTrackRef.current === acquiredTrack) {
            screenTrackRef.current = null;
          }
          if (mountedRef.current && screenStreamRef.current === null) {
            setScreenStream(null);
            setScreenTrack(null);
          }
        };

        handleEnded = () => {
          if (!committed) {
            endedDuringSetup = true;
            return;
          }
          if (screenTrackRef.current !== acquiredTrack) {
            return;
          }
          cleanupAcquired();
          const cameraTrack =
            localStreamRef.current?.getVideoTracks()[0] ?? null;
          void Promise.resolve()
            .then(() => optionsRef.current.onVideoTrackChange?.(cameraTrack))
            .catch(() => {});
        };

        acquiredTrack.addEventListener("ended", handleEnded, { once: true });

        if (endedDuringSetup) {
          acquiredTrack.removeEventListener("ended", handleEnded);
          stopStream(acquiredStream);
          return null;
        }

        await optionsRef.current.onVideoTrackChange?.(acquiredTrack);

        if (
          !mountedRef.current ||
          gen !== screenGenRef.current ||
          endedDuringSetup ||
          acquiredTrack.readyState === "ended"
        ) {
          acquiredTrack.removeEventListener("ended", handleEnded);
          stopStream(acquiredStream);
          if (
            mountedRef.current &&
            gen === screenGenRef.current &&
            (endedDuringSetup || acquiredTrack.readyState === "ended")
          ) {
            const cameraTrack =
              localStreamRef.current?.getVideoTracks()[0] ?? null;
            void Promise.resolve()
              .then(() => optionsRef.current.onVideoTrackChange?.(cameraTrack))
              .catch(() => {});
          }
          return null;
        }

        stopStream(screenStreamRef.current);
        committed = true;
        screenStreamRef.current = acquiredStream;
        screenTrackRef.current = acquiredTrack;
        setScreenStream(acquiredStream);
        setScreenTrack(acquiredTrack);
        return acquiredTrack;
      } catch (caught) {
        if (track && handleEnded) {
          track.removeEventListener("ended", handleEnded);
        }
        stopStream(displayStream);
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        // Ignore user cancelling the browser screen-picker dialog.
        if (err.name !== "NotAllowedError" && err.name !== "AbortError") {
          if (mountedRef.current && gen === screenGenRef.current) {
            setError(err);
          }
        }
        return null;
      }
    },
    [getDevicesApi],
  );

  const switchAudioDevice = useCallback(
    async (deviceId: string): Promise<MediaStreamTrack | null> => {
      const api = getDevicesApi();
      if (!api || typeof api.getUserMedia !== "function") {
        return null;
      }
      const gen = ++audioSwitchGenRef.current;
      const localGen = localGenRef.current;
      setError(null);
      let nextStream: MediaStream | null = null;
      try {
        nextStream = await api.getUserMedia({
          audio: { deviceId: { exact: deviceId } },
          video: false,
        });
        if (
          !mountedRef.current ||
          gen !== audioSwitchGenRef.current ||
          localGen !== localGenRef.current
        ) {
          stopStream(nextStream);
          return null;
        }
        const newTrack = nextStream.getAudioTracks()[0] ?? null;
        if (!newTrack) {
          stopStream(nextStream);
          return null;
        }
        newTrack.enabled = audioEnabledRef.current;

        await optionsRef.current.onAudioTrackChange?.(newTrack);

        if (
          !mountedRef.current ||
          gen !== audioSwitchGenRef.current ||
          localGen !== localGenRef.current
        ) {
          stopStream(nextStream);
          return null;
        }
        newTrack.enabled = audioEnabledRef.current;

        const current = localStreamRef.current;
        const oldAudioTracks = current ? current.getAudioTracks() : [];
        const updated = createMediaStream([
          ...(current ? current.getVideoTracks() : []),
          newTrack,
        ]);
        localStreamRef.current = updated;
        setLocalStream(updated);
        setHasAudioTrack(true);
        setSelectedAudioInputId(deviceId);

        for (const extra of nextStream.getTracks()) {
          if (extra !== newTrack) {
            try {
              extra.stop();
            } catch {
              // ignore
            }
          }
        }
        for (const oldTrack of oldAudioTracks) {
          try {
            oldTrack.stop();
          } catch {
            // ignore
          }
        }
        return newTrack;
      } catch (caught) {
        stopStream(nextStream);
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        if (
          mountedRef.current &&
          gen === audioSwitchGenRef.current &&
          localGen === localGenRef.current
        ) {
          setError(err);
        }
        return null;
      }
    },
    [getDevicesApi],
  );

  const switchVideoDevice = useCallback(
    async (deviceId: string): Promise<MediaStreamTrack | null> => {
      const api = getDevicesApi();
      if (!api || typeof api.getUserMedia !== "function") {
        return null;
      }
      const gen = ++videoSwitchGenRef.current;
      const localGen = localGenRef.current;
      setError(null);
      let nextStream: MediaStream | null = null;
      try {
        nextStream = await api.getUserMedia({
          audio: false,
          video: { deviceId: { exact: deviceId } },
        });
        if (
          !mountedRef.current ||
          gen !== videoSwitchGenRef.current ||
          localGen !== localGenRef.current
        ) {
          stopStream(nextStream);
          return null;
        }
        const newTrack = nextStream.getVideoTracks()[0] ?? null;
        if (!newTrack) {
          stopStream(nextStream);
          return null;
        }
        newTrack.enabled = videoEnabledRef.current;

        if (!screenTrackRef.current) {
          await optionsRef.current.onVideoTrackChange?.(newTrack);
        }

        if (
          !mountedRef.current ||
          gen !== videoSwitchGenRef.current ||
          localGen !== localGenRef.current
        ) {
          stopStream(nextStream);
          return null;
        }
        newTrack.enabled = videoEnabledRef.current;

        const current = localStreamRef.current;
        const oldVideoTracks = current ? current.getVideoTracks() : [];
        const updated = createMediaStream([
          ...(current ? current.getAudioTracks() : []),
          newTrack,
        ]);
        localStreamRef.current = updated;
        setLocalStream(updated);
        setHasVideoTrack(true);
        setSelectedVideoInputId(deviceId);

        for (const extra of nextStream.getTracks()) {
          if (extra !== newTrack) {
            try {
              extra.stop();
            } catch {
              // ignore
            }
          }
        }
        for (const oldTrack of oldVideoTracks) {
          try {
            oldTrack.stop();
          } catch {
            // ignore
          }
        }
        return newTrack;
      } catch (caught) {
        stopStream(nextStream);
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        if (
          mountedRef.current &&
          gen === videoSwitchGenRef.current &&
          localGen === localGenRef.current
        ) {
          setError(err);
        }
        return null;
      }
    },
    [getDevicesApi],
  );

  const audioInputDevices = useMemo(
    () => devices.filter((d) => d.kind === "audioinput"),
    [devices],
  );
  const videoInputDevices = useMemo(
    () => devices.filter((d) => d.kind === "videoinput"),
    [devices],
  );
  const audioOutputDevices = useMemo(
    () => devices.filter((d) => d.kind === "audiooutput"),
    [devices],
  );

  return {
    localStream,
    screenStream,
    screenTrack,
    audioEnabled,
    videoEnabled,
    hasAudioTrack,
    hasVideoTrack,
    isScreenSharing: screenTrack !== null,
    isAcquiring,
    error,
    devices,
    audioInputDevices,
    videoInputDevices,
    audioOutputDevices,
    selectedAudioInputId,
    selectedVideoInputId,
    start,
    stop,
    toggleAudio,
    toggleVideo,
    setAudioEnabled,
    setVideoEnabled,
    startScreenShare,
    stopScreenShare,
    refreshDevices,
    switchAudioDevice,
    switchVideoDevice,
  };
}
