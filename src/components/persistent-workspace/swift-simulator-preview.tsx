"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Camera,
  CameraOff,
  Check,
  ChevronDown,
  ChevronUp,
  ListChecks,
  Loader2,
  Maximize2,
  MoreHorizontal,
  RefreshCw,
  RotateCw,
  Smartphone,
  Square,
  Tablet,
} from "lucide-react";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import {
  SwiftStreamClient,
  type SimBuildStatus,
  type SimCalibration,
  type SimLogStream,
  type SimDuoDisplay,
  type SimDuoState,
  type SimInput,
  type SimSessionState,
  type SimVideoConfig,
} from "./swift-stream-client";
import { DuoViewer, type DuoViewerHandle } from "./duo/duo-viewer";
import { simInputForKey } from "./sim-key-input";
import { SwiftCameraCapture, type CameraCaptureState } from "./swift-camera-capture";
import { SimVideoDecoder } from "./sim-video-decoder";
import { DeviceFrame, type OrientationUI } from "./device-frame";
import { usePreviewDevices } from "./use-preview-devices";
import {
  PREVIEW_DEVICE_LABELS,
  loadDevicePref,
  resolveDevicePref,
  saveDevicePref,
  loadOrientationPref,
  saveOrientationPref,
  type PreviewDeviceModel,
} from "./swift-preview-prefs";
import { cn } from "@/lib/utils";
import type { SimulatorProvider } from "@/lib/simulator-provider";
import { LocalSimulatorSetup } from "./local-simulator-setup";
import { rebuildLocalSession } from "./local-simulator-client";
import { useToast } from "@/components/ui/toast";
import { BuildIssuesPanel } from "./build-issues-panel";
import type { SimBuildDiagnostic } from "./swift-stream-client";
import {
  acquireSession,
  forceEndSession,
  releaseSession,
} from "./swift-preview-session-pool";

// Device bezel geometry lives in <DeviceFrame>. Both devices default to portrait
// (the orientation they actually boot in) so a session never depends on a
// rotation to come up; landscape is reached via the orientation toggle.
function naturalOrientation(_model: PreviewDeviceModel): OrientationUI {
  return "portrait";
}

/**
 * Draw a decoded frame to the canvas, compensating for the iOS-26 simulator
 * quirk where the captured framebuffer stays portrait even when the app is in
 * landscape (content rendered sideways). The app rotates its UI clockwise
 * within the portrait framebuffer, so for a landscape display we swap the
 * canvas to landscape dims and counter-rotate the source 90° CCW so it shows
 * upright; for portrait we draw 1:1. `sw`/`sh` are the source's natural dims.
 * The direction must stay in sync with norm() and the DeviceFrame bezel.
 */
function blitToCanvas(
  canvas: HTMLCanvasElement,
  source: CanvasImageSource,
  sw: number,
  sh: number,
  landscape: boolean,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  if (landscape) {
    if (canvas.width !== sh || canvas.height !== sw) {
      canvas.width = sh;
      canvas.height = sw;
    }
    ctx.save();
    ctx.translate(0, canvas.height); // = sw
    ctx.rotate(-Math.PI / 2); // 90° counter-clockwise
    ctx.drawImage(source, 0, 0, sw, sh);
    ctx.restore();
  } else {
    if (canvas.width !== sw || canvas.height !== sh) {
      canvas.width = sw;
      canvas.height = sh;
    }
    ctx.drawImage(source, 0, 0, sw, sh);
  }
}

interface SwiftSimulatorPreviewProps {
  projectId: string;
  /** Layout mode. "full" is the original Preview-tab layout. "pip" is a
   * compact draggable picture-in-picture suitable for overlaying the code
   * editor. */
  mode?: "full" | "pip";
  /** Open a project file at the given 1-based line. Wired by the workspace
   * shell so error rows in the Issues panel are click-to-jump. */
  onOpenFile?: (path: string, line: number) => void;
  /** Stop the session. Caller (workspace) is expected to unmount the preview
   * after this; the session DELETE happens in our cleanup effect. */
  onStop?: () => void;
  /** Pop the PIP back to full-screen Preview tab. Pip-only. */
  onExpand?: () => void;
  /** The agent requested a start while this preview is mounted but its
   * session is dead (ended/error) — the component can't re-provision itself,
   * so it asks the workspace shell to remount it (fresh session → fresh
   * build). */
  onRestartRequested?: () => void;
  /** Last-seen simulator screenshots per device family. Shown blurred inside
   * the device screen while the session boots; de-blurs on the first frame. */
  screenshots?: { iphone?: string | null; ipad?: string | null };
}

type PillState =
  | { kind: "idle" }
  | { kind: "starting"; label: string }
  | { kind: "building"; startedAt: number }
  | { kind: "installing" }
  | { kind: "live" }
  | { kind: "failed"; message: string; exitCode?: number }
  | { kind: "ended"; reason?: string }
  | { kind: "error"; message: string };

interface LogLine {
  line: string;
  stream: SimLogStream;
}

const LOG_RING = 400;

/** A local Mac (Botflow Companion) runs the iPhone and the iPad. */
const LOCAL_DEVICES: PreviewDeviceModel[] = ["iPhone-16-Pro", "iPad-Pro"];

let localSetupConfirmed = false;

export function SwiftSimulatorPreview(props: SwiftSimulatorPreviewProps) {
  const [provider, setProvider] = useState<SimulatorProvider | null>(null);
  // Devices this user can start. The iPhone Duo is only listed when a
  // simulator host that has it serves them; the answer arrives separately (it
  // asks the hosts) and nothing here waits on it — except a user whose last
  // device was the Duo, who needs it to know what to start.
  const { devices, ready: devicesReady } = usePreviewDevices(props.projectId);
  const [error, setError] = useState<string | null>(null);
  const [localReady, setLocalReady] = useState(localSetupConfirmed);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void (async () => {
      try {
        const response = await fetch("/api/swift-preview/config", { cache: "no-store", signal: controller.signal });
        const body = await response.json();
        if (!response.ok || !["cloud", "local"].includes(body.provider)) {
          throw new Error(body.error || "Could not load preview configuration.");
        }
        setProvider(body.provider);
      } catch (error) {
        if (!controller.signal.aborted) setError((error as Error).message);
      }
    })();
    return () => controller.abort();
  }, [retry]);
  if (error) return <div className="p-5 text-sm text-muted" role="alert">{error} <button className="text-accent underline" onClick={() => setRetry((r) => r + 1)}>Retry</button></div>;
  const awaitingDevices = !devicesReady && loadDevicePref() === "iPhone-Duo";
  if (!provider || awaitingDevices) return <div className="flex items-center gap-2 p-5 text-sm text-muted"><Loader2 size={16} className="animate-spin" />Checking preview availability…</div>;
  if (provider === "local" && !localReady) return <LocalSimulatorSetup onReady={() => { localSetupConfirmed = true; setLocalReady(true); }} />;
  return <ActiveSwiftSimulatorPreview {...props} provider={provider} devices={provider === "local" ? LOCAL_DEVICES : devices} onLocalSetup={() => { localSetupConfirmed = false; setLocalReady(false); }} />;
}

function ActiveSwiftSimulatorPreview({
  projectId,
  mode = "full",
  onOpenFile,
  onStop,
  onExpand,
  onRestartRequested,
  screenshots,
  provider,
  devices,
  onLocalSetup,
}: SwiftSimulatorPreviewProps & {
  provider: SimulatorProvider;
  devices: PreviewDeviceModel[];
  onLocalSetup: () => void;
}) {
  const isPip = mode === "pip";
  const { toast } = useToast();
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [pill, setPill] = useState<PillState>({ kind: "starting", label: "Provisioning…" });
  const [calibration, setCalibration] = useState<SimCalibration | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [diagnostics, setDiagnostics] = useState<SimBuildDiagnostic[]>([]);
  const [diagnosticsFinalized, setDiagnosticsFinalized] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [fps, setFps] = useState(0);
  const [kbdFocused, setKbdFocused] = useState(false);
  const [cameraState, setCameraState] = useState<CameraCaptureState>("idle");

  // Device family + orientation. Changing device restarts the session (different
  // simulator); changing orientation rotates live (no rebuild). `liveOrientation`
  // is what the host reports — used for the bezel so it matches the real stream
  // even if a rotate silently fails.
  // Default to the device/orientation the user last used (persisted globally).
  const [deviceModel, setDeviceModel] = useState<PreviewDeviceModel>(() => resolveDevicePref(devices));
  const isDuo = deviceModel === "iPhone-Duo";
  const [orientation, setOrientation] = useState<OrientationUI>(loadOrientationPref);
  // iPhone Duo: the host's report of the hinge and the two panels, and the
  // optional input its session honours (hinge, second finger, orientation).
  const [duoState, setDuoState] = useState<SimDuoState | null>(null);
  const [features, setFeatures] = useState<string[]>([]);
  const duoRef = useRef<DuoViewerHandle | null>(null);
  const duoDecodersRef = useRef<Partial<Record<SimDuoDisplay, SimVideoDecoder>>>({});
  const duoStateRef = useRef<SimDuoState | null>(null);
  const [liveOrientation, setLiveOrientation] = useState<OrientationUI | null>(null);
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // The orientation currently shown (live takes precedence). Held in a ref so the
  // draw/input callbacks (which capture state once) always see the latest value.
  // On iOS 26 the simulator's captured frame is ALWAYS portrait even when the app
  // is landscape — so for a landscape orientation we rotate the video 90° in the
  // canvas and inverse-map pointer coordinates. See blitFrameToCanvas / norm().
  const displayOrientationRef = useRef<OrientationUI>(loadOrientationPref());
  const clientRef = useRef<SwiftStreamClient | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ pos: { normX: number; normY: number } } | null>(null);
  const buildStartedAtRef = useRef<number | null>(null);
  const frameCountRef = useRef(0);
  const fpsTimeRef = useRef(Date.now());
  const videoDecoderRef = useRef<SimVideoDecoder | null>(null);
  const cameraRef = useRef<SwiftCameraCapture | null>(null);
  // Orientation the user just asked for via the toggle; compared against what
  // the host reports back so we can tell the user when a rotate didn't apply.
  const pendingOrientationRef = useRef<OrientationUI | null>(null);

  // ── Build-result publishing (agent's blocking startSimulator reads this) ──
  // One buildId per xcodebuild attempt; the diagnostics/finalized refs mirror
  // the equivalent state so publish callbacks always see the latest set
  // without re-subscribing the WS handlers.
  const buildIdRef = useRef<string | null>(null);
  const buildStateRef = useRef<"started" | "succeeded" | "failed" | null>(null);
  const diagnosticsRef = useRef<SimBuildDiagnostic[]>([]);
  const diagnosticsFinalizedRef = useRef(false);

  const publishBuild = useCallback(
    (extra?: { exitCode?: number | null; message?: string | null }) => {
      const buildId = buildIdRef.current;
      const state = buildStateRef.current;
      if (!buildId || !state) return;
      // Cap client-side (errors first) so a diagnostic-heavy build can't
      // produce an oversized body; the server re-caps defensively. Snippets
      // are stripped — the agent only needs file:line + message.
      const capped = [...diagnosticsRef.current]
        .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1))
        .slice(0, 80)
        .map((d) => ({
          severity: d.severity,
          file: d.file,
          line: d.line,
          column: d.column,
          message: d.message.slice(0, 600),
        }));
      // NO keepalive: it caps the body at 64KB (diagnostics can exceed it) and
      // a plain fetch survives component unmount anyway.
      void fetch(`/api/projects/${projectId}/swift-preview/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          build: {
            buildId,
            state,
            diagnostics: capped,
            finalized: diagnosticsFinalizedRef.current,
            ...(extra ?? {}),
          },
        }),
      }).catch(() => {});
    },
    [projectId],
  );

  // ── Last-seen screenshot overlay + capture ───────────────────────────────
  // While the session boots, the previous run's screenshot (if any) covers the
  // black screen under a blur; the FIRST decoded frame triggers a ~700ms
  // de-blur, then the overlay unmounts. The canvas is also grabbed (toBlob)
  // periodically and on Stop so the next stopped state shows fresh content.
  const [hasFrame, setHasFrame] = useState(false);
  const hasFrameRef = useRef(false);
  const [screenshotOverlayGone, setScreenshotOverlayGone] = useState(false);
  const deviceModelRef = useRef<PreviewDeviceModel>(deviceModel);
  const lastScreenshotAtRef = useRef(0);

  const markFrame = useCallback(() => {
    if (!hasFrameRef.current) {
      hasFrameRef.current = true;
      setHasFrame(true);
    }
  }, []);

  const captureScreenshot = useCallback((force = false) => {
    // The stored "last seen" frame and the project thumbnail are drawn into a
    // flat iPhone or iPad bezel; a Duo frame has no place in either yet.
    if (deviceModelRef.current === "iPhone-Duo") return;
    const canvas = canvasRef.current;
    if (!canvas || !hasFrameRef.current) return;
    if (!force && Date.now() - lastScreenshotAtRef.current < 10_000) return;
    lastScreenshotAtRef.current = Date.now();
    try {
      canvas.toBlob(
        (blob) => {
          if (!blob) return;
          const form = new FormData();
          form.append("file", blob, "simulator.jpg");
          form.append(
            "deviceModel",
            deviceModelRef.current === "iPad-Pro" ? "iPad-Pro" : "iPhone-16-Pro",
          );
          // NO keepalive here: keepalive caps the body at 64KB and a frame
          // JPEG is far bigger — the browser would reject the request outright.
          // A plain fetch survives component unmount (only page navigation
          // kills it), which covers the Stop-then-unmount path.
          void fetch(`/api/projects/${projectId}/swift-preview/screenshot`, {
            method: "POST",
            body: form,
          }).then((res) => {
            if (!res.ok) console.warn("[swift-screenshot] upload failed:", res.status);
          }).catch((e) => console.warn("[swift-screenshot] upload failed:", e));
        },
        "image/jpeg",
        0.85,
      );
    } catch {
      // Canvas hiccup — next interval tries again.
    }
  }, [projectId]);

  // ────────────────────────────────────────────────────────────────────────────
  // Session lifecycle — delegated to a refcounted pool keyed by projectId.
  //
  // Why a pool: React Strict Mode (dev) double-invokes effects (mount →
  // cleanup → mount). The old code POSTed `/swift-preview/start` on each
  // mount, producing two sessions per page open — slot pressure, racing
  // WebSockets, "Provisioning…" hangs. The pool dedupes by projectId so
  // strict-mode's second mount RE-CLAIMS the in-flight session instead of
  // creating a parallel one.
  //
  // Cleanup releases the refcount; the pool defers the actual DELETE by a
  // short grace window. On real unmount the timer fires; on strict-mode
  // remount the new acquire cancels the timer.
  //
  // The Stop button (parent's onStop callback) calls forceEndSession()
  // *before* unmounting so user intent to stop bypasses the grace window.
  // ────────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    let client: SwiftStreamClient | null = null;

    // Fresh session (mount or device switch) — frames from the previous
    // session don't count toward the de-blur.
    hasFrameRef.current = false;
    setHasFrame(false);
    setScreenshotOverlayGone(false);
    deviceModelRef.current = deviceModel;
    setDuoState(null);
    duoStateRef.current = null;
    setFeatures([]);
    duoRef.current?.clearFrames();

    (async () => {
      try {
        setPill({ kind: "starting", label: "Provisioning…" });
        const data = await acquireSession(projectId, { deviceModel, orientation, provider });
        if (cancelled) return;
        setSessionId(data.sessionId);
        setPill({ kind: "starting", label: "Connecting…" });

        client = new SwiftStreamClient(data.wsUrl, {
          onOpen: () => setPill({ kind: "starting", label: "Waiting for host…" }),
          onClose: () => setPill((p) => (p.kind === "live" ? { kind: "ended" } : p)),
          onState: handleState,
          onCalibration: (cal) => {
            setCalibration(cal);
            setFeatures(cal.features);
          },
          onDuoState: (state) => {
            duoStateRef.current = state;
            setDuoState(state);
          },
          onFrame: drawFrame,
          onVideoConfig: handleVideoConfig,
          onVideoChunk: handleVideoChunk,
          onStatus: (msg) => appendLog(msg, "stdout"),
          onError: (msg) => setPill({ kind: "error", message: msg }),
          onBuildStatus: handleBuildStatus,
          onBuildLog: appendLog,
          onBuildDiagnostics: handleBuildDiagnostics,
          onCameraRequest: (active) => {
            // The app opened/closed its camera — auto start/stop the webcam so
            // the user gets the permission prompt exactly when it's needed.
            if (active) startCamera();
            else stopCamera();
          },
          onOrientation: (o) => {
            setLiveOrientation(o);
            const pending = pendingOrientationRef.current;
            if (pending) {
              pendingOrientationRef.current = null;
              if (o !== pending) {
                // The host couldn't rotate the device (needs Accessibility
                // permission on the companion Mac). Sync the control to reality
                // and tell the user instead of silently doing nothing.
                setOrientation(o);
                toast({
                  title: "Couldn't rotate the simulator",
                  description:
                    "The companion Mac needs Accessibility permission to rotate the device, so it stays in " +
                    o +
                    " for now.",
                });
              }
            }
          },
        });
        clientRef.current = client;
        client.start();
      } catch (e) {
        if (cancelled) return;
        setPill({ kind: "error", message: (e as Error).message });
      }
    })();

    return () => {
      cancelled = true;
      // Stop the webcam (turns off the browser indicator light) before the WS.
      if (cameraRef.current) {
        cameraRef.current.stop();
        cameraRef.current = null;
      }
      if (clientRef.current) {
        clientRef.current.close();
        clientRef.current = null;
      }
      videoDecoderRef.current?.close();
      videoDecoderRef.current = null;
      for (const decoder of Object.values(duoDecodersRef.current)) decoder?.close();
      duoDecodersRef.current = {};
      // Refcounted: the pool may defer the actual DELETE in case a strict-
      // mode remount re-claims within the grace window. Keyed by deviceModel so
      // switching device tears down the old simulator and starts a new one.
      releaseSession(projectId, { deviceModel, provider });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, deviceModel, provider]);

  // Stop is special: the user explicitly wants the simulator gone. Bypass
  // the pool grace window so the slot is freed immediately on click. Grab a
  // final screenshot first — it becomes the blurred stopped-state image.
  const handleStop = useCallback(() => {
    captureScreenshot(true);
    forceEndSession(projectId, { deviceModel, provider });
    onStop?.();
  }, [projectId, onStop, deviceModel, provider, captureScreenshot]);

  // Switch device family (iPhone ↔ iPad). The session effect (keyed on
  // deviceModel) tears down the old simulator and starts a new one in the new
  // device's natural orientation.
  const switchDevice = useCallback(
    (m: PreviewDeviceModel) => {
      setDeviceMenuOpen(false);
      if (m === deviceModel) return;
      setDeviceModel(m);
      setOrientation(naturalOrientation(m));
      setLiveOrientation(null);
      saveDevicePref(m);
      saveOrientationPref(naturalOrientation(m));
    },
    [deviceModel],
  );

  // Rotate the device live (no rebuild). The host rotates the simulator and
  // reports back via onOrientation, which updates the bezel to match.
  const toggleOrientation = useCallback(() => {
    const next: OrientationUI = orientation === "portrait" ? "landscape" : "portrait";
    pendingOrientationRef.current = next;
    setOrientation(next);
    setLiveOrientation(null);
    saveOrientationPref(next);
    clientRef.current?.sendSetOrientation(next);
  }, [orientation]);

  // ────────────────────────────────────────────────────────────────────────────
  // Webcam → simulator camera. getUserMedia (browser permission prompt) → JPEG
  // frames over the WS → host agent → injected camera shim. Started either
  // automatically when the app opens its camera (onCameraRequest) or manually
  // via the toolbar toggle.
  // ────────────────────────────────────────────────────────────────────────────
  const startCamera = useCallback(() => {
    if (cameraRef.current && cameraRef.current.state !== "idle") return;
    const capture =
      cameraRef.current ??
      new SwiftCameraCapture({
        onFrame: (jpeg, ts) => clientRef.current?.sendCameraFrame(jpeg, ts),
        onStateChange: (s) => {
          setCameraState(s);
          if (s === "active") clientRef.current?.sendCameraState(true);
          else if (s === "idle") clientRef.current?.sendCameraState(false);
          else if (s === "denied") {
            toast({
              title: "Camera blocked",
              description: "Allow camera access in your browser to use the webcam in the simulator.",
            });
          } else if (s === "unsupported") {
            toast({ title: "Camera unsupported", description: "This browser can't share a webcam." });
          }
        },
      });
    cameraRef.current = capture;
    void capture.start();
  }, [toast]);

  const stopCamera = useCallback(() => {
    cameraRef.current?.stop();
  }, []);

  const toggleCamera = useCallback(() => {
    const s = cameraRef.current?.state ?? "idle";
    if (s === "active" || s === "requesting") stopCamera();
    else startCamera();
  }, [startCamera, stopCamera]);

  // ────────────────────────────────────────────────────────────────────────────
  // Event handlers
  // ────────────────────────────────────────────────────────────────────────────
  const handleState = useCallback(
    (state: SimSessionState, queuePosition?: number, reason?: string) => {
      // Side-effect (toast) must live outside the setPill updater, which has
      // to stay pure. The inactivity reaper is the one case we explain loudly.
      if (state === "ended" && reason === "inactivity") {
        toast({
          title: "Simulator closed",
          description: "Closed after 3 minutes of inactivity. Click Preview to start a new one.",
        });
      }
      setPill((current) => {
        switch (state) {
          case "queued": {
            // queuePosition flows from the controller via the WS state msg;
            // when undefined (briefly between placement and first heartbeat)
            // we fall back to the generic "Reserving slot…" label rather than
            // flashing "#?" which looks broken.
            const label =
              typeof queuePosition === "number"
                ? `Queued — #${queuePosition} in line`
                : "Reserving slot…";
            return { kind: "starting", label };
          }
          case "building":
            // build_status 'started' will install a timer.
            return current.kind === "building"
              ? current
              : { kind: "building", startedAt: buildStartedAtRef.current ?? Date.now() };
          case "starting":
            return { kind: "installing" };
          case "streaming":
            setRebuilding(false);
            return { kind: "live" };
          case "ended":
            return { kind: "ended", reason };
          case "error":
            return current.kind === "failed"
              ? current
              : { kind: "error", message: "Session error" };
        }
      });
    },
    [toast],
  );

  const handleBuildStatus = useCallback(
    (status: SimBuildStatus) => {
      switch (status.state) {
        case "started":
          buildStartedAtRef.current = Date.now();
          // Reset all build buffers — the panel should not show stale issues
          // from the previous build attempt.
          setLogs([]);
          setDiagnostics([]);
          setDiagnosticsFinalized(false);
          setIssuesOpen(false);
          // Fresh build attempt → fresh id + reset publish mirrors.
          buildIdRef.current = crypto.randomUUID();
          buildStateRef.current = "started";
          diagnosticsRef.current = [];
          diagnosticsFinalizedRef.current = false;
          publishBuild();
          setPill({ kind: "building", startedAt: buildStartedAtRef.current });
          break;
        case "succeeded":
          buildStateRef.current = "succeeded";
          publishBuild({ message: status.message ?? null });
          setPill({ kind: "installing" });
          break;
        case "failed":
          buildStateRef.current = "failed";
          publishBuild({
            exitCode: status.exitCode ?? null,
            message: status.message ?? "Build failed",
          });
          setPill({
            kind: "failed",
            message: status.message ?? "Build failed",
            exitCode: status.exitCode,
          });
          if (isPip) {
            // In PIP we don't render the Issues panel — bounce the user to
            // the Preview tab via a toast action so they can see the errors.
            toast({
              title: "Build failed",
              description: "Click to view errors",
              // Toast helper has no native action prop; we just expand for now.
            });
            onExpand?.();
          } else {
            // Auto-open the structured Issues panel so the failure is visible.
            setIssuesOpen(true);
          }
          break;
      }
    },
    [isPip, onExpand, toast, publishBuild],
  );

  const appendLog = useCallback((line: string, stream: SimLogStream) => {
    setLogs((prev) => {
      const next = [...prev, { line, stream }];
      if (next.length > LOG_RING) next.splice(0, next.length - LOG_RING);
      return next;
    });
  }, []);

  const handleBuildDiagnostics = useCallback(
    (diags: SimBuildDiagnostic[], final: boolean) => {
      const dedupe = (prev: SimBuildDiagnostic[]): SimBuildDiagnostic[] => {
        const key = (d: SimBuildDiagnostic): string =>
          `${d.file}:${d.line}:${d.column}:${d.severity}:${d.message}`;
        const seen = new Set(prev.map(key));
        const merged = [...prev];
        for (const d of diags) {
          if (!seen.has(key(d))) {
            seen.add(key(d));
            merged.push(d);
          }
        }
        return merged;
      };
      if (final) {
        // Authoritative xcresult set: replace whatever live ones we had.
        setDiagnostics(diags);
        setDiagnosticsFinalized(true);
        diagnosticsRef.current = diags;
        diagnosticsFinalizedRef.current = true;
        // Re-publish the (terminal) build result now that the authoritative
        // diagnostics are in — the agent's waiter prefers the finalized set.
        if (buildStateRef.current === "succeeded" || buildStateRef.current === "failed") {
          publishBuild();
        }
      } else {
        // Live incremental — dedupe so the regex parser firing repeatedly
        // doesn't pile up the same issue.
        setDiagnostics(dedupe);
        diagnosticsRef.current = dedupe(diagnosticsRef.current);
      }
      // On a successful build with warnings, auto-show the panel so the
      // warning chip isn't a silent secret.
      if (final && diags.length > 0) setIssuesOpen(true);
    },
    [publishBuild],
  );

  // Auto-scroll log to bottom of the raw-log disclosure (when the Issues panel
  // is open AND the user has expanded the raw log inside it). The Panel owns
  // its own scroll for the issues list; this ref is unused now but kept for
  // potential future raw-log scroll-to-bottom inside the panel.
  useEffect(() => {
    if (!issuesOpen) return;
    const el = logBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs, issuesOpen]);

  // Keep the draw/input callbacks' view of the current orientation fresh.
  useEffect(() => {
    displayOrientationRef.current = liveOrientation ?? orientation;
  }, [orientation, liveOrientation]);

  // Keep the screenshot uploader's device label fresh.
  useEffect(() => {
    deviceModelRef.current = deviceModel;
  }, [deviceModel]);

  // ── Publish actual stream state (agent's getSimulatorStatus reads this) ──
  useEffect(() => {
    const state =
      pill.kind === "starting"
        ? "starting"
        : pill.kind === "building"
          ? "building"
          : pill.kind === "installing"
            ? "installing"
            : pill.kind === "live"
              ? "live"
              : pill.kind === "failed" || pill.kind === "error"
                ? "failed"
                : "stopped"; // idle | ended
    void fetch(`/api/projects/${projectId}/swift-preview/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state, deviceModel }),
      keepalive: true,
    }).catch(() => {});
  }, [pill.kind, projectId, deviceModel]);

  // Publish "stopped" when the preview unmounts (Stop button / tab close).
  useEffect(() => {
    return () => {
      void fetch(`/api/projects/${projectId}/swift-preview/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "stopped", deviceModel: null }),
        keepalive: true,
      }).catch(() => {});
    };
  }, [projectId]);

  // ── Periodic screenshot while live ───────────────────────────────────────
  useEffect(() => {
    if (pill.kind !== "live") return;
    // First grab shortly after going live, then every 30s.
    const first = setTimeout(() => captureScreenshot(), 5_000);
    const timer = setInterval(() => captureScreenshot(), 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [pill.kind, captureScreenshot]);

  // ── Screenshot overlay de-blur: first frame → 700ms transition → unmount ─
  useEffect(() => {
    if (!hasFrame) return;
    const t = setTimeout(() => setScreenshotOverlayGone(true), 750);
    return () => clearTimeout(t);
  }, [hasFrame]);

  // ── Agent-panel screenshot bridge ────────────────────────────────────────
  // The AgentPanel shows a "screenshot the simulator" button but can't reach
  // this canvas directly. We coordinate over window events (scoped by
  // projectId): broadcast whether a frame is grabbable so the button can
  // enable/grey itself, and on request hand the current canvas back as a JPEG
  // blob for the panel to attach like an uploaded image.
  const simShotAvailable = pill.kind === "live" && hasFrame;
  const availableRef = useRef(false);
  availableRef.current = simShotAvailable;

  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent("swift-sim-availability", {
        detail: { projectId, available: simShotAvailable },
      }),
    );
  }, [projectId, simShotAvailable]);

  useEffect(() => {
    const onQuery = (e: Event) => {
      const d = (e as CustomEvent<{ projectId: string }>).detail;
      if (!d || d.projectId !== projectId) return;
      window.dispatchEvent(
        new CustomEvent("swift-sim-availability", {
          detail: { projectId, available: availableRef.current },
        }),
      );
    };
    const onCapture = (e: Event) => {
      const d = (e as CustomEvent<{ projectId: string; requestId: string }>).detail;
      if (!d || d.projectId !== projectId) return;
      const respond = (detail: { blob?: Blob; error?: string }) =>
        window.dispatchEvent(
          new CustomEvent("swift-sim-capture-response", {
            detail: {
              projectId,
              requestId: d.requestId,
              deviceModel: deviceModelRef.current,
              ...detail,
            },
          }),
        );
      if (deviceModelRef.current === "iPhone-Duo") {
        // The Duo has no flat canvas: ask its viewer for the panel in use, upright.
        void (duoRef.current?.capture() ?? Promise.resolve(null)).then((blob) =>
          respond(blob ? { blob } : { error: "The simulator isn't streaming a frame yet." }),
        );
        return;
      }
      const canvas = canvasRef.current;
      if (!canvas || !hasFrameRef.current) {
        respond({ error: "The simulator isn't streaming a frame yet." });
        return;
      }
      try {
        canvas.toBlob(
          (blob) => respond(blob ? { blob } : { error: "Couldn't read the simulator screen." }),
          "image/jpeg",
          0.9,
        );
      } catch {
        respond({ error: "Couldn't read the simulator screen." });
      }
    };
    window.addEventListener("swift-sim-availability-query", onQuery);
    window.addEventListener("swift-sim-capture-request", onCapture);
    return () => {
      window.removeEventListener("swift-sim-availability-query", onQuery);
      window.removeEventListener("swift-sim-capture-request", onCapture);
      // Unmounting (Stop / tab close) — tell the panel the grab is gone so its
      // button greys out.
      window.dispatchEvent(
        new CustomEvent("swift-sim-availability", { detail: { projectId, available: false } }),
      );
    };
  }, [projectId]);

  const drawFrame = useCallback((b64: string) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const img = new Image();
    img.onload = () => {
      blitToCanvas(
        canvas,
        img,
        img.naturalWidth,
        img.naturalHeight,
        displayOrientationRef.current === "landscape",
      );
      markFrame();
      frameCountRef.current++;
      const now = Date.now();
      const elapsed = now - fpsTimeRef.current;
      if (elapsed >= 1000) {
        setFps(Math.round((frameCountRef.current * 1000) / elapsed));
        frameCountRef.current = 0;
        fpsTimeRef.current = now;
      }
    };
    img.src = `data:image/jpeg;base64,${b64}`;
  }, [markFrame]);

  const countFrame = useCallback(() => {
    frameCountRef.current++;
    const now = Date.now();
    const elapsed = now - fpsTimeRef.current;
    if (elapsed >= 1000) {
      setFps(Math.round((frameCountRef.current * 1000) / elapsed));
      frameCountRef.current = 0;
      fpsTimeRef.current = now;
    }
  }, []);

  const handleVideoConfig = useCallback((config: SimVideoConfig) => {
    if (!("VideoDecoder" in window)) {
      setPill({
        kind: "error",
        message: "This browser does not support WebCodecs VideoDecoder. Use Chrome or Edge for H.264 simulator streaming.",
      });
      return;
    }

    // iPhone Duo: one stream per panel, decoded straight onto the 3D model.
    const display = config.display;
    if (display) {
      duoDecodersRef.current[display]?.close();
      duoDecodersRef.current[display] = new SimVideoDecoder({
        width: config.width,
        height: config.height,
        onFrame: (frame) => {
          // The decoder closes its frame when this returns; the viewer keeps a copy.
          duoRef.current?.pushFrame(display, frame.clone());
          markFrame();
          // Count the panel that is on (the other only ticks over).
          const state = duoStateRef.current;
          if (!state || state[display].lit) countFrame();
        },
        onFatal: (message) => {
          setPill({ kind: "error", message: `Video decoder error: ${message}` });
        },
      });
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;

    videoDecoderRef.current?.close();

    canvas.width = config.width;
    canvas.height = config.height;

    // SimVideoDecoder rebuilds itself after a decoder error (falling back from
    // the software decoder to the browser's default); onFatal only fires once
    // that recovery is exhausted, with the decoder's own error.
    videoDecoderRef.current = new SimVideoDecoder({
      width: config.width,
      height: config.height,
      onFrame: (frame) => {
        const c = canvasRef.current;
        if (c) {
          blitToCanvas(
            c,
            frame,
            frame.displayWidth,
            frame.displayHeight,
            displayOrientationRef.current === "landscape",
          );
        }
        markFrame();
        frameCountRef.current++;
        const now = Date.now();
        const elapsed = now - fpsTimeRef.current;
        if (elapsed >= 1000) {
          setFps(Math.round((frameCountRef.current * 1000) / elapsed));
          frameCountRef.current = 0;
          fpsTimeRef.current = now;
        }
      },
      onFatal: (message) => {
        setPill({ kind: "error", message: `Video decoder error: ${message}` });
      },
    });
  }, [markFrame, countFrame]);

  const handleVideoChunk = useCallback(
    (chunk: Uint8Array, timestampMs: number, keyframe: boolean, streamIndex: number) => {
      if (deviceModelRef.current === "iPhone-Duo") {
        duoDecodersRef.current[streamIndex === 1 ? "inner" : "cover"]?.decode(chunk, timestampMs, keyframe);
        return;
      }
      videoDecoderRef.current?.decode(chunk, timestampMs, keyframe);
    },
    [],
  );

  const sendDuoInput = useCallback((input: SimInput) => {
    clientRef.current?.sendInput(input);
  }, []);

  // ────────────────────────────────────────────────────────────────────────────
  // Input plumbing — only active when streaming
  // ────────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (pill.kind !== "live") return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const norm = (e: MouseEvent | WheelEvent): { normX: number; normY: number } => {
      const r = canvas.getBoundingClientRect();
      const dnx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      const dny = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
      // In landscape the canvas shows the portrait device surface rotated 90° CCW
      // (see blitToCanvas), so invert that to get coordinates in the device's
      // (portrait) surface space — which is what the host's tap mapping expects.
      // (CCW: snx=1-dny, sny=dnx.)
      if (displayOrientationRef.current === "landscape") {
        return { normX: 1 - dny, normY: dnx };
      }
      return { normX: dnx, normY: dny };
    };

    const onDown = (e: MouseEvent): void => {
      // preventDefault() suppresses text-selection during a drag — but it also
      // blocks the canvas from receiving keyboard focus, so focus it explicitly.
      e.preventDefault();
      canvas.focus();
      dragRef.current = { pos: norm(e) };
    };
    const onUp = (e: MouseEvent): void => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      const end = norm(e);
      const dx = end.normX - drag.pos.normX;
      const dy = end.normY - drag.pos.normY;
      const client = clientRef.current;
      if (!client) return;
      if (Math.hypot(dx, dy) < 0.015) {
        client.sendInput({ kind: "tap", normX: end.normX, normY: end.normY });
      } else {
        client.sendInput({
          kind: "swipe",
          startX: drag.pos.normX,
          startY: drag.pos.normY,
          endX: end.normX,
          endY: end.normY,
        });
      }
    };
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const { normX, normY } = norm(e);
      clientRef.current?.sendInput({
        kind: "scroll",
        normX,
        normY,
        deltaX: e.deltaX,
        deltaY: e.deltaY,
      });
    };
    const onCtx = (e: MouseEvent): void => e.preventDefault();

    // Keyboard: the canvas is focusable (tabIndex=0). Printable characters and
    // the named keys go to the device; Cmd/Ctrl/Alt shortcuts stay with the
    // browser (see simInputForKey).
    const onKeyDown = (e: KeyboardEvent): void => {
      const client = clientRef.current;
      if (!client) return;
      const input = simInputForKey(e);
      if (!input) return;
      e.preventDefault();
      client.sendInput(input);
    };
    const onFocusChange = (): void => setKbdFocused(document.activeElement === canvas);

    canvas.addEventListener("mousedown", onDown);
    window.addEventListener("mouseup", onUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("contextmenu", onCtx);
    canvas.addEventListener("keydown", onKeyDown);
    canvas.addEventListener("focus", onFocusChange);
    canvas.addEventListener("blur", onFocusChange);
    return () => {
      canvas.removeEventListener("mousedown", onDown);
      window.removeEventListener("mouseup", onUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", onCtx);
      canvas.removeEventListener("keydown", onKeyDown);
      canvas.removeEventListener("focus", onFocusChange);
      canvas.removeEventListener("blur", onFocusChange);
    };
  }, [pill.kind]);


  // ────────────────────────────────────────────────────────────────────────────
  // Rebuild
  // ────────────────────────────────────────────────────────────────────────────
  const onRebuild = useCallback(async () => {
    if (!sessionId || rebuilding) return;
    setRebuilding(true);
    setPill({ kind: "building", startedAt: Date.now() });
    // Reset all build buffers — same logic as a fresh 'build_status:started'.
    setLogs([]);
    setDiagnostics([]);
    setDiagnosticsFinalized(false);
    try {
      if (provider === "local") {
        await rebuildLocalSession(projectId, sessionId);
        return;
      }
      const res = await fetch(
        `/api/projects/${projectId}/swift-preview/rebuild?sessionId=${encodeURIComponent(sessionId)}`,
        { method: "POST" },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      // Subsequent build_status / state events drive the UI from here.
    } catch (e) {
      setPill({ kind: "error", message: (e as Error).message });
      setRebuilding(false);
    }
  }, [projectId, sessionId, rebuilding, provider]);

  // ── Agent start-while-mounted ─────────────────────────────────────────────
  // The workspace shell dispatches `swift-sim-agent-start` when the agent's
  // startSimulator tool fires. If this preview is freshly mounting, the normal
  // session flow already builds — nothing to do. But when we're already LIVE
  // (or a previous build failed), the agent expects a FRESH build of its new
  // code, so trigger a rebuild; and when the session is dead (ended/error) ask
  // the shell to remount us.
  const pillRef = useRef(pill);
  pillRef.current = pill;
  const onRebuildRef = useRef(onRebuild);
  onRebuildRef.current = onRebuild;
  const onRestartRequestedRef = useRef(onRestartRequested);
  onRestartRequestedRef.current = onRestartRequested;
  useEffect(() => {
    const onAgentStart = (e: Event) => {
      const d = (e as CustomEvent<{ projectId?: string }>).detail;
      if (!d || d.projectId !== projectId) return;
      const kind = pillRef.current.kind;
      if (kind === "live" || kind === "failed") {
        void onRebuildRef.current();
      } else if (kind === "ended" || kind === "error") {
        onRestartRequestedRef.current?.();
      }
      // starting / building / installing / idle: a build is already on its way.
    };
    window.addEventListener("swift-sim-agent-start", onAgentStart);
    return () => window.removeEventListener("swift-sim-agent-start", onAgentStart);
  }, [projectId]);

  // ────────────────────────────────────────────────────────────────────────────
  // Render
  // ────────────────────────────────────────────────────────────────────────────
  return (
    <div
      className={cn(
        // A container: the toolbar below adapts to this pane's width, not the window's.
        "@container absolute inset-0 flex flex-col",
        // Full mode: flush to top/left, 10px gap on right/bottom — matches the
        // Code/Database cards exactly. PIP keeps its tight all-around padding.
        isPip ? "gap-1 p-1.5" : "gap-2 pb-2.5 pr-2.5",
      )}
    >
      {/* Status bar — compact in PIP mode */}
      {provider === "local" && <div className="flex shrink-0 items-center justify-between px-3 py-1 text-[11px] text-muted"><span>Preview runs on your Mac</span><button onClick={onLocalSetup} className="text-accent hover:underline">Companion setup</button></div>}
      <div
        className={cn(
          "flex-shrink-0 items-center rounded-xl border border-border bg-elevated/60",
          // Narrow pane: the two actions used most keep their labels (Refresh build,
          // Stop); device, rotation, webcam and issues move into a "More" menu.
          isPip ? "flex h-7 gap-1 px-1.5" : "flex h-9 gap-2 px-3 @max-[40rem]:h-12 @max-[40rem]:pr-1.5",
        )}
      >
        {/* The status takes the room the actions leave and cuts its text off
            there: a long error must not push the buttons out of the pane. */}
        <StatusPill pill={pill} compact={isPip} />
        <div className={cn("ml-auto flex shrink-0 items-center", isPip ? "gap-1" : "gap-1.5")}>
          {/* FPS counter — full mode only */}
          {!isPip && pill.kind === "live" && (
            <span className="rounded-md bg-elevated px-2 py-0.5 font-mono text-[11px] text-muted @max-[40rem]:hidden">
              {fps} fps
            </span>
          )}
          {/* Device picker — switch iPhone ↔ iPad (restarts the session). */}
          <div className={cn("relative", !isPip && "@max-[40rem]:hidden")}>
            <button
              onClick={() => setDeviceMenuOpen((v) => !v)}
              className={cn(
                "flex items-center rounded-md border border-border bg-elevated text-muted hover:text-fg",
                isPip ? "h-5 w-5 justify-center" : "gap-1.5 px-2 py-1 text-[11px]",
              )}
              title={deviceLabel(deviceModel, provider)}
            >
              <DeviceIcon model={deviceModel} size={isPip ? 11 : 12} />
              {!isPip && <span>{deviceLabel(deviceModel, provider)}</span>}
              {!isPip && <ChevronDown size={12} />}
            </button>
            {deviceMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-[60]"
                  onClick={() => setDeviceMenuOpen(false)}
                />
                <Menu className="absolute right-0 z-[61] mt-1 w-44">
                  {devices.map((id) => (
                    <MenuItem
                      key={id}
                      role="menuitemradio"
                      aria-checked={id === deviceModel}
                      onClick={() => switchDevice(id)}
                    >
                      <DeviceIcon model={id} size={14} className="text-muted" />
                      <span className="flex-1">{deviceLabel(id, provider)}</span>
                      <Check size={14} className={cn("text-fg", id !== deviceModel && "invisible")} />
                    </MenuItem>
                  ))}
                </Menu>
              </>
            )}
          </div>
          {/* Orientation toggle — live rotate (no rebuild) while streaming. The
              Duo is turned by hand in its 3D view instead. */}
          {!isDuo && <button
            onClick={toggleOrientation}
            disabled={pill.kind !== "live"}
            className={cn(
              "flex items-center rounded-md border border-border bg-elevated text-muted hover:text-fg",
              "disabled:cursor-not-allowed disabled:opacity-40",
              isPip ? "h-5 w-5 justify-center" : "gap-1.5 px-2 py-1 text-[11px] @max-[40rem]:hidden",
            )}
            title={`Rotate to ${orientation === "portrait" ? "landscape" : "portrait"}`}
          >
            <RotateCw size={isPip ? 11 : 12} />
            {!isPip && (
              <span className="capitalize">{liveOrientation ?? orientation}</span>
            )}
          </button>}
          {/* Refresh — both modes; iconic in PIP */}
          <button
            onClick={onRebuild}
            disabled={
              !sessionId ||
              pill.kind === "starting" ||
              pill.kind === "building" ||
              pill.kind === "ended" ||
              rebuilding
            }
            className={cn(
              "flex items-center rounded-md border border-border bg-elevated text-muted hover:text-fg",
              "disabled:cursor-not-allowed disabled:opacity-40",
              isPip ? "h-5 w-5 justify-center" : "gap-1.5 px-2 py-1 text-[11px] @max-[40rem]:h-10 @max-[40rem]:px-3 @max-[40rem]:text-xs",
            )}
            title="Tar the sandbox and rebuild"
          >
            <RefreshCw size={isPip ? 11 : 12} className={rebuilding ? "animate-spin" : ""} />
            {/* In the narrowest panes (a 320px phone) the icon alone; the name stays for screen readers. */}
            {!isPip && <span className="whitespace-nowrap @max-[22rem]:sr-only">Refresh build</span>}
          </button>
          {/* Webcam toggle — routes the browser camera into the simulator */}
          <button
            onClick={toggleCamera}
            disabled={pill.kind !== "live" || provider === "local"}
            className={cn(
              "flex items-center rounded-md border border-border bg-elevated hover:text-fg",
              "disabled:cursor-not-allowed disabled:opacity-40",
              cameraState === "active"
                ? "text-accent"
                : cameraState === "denied"
                  ? "text-danger"
                  : "text-muted",
              isPip ? "h-5 w-5 justify-center" : "gap-1.5 px-2 py-1 text-[11px] @max-[40rem]:hidden",
            )}
            title={
              provider === "local" ? "Webcam forwarding is available with cloud previews" : cameraState === "active"
                ? "Stop sharing your webcam"
                : cameraState === "denied"
                  ? "Camera blocked — allow access in your browser"
                  : "Share your webcam with the simulator"
            }
          >
            {cameraState === "requesting" ? (
              <Loader2 size={isPip ? 11 : 12} className="animate-spin" />
            ) : cameraState === "active" ? (
              <Camera size={isPip ? 11 : 12} />
            ) : (
              <CameraOff size={isPip ? 11 : 12} />
            )}
            {!isPip && <span>{cameraState === "active" ? "Webcam on" : "Webcam"}</span>}
          </button>
          {/* Issues — full mode only */}
          {!isPip && (
            <button
              onClick={() => setIssuesOpen((v) => !v)}
              className="flex items-center gap-1 rounded-md border border-border bg-elevated px-2 py-1 text-[11px] text-muted hover:text-fg @max-[40rem]:hidden"
              title={issuesOpen ? "Hide issues" : "Show issues"}
            >
              Issues
              {diagnostics.length > 0 && (
                <span className="ml-0.5 rounded-full bg-elevated px-1.5 text-[11px] text-fg/80">
                  {diagnostics.length}
                </span>
              )}
              {issuesOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
          {/* Expand back to full Preview tab — PIP only */}
          {isPip && onExpand && (
            <button
              onClick={onExpand}
              className="flex h-5 w-5 items-center justify-center rounded-md border border-border bg-elevated text-muted hover:text-fg"
              title="Expand to full preview"
            >
              <Maximize2 size={11} />
            </button>
          )}
          {/* Phone: the less-used controls, each with its name. */}
          {!isPip && (
            <div className="relative @[40rem]:hidden">
              <button
                ref={moreButtonRef}
                onClick={() => setMoreOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                aria-label="More simulator controls"
                title="More"
                className="flex h-10 w-10 items-center justify-center rounded-md border border-border bg-elevated text-muted hover:text-fg"
              >
                <MoreHorizontal size={16} />
              </button>
              {moreOpen && (
                <>
                  <div className="fixed inset-0 z-[60]" onClick={() => setMoreOpen(false)} />
                  <Menu className="absolute right-0 z-[61] mt-1 w-60">
                    {devices.map((id) => (
                      <MenuItem
                        key={id}
                        role="menuitemradio"
                        aria-checked={id === deviceModel}
                        onClick={() => { setMoreOpen(false); switchDevice(id); }}
                      >
                        <DeviceIcon model={id} size={15} className="text-muted" />
                        <span className="flex-1">{deviceLabel(id, provider)}</span>
                        <Check size={15} className={cn("text-fg", id !== deviceModel && "invisible")} />
                      </MenuItem>
                    ))}
                    <MenuSeparator />
                    {!isDuo && (
                      <MenuItem disabled={pill.kind !== "live"} onClick={() => { setMoreOpen(false); toggleOrientation(); }}>
                        <RotateCw size={15} className="text-muted" />
                        Rotate to {(liveOrientation ?? orientation) === "portrait" ? "landscape" : "portrait"}
                      </MenuItem>
                    )}
                    <MenuItem
                      disabled={pill.kind !== "live" || provider === "local"}
                      onClick={() => { setMoreOpen(false); toggleCamera(); }}
                    >
                      {cameraState === "active" ? <Camera size={15} className="text-accent" /> : <CameraOff size={15} className="text-muted" />}
                      {cameraState === "active" ? "Stop sharing webcam" : "Share webcam"}
                    </MenuItem>
                    <MenuItem onClick={() => { setMoreOpen(false); setIssuesOpen((v) => !v); }}>
                      <ListChecks size={15} className="text-muted" />
                      <span className="flex-1">{issuesOpen ? "Hide issues" : "Show issues"}</span>
                      {diagnostics.length > 0 && <span className="tabular-nums text-muted">{diagnostics.length}</span>}
                    </MenuItem>
                  </Menu>
                </>
              )}
            </div>
          )}
          {/* Stop — always when caller provided handler */}
          {onStop && (
            <button
              onClick={handleStop}
              className={cn(
                "flex items-center rounded-md border border-border bg-elevated text-muted hover:text-danger",
                isPip ? "h-5 w-5 justify-center" : "gap-1.5 px-2 py-1 text-[11px] @max-[40rem]:h-10 @max-[40rem]:px-3 @max-[40rem]:text-xs",
              )}
              title="Stop the simulator"
            >
              <Square size={isPip ? 10 : 11} className="fill-current" />
              {!isPip && <span>Stop</span>}
            </button>
          )}
        </div>
      </div>

      {/* Stream / state surface — canvas inside the device bezel. DeviceFrame
          owns geometry, orientation, and fit-scaling for both iPhone + iPad.
          The bordered card mirrors the stopped-state placeholder exactly (same
          border + bg-elevated/60) so the device doesn't shift or change
          background when the preview starts. PIP keeps its bare look since the
          SwiftPipWindow already provides the border. */}
      <div
        className={cn(
          "relative flex min-h-0 flex-1 flex-col overflow-hidden",
          !isPip && "rounded-xl border border-border bg-elevated/60",
        )}
      >
        {isDuo ? (
          <>
            <DuoViewer
              ref={duoRef}
              live={pill.kind === "live"}
              state={duoState}
              features={features}
              onInput={sendDuoInput}
              compact={isPip}
              onKeyboardFocusChange={setKbdFocused}
              overlay={
                pill.kind !== "live" ? (
                  <CenterContent
                    pill={pill}
                    hasCalibration={!!calibration}
                    compact={isPip}
                    canRefresh={!!sessionId}
                  />
                ) : undefined
              }
            />
            {!isPip && pill.kind === "live" && kbdFocused && (
              <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 whitespace-nowrap rounded-md bg-black/55 px-2 py-0.5 text-[11px] text-white/70 backdrop-blur">
                Keyboard connected — typing goes to the device
              </div>
            )}
          </>
        ) : (
        <DeviceFrame
          deviceModel={deviceModel}
          orientation={liveOrientation ?? orientation}
          overlay={
            pill.kind !== "live" ? (
              <CenterContent
                pill={pill}
                hasCalibration={!!calibration}
                compact={isPip}
                canRefresh={!!sessionId}
              />
            ) : undefined
          }
          footer={
            !isPip && pill.kind === "live" ? (
              <div className="rounded-md bg-black/55 px-2 py-0.5 text-[11px] text-white/70 backdrop-blur whitespace-nowrap">
                {kbdFocused
                  ? "Keyboard connected — typing goes to the device"
                  : "Click the screen to enable keyboard"}
              </div>
            ) : undefined
          }
        >
          <canvas
            ref={canvasRef}
            tabIndex={pill.kind === "live" ? 0 : -1}
            className={cn(
              "block max-h-full max-w-full select-none outline-none",
              pill.kind === "live"
                ? "relative cursor-crosshair"
                : "pointer-events-none absolute opacity-0",
              kbdFocused && "ring-2 ring-accent/70",
            )}
            style={{ touchAction: "none" }}
          />
          {/* Last-seen screenshot — covers the black screen (blurred) while the
              session provisions/builds; de-blurs away on the first real frame. */}
          {(() => {
            const screenshotUrl =
              deviceModel === "iPad-Pro" ? screenshots?.ipad : screenshots?.iphone;
            if (!screenshotUrl || screenshotOverlayGone) return null;
            return (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={screenshotUrl}
                alt=""
                // object-contain mirrors the live canvas's max-w/h letterboxing,
                // so the de-blur hands off to the stream without a size jump.
                className="pointer-events-none absolute inset-0 h-full w-full select-none object-contain"
                style={{
                  filter: hasFrame
                    ? "blur(0px) brightness(1)"
                    : "blur(7px) brightness(0.75)",
                  opacity: hasFrame ? 0 : 1,
                  transition: "filter 700ms ease, opacity 700ms ease",
                }}
              />
            );
          })()}
        </DeviceFrame>
        )}
      </div>

      {/* Structured build Issues panel — full mode only.
          In PIP, a build failure pops a toast and the user expands. */}
      {!isPip && issuesOpen && (
        <div className="flex-shrink-0">
          <BuildIssuesPanel
            diagnostics={diagnostics}
            rawLog={logs}
            finalized={diagnosticsFinalized}
            buildState={
              pill.kind === "building"
                ? "started"
                : pill.kind === "failed"
                  ? "failed"
                  : pill.kind === "live" || pill.kind === "installing"
                    ? "succeeded"
                    : null
            }
            failureMessage={pill.kind === "failed" ? pill.message : undefined}
            onOpenFile={onOpenFile}
            onCopied={(n) =>
              toast({
                title: "Copied",
                description: `${n} ${n === 1 ? "issue" : "issues"} copied to clipboard`,
              })
            }
          />
        </div>
      )}
    </div>
  );
}

/** The picker's name for a device. A local Mac runs whichever iPhone it has. */
function deviceLabel(model: PreviewDeviceModel, provider: SimulatorProvider): string {
  if (model === "iPhone-16-Pro" && provider === "local") return "iPhone";
  return PREVIEW_DEVICE_LABELS[model];
}

function DeviceIcon({ model, size, className }: { model: PreviewDeviceModel; size: number; className?: string }) {
  const Icon = model === "iPad-Pro" ? Tablet : model === "iPhone-Duo" ? BookOpen : Smartphone;
  return <Icon size={size} className={className} />;
}

function StatusPill({ pill, compact = false }: { pill: PillState; compact?: boolean }) {
  // PIP `compact` mode shrinks text + drops verbose labels so the pill fits
  // a 280px-wide header. The status icon and color stay identical so the
  // visual semantics match between modes.
  const textCls = compact ? "text-[11px]" : "text-xs";
  const gapCls = compact ? "gap-1.5" : "gap-2";
  const icoSize = compact ? 10 : 12;
  switch (pill.kind) {
    case "idle":
      return null;
    case "starting":
      return (
        <span className={cn("flex min-w-0 items-center", gapCls, textCls)}>
          <Loader2 size={icoSize} className="shrink-0 animate-spin text-info" />
          <span className="text-fg/80 truncate">{compact ? "Starting" : pill.label}</span>
        </span>
      );
    case "building":
      return <BuildingPill startedAt={pill.startedAt} compact={compact} />;
    case "installing":
      return (
        <span className={cn("flex min-w-0 items-center", gapCls, textCls)}>
          <Loader2 size={icoSize} className="shrink-0 animate-spin text-success" />
          <span className="text-fg/80 truncate">
            {compact ? "Installing" : "Installing on simulator…"}
          </span>
        </span>
      );
    case "live":
      return (
        <span className={cn("flex min-w-0 items-center", gapCls, textCls)}>
          <span className="h-2 w-2 shrink-0 rounded-full bg-success-solid shadow-[0_0_0_3px_rgba(74,222,128,0.2)]" />
          <span className="truncate text-fg/80">Live</span>
        </span>
      );
    case "failed":
      return (
        <span className={cn("flex min-w-0 items-center text-danger", gapCls, textCls)}>
          <span className="h-2 w-2 shrink-0 rounded-full bg-danger-solid" />
          <span className="truncate">
            {compact
              ? "Build failed"
              : `Build failed${typeof pill.exitCode === "number" ? ` (exit ${pill.exitCode})` : ""}`}
          </span>
        </span>
      );
    case "ended":
      return (
        <span className={cn("flex min-w-0 items-center", gapCls, textCls)}>
          <span className="h-2 w-2 shrink-0 rounded-full bg-muted" />
          <span className="truncate text-muted">{compact ? "Ended" : "Session ended"}</span>
        </span>
      );
    case "error":
      return (
        <span className={cn("flex min-w-0 items-center text-danger", gapCls, textCls)}>
          <span className="h-2 w-2 shrink-0 rounded-full bg-danger-solid" />
          {/* One line, cut off where the actions begin. A narrow pane has room
              for a few words only, so it names the state instead. Either way
              the whole message is on the device's screen (see CenterContent). */}
          {compact ? (
            <span className="truncate" title={pill.message}>Error</span>
          ) : (
            <>
              <span className="truncate @max-[40rem]:hidden" title={pill.message}>
                {pill.message}
              </span>
              <span className="hidden truncate @max-[40rem]:inline">Preview error</span>
            </>
          )}
        </span>
      );
  }
}

function BuildingPill({ startedAt, compact = false }: { startedAt: number; compact?: boolean }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const seconds = Math.floor((now - startedAt) / 1000);
  return (
    <span className={cn("flex min-w-0 items-center", compact ? "gap-1.5 text-[11px]" : "gap-2 text-xs")}>
      <Loader2 size={compact ? 10 : 12} className="shrink-0 animate-spin text-warning" />
      <span className="truncate text-fg/80">
        Building <span className="font-mono text-muted">{formatTimer(seconds)}</span>
      </span>
    </span>
  );
}

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// Shown on the device's screen, which is black in both themes: light text,
// whatever the page theme.
function CenterContent({
  pill,
  hasCalibration,
  compact = false,
  canRefresh = false,
}: {
  pill: PillState;
  hasCalibration: boolean;
  compact?: boolean;
  /** Refresh build is available (there is a session to rebuild). */
  canRefresh?: boolean;
}): React.JSX.Element | null {
  if (pill.kind === "live") return null;
  if (pill.kind === "error") {
    // The toolbar has room for a few words; the message is given in full here,
    // wrapped, and cut off only when it is very long.
    return (
      <div className={cn("min-w-0 max-w-sm text-center", compact ? "px-2" : "px-5")}>
        <p className={cn("font-semibold text-red-400", compact ? "mb-1 text-xs" : "mb-2")}>
          Preview error
        </p>
        <p
          className={cn(
            "text-white/70 [overflow-wrap:anywhere]",
            compact ? "line-clamp-3 text-[11px]" : "line-clamp-6 text-xs",
          )}
        >
          {pill.message}
        </p>
        {!compact && (
          <p className="mt-2 text-xs text-white/70">
            {canRefresh ? (
              <>
                Try <span className="text-white">Refresh build</span>, or stop the preview
                and start it again.
              </>
            ) : (
              "Stop the preview and start it again."
            )}
          </p>
        )}
      </div>
    );
  }
  if (pill.kind === "failed") {
    return (
      <div className="max-w-sm px-5 text-center">
        <p className="mb-2 font-semibold text-red-400">Build failed</p>
        <p className="text-xs text-white/70">
          Expand the log below for xcodebuild output. Fix the error in the editor and
          click <span className="text-white">Refresh build</span>.
        </p>
      </div>
    );
  }
  if (pill.kind === "ended") {
    const inactive = pill.reason === "inactivity";
    return (
      <div className="max-w-sm px-5 text-center text-white/70">
        <p className="mb-1 font-semibold text-white">
          {inactive ? "Closed for inactivity" : "Session ended"}
        </p>
        <p className="text-xs">
          {inactive
            ? "The simulator was shut down after 3 minutes of inactivity. Click Preview to start a new one."
            : "Click Preview again to start a new one."}
        </p>
      </div>
    );
  }
  return (
    <div className="max-w-sm px-5 text-center text-white/70">
      <p className="mb-1 font-semibold text-white">
        {pill.kind === "starting" ? "Starting Swift preview" : "Working…"}
      </p>
      <p className="text-xs">
        {hasCalibration
          ? "Stream wiring up — first frame imminent."
          : "Provisioning a Mac simulator and building your app."}
      </p>
    </div>
  );
}
