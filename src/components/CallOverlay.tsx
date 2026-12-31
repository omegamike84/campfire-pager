import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ActiveCallState, CallParticipantTile } from "../services/callManager";
import { IconLock, IconPopOut, IconVolumeOff } from "./Icons";

interface Props {
  call: ActiveCallState;
  preferredDevices?: { input: string; output: string; video: string };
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

function Tile({
  tile,
  outputDeviceId,
}: {
  tile: CallParticipantTile;
  outputDeviceId?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.srcObject = tile.videoTrack ? new MediaStream([tile.videoTrack]) : null;
    }
  }, [tile.videoTrack]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || tile.isLocal) return;
    el.srcObject = tile.audioTrack ? new MediaStream([tile.audioTrack]) : null;
    const elAny = el as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
    if (typeof elAny.setSinkId === "function" && outputDeviceId !== undefined) {
      const sinkId = !outputDeviceId || outputDeviceId === "Default" ? "" : outputDeviceId;
      void elAny.setSinkId(sinkId).catch(() => {});
    }
  }, [tile.audioTrack, tile.isLocal, outputDeviceId]);

  return (
    <div class="call-tile">
      {tile.videoTrack ? (
        <video ref={videoRef} autoPlay playsInline muted={tile.isLocal} />
      ) : (
        <div class="avatar-initials">{tile.name.slice(0, 2).toUpperCase()}</div>
      )}
      {!tile.isLocal && tile.audioTrack && <audio ref={audioRef} autoPlay />}
      <span class="call-tile-label inline-icon-label">
        <span>{tile.name}</span>
        {tile.muted && <IconVolumeOff size={12} />}
      </span>
    </div>
  );
}

export function CallOverlay({ call, preferredDevices, onToggleMic, onToggleCam, onEndCall, onSwitchDevice, onPopOut }: Props) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [nativeOutputs, setNativeOutputs] = useState<Array<{ id: string; label: string; is_default: boolean }>>([]);
  const [selectedMic, setSelectedMic] = useState("");
  const [selectedSpeaker, setSelectedSpeaker] = useState("");
  const [selectedCam, setSelectedCam] = useState("");

  useEffect(() => {
    void (async () => {
      const list = navigator.mediaDevices?.enumerateDevices
        ? await navigator.mediaDevices.enumerateDevices().catch(() => [])
        : [];
      setDevices(list);
      const webSpeakers = list.filter((d) => d.kind === "audiooutput");
      const native =
        webSpeakers.length === 0
          ? await invoke<Array<{ id: string; label: string; is_default: boolean }>>(
              "media_list_output_devices",
            ).catch(() => [])
          : [];
      setNativeOutputs(native);

      const pick = (kind: MediaDeviceKind, prefLabel?: string) => {
        const subset = list.filter((d) => d.kind === kind);
        if (prefLabel && prefLabel !== "Default") {
          const matched = subset.find((d) => d.label === prefLabel);
          if (matched) return matched.deviceId;
        }
        return subset[0]?.deviceId ?? "";
      };
      setSelectedMic(pick("audioinput", preferredDevices?.input));
      if (webSpeakers.length > 0) {
        setSelectedSpeaker(pick("audiooutput", preferredDevices?.output));
      } else if (native.length > 0) {
        const pref = preferredDevices?.output;
        const matched =
          pref && pref !== "Default"
            ? native.find((s) => s.label === pref || s.id === pref)
            : native.find((s) => s.is_default);
        setSelectedSpeaker(matched?.id ?? native[0].id);
      } else {
        setSelectedSpeaker("");
      }
      setSelectedCam(pick("videoinput", preferredDevices?.video));
    })();
  }, [call.callId]);

  const mics = devices.filter((d) => d.kind === "audioinput");
  const webSpeakers = devices.filter((d) => d.kind === "audiooutput");
  const speakers =
    webSpeakers.length > 0
      ? webSpeakers.map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Speaker ${i + 1}` }))
      : nativeOutputs.map((s) => ({ deviceId: s.id, label: s.label }));
  const cams = devices.filter((d) => d.kind === "videoinput");

  const handleSelect = (kind: "audioinput" | "audiooutput" | "videoinput", deviceId: string) => {
    if (kind === "audioinput") setSelectedMic(deviceId);
    if (kind === "audiooutput") setSelectedSpeaker(deviceId);
    if (kind === "videoinput") setSelectedCam(deviceId);
    const label =
      kind === "audiooutput"
        ? speakers.find((s) => s.deviceId === deviceId)?.label || "Default"
        : devices.find((d) => d.kind === kind && d.deviceId === deviceId)?.label || "Default";
    onSwitchDevice?.(kind, deviceId, label);
  };

  return (
    <div class="call-bar">
      <div class="row-between">
        <div class="row-start">
          <strong>Call: {call.title}</strong>
          <span class="e2ee-pill inline-icon-label">
            <IconLock size={12} />
            <span>PQ/SFrame E2EE</span>
          </span>
        </div>
        <div class="row-start">
          {onPopOut && (
            <button class="icon-btn" title="Pop Out Chat / Call" aria-label="Pop Out Chat or Call" onClick={onPopOut}>
              <IconPopOut />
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
              value={selectedMic}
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
              value={selectedSpeaker}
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
              value={selectedCam}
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
          <Tile key={p.identity} tile={p} outputDeviceId={call.preferredOutputDeviceId} />
        ))}
      </div>
    </div>
  );
}
