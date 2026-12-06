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

      setIsAcquiring(true);
      setError(null);
      try {
        const stream = await api.getUserMedia(resolvedConstraints);
        if (!mountedRef.current) {
          stopStream(stream);
          return null;
        }

        stopStream(localStreamRef.current);
        localStreamRef.current = stream;

        const audioTracks = stream.getAudioTracks();
        const videoTracks = stream.getVideoTracks();
        const firstAudio = audioTracks[0] ?? null;
        const firstVideo = videoTracks[0] ?? null;

        setLocalStream(stream);
        setHasAudioTrack(audioTracks.length > 0);
        setHasVideoTrack(videoTracks.length > 0);
        setAudioEnabledState(firstAudio ? firstAudio.enabled : false);
        setVideoEnabledState(firstVideo ? firstVideo.enabled : false);
        setSelectedAudioInputId(firstAudio?.getSettings?.().deviceId ?? null);
        setSelectedVideoInputId(firstVideo?.getSettings?.().deviceId ?? null);

        void refreshDevices();
        return stream;
      } catch (caught) {
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        if (mountedRef.current) {
          setError(err);
        }
        return null;
      } finally {
        if (mountedRef.current) {
          setIsAcquiring(false);
        }
      }
    },
    [getDevicesApi, refreshDevices],
  );

  const stopScreenShare = useCallback(async () => {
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
    stopStream(localStreamRef.current);
    localStreamRef.current = null;
    stopStream(screenStreamRef.current);
    screenStreamRef.current = null;
    screenTrackRef.current = null;

    if (mountedRef.current) {
      setLocalStream(null);
      setScreenStream(null);
      setScreenTrack(null);
      setHasAudioTrack(false);
      setHasVideoTrack(false);
      setAudioEnabledState(true);
      setVideoEnabledState(true);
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
    setVideoEnabledState(enabled);
    return enabled;
  }, []);

  const toggleAudio = useCallback(
    () => setAudioEnabled(!audioEnabled),
    [audioEnabled, setAudioEnabled],
  );

  const toggleVideo = useCallback(
    () => setVideoEnabled(!videoEnabled),
    [videoEnabled, setVideoEnabled],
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

      setError(null);
      try {
        const displayStream = await api.getDisplayMedia(constraints);
        const track = displayStream.getVideoTracks()[0] ?? null;
        if (!track) {
          stopStream(displayStream);
          return null;
        }
        if (!mountedRef.current) {
          stopStream(displayStream);
          return null;
        }

        stopStream(screenStreamRef.current);
        screenStreamRef.current = displayStream;
        screenTrackRef.current = track;
        setScreenStream(displayStream);
        setScreenTrack(track);

        await optionsRef.current.onVideoTrackChange?.(track);

        const handleEnded = () => {
          if (screenTrackRef.current !== track) {
            return;
          }
          screenStreamRef.current = null;
          screenTrackRef.current = null;
          if (mountedRef.current) {
            setScreenStream(null);
            setScreenTrack(null);
          }
          const cameraTrack = localStreamRef.current?.getVideoTracks()[0] ?? null;
          void optionsRef.current.onVideoTrackChange?.(cameraTrack);
        };

        track.addEventListener("ended", handleEnded, { once: true });
        return track;
      } catch (caught) {
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        // Ignore user cancelling the browser screen-picker dialog.
        if (err.name !== "NotAllowedError" && err.name !== "AbortError") {
          if (mountedRef.current) {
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
      setError(null);
      try {
        const nextStream = await api.getUserMedia({
          audio: { deviceId: { exact: deviceId } },
          video: false,
        });
        const newTrack = nextStream.getAudioTracks()[0] ?? null;
        if (!newTrack) {
          stopStream(nextStream);
          return null;
        }
        newTrack.enabled = audioEnabled;

        const current = localStreamRef.current;
        if (current) {
          for (const oldTrack of current.getAudioTracks()) {
            current.removeTrack(oldTrack);
            oldTrack.stop();
          }
          current.addTrack(newTrack);
        } else {
          localStreamRef.current = nextStream;
          setLocalStream(nextStream);
        }

        setHasAudioTrack(true);
        setSelectedAudioInputId(deviceId);
        await optionsRef.current.onAudioTrackChange?.(newTrack);
        return newTrack;
      } catch (caught) {
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        if (mountedRef.current) {
          setError(err);
        }
        return null;
      }
    },
    [audioEnabled, getDevicesApi],
  );

  const switchVideoDevice = useCallback(
    async (deviceId: string): Promise<MediaStreamTrack | null> => {
      const api = getDevicesApi();
      if (!api || typeof api.getUserMedia !== "function") {
        return null;
      }
      setError(null);
      try {
        const nextStream = await api.getUserMedia({
          audio: false,
          video: { deviceId: { exact: deviceId } },
        });
        const newTrack = nextStream.getVideoTracks()[0] ?? null;
        if (!newTrack) {
          stopStream(nextStream);
          return null;
        }
        newTrack.enabled = videoEnabled;

        const current = localStreamRef.current;
        if (current) {
          for (const oldTrack of current.getVideoTracks()) {
            current.removeTrack(oldTrack);
            oldTrack.stop();
          }
          current.addTrack(newTrack);
        } else {
          localStreamRef.current = nextStream;
          setLocalStream(nextStream);
        }

        setHasVideoTrack(true);
        setSelectedVideoInputId(deviceId);
        if (!screenTrackRef.current) {
          await optionsRef.current.onVideoTrackChange?.(newTrack);
        }
        return newTrack;
      } catch (caught) {
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        if (mountedRef.current) {
          setError(err);
        }
        return null;
      }
    },
    [getDevicesApi, videoEnabled],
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
