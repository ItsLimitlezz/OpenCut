import { useEffect, useRef } from 'react';

/** How loud the microphone is right now. */
export function AudioLevel({ stream, label }: { stream: MediaStream | undefined; label: string }) {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!stream?.getAudioTracks().length) return;
    const audio = new AudioContext();
    // Safari lets it wait if no click came right before.
    audio.resume().catch(() => undefined);
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    audio.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let shown = 0;
    let frame = 0;
    const draw = () => {
      analyser.getFloatTimeDomainData(samples);
      const loudest = samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
      // From -60 dB to full. It falls slowly, so that short words stay visible.
      const level = Math.min(1, Math.max(0, 1 + Math.log10(Math.max(loudest, 1e-4)) / 3));
      shown = Math.max(level, shown * 0.92);
      bar.current?.style.setProperty('--level', shown.toFixed(3));
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => { cancelAnimationFrame(frame); void audio.close(); };
  }, [stream]);
  return <span ref={bar} className="cc-record-level" role="img" aria-label={label} />;
}
