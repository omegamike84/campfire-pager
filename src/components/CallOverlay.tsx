import { useEffect, useRef } from "preact/hooks";
import type { ActiveCallState, CallParticipantTile } from "../services/callManager";

interface Props {
  call: ActiveCallState;
  onToggleMic: () => void;
  onToggleCam: () => void;
  onEndCall: () => void;
}

function Tile({ tile }: { tile: CallParticipantTile }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.srcObject = tile.videoTrack ? new MediaStream([tile.videoTrack]) : null;
    }
  }, [tile.videoTrack]);

  useEffect(() => {
    if (audioRef.current && !tile.isLocal) {
      audioRef.current.srcObject = tile.audioTrack ? new MediaStream([tile.audioTrack]) : null;
    }
  }, [tile.audioTrack, tile.isLocal]);

  return (
    <div class="call-tile">
      {tile.videoTrack ? (
        <video ref={videoRef} autoPlay playsInline muted={tile.isLocal} />
      ) : (
        <div class="avatar-initials">{tile.name.slice(0, 2).toUpperCase()}</div>
      )}
      {!tile.isLocal && tile.audioTrack && <audio ref={audioRef} autoPlay />}
      <span class="call-tile-label">
        {tile.name} {tile.muted ? "🔇" : ""}
      </span>
    </div>
  );
}

export function CallOverlay({ call, onToggleMic, onToggleCam, onEndCall }: Props) {
  return (
    <div class="call-bar">
      <div class="row-between">
        <div class="row-start">
          <strong>Call: {call.title}</strong>
          <span class="e2ee-pill">🔒 PQ/SFrame E2EE</span>
        </div>
        <div class="row-start">
          <button class={call.micMuted ? "btn btn-danger" : "btn"} onClick={onToggleMic}>
            {call.micMuted ? "Unmute" : "Mute"}
          </button>
          <button class={call.camEnabled ? "btn btn-primary" : "btn"} onClick={onToggleCam}>
            {call.camEnabled ? "Camera Off" : "Camera On"}
          </button>
          <button class="btn btn-danger" onClick={onEndCall}>
            End Call
          </button>
        </div>
      </div>
      <div class="call-tiles">
        {call.participants.map((p) => (
          <Tile key={p.identity} tile={p} />
        ))}
      </div>
    </div>
  );
}
