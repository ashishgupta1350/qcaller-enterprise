import { useRef, useState } from "react";
import { Pause, Play } from "lucide-react";

function clock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function RecordingPlayer({ callId, src, duration }: { callId: string; src?: string; duration: number }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [length, setLength] = useState(0);
  const [failed, setFailed] = useState(false);

  const toggle = async () => {
    const media = audio.current;
    if (!media) return;
    if (!media.paused) {
      media.pause();
      return;
    }
    setFailed(false);
    if (media.error) media.load();
    try {
      await media.play();
    } catch {
      setFailed(true);
    }
  };

  return (
    <section className="card glass recording-card" aria-label="Call recording">
      <h3>Recording</h3>
      <audio ref={audio} src={src || `/api/calls/${callId}/audio`} preload="metadata"
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)} onError={() => { setPlaying(false); setFailed(true); }}
        onDurationChange={(event) => setLength(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)} />
      <div className="recording-controls">
        <button type="button" className="btn btn-glass sm" onClick={toggle}>
          {playing ? <Pause aria-hidden /> : <Play aria-hidden />}
          {playing ? "Pause" : "Play"}
        </button>
        <div className="recording-track">
          <input type="range" min={0} max={length || duration} step="any" value={position} disabled={!length || failed}
            aria-label="Recording position" aria-valuetext={`${clock(position)} of ${clock(length || duration)}`}
            onChange={(event) => {
              if (!audio.current) return;
              audio.current.currentTime = Number(event.target.value);
              setPosition(audio.current.currentTime);
            }} />
          <div className="recording-time small muted" aria-hidden><span>{clock(position)}</span><span>{clock(length || duration)}</span></div>
        </div>
      </div>
      {failed && <p className="small" role="status">Couldn’t play the recording. Tap Play to retry.</p>}
    </section>
  );
}
