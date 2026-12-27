import { useEffect, useRef, useState } from "preact/hooks";
import type { ActiveCallState, CallParticipantTile } from "../services/callManager";

interface Props {
  call: ActiveCallState;
  onToggleMic: () => void;
  onToggleCam: () => void;
  onEndCall: () => void;
  onSwitchDevice?: (
    kind: "audioinput" | "audiooutput" | "videoinput",
    deviceId: string,
    label: string,
  ) => void;
  onPopOut?: () => void;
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

export function CallOverlay({ call, onToggleMic, onToggleCam, onEndCall, onSwitchDevice, onPopOut }: Props) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);

  useEffect(() => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    void navigator.mediaDevices.enumerateDevices().then(setDevices).catch(() => {});
  }, [call.callId]);

  const mics = devices.filter((d) => d.kind === "audioinput");
  const speakers = devices.filter((d) => d.kind === "audiooutput");
  const cams = devices.filter((d) => d.kind === "videoinput");

  const handleSelect = (kind: "audioinput" | "audiooutput" | "videoinput", deviceId: string) => {
    const dev = devices.find((d) => d.kind === kind && d.deviceId === deviceId);
    onSwitchDevice?.(kind, deviceId, dev?.label || "Default");
  };

  return (
    <div class="call-bar">
      <div class="row-between">
        <div class="row-start">
          <strong>Call: {call.title}</strong>
          <span class="e2ee-pill">🔒 PQ/SFrame E2EE</span>
        </div>
        <div class="row-start">
          {onPopOut && (
            <button class="icon-btn" title="Pop Out Chat / Call" onClick={onPopOut}>
              ⧉
            </button>
          )}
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
      {onSwitchDevice && (mics.length > 0 || speakers.length > 0 || cams.length > 0) && (
        <div class="row-start small">
          {mics.length > 0 && (
            <select
              class="presence-select"
              aria-label="Microphone"
              onChange={(e) => handleSelect("audioinput", (e.target as HTMLSelectElement).value)}
            >
              {mics.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  🎤 {d.label || `Mic ${i + 1}`}
                </option>
              ))}
            </select>
          )}
          {speakers.length > 0 && (
            <select
              class="presence-select"
              aria-label="Speaker"
              onChange={(e) => handleSelect("audiooutput", (e.target as HTMLSelectElement).value)}
            >
              {speakers.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  🔊 {d.label || `Speaker ${i + 1}`}
                </option>
              ))}
            </select>
          )}
          {cams.length > 0 && (
            <select
              class="presence-select"
              aria-label="Camera"
              onChange={(e) => handleSelect("videoinput", (e.target as HTMLSelectElement).value)}
            >
              {cams.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  📷 {d.label || `Camera ${i + 1}`}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      <div class="call-tiles">
        {call.participants.map((p) => (
          <Tile key={p.identity} tile={p} />
        ))}
      </div>
    </div>
  );
}
