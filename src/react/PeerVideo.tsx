import {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type VideoHTMLAttributes,
} from "react";

export interface PeerVideoProps
  extends Omit<VideoHTMLAttributes<HTMLVideoElement>, "src"> {
  /** Local or remote `MediaStream` bound safely to `video.srcObject`. */
  stream: MediaStream | null;
  /** Mirror horizontally (useful for local camera self-preview). Default: `false`. */
  mirror?: boolean;
  /** Optional fallback UI rendered when `stream` is `null`. */
  fallback?: ReactNode;
  /** Optional callback when browser autoplay policy rejects `video.play()`. */
  onPlayError?: (error: unknown) => void;
  /** Optional ref to the underlying `<video>` element. */
  ref?: Ref<HTMLVideoElement>;
}

/**
 * Safe `<video>` element that binds a WebRTC `MediaStream` to `srcObject`,
 * enforces `playsInline`/`autoPlay`/`muted` semantics, swallows autoplay
 * promise rejections cleanly, and clears `srcObject` on unmount.
 */
export function PeerVideo({
  stream,
  autoPlay = true,
  playsInline = true,
  muted = false,
  mirror = false,
  fallback = null,
  onPlayError,
  style,
  ref,
  ...videoProps
}: PeerVideoProps) {
  const internalRef = useRef<HTMLVideoElement | null>(null);
  const onPlayErrorRef = useRef(onPlayError);
  onPlayErrorRef.current = onPlayError;

  const mergedRef = useCallback(
    (node: HTMLVideoElement | null) => {
      internalRef.current = node;
      if (!ref) {
        return () => {
          internalRef.current = null;
        };
      }
      if (typeof ref === "function") {
        const cleanup = ref(node);
        return () => {
          internalRef.current = null;
          if (typeof cleanup === "function") {
            cleanup();
          } else {
            ref(null);
          }
        };
      }
      (ref as { current: HTMLVideoElement | null }).current = node;
      return () => {
        internalRef.current = null;
        (ref as { current: HTMLVideoElement | null }).current = null;
      };
    },
    [ref],
  );

  useEffect(() => {
    const el = internalRef.current;
    if (!el) {
      return;
    }

    el.muted = muted;
  }, [muted]);

  useEffect(() => {
    const el = internalRef.current;
    if (!el) {
      return;
    }

    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }

    let disposed = false;

    if (stream && autoPlay && typeof el.play === "function") {
      const playPromise = el.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch((err: unknown) => {
          if (!disposed && el.srcObject === stream) {
            onPlayErrorRef.current?.(err);
          }
        });
      }
    }

    return () => {
      disposed = true;
      if (el.srcObject === stream) {
        el.srcObject = null;
      }
    };
  }, [stream, autoPlay]);

  if (!stream && fallback !== null) {
    return <>{fallback}</>;
  }

  const combinedStyle: CSSProperties | undefined = mirror
    ? { transform: "scaleX(-1)", ...style }
    : style;

  return (
    <video
      {...videoProps}
      ref={mergedRef}
      autoPlay={autoPlay}
      playsInline={playsInline}
      muted={muted}
      data-has-stream={stream ? "true" : "false"}
      style={combinedStyle}
    />
  );
}
