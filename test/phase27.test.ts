import assert from "node:assert/strict";
import test from "node:test";
import {
  selectAudioTransportBackend,
  type NativeAudioEngineStatusDto,
} from "../src/services/callManager.ts";
import { DEFAULT_PREFERENCES } from "../src/types.ts";

test("Pager defaults prefer_native_audio to false and falls back safely to livekit-js", () => {
  assert.equal(DEFAULT_PREFERENCES.prefer_native_audio, false);

  const foundationStatus: NativeAudioEngineStatusDto = {
    ready_for_calls: false,
    sframe_supported: true,
    direct_ptt_gate: true,
    dsp_supported: true,
    transport_backend: "sframe-foundation-js-fallback",
    audio_backend: "pipewire",
    detected_libraries: [],
    notes: [],
  };
  assert.equal(
    selectAudioTransportBackend({ preferNativeAudio: true, hasVideo: false }, foundationStatus),
    "livekit-js",
  );

  const readyStatus: NativeAudioEngineStatusDto = {
    ...foundationStatus,
    ready_for_calls: true,
  };
  assert.equal(
    selectAudioTransportBackend({ preferNativeAudio: true, hasVideo: false }, readyStatus),
    "native-audio",
  );
  assert.equal(
    selectAudioTransportBackend({ preferNativeAudio: true, hasVideo: true }, readyStatus),
    "livekit-js",
  );
  assert.equal(
    selectAudioTransportBackend({ preferNativeAudio: false, hasVideo: false }, readyStatus),
    "livekit-js",
  );
});
