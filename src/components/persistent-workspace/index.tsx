"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useToast } from "@/components/ui/toast";
import { CodeEditor } from "@/components/workspace/code-editor";
import { FileTree } from "@/components/workspace/file-tree";
import { EnvPanel } from "@/components/workspace/env-panel";
import { AgentPanel } from "@/components/agent/AgentPanel";
import { Button } from "@/components/ui/button";
import { Tabs, TabOption } from "@/components/ui/tabs";
import { UserButton } from "@/components/auth";
import { ShareControls } from "@/components/sharing/share-controls";
import { FileCode2 } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { NARROW_QUERY, useMediaQuery } from "@/components/ui/use-media-query";
import { scrollRowFade, useScrollRow } from "@/components/ui/use-scroll-row";
import { FileSearch } from "./file-search";
import { SandboxGitHubPanel } from "@/components/sandboxed-web-workspace/github-panel";
import { SwiftSimulatorPreview } from "./swift-simulator-preview";
import { SwiftPipWindow } from "./swift-pip-window";
import { IPhoneDeviceRunner } from "./iphone-device-runner";
import { PublishToAppStore } from "./publish-to-app-store";
import { ConvexDashboard } from "@/components/convex/ConvexDashboard";
import { OAuthProviderModal } from "@/components/workspace/oauth-provider-modal";
import { OwnerOnlyRequest } from "@/components/workspace/owner-only-request";
import {
  ConvexPausedModal,
  ConvexStatusBanner,
  type ConvexNoticeStatus,
} from "@/components/workspace/convex-status-notices";
import { useWorkspacePoll, rateLimitDelayMs } from "@/components/sandboxed-web-workspace/use-workspace-poll";
import { RevenueCatTab } from "./revenuecat-tab";
import { REVENUECAT_ENABLED } from "@/lib/feature-flags";
import { BookOpen, ChevronLeft, ChevronRight, PanelLeft, Play, Save, Loader2, Database, Rocket, Smartphone, Tablet, RotateCw, ArrowUpRight, Globe } from "lucide-react";
import type { ProjectPlatform } from "@/lib/project-platform";
import { DeviceFrame, type OrientationUI } from "./device-frame";
import { DuoViewer } from "./duo/duo-viewer";
import { usePreviewDevices } from "./use-preview-devices";
import {
  loadDevicePref,
  saveDevicePref,
  type PreviewDeviceModel,
  loadOrientationPref,
  saveOrientationPref,
} from "./swift-preview-prefs";

const PersistentTerminal = dynamic(
  () => import("./terminal").then((m) => m.PersistentTerminal),
  { ssr: false, loading: () => <div className="h-full w-full bg-elevated" /> },
);


type WorkspaceView = "preview" | "code" | "database" | "revenuecat";
type SandboxStatus = "idle" | "booting" | "ready" | "error";
type FileEntry = { type: "file" | "folder" };

// Minimal project row shape the workspace needs for backend awareness.
type ProjectRow = {
  name: string;
  platform: string;
  backendType: string;
  convexDeployUrl: string | null;
  userConvexUrl: string | null;
  /** Convex usage guardrails (docs/features/convex-usage-guardrails.md). */
  convexStatus?: string;
  viewerRole?: string;
  revenuecatStatus?: string;
  swiftScreenshotIphoneUrl?: string | null;
  swiftScreenshotIpadUrl?: string | null;
  githubRepoOwner?: string | null;
  githubRepoName?: string | null;
  githubDefaultBranch?: string | null;
};

interface PersistentWorkspaceProps {
  projectId: string;
  initialPrompt?: string;
  platform?: ProjectPlatform;
}

export function PersistentWorkspace({
  projectId,
  initialPrompt,
  platform,
}: PersistentWorkspaceProps) {
  const { toast } = useToast();

  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus>("idle");
  const [bootError, setBootError] = useState<string | null>(null);

  const [files, setFiles] = useState<Record<string, FileEntry>>({});
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string>("");
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [showSidebar, setShowSidebar] = useState(true);
  // Phones show one pane at a time: the chat, or the app (preview, code, …).
  const [mobilePane, setMobilePane] = useState<"chat" | "app">("chat");
  // Until it is toggled (null), CSS decides: open on larger screens, folded on a
  // phone, where it would take a third of the code view. No flash, and the
  // server render matches.
  const [terminalOpen, setTerminalOpen] = useState<boolean | null>(null);
  const narrow = useMediaQuery(NARROW_QUERY);
  const [sidebarTab, setSidebarTab] = useState<"files" | "search" | "env" | "git">("files");
  const [currentView, setCurrentView] = useState<WorkspaceView>("code");
  const viewTabs = useScrollRow<HTMLDivElement>(currentView);
  // When a build-error row is clicked, we open the file and ask the editor to
  // reveal a specific line. The counter is bumped on every click so that
  // re-clicking the SAME row still triggers a reveal (Monaco won't otherwise
  // re-run a reveal if the line number didn't change).
  const [revealLine, setRevealLine] = useState<number | null>(null);
  const [revealNonce, setRevealNonce] = useState(0);

  // ── Preview Stop/Play ───────────────────────────────────────────────────
  // The simulator NEVER starts on its own — compiling and simulator slots are
  // expensive and Swift has no HMR, so there's nothing to keep warm. Every
  // mount (new project, re-open, refresh) starts stopped; the session only
  // provisions when the user presses Play or the agent requests a start via
  // the simulator tools.
  const [previewStopped, setPreviewStopped] = useState<boolean>(true);
  // Bumped to force a full remount of the simulator preview (fresh session +
  // build) when the agent requests a start while the mounted session is dead.
  const [previewEpoch, setPreviewEpoch] = useState(0);

  const initializedRef = useRef(false);

  // "Publish to App Store" wizard (Swift projects only). The component stays
  // mounted while the workspace lives so wizard state survives close/reopen.
  const [publishOpen, setPublishOpen] = useState(false);

  // OAuth credential request from the agent (setupOAuthProvider) — shows the
  // shared OAuthProviderModal when a pending row exists.
  const [pendingOAuthRequest, setPendingOAuthRequest] = useState<{
    id: string;
    provider: string;
    convexSiteUrl: string | null;
  } | null>(null);

  // Project row (fetched client-side) — drives backend-aware UI. Null until loaded.
  const [project, setProject] = useState<ProjectRow | null>(null);
  const [deployingBackend, setDeployingBackend] = useState(false);
  const hasBackend = project != null && project.backendType !== "none";
  const backendProvisioned =
    project != null && Boolean(project.convexDeployUrl || project.userConvexUrl);
  // Convex usage guardrails — status/role come off the full project row this
  // workspace already fetches (refreshProject), refreshed by the 45s poll
  // below. Managed (platform) backends only; BYOC is never paused by us.
  const managedBackend = project?.backendType === "platform";
  const convexStatus = (project?.convexStatus ?? "active") as ConvexNoticeStatus;
  const viewerIsOwner = project?.viewerRole !== "editor";
  const [hiddenOAuthRequestId, setHiddenOAuthRequestId] = useState<string | null>(null);
  const [showConvexPausedModal, setShowConvexPausedModal] = useState(false);
  const convexPausedModalShownRef = useRef(false);
  // RevenueCat (iOS in-app purchases) — requires a Convex backend.
  const revenuecatStatus =
    (project?.revenuecatStatus as "none" | "connecting" | "connected" | undefined) ?? "none";
  // Keep Payments discoverable before the agent has initialized RevenueCat.
  // The tab owns the setup wizard, so making it conditional on a prior agent
  // tool call stranded users when that call was unavailable or interrupted.
  const revenuecatEnabled = REVENUECAT_ENABLED && hasBackend;

  const refreshFiles = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}/sandbox/files`);
      if (!res.ok) return;
      const data = await res.json() as { files: Record<string, FileEntry> };
      setFiles(data.files ?? {});
    } catch (e) {
      console.warn("Failed to load files", e);
    }
  }, [projectId]);

  // Latest-wins: the 45s guardrail poll below overlaps other refresh callers,
  // and an older response resolving last must not regress newer row state
  // (convexStatus/viewerRole/backendType drive the paused UI).
  const refreshGenRef = useRef(0);
  const refreshProject = useCallback(async () => {
    const gen = ++refreshGenRef.current;
    try {
      const res = await fetch(`/api/projects/${projectId}`);
      if (res.ok) {
        const row = (await res.json()) as ProjectRow;
        if (gen === refreshGenRef.current) setProject(row);
      }
    } catch (e) {
      console.warn("Failed to load project", e);
    }
  }, [projectId]);

  // Load the project row once on mount so we know platform/backendType.
  useEffect(() => {
    void refreshProject();
  }, [refreshProject]);

  // ── OAuth provider request polling ───────────────────────────────────
  // When the agent calls setupOAuthProvider, it creates a pending request in
  // the DB. We poll for it and show the OAuthProviderModal when one is found.
  // Mirrors the sandboxed-web workspace; deliberately NOT gated on the
  // workspace's cached authConfigured state (setupAuth may have run this
  // session), only on the project having a backend at all.
  useWorkspacePoll(async (signal) => {
    const res = await fetch(
      `/api/projects/${projectId}/convex/oauth-provider-status`,
      { cache: "no-store", signal },
    );
    if (res.status === 429) return rateLimitDelayMs(res);
    if (!res.ok) return;
    const data = await res.json() as {
      ok: boolean;
      pending: { id: string; provider: string; convexSiteUrl: string | null } | null;
    };
    if (!signal.aborted && data.ok) {
      setPendingOAuthRequest(data.pending);
    }
  }, 2500, hasBackend && sandboxStatus === "ready");

  // Convex guardrail status poll — refreshes the whole project row (cheap,
  // and this workspace derives status/role from it) so a cron-side
  // warn/pause surfaces without a manual refresh. 45s: shares the
  // interactive 'read' rate-limit budget; a transition surfacing within a
  // minute is plenty.
  useWorkspacePoll(async () => {
    await refreshProject();
  }, 45_000, managedBackend && sandboxStatus === "ready");

  // Paused modal: once per workspace-open while a MANAGED backend is paused.
  // Refresh/reopen re-arms it — deliberate persistence.
  useEffect(() => {
    if (managedBackend && convexStatus === "paused" && !convexPausedModalShownRef.current) {
      convexPausedModalShownRef.current = true;
      setShowConvexPausedModal(true);
    }
  }, [managedBackend, convexStatus]);

  // ── Agent simulator requests ────────────────────────────────────────────
  // The agent's startSimulator/stopSimulator tools publish a short-lived
  // desired action to Redis (it can't own the stream — this browser does).
  // Poll for it while the workspace is open and honor it. The GET consumes
  // the action server-side, so it fires exactly once.
  useEffect(() => {
    if (platform !== "swift") return;
    let cancelled = false;

    const poll = async () => {
      try {
        const res = await fetch(`/api/projects/${projectId}/swift-preview/state`, {
          cache: "no-store",
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          desired: { action: "start" | "stop"; requestedAt: number } | null;
        };
        if (cancelled || !data.desired) return;
        if (data.desired.action === "start") {
          setPreviewStopped(false);
          setCurrentView("preview");
          // If the preview is ALREADY mounted (live or failed), it must
          // rebuild so the agent's new code actually runs — the mounted
          // component listens for this and rebuilds/asks for a remount.
          // Harmless when the preview is only now mounting (no listener yet;
          // the fresh session builds anyway).
          window.dispatchEvent(
            new CustomEvent("swift-sim-agent-start", { detail: { projectId } }),
          );
        } else {
          setPreviewStopped(true);
          // Pick up the screenshot the unmounting preview just uploaded.
          for (const ms of [1000, 3000, 7000]) {
            setTimeout(() => void refreshProject(), ms);
          }
        }
      } catch {
        // Network blip — next tick catches up.
      }
    };

    void poll();
    const timer = setInterval(poll, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [platform, projectId, refreshProject]);

  // Deploy the Convex backend (zips /convex, pushes to the worker; auto-
  // provisions a platform backend on first call). `silent` is used by the
  // one-time provision-on-mount so we don't spam toasts.
  const deployBackend = useCallback(
    async (opts?: { silent?: boolean }) => {
      const silent = opts?.silent ?? false;
      setDeployingBackend(true);
      if (!silent) {
        toast({ title: "Deploying backend…", description: "Pushing your Convex functions." });
      }
      try {
        const res = await fetch(`/api/projects/${projectId}/convex/deploy`, { method: "POST" });
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean; message?: string; error?: string;
        };
        if (!res.ok || body.ok === false) {
          throw new Error(body.message || body.error || `HTTP ${res.status}`);
        }
        await refreshProject();
        if (!silent) {
          toast({
            title: "Backend deployed",
            description: "Rebuild the preview to connect to the latest backend.",
          });
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Deploy failed";
        if (!silent) toast({ title: "Backend deploy failed", description: msg });
        else console.warn("[swift backend auto-provision]", msg);
      } finally {
        setDeployingBackend(false);
      }
    },
    [projectId, refreshProject, toast],
  );

  // One-time provision-on-mount: once the sandbox is seeded and we know this is
  // a Swift project with a backend that has never been provisioned, deploy it
  // once so the first preview connects to a live deployment.
  const autoProvisionRef = useRef(false);
  useEffect(() => {
    if (autoProvisionRef.current) return;
    if (sandboxStatus !== "ready") return;
    if (!project || project.platform !== "swift" || project.backendType === "none") return;
    if (project.convexDeployUrl || project.userConvexUrl) return; // already provisioned
    autoProvisionRef.current = true;
    void deployBackend({ silent: true });
  }, [sandboxStatus, project, deployBackend]);

  // ── RevenueCat status poller ────────────────────────────────────────────────
  // The agent's initializeRevenueCatPayments tool flips revenuecat_status to
  // 'connecting' server-side. Poll the project row while it's still 'none' so the
  // Payments tab appears without a manual refresh. Stops once non-'none'.
  useEffect(() => {
    if (!REVENUECAT_ENABLED || !hasBackend) return;
    if (revenuecatStatus !== "none") return;
    if (sandboxStatus !== "ready") return;
    const timer = setInterval(() => {
      void refreshProject();
    }, 4000);
    return () => clearInterval(timer);
  }, [hasBackend, revenuecatStatus, sandboxStatus, refreshProject]);

  // Auto-open the Payments tab once, only on the live none→connecting transition
  // (when the agent just enabled it). Opening an already-connected project must
  // NOT yank the view, so we baseline from the first real project load.
  const prevRcStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (!project) return;
    const now = (project.revenuecatStatus as string | undefined) ?? "none";
    if (prevRcStatusRef.current === null) {
      prevRcStatusRef.current = now; // baseline on first load — no auto-open
      return;
    }
    if (prevRcStatusRef.current === "none" && now === "connecting") {
      setCurrentView("revenuecat");
    }
    prevRcStatusRef.current = now;
  }, [project]);

  // Boot sandbox + seed + load files
  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    let cancelled = false;
    (async () => {
      setSandboxStatus("booting");
      setBootError(null);
      try {
        const sessionRes = await fetch(`/api/projects/${projectId}/sandbox/session`, { method: "POST" });
        if (!sessionRes.ok) throw new Error(await sessionRes.text() || "Failed to start sandbox");
        if (cancelled) return;

        const seedRes = await fetch(`/api/projects/${projectId}/sandbox/seed`, { method: "POST" });
        if (seedRes.ok) {
          const { seeded } = await seedRes.json() as { seeded: boolean };
          if (seeded) toast({ title: "Project initialized", description: "Seeded the starter template." });
        }
        if (cancelled) return;

        await refreshFiles();
        if (cancelled) return;
        setSandboxStatus("ready");
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : "Failed to start sandbox";
        setBootError(msg);
        setSandboxStatus("error");
        toast({ title: "Sandbox error", description: msg });
      }
    })();

    return () => { cancelled = true; };
  }, [projectId, refreshFiles, toast]);

  const handleFileSelect = useCallback(async (filePath: string) => {
    if (files[filePath]?.type !== "file") return;
    try {
      const res = await fetch(`/api/projects/${projectId}/sandbox/files?path=${encodeURIComponent(filePath)}`);
      if (!res.ok) {
        toast({ title: "Failed to read file", description: await res.text() });
        return;
      }
      const data = await res.json() as { content: string; binary: boolean };
      if (data.binary) {
        toast({ title: "Binary file", description: "Binary files cannot be edited here." });
        return;
      }
      setSelectedFile(filePath);
      setFileContent(data.content);
      setHasUnsavedChanges(false);
    } catch (e) {
      console.error("Failed to read file:", e);
    }
  }, [projectId, files, toast]);

  // On a phone the explorer covers the editor, so opening a file leaves the explorer.
  const openFileFromExplorer = useCallback(
    (filePath: string) => {
      if (files[filePath]?.type === "file" && narrow) {
        setShowSidebar(false);
      }
      void handleFileSelect(filePath);
    },
    [files, handleFileSelect, narrow],
  );

  /** Click-to-jump from the build Issues panel. Open the file in the editor
   * and ask Monaco to reveal `line`. Includes a path normalization step so
   * diagnostics emitted as `Sources/Foo.swift` match our file map's keys
   * (which start with `/`). */
  const handleOpenFromIssues = useCallback(
    async (path: string, line: number): Promise<void> => {
      // Diagnostic paths are project-relative without a leading slash; the
      // file map keys are absolute-style. Try both.
      const candidates = [path.startsWith("/") ? path : `/${path}`, path];
      const target = candidates.find((p) => files[p]?.type === "file") ?? candidates[0];
      setCurrentView("code");
      // On a phone the explorer covers the editor: step aside so the file shows.
      if (narrow) setShowSidebar(false);
      await handleFileSelect(target);
      setRevealLine(line);
      setRevealNonce((n) => n + 1);
    },
    [files, handleFileSelect, narrow],
  );

  const handleContentChange = useCallback((next: string) => {
    setFileContent(next);
    setHasUnsavedChanges(true);
  }, []);

  const handleSaveFile = useCallback(async () => {
    if (!selectedFile) return;
    try {
      const res = await fetch(`/api/projects/${projectId}/sandbox/files`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: selectedFile, content: fileContent }),
      });
      if (!res.ok) throw new Error(await res.text());
      setHasUnsavedChanges(false);
    } catch (err) {
      toast({ title: "Save failed", description: err instanceof Error ? err.message : "Unknown error" });
    }
  }, [projectId, selectedFile, fileContent, toast]);

  // Cmd/Ctrl+S to save
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        if (selectedFile && hasUnsavedChanges) handleSaveFile();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedFile, hasUnsavedChanges, handleSaveFile]);

  // Warn before leaving (tab close / refresh / external navigation) when the
  // open file has unsaved edits, so work isn't lost. The listener is only armed
  // while changes are pending, so there's no prompt during normal navigation.
  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = ""; // Chrome requires returnValue to be set to show the prompt
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsavedChanges]);

  return (
    // Fills the screen above the on-screen keyboard (see KeyboardInset).
    <div data-fills-screen className="flex h-[calc(100dvh-var(--keyboard-inset,0px)-var(--hackathon-bar-height,0px))] flex-col bg-surface text-fg md:flex-row">
      {/* One row of chrome on phones, the same as the web workspace: where you
          are (and the way back), the pane switch, and the chat's actions. */}
      <div className="flex h-14 shrink-0 items-center gap-1 border-b border-border px-1.5 md:hidden">
        <Link
          href="/projects"
          aria-label="Back to all projects"
          className="flex h-11 min-w-0 flex-1 items-center gap-0.5 rounded-lg pl-1.5 pr-2 text-sm font-medium text-fg transition-colors hover:bg-elevated"
        >
          <ChevronLeft size={16} className="shrink-0 text-muted" />
          <span className="truncate">{project?.name ?? "Projects"}</span>
        </Link>
        <Tabs
          options={[
            { value: "chat", text: "Chat" },
            { value: "app", text: "App" },
          ]}
          selected={mobilePane}
          onSelect={setMobilePane}
          size="lg"
        />
        {/* The chat panel renders its "More" menu into this slot on phones. */}
        <div id="workspace-chat-actions" className="flex w-11 shrink-0 justify-center" />
      </div>
      {/* Owner-only (sharing permission table): other members see who the
          request is waiting on instead of a form they can't submit. */}
      {pendingOAuthRequest && !viewerIsOwner && hiddenOAuthRequestId !== pendingOAuthRequest.id && (
        <OwnerOnlyRequest
          subject="sign-in provider credentials"
          onHide={() => setHiddenOAuthRequestId(pendingOAuthRequest.id)}
        />
      )}
      {/* OAuth credential modal — shown when agent calls setupOAuthProvider */}
      {pendingOAuthRequest && viewerIsOwner && (
        <OAuthProviderModal
          requestId={pendingOAuthRequest.id}
          provider={pendingOAuthRequest.provider}
          convexSiteUrl={pendingOAuthRequest.convexSiteUrl}
          projectId={projectId}
          onClose={() => setPendingOAuthRequest(null)}
        />
      )}
      {/* Convex paused modal — once per workspace-open while paused. Render
          re-gated on managed+paused so a mid-session BYOC transfer or unpause
          closes it rather than stranding stale managed-hosting copy. */}
      {showConvexPausedModal && managedBackend && convexStatus === "paused" && (
        <ConvexPausedModal
          isOwner={viewerIsOwner}
          onClose={() => setShowConvexPausedModal(false)}
        />
      )}
      {/* Agent sidebar. `relative z-30` so the model-selector / backend popovers
          that overflow the w-96 column paint above the adjacent main panel
          instead of being covered by it. */}
      <div
        className={cn(
          "relative z-30 min-h-0 w-full flex-1 flex-col md:flex md:w-80 md:flex-none md:shrink-0 lg:w-96",
          mobilePane === "chat" ? "flex" : "hidden",
        )}
      >
        <AgentPanel
          className="h-full"
          projectId={projectId}
          initialPrompt={initialPrompt}
          platform={platform ?? "swift"}
        />
      </div>

      {/* Main column */}
      <div className={cn("min-h-0 min-w-0 flex-1 flex-col md:flex", mobilePane === "app" ? "flex" : "hidden")}>
        {/* Convex usage guardrail banner (paused: sticky red; warned: dismissible amber) */}
        {managedBackend && (
          <ConvexStatusBanner status={convexStatus} isOwner={viewerIsOwner} />
        )}
        {bootError && (
          <div className="ml-2.5 mr-2.5 mt-2 flex items-center gap-3 rounded-lg border border-danger-border bg-danger-soft px-3 py-2 text-[13px] text-danger md:ml-0">
            <span className="font-medium">The sandbox didn’t start</span>
            <span className="flex-1 truncate text-fg/80">{bootError}</span>
          </div>
        )}

        {/* Header */}
        <div className="@container flex h-12 shrink-0 items-center gap-2 pl-2.5 pr-2.5 md:pl-0">
          {/* Up to four tabs: on a phone they scroll sideways rather than push the actions off. */}
          <div
            ref={viewTabs.ref}
            // The current tab is kept in view and the row fades where it runs on;
            // the vertical padding leaves room for a tab's focus ring.
            className={cn(
              "-my-1 min-w-0 shrink overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              scrollRowFade(viewTabs.more),
            )}
          >
          <Tabs
            options={
              [
                { value: "preview", text: "Preview" },
                { value: "code", text: "Code" },
                ...(hasBackend ? [{ value: "database", text: "Database" }] : []),
                // The dot says "the agent is waiting for you here": it asked for
                // payments and the RevenueCat key has not been pasted yet.
                ...(revenuecatEnabled
                  ? [{ value: "revenuecat", text: "Payments", attention: revenuecatStatus === "connecting" }]
                  : []),
              ] as TabOption<WorkspaceView>[]
            }
            selected={currentView}
            onSelect={setCurrentView}
          />
          </div>

          {currentView === "code" && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setShowSidebar((v) => !v)}
              title={showSidebar ? "Hide explorer" : "Show explorer"}
              aria-label={showSidebar ? "Hide explorer" : "Show explorer"}
              // Phone: the editor's own "Files" row does this job.
              className="hidden md:inline-flex"
            >
              <PanelLeft size={16} />
            </Button>
          )}

          {currentView === "code" && selectedFile && (
            <div className="hidden min-w-0 items-center gap-1 text-[13px] md:flex">
              <span className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-elevated px-2 py-1 font-mono text-xs text-fg">
                <span className="truncate">{selectedFile.split("/").pop()}</span>
                {hasUnsavedChanges && (
                  <span className="h-1.5 w-1.5 rounded-full bg-warning-solid" title="Unsaved changes" />
                )}
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={handleSaveFile}
                title="Save file"
              >
                <Save size={14} />
                <span>Save</span>
              </Button>
            </div>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <div className="hidden items-center gap-1.5 px-1 text-xs text-muted @[52rem]:flex">
              {sandboxStatus === "booting" ? (
                <>
                  <Loader2 size={12} className="animate-spin" />
                  <span>Booting sandbox…</span>
                </>
              ) : sandboxStatus === "ready" ? (
                <>
                  <div className="h-1.5 w-1.5 rounded-full bg-success-solid" />
                  <span>Sandbox ready</span>
                </>
              ) : sandboxStatus === "error" ? (
                <>
                  <div className="h-1.5 w-1.5 rounded-full bg-danger-solid" />
                  <span>Sandbox error</span>
                </>
              ) : null}
            </div>

            {/* Convex Deploy + dashboard — Database tab only. Sits between the
                sandbox status indicator and the user button. */}
            {currentView === "database" && hasBackend && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void deployBackend()}
                  disabled={deployingBackend}
                  title="Deploy Convex backend"
                >
                  {deployingBackend ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Rocket size={14} />
                  )}
                  <span>{deployingBackend ? "Deploying…" : "Deploy"}</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => window.open(`/workspace/${projectId}/database`, "_blank")}
                  title="Open database in new tab"
                  className="hidden md:inline-flex"
                >
                  <ArrowUpRight size={14} />
                  Open in new tab
                </Button>
              </>
            )}

            {/* Run on iPhone — Preview tab only, left of the user button. */}
            {platform === "swift" && currentView === "preview" && (
              <div className="hidden md:block">
                <IPhoneDeviceRunner projectId={projectId} />
              </div>
            )}

            <ShareControls projectId={projectId} />
            <div className="hidden @[36rem]:block">
              <UserButton
                afterSignOutUrl="/"
                appearance={{ elements: { userButtonAvatarBox: "w-8 h-8" } }}
              />
            </div>

            <Button
              variant="primary"
              size="sm"
              onClick={() =>
                platform === "swift"
                  ? setPublishOpen(true)
                  : toast({ title: "Coming soon", description: "Publishing for persistent projects isn't available yet." })
              }
              title={platform === "swift" ? "Publish to App Store" : "Publish (coming soon)"}
            >
              <Globe size={14} />
              Publish
            </Button>
          </div>
        </div>

        {/* Content. On a phone there is no sidebar to its left, so it is inset
            from that edge by the same 10px as from the right. */}
        <div className="relative ml-2.5 min-h-0 flex-1 bg-surface md:ml-0">
          {/* Code view — inset 10px from the bottom/right to match the
              Preview/Database/Payments cards (which use `pb-2.5 pr-2.5`); flush
              to the header (top) and agent sidebar (left). */}
          <div
            className={cn(
              "absolute top-0 left-0 right-2.5 bottom-2.5",
              currentView === "code" ? "flex flex-col" : "hidden",
              "overflow-hidden rounded-xl border border-border bg-bg",
            )}
          >
            <div className="flex-1 min-h-0 flex">
              {/* Phone: the explorer and the editor take turns at full width. */}
              {showSidebar && (
                <div className="flex w-full shrink-0 flex-col border-border bg-surface md:w-72 md:border-r">
                  <div className="border-b border-border p-2">
                    <Tabs
                      options={
                        [
                          { value: "files", text: "Files" },
                          { value: "search", text: "Search" },
                          { value: "env", text: "Env" },
                          { value: "git", text: "Git" },
                        ] as TabOption<"files" | "search" | "env" | "git">[]
                      }
                      selected={sidebarTab}
                      onSelect={(v) => setSidebarTab(v as "files" | "search" | "env" | "git")}
                      stretch
                    />
                  </div>
                  <div className="flex-1 overflow-auto modern-scrollbar">
                    {sidebarTab === "files" ? (
                      sandboxStatus === "booting" ? (
                        <div className="flex items-center justify-center py-8 text-muted text-xs gap-2">
                          <Loader2 size={14} className="animate-spin" />
                          Loading files…
                        </div>
                      ) : (
                        <FileTree
                          files={files}
                          selectedFile={selectedFile}
                          onFileSelect={openFileFromExplorer}
                        />
                      )
                    ) : sidebarTab === "search" ? (
                      <FileSearch
                        projectId={projectId}
                        onOpenFile={(path) => {
                          setCurrentView("code");
                          openFileFromExplorer(path);
                        }}
                      />
                    ) : sidebarTab === "env" ? (
                      <EnvPanel projectId={projectId} />
                    ) : (
                      <SandboxGitHubPanel
                        projectId={projectId}
                        githubRepoOwner={project?.githubRepoOwner ?? null}
                        githubRepoName={project?.githubRepoName ?? null}
                        githubDefaultBranch={project?.githubDefaultBranch ?? null}
                        onRepoLinked={(owner, name, branch) => {
                          setProject((p) =>
                            p
                              ? {
                                  ...p,
                                  githubRepoOwner: owner,
                                  githubRepoName: name,
                                  githubDefaultBranch: branch,
                                }
                              : p,
                          );
                        }}
                        onRepoUnlinked={() => {
                          setProject((p) =>
                            p
                              ? {
                                  ...p,
                                  githubRepoOwner: null,
                                  githubRepoName: null,
                                  githubDefaultBranch: null,
                                }
                              : p,
                          );
                        }}
                      />
                    )}
                  </div>
                </div>
              )}
              <div className={cn("min-h-0 min-w-0 flex-1 flex-col", showSidebar ? "hidden md:flex" : "flex")}>
                {/* Phone: where you are, the way back to the file list, and Save. */}
                <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border bg-surface pl-1 pr-1.5 md:hidden">
                  <button
                    type="button"
                    onClick={() => setShowSidebar(true)}
                    className="flex h-11 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-2.5 text-sm font-medium text-muted transition-colors hover:bg-elevated hover:text-fg"
                  >
                    <ChevronLeft size={16} />
                    Files
                  </button>
                  {selectedFile && (
                    <>
                      <span className="flex min-w-0 flex-1 items-center gap-2 font-mono text-[13px] text-fg">
                        <span className="truncate">{selectedFile.split("/").pop()}</span>
                        {hasUnsavedChanges && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning-solid" title="Unsaved changes" />
                        )}
                      </span>
                      <Button variant="ghost" size="sm" onClick={handleSaveFile} disabled={!hasUnsavedChanges}>
                        <Save size={14} />
                        <span>Save</span>
                      </Button>
                    </>
                  )}
                </div>
                <div className="relative min-h-0 flex-1">
                <div className="absolute inset-0 bg-bg">
                  {selectedFile ? (
                    <CodeEditor
                      value={fileContent}
                      onChange={handleContentChange}
                      language={getLanguageFromFilename(selectedFile)}
                      filename={selectedFile}
                      revealLine={revealLine ?? undefined}
                      revealNonce={revealNonce}
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center bg-bg">
                      <EmptyState
                        icon={FileCode2}
                        title={
                          sandboxStatus === "ready"
                            ? "No file open"
                            : sandboxStatus === "booting"
                              ? "Starting the sandbox…"
                              : "The sandbox isn’t ready"
                        }
                        description={sandboxStatus === "ready" ? "Pick a file from the explorer to view or edit it." : undefined}
                      />
                    </div>
                  )}
                </div>
                </div>
              </div>
            </div>

            {/* Terminal — folds away, like the web workspace's. Collapsed with a
                class, not unmounted, so the session survives. */}
            <div className="border-t border-border bg-surface">
              <button
                type="button"
                onClick={() => setTerminalOpen((v) => !(v ?? !narrow))}
                aria-expanded={terminalOpen ?? !narrow}
                className="flex h-8 w-full items-center gap-1.5 px-3 text-xs font-medium text-muted transition-colors hover:text-fg pointer-coarse:h-10 pointer-coarse:text-[13px]"
              >
                <ChevronRight size={12} className={cn("transition-transform", terminalOpen === null ? "md:rotate-90" : terminalOpen && "rotate-90")} />
                Terminal
              </button>
              <div className={cn("h-36 md:h-44", terminalOpen === null ? "max-md:hidden" : !terminalOpen && "hidden")}>
                <PersistentTerminal projectId={projectId} ready={sandboxStatus === "ready"} />
              </div>
            </div>
          </div>

          {/* Payments view — RevenueCat link-out / setup wizard (Convex backend
              required, so it only renders when revenuecatEnabled). */}
          {revenuecatEnabled && (
            <div
              className={cn(
                "absolute inset-0 pb-2.5 pr-2.5",
                currentView === "revenuecat" ? "block" : "hidden",
              )}
            >
              <div className="h-full w-full overflow-hidden rounded-xl border border-border bg-bg">
                <RevenueCatTab
                  projectId={projectId}
                  status={revenuecatStatus}
                  active={currentView === "revenuecat"}
                  onChanged={() => void refreshProject()}
                />
              </div>
            </div>
          )}

          {/* Preview view — empty container.  The actual <SwiftSimulatorPreview/>
              is rendered ONCE below in a stable React-tree position so it stays
              mounted across tab switches (and survives drag in/out of PIP). */}
          {/* Database view — embedded Convex dashboard (reuses ConvexDashboard). */}
          {hasBackend && (
            <div
              className={cn(
                "absolute inset-0 pb-2.5 pr-2.5",
                currentView === "database" ? "block" : "hidden",
              )}
            >
              <div className="h-full w-full overflow-hidden rounded-xl border border-border bg-bg">
                {backendProvisioned ? (
                  <ConvexDashboard
                    projectId={projectId}
                    convexStatus={managedBackend ? convexStatus : undefined}
                    isOwner={viewerIsOwner}
                  />
                ) : (
                  <div className="flex flex-col items-center justify-center w-full h-full text-sm text-muted gap-3 px-6 text-center">
                    <Database size={22} />
                    <p className="text-fg font-semibold">Backend not provisioned yet</p>
                    <p className="max-w-xs">
                      Deploy your Convex backend to create the deployment and open the
                      database dashboard.
                    </p>
                    <Button
                      size="sm"
                      onClick={() => void deployBackend()}
                      disabled={deployingBackend}
                    >
                      {deployingBackend ? "Provisioning…" : "Provision & deploy backend"}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}

          <div
            className={cn(
              "absolute inset-0",
              currentView === "preview" ? "block" : "hidden",
            )}
          >
            {platform === "swift" ? (
              previewStopped ? (
                <StoppedPreviewPlaceholder
                  projectId={projectId}
                  onPlay={() => setPreviewStopped(false)}
                  screenshots={{
                    iphone: project?.swiftScreenshotIphoneUrl ?? null,
                    ipad: project?.swiftScreenshotIpadUrl ?? null,
                  }}
                />
              ) : (
                // Empty slot — preview is in the persistent mount below.
                <div className="absolute inset-0 pb-2.5 pr-2.5" />
              )
            ) : (
              <div className="absolute inset-0 pb-2.5 pr-2.5">
                <div className="flex h-full w-full items-center justify-center overflow-hidden rounded-xl border border-border bg-bg">
                  <div className="text-center text-muted text-sm max-w-sm px-6">
                    <p className="text-fg font-semibold mb-2">No preview</p>
                    <p>
                      Persistent projects build remotely. Use the agent and terminal to
                      develop, then publish to your build target.
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/*
            Persistent simulator preview mount. The React tree position of this
            element NEVER changes — that's what keeps the WS session alive when
            the user toggles Preview ↔ Code. Visual placement is CSS-driven:

              • currentView === "preview" : the wrapper fills the Preview slot
                (matching the empty-container layout above).
              • currentView === "code"    : the simulator renders inside a
                fixed-position SwiftPipWindow at the user's saved rect.

            Unmounting only happens when previewStopped flips true, at which
            point the existing cleanup effect DELETEs the session.
          */}
          {platform === "swift" && !previewStopped && (
            // Single render path. SwiftPipWindow stays at the same React tree
            // position; only its internal layout changes when `mode` flips
            // between "full" and "pip". That's what keeps the inner
            // <SwiftSimulatorPreview/> instance — and its WS session — alive
            // across tab switches.
            <SwiftPipWindow
              projectId={projectId}
              mode={currentView === "preview" ? "full" : "pip"}
            >
              <SwiftSimulatorPreview
                key={previewEpoch}
                projectId={projectId}
                mode={currentView === "preview" ? "full" : "pip"}
                onOpenFile={handleOpenFromIssues}
                onRestartRequested={() => setPreviewEpoch((e) => e + 1)}
                onStop={() => {
                  setPreviewStopped(true);
                  // The Stop grab uploads a fresh screenshot — refetch the
                  // project row a few times so the stopped placeholder picks it
                  // up even on a slow upload (toBlob + POST can outlast one
                  // fixed delay).
                  for (const ms of [1000, 3000, 7000]) {
                    setTimeout(() => void refreshProject(), ms);
                  }
                }}
                onExpand={() => setCurrentView("preview")}
                screenshots={{
                  iphone: project?.swiftScreenshotIphoneUrl ?? null,
                  ipad: project?.swiftScreenshotIpadUrl ?? null,
                }}
              />
            </SwiftPipWindow>
          )}
        </div>
      </div>

      {/* Publish to App Store wizard — Swift projects only. Always mounted (not
          gated on publishOpen) so an in-flight publish build keeps its state
          across close/reopen; polling pauses while closed and resumes on open. */}
      {platform === "swift" && (
        <PublishToAppStore
          projectId={projectId}
          projectName={project?.name ?? ""}
          open={publishOpen}
          onClose={() => setPublishOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * Shown in the Preview tab when the simulator is stopped. Renders the actual
 * device bezel (switched-off / black screen) with a Play button on top, plus a
 * device + orientation picker — so the user can choose the device BEFORE the
 * session provisions. The selection is persisted (and read back by the live
 * preview on start), so the preview always comes up on the last-used device.
 */
function StoppedPreviewPlaceholder({
  projectId,
  onPlay,
  screenshots,
}: {
  projectId: string;
  onPlay: () => void;
  /** Last-seen simulator screenshots per device family. When present for the
   *  picked device, rendered blurred inside the bezel (instead of the black
   *  switched-off screen) to make Play feel like "resume". */
  screenshots?: { iphone?: string | null; ipad?: string | null };
}) {
  const { devices: listed, ready } = usePreviewDevices(projectId);
  const [picked, setDevice] = useState<PreviewDeviceModel>(loadDevicePref);
  // Until the list is in, the device last used is taken at its word (so a Duo
  // user sees the Duo at once, not an iPhone that then changes). Once it is:
  // the Duo, if no host with one serves this user now, falls back to the
  // iPhone, as the live preview does.
  const devices = ready || listed.includes(picked) ? listed : [...listed, picked];
  const device: PreviewDeviceModel = devices.includes(picked) ? picked : "iPhone-16-Pro";
  const [orientation, setOrientation] = useState<OrientationUI>(loadOrientationPref);
  const screenshotUrl =
    device === "iPad-Pro" ? screenshots?.ipad : device === "iPhone-16-Pro" ? screenshots?.iphone : null;

  const pickDevice = (d: PreviewDeviceModel): void => {
    if (d === device) return;
    setDevice(d);
    saveDevicePref(d);
    // Match the live preview's switchDevice(): both devices come up portrait,
    // landscape is reached via the toggle. Keeps the placeholder and the running
    // preview consistent so a session never starts in an unexpected orientation.
    setOrientation("portrait");
    saveOrientationPref("portrait");
  };
  const toggleOrientation = (): void => {
    const next: OrientationUI = orientation === "portrait" ? "landscape" : "portrait";
    setOrientation(next);
    saveOrientationPref(next);
  };

  return (
    <div className="absolute inset-0 flex flex-col gap-2 pb-2.5 pr-2.5">
      {/* Picker bar — choose the device/orientation before starting. */}
      <div className="flex h-9 flex-shrink-0 items-center gap-2 rounded-xl border border-border bg-elevated/60 px-3 max-md:h-12 max-md:pr-1">
        <span className="whitespace-nowrap text-[11px] text-muted max-md:text-xs max-[359px]:sr-only">
          Preview stopped<span className="max-md:hidden"> — pick a device, then press play</span>
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-md border border-border bg-elevated p-0.5">
            {([
              { id: "iPhone-16-Pro" as PreviewDeviceModel, label: "iPhone", Icon: Smartphone },
              { id: "iPad-Pro" as PreviewDeviceModel, label: "iPad", Icon: Tablet },
              { id: "iPhone-Duo" as PreviewDeviceModel, label: "Duo", Icon: BookOpen },
            ]).filter(({ id }) => devices.includes(id)).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => pickDevice(id)}
                className={cn(
                  "flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] transition pointer-coarse:h-9 pointer-coarse:px-3 pointer-coarse:text-xs",
                  // The same raised neutral chip as every other segmented control.
                  device === id
                    ? "bg-bg text-fg shadow-sm ring-1 ring-border-strong/50 dark:bg-soft dark:ring-border-strong"
                    : "text-muted hover:text-fg",
                )}
              >
                <Icon size={12} />
                <span>{label}</span>
              </button>
            ))}
          </div>
          {device !== "iPhone-Duo" && <button
            type="button"
            onClick={toggleOrientation}
            className="flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2 py-1 text-[11px] text-muted hover:text-fg pointer-coarse:h-10 pointer-coarse:px-3 pointer-coarse:text-xs"
            title={`Rotate to ${orientation === "portrait" ? "landscape" : "portrait"}`}
          >
            <RotateCw size={12} />
            <span className="capitalize max-[389px]:hidden">{orientation}</span>
          </button>}
        </div>
      </div>

      {/* Device bezel (off) with a Play button overlaid on the screen.
          `flex flex-col` is required so DeviceFrame's `flex-1` root gets a
          bounded height (otherwise it grows to the device's own size). */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-elevated/60">
        {device === "iPhone-Duo" ? (
          // The Duo is a 3D model, not a flat bezel: it can already be turned
          // and folded here, and the session starts in the posture it is left in.
          <DuoViewer
            live={false}
            state={null}
            features={[]}
            onInput={() => undefined}
            overlayBare
            overlay={
              <button
                type="button"
                onClick={onPlay}
                className="pointer-events-auto flex h-16 w-16 items-center justify-center rounded-full bg-accent text-bg shadow-xl transition hover:scale-105"
                title="Start the simulator"
              >
                <Play size={30} className="ml-1 fill-current" />
              </button>
            }
          />
        ) : (
        <DeviceFrame
          deviceModel={device}
          orientation={orientation}
          overlay={
            <button
              type="button"
              onClick={onPlay}
              className="pointer-events-auto flex h-16 w-16 items-center justify-center rounded-full bg-accent text-bg shadow-xl transition hover:scale-105"
              title="Start the simulator"
            >
              <Play size={30} className="ml-1 fill-current" />
            </button>
          }
        >
          {screenshotUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={screenshotUrl}
              alt=""
              // object-contain mirrors the live canvas's max-w/h letterboxing,
              // so the screenshot sits exactly where the stream will.
              className="pointer-events-none absolute inset-0 h-full w-full select-none object-contain"
              style={{ filter: "blur(7px) brightness(0.75)" }}
            />
          ) : (
            <></>
          )}
        </DeviceFrame>
        )}
      </div>
    </div>
  );
}

function getLanguageFromFilename(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase();
  const map: Record<string, string> = {
    js: "javascript", jsx: "javascript",
    ts: "typescript", tsx: "typescript",
    json: "json", md: "markdown",
    html: "html", css: "css", scss: "scss",
    py: "python", rb: "ruby", php: "php",
    java: "java", cpp: "cpp", c: "c",
    go: "go", rs: "rust", sh: "shell",
    yml: "yaml", yaml: "yaml",
    xml: "xml", sql: "sql",
    swift: "swift",
  };
  return map[ext ?? ""] ?? "plaintext";
}
