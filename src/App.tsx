import { invoke } from "@tauri-apps/api/core";
import { isE2EESupported } from "livekit-client";
import { useEffect, useState } from "preact/hooks";

interface ProbeReport {
  hasRtpScriptTransform: boolean;
  hasCreateEncodedStreams: boolean;
  livekitE2eeSupported: boolean;
  rssKb: number;
  userAgent: string;
}

export function App() {
  const [report, setReport] = useState<ProbeReport | null>(null);

  useEffect(() => {
    void (async () => {
      const hasRtpScriptTransform = typeof (globalThis as any).RTCRtpScriptTransform === "function";
      const hasCreateEncodedStreams =
        typeof (globalThis as any).RTCRtpSender?.prototype?.createEncodedStreams === "function";
      let livekitE2eeSupported = false;
      try {
        livekitE2eeSupported = isE2EESupported();
      } catch {
        livekitE2eeSupported = false;
      }
      let rssKb = 0;
      try {
        rssKb = await invoke<number>("get_process_rss_kb");
      } catch {
        rssKb = 0;
      }
      const next: ProbeReport = {
        hasRtpScriptTransform,
        hasCreateEncodedStreams,
        livekitE2eeSupported,
        rssKb,
        userAgent: navigator.userAgent,
      };
      setReport(next);
      try {
        await invoke("report_smoke_check", { jsonReport: JSON.stringify(next) });
      } catch {
        // running outside Tauri shell
      }
    })();
  }, []);

  return (
    <div class="shell">
      <aside class="rail">
        <div class="brand">Campfire Pager</div>
        <div class="muted">Phase 0 Bootstrap</div>
      </aside>
      <main class="canvas">
        <h1>Post-Quantum Pager Runtime Probe</h1>
        {report ? (
          <pre class="probe">{JSON.stringify(report, null, 2)}</pre>
        ) : (
          <p class="muted">Running SFrame & RSS probe…</p>
        )}
      </main>
    </div>
  );
}
