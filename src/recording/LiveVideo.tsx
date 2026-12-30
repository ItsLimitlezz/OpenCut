import { useEffect, useRef } from 'react';

/** The camera as in a mirror. The file is not mirrored. */
export function LiveVideo({ stream }: { stream: MediaStream }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => { if (video.current) video.current.srcObject = stream; }, [stream]);
  return <video ref={video} className="cc-record-camera" autoPlay muted playsInline />;
}
