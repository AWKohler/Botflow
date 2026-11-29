'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { SignedIn, SignedOut, SignInButton } from '@/components/auth';
import { cn } from '@/lib/utils';
import {
  Plus,
  Laptop,
  Smartphone,
  Layers,
  MoreHorizontal,
  Trash2,
  ExternalLink,
  Database,
  Globe,
  Star,
  Copy,
  Check,
  AlertTriangle,
  PauseCircle,
  FolderInput,
  Settings2,
  Users,
} from 'lucide-react';
import { useToast } from '@/components/ui/toast';
import { AppShell } from '@/components/site/AppShell';
import { PageHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { Menu, MenuItem, MenuSeparator, menuItemClass } from '@/components/ui/menu';
import { MODEL_CONFIGS } from '@/lib/agent/models';
import type { Project } from '@/db/schema';
import { getProjectPlatformLabel } from '@/lib/project-platform';
import { Tabs } from '@/components/ui/tabs';
import { DEFAULT_WORKSPACE_ID, useWorkspaces, type WorkspaceSummary } from '@/components/workspaces/use-workspaces';
import { NewWorkspaceDialog, WorkspaceDialog } from '@/components/workspaces/workspace-dialog';

/** A row of GET /api/projects. */
type ProjectRow = Project & {
  /** Where this viewer files it: 'default', a workspace id, or 'shared'
   *  (shared with them on its own). */
  workspaceKey?: string;
  /** Someone else owns it. */
  shared?: boolean;
  /** Who created it, when that wasn't the viewer. */
  createdByName?: string;
};

const SHARED_KEY = 'shared';
const SELECTED_KEY = 'botflow:projects-workspace';

function readStoredSelection(): string | null {
  try {
    return window.localStorage.getItem(SELECTED_KEY);
  } catch {
    return null;
  }
}

function storeSelection(value: string) {
  try {
    window.localStorage.setItem(SELECTED_KEY, value);
  } catch {
    /* a convenience only */
  }
}

export default function ProjectsPage() {
  const router = useRouter();
  const { toast } = useToast();
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [thumbnailErrors, setThumbnailErrors] = useState<Record<string, true>>({});
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const { workspaces, reload: reloadWorkspaces } = useWorkspaces();
  const [selected, setSelected] = useState<string>(DEFAULT_WORKSPACE_ID);
  const [managing, setManaging] = useState<WorkspaceSummary | null>(null);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [movingId, setMovingId] = useState<string | null>(null);
  // Bumped to fetch the project list again (e.g. after a workspace change
  // that may have moved projects).
  const [projectsVersion, setProjectsVersion] = useState(0);
  const projectsLoadedOnce = useRef(false);

  // Remembered or linked (?workspace=) selection, applied once the list is
  // first known (later reloads must not undo a tab the user picked).
  const appliedInitialSelection = useRef(false);
  useEffect(() => {
    if (!workspaces || appliedInitialSelection.current) return;
    appliedInitialSelection.current = true;
    const fromUrl = new URLSearchParams(window.location.search).get('workspace');
    const wanted = fromUrl ?? readStoredSelection();
    if (wanted && (wanted === SHARED_KEY || workspaces.some((w) => w.id === wanted))) setSelected(wanted);
  }, [workspaces]);

  // A project filed under a workspace the list doesn't have yet (an invite
  // claimed by the projects request a moment ago): fetch the list again,
  // once per unknown workspace (it may also be one the user just lost).
  const retriedWorkspaceKeys = useRef(new Set<string>());
  useEffect(() => {
    if (!workspaces) return;
    const known = new Set([...workspaces.map((w) => w.id), SHARED_KEY, DEFAULT_WORKSPACE_ID]);
    const unknown = [...new Set(projects.map((p) => p.workspaceKey).filter((k): k is string => Boolean(k) && !known.has(k!)))];
    const fresh = unknown.filter((k) => !retriedWorkspaceKeys.current.has(k));
    if (fresh.length === 0) return;
    for (const k of fresh) retriedWorkspaceKeys.current.add(k);
    void reloadWorkspaces();
  }, [projects, workspaces, reloadWorkspaces]);

  const selectWorkspace = (value: string) => {
    setSelected(value);
    storeSelection(value);
  };

  const hasSharedBucket = projects.some((p) => p.workspaceKey === SHARED_KEY);
  // Workspaces stay out of sight until there is a second one. Until the list
  // has loaded (or if it fails), every project shows, unfiltered.
  const showWorkspaces = (workspaces?.length ?? 1) > 1;
  // A selection that no longer exists (deleted, left) falls back to Default.
  const current = showWorkspaces
    ? selected === SHARED_KEY
      ? hasSharedBucket ? SHARED_KEY : DEFAULT_WORKSPACE_ID
      : workspaces?.some((w) => w.id === selected) ? selected : DEFAULT_WORKSPACE_ID
    : DEFAULT_WORKSPACE_ID;
  const currentWorkspace = workspaces?.find((w) => w.id === current) ?? null;
  const visibleProjects = useMemo(
    () => (showWorkspaces ? projects.filter((p) => (p.workspaceKey ?? DEFAULT_WORKSPACE_ID) === current) : projects),
    [projects, showWorkspaces, current],
  );
  // Workspaces this user owns: the only places their own projects can move to.
  const ownedWorkspaces = (workspaces ?? []).filter((w) => w.role === 'owner');
  const newProjectHref =
    currentWorkspace && !currentWorkspace.isDefault && currentWorkspace.canCreate ? `/?workspace=${currentWorkspace.id}` : '/';

  const moveProject = async (project: ProjectRow, target: WorkspaceSummary) => {
    setOpenMenuId(null);
    // Moving into a shared workspace shares the project; moving out of one
    // takes it away from its members. Neither is a quiet change.
    const from = workspaces?.find((w) => w.id === (project.workspaceKey ?? DEFAULT_WORKSPACE_ID));
    const warnings: string[] = [];
    if (target.everShared) {
      warnings.push(
        target.memberCount > 0
          ? `Everyone in ${target.name} (${target.memberCount} ${target.memberCount === 1 ? 'person' : 'people'}) will be able to open and edit it.`
          : `${target.name} has been shared, so anyone you add to it later will be able to open and edit it.`,
        'Your ChatGPT plan stops working in this project for good: personal sign-ins can’t live where other people can work.',
      );
    }
    if (from && !from.isDefault && from.memberCount > 0) {
      warnings.push(`Members of ${from.name} lose access to it.`);
    }
    if (from && !from.isDefault && target.isDefault && (from.editorsCanPush || from.editorsManageBackend || from.shareOwnerCredits)) {
      warnings.push(`${from.name}'s GitHub, backend and credit permissions don't come with it: they're turned off for this project. You can turn them back on from its share sheet.`);
    }
    if (warnings.length > 0 && !window.confirm(`Move “${project.name}” to ${target.name}?\n\n${warnings.join('\n\n')}`)) {
      return;
    }
    setMovingId(project.id);
    try {
      const res = await fetch(`/api/projects/${project.id}/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: target.id }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; stoppedAgents?: number };
      if (!res.ok) {
        toast({ title: 'Couldn’t move the project', description: data.error ?? 'Something went wrong.' });
        return;
      }
      setProjects((prev) => prev.map((p) => (p.id === project.id ? { ...p, workspaceKey: target.id, workspaceId: target.isDefault ? null : target.id } : p)));
      toast({
        title: `Moved to ${target.name}`,
        description:
          data.stoppedAgents && data.stoppedAgents > 0
            ? 'Its running agents were stopped while its sandbox was prepared for a shared workspace. Send your message again to continue.'
            : undefined,
      });
    } catch {
      toast({ title: 'Couldn’t reach Botflow', description: 'Try again in a moment.' });
    } finally {
      setMovingId(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    // A refresh after a workspace change keeps the list on screen if it fails.
    const background = projectsLoadedOnce.current;
    const fail = (message: string) => {
      if (!background) setLoadError(message);
    };
    async function loadProjects(allowRetry: boolean) {
      try {
        const res = await fetch('/api/projects');
        if (cancelled) return;
        if (res.ok) {
          const data = (await res.json()) as ProjectRow[];
          if (cancelled) return;
          setProjects(data);
          setLoadError(null);
          projectsLoadedOnce.current = true;
        } else if (res.status === 429 && allowRetry) {
          // Rate-limited — transient by definition, so retry once after the
          // server's Retry-After before showing an error. Return early WITHOUT
          // clearing `loading`, so the skeleton (not "No projects yet") shows
          // while we wait.
          const retryAfter = Math.min(
            Math.max(Number(res.headers.get('Retry-After')) || 5, 1),
            30,
          );
          setTimeout(() => void loadProjects(false), retryAfter * 1000);
          return;
        } else if (res.status === 429) {
          fail('Too many requests right now — wait a few seconds and retry.');
        } else {
          const body = await res.json().catch(() => ({}));
          fail(body.error ?? 'Failed to load projects');
        }
      } catch (error) {
        console.error('Failed to load projects:', error);
        if (cancelled) return;
        fail('Failed to load projects');
      }
      if (!cancelled) setLoading(false);
    }
    loadProjects(true);
    return () => {
      cancelled = true;
    };
  }, [projectsVersion]);

  const handleDeleteProject = async (projectId: string) => {
    if (!window.confirm('Are you sure you want to delete this project? This action cannot be undone.')) {
      return;
    }

    setDeletingId(projectId);
    try {
      const res = await fetch(`/api/projects/${projectId}`, { method: 'DELETE' });
      if (res.ok) {
        setProjects((prev) => prev.filter((p) => p.id !== projectId));
      }
    } catch (error) {
      console.error('Failed to delete project:', error);
    } finally {
      setDeletingId(null);
      setOpenMenuId(null);
    }
  };


  const handleCopyShareLink = async (project: ProjectRow) => {
    if (!project.publicSlug) return;
    const url = `${window.location.origin}/p/${project.publicSlug}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedSlug(project.id);
      window.setTimeout(() => setCopiedSlug((s) => (s === project.id ? null : s)), 1800);
    } catch {
      toast({ title: 'Could not copy link' });
    }
  };

  const openProject = (projectId: string) => {
    setOpenMenuId(null);
    router.push(`/workspace/${projectId}`);
  };

  const openDatabaseManager = (projectId: string) => {
    setOpenMenuId(null);
    window.open(`/workspace/${projectId}/database`, '_blank', 'noopener,noreferrer');
  };

  const formatDate = (date: Date | string) => {
    return new Date(date).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  };

  return (
    <AppShell>
      <PageHeader
        title="Projects"
        description={
          loading || loadError
            ? 'Everything you have built with Botflow.'
            : `${visibleProjects.length} project${visibleProjects.length !== 1 ? 's' : ''}`
        }
        action={
          <div className="flex items-center gap-2">
            {/* Tucked away: one quiet button until a second workspace exists. */}
            {!showWorkspaces && workspaces && (
              <button type="button" onClick={() => setCreatingWorkspace(true)} className={buttonClass({ variant: 'ghost' })}>
                New workspace
              </button>
            )}
            {/* With no projects yet, the empty state below carries the one action. */}
            {!loading && !loadError && projects.length === 0 ? null : current === SHARED_KEY ||
              (currentWorkspace && !currentWorkspace.canCreate) ? null : (
              <Link href={newProjectHref} className={buttonClass({ variant: 'primary' })}>
                <Plus className="h-4 w-4" />
                New project
              </Link>
            )}
          </div>
        }
      />

      {showWorkspaces && workspaces && (
        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="-mx-4 flex min-w-0 items-center gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0 sm:pb-0">
            <Tabs
              className="shrink-0"
              options={[
                ...workspaces.map((w) => ({ value: w.id, text: w.name })),
                ...(hasSharedBucket ? [{ value: SHARED_KEY, text: 'Shared with you' }] : []),
              ]}
              selected={current}
              onSelect={selectWorkspace}
            />
            <button
              type="button"
              onClick={() => setCreatingWorkspace(true)}
              className={buttonClass({ variant: 'ghost', size: 'icon-sm', className: 'shrink-0' })}
              aria-label="New workspace"
              title="New workspace"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>
          {currentWorkspace && !currentWorkspace.isDefault && (
            <button
              type="button"
              onClick={() => setManaging(currentWorkspace)}
              className={buttonClass({ variant: 'ghost', size: 'sm', className: 'shrink-0 self-start max-sm:-ml-2.5 sm:self-auto' })}
            >
              {currentWorkspace.role === 'owner' ? (
                <>
                  {currentWorkspace.memberCount > 0 ? <Users className="h-4 w-4" /> : <Settings2 className="h-4 w-4" />}
                  {currentWorkspace.memberCount > 0
                    ? `Shared with ${currentWorkspace.memberCount} ${currentWorkspace.memberCount === 1 ? 'person' : 'people'}`
                    : 'Share & settings'}
                </>
              ) : (
                <>
                  <Users className="h-4 w-4" />
                  {currentWorkspace.ownerName ? `${currentWorkspace.ownerName}’s workspace` : 'Shared workspace'}
                </>
              )}
            </button>
          )}
        </div>
      )}

      <div className="mt-8">
        <SignedOut>
          <EmptyState
            icon={Layers}
            title="Sign in to see your projects"
            description="Your projects are tied to your account."
            action={
              <SignInButton>
                <button className={buttonClass({ variant: 'primary' })}>Sign in</button>
              </SignInButton>
            }
          />
        </SignedOut>

        <SignedIn>
          {loading ? (
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {[...Array(4)].map((_, i) => (
                <div key={i} className="animate-pulse overflow-hidden rounded-xl border border-border bg-surface">
                  <div className="aspect-video bg-elevated" />
                  <div className="space-y-2 p-4">
                    <div className="h-4 w-3/4 rounded bg-elevated" />
                    <div className="h-3 w-1/2 rounded bg-elevated" />
                  </div>
                </div>
              ))}
            </div>
          ) : loadError ? (
            <EmptyState
              icon={AlertTriangle}
              tone="danger"
              title="Couldn’t load your projects"
              description={loadError}
              action={
                <button type="button" onClick={() => window.location.reload()} className={buttonClass({ variant: 'secondary' })}>
                  Try again
                </button>
              }
            />
          ) : visibleProjects.length === 0 ? (
            <EmptyState
              className="rounded-xl border border-dashed border-border-strong bg-surface py-20"
              icon={Layers}
              title={projects.length === 0 ? 'No projects yet' : `No projects in ${currentWorkspace?.name ?? 'this workspace'} yet`}
              description={
                currentWorkspace && !currentWorkspace.canCreate
                  ? 'The owner hasn’t allowed members to create projects here.'
                  : projects.length === 0
                    ? 'Describe an app and Botflow builds it. Your projects will show up here.'
                    : 'Describe an app and Botflow builds it here.'
              }
              action={
                currentWorkspace && !currentWorkspace.canCreate ? undefined : (
                  <Link href={newProjectHref} className={buttonClass({ variant: 'primary' })}>
                    <Plus className="h-4 w-4" />
                    {projects.length === 0 ? 'Create your first project' : 'New project'}
                  </Link>
                )
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {visibleProjects.map((project) => {
                const hasDatabase = Boolean((project.userConvexUrl || project.convexDeployUrl) && (project.userConvexDeployKey || project.convexDeployKey));
                const thumbnailFailed = Boolean(thumbnailErrors[project.id]);
                const modelLabel = MODEL_CONFIGS[project.model as keyof typeof MODEL_CONFIGS]?.displayName ?? project.model;
                const moveTargets = project.shared
                  ? []
                  : ownedWorkspaces.filter((w) => w.id !== (project.workspaceKey ?? DEFAULT_WORKSPACE_ID));

                return (
                  <div
                    key={project.id}
                    className={cn(
                      'group relative cursor-pointer rounded-xl border border-border bg-surface shadow-xs transition-[border-color,box-shadow] duration-150 hover:border-border-strong hover:shadow-md',
                      openMenuId === project.id ? 'z-40' : 'z-0'
                    )}
                    onClick={() => openProject(project.id)}
                  >
                    <div className="relative aspect-video overflow-hidden rounded-t-[11px] border-b border-border bg-elevated">
                      {project.thumbnailUrl && !thumbnailFailed ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={project.thumbnailUrl}
                          alt=""
                          className="h-full w-full object-cover object-top"
                          onError={() => {
                            setThumbnailErrors((prev) => ({ ...prev, [project.id]: true }));
                          }}
                        />
                      ) : (
                        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-subtle">
                          {project.platform === 'swift' ? (
                            <Smartphone className="h-7 w-7" strokeWidth={1.5} />
                          ) : (
                            <Laptop className="h-7 w-7" strokeWidth={1.5} />
                          )}
                          <span className="text-xs">No preview yet</span>
                        </div>
                      )}

                      <div className="absolute left-2.5 top-2.5 flex items-center gap-1.5">
                        <Badge className="bg-bg text-fg shadow-sm ring-1 ring-black/5">
                          {getProjectPlatformLabel(project.platform)}
                        </Badge>
                        {/* Convex usage guardrail badge (managed backends only) */}
                        {project.backendType === 'platform' && project.convexStatus === 'paused' && (
                          <Badge tone="danger">
                            <PauseCircle className="h-3 w-3" />
                            Backend paused
                          </Badge>
                        )}
                        {project.backendType === 'platform' && project.convexStatus === 'warned' && (
                          <Badge tone="warning">
                            <AlertTriangle className="h-3 w-3" />
                            High usage
                          </Badge>
                        )}
                      </div>

                      {project.isPublic && (
                        <div className="absolute right-2.5 top-2.5">
                          <Badge tone="accent" className="bg-bg/90 backdrop-blur-sm">
                            <Globe className="h-3 w-3" />
                            Public
                            {(project.starCount ?? 0) > 0 && (
                              <>
                                <span className="opacity-50">·</span>
                                <Star className="h-3 w-3 fill-current" />
                                {project.starCount}
                              </>
                            )}
                          </Badge>
                        </div>
                      )}
                    </div>

                    <div className="flex items-start justify-between gap-2 p-4">
                      <div className="min-w-0 flex-1">
                        <h3 className="truncate text-[15px] font-medium text-fg" title={project.name}>
                          {project.name}
                        </h3>
                        <p className="mt-1 truncate text-[13px] text-muted">
                          {formatDate(project.lastOpened)}
                          <span className="mx-1.5 text-subtle">·</span>
                          {project.createdByName ? `by ${project.createdByName}` : modelLabel}
                        </p>
                      </div>

                      {/* Not `relative`: the menu anchors to the card, so it opens
                          below the card instead of over its own title and date. */}
                      <div className="-mr-1.5 -mt-1">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenMenuId(openMenuId === project.id ? null : project.id);
                          }}
                          className={buttonClass({ variant: 'ghost', size: 'icon-sm' })}
                          aria-label="Open project actions"
                          aria-haspopup="menu"
                          aria-expanded={openMenuId === project.id}
                        >
                          <MoreHorizontal className="h-4 w-4" />
                        </button>

                        {openMenuId === project.id && (
                          <Menu
                            className="absolute right-2 top-full z-50 -mt-1.5 w-56"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <MenuItem onClick={() => openProject(project.id)}>
                              <ExternalLink className="h-4 w-4 text-muted" />
                              Open
                            </MenuItem>
                            <MenuItem onClick={() => openDatabaseManager(project.id)} disabled={!hasDatabase}>
                              <Database className="h-4 w-4 text-muted" />
                              Open database
                            </MenuItem>
                            {/* Public visibility is controlled from the
                                project's Publish popover (deploy-gated), not here. */}
                            {project.isPublic && project.publicSlug && (
                              <>
                                <MenuSeparator />
                                <MenuItem onClick={() => handleCopyShareLink(project)}>
                                  {copiedSlug === project.id ? (
                                    <>
                                      <Check className="h-4 w-4 text-success" />
                                      Link copied
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="h-4 w-4 text-muted" />
                                      Copy share link
                                    </>
                                  )}
                                </MenuItem>
                                <a
                                  href={`/p/${project.publicSlug}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  role="menuitem"
                                  onClick={() => setOpenMenuId(null)}
                                  className={menuItemClass}
                                >
                                  <Globe className="h-4 w-4 text-muted" />
                                  View public page
                                </a>
                              </>
                            )}
                            {moveTargets.length > 0 && (
                              <>
                                <MenuSeparator />
                                <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-medium text-muted">Move to</div>
                                {moveTargets.map((w) => (
                                  <MenuItem key={w.id} onClick={() => void moveProject(project, w)} disabled={movingId === project.id}>
                                    <FolderInput className="h-4 w-4 text-muted" />
                                    <span className="truncate">{w.name}</span>
                                  </MenuItem>
                                ))}
                              </>
                            )}
                            {/* Only the owner can delete a project. */}
                            {!project.shared && (
                              <>
                                <MenuSeparator />
                                <MenuItem
                                  tone="danger"
                                  onClick={() => handleDeleteProject(project.id)}
                                  disabled={deletingId === project.id}
                                >
                                  <Trash2 className="h-4 w-4" />
                                  {deletingId === project.id ? 'Deleting…' : 'Delete project'}
                                </MenuItem>
                              </>
                            )}
                          </Menu>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </SignedIn>
      </div>

      {openMenuId && (
        <div className="fixed inset-0 z-30" onClick={() => setOpenMenuId(null)} />
      )}

      <NewWorkspaceDialog
        open={creatingWorkspace}
        onClose={() => setCreatingWorkspace(false)}
        onCreated={(w) => {
          setCreatingWorkspace(false);
          selectWorkspace(w.id);
          void reloadWorkspaces();
          toast({ title: `Created ${w.name}`, description: 'Move projects into it from their menu, or start a new one here.' });
        }}
      />
      {managing && (
        <WorkspaceDialog
          workspace={managing}
          open
          onClose={() => setManaging(null)}
          onChanged={() => {
            void reloadWorkspaces();
            setProjectsVersion((v) => v + 1);
          }}
          onGone={(how) => {
            setManaging(null);
            selectWorkspace(DEFAULT_WORKSPACE_ID);
            void reloadWorkspaces();
            setProjectsVersion((v) => v + 1);
            if (how === 'left') setProjects((prev) => prev.filter((p) => p.workspaceKey !== managing.id));
            else setProjects((prev) => prev.map((p) => (p.workspaceKey === managing.id ? { ...p, workspaceKey: DEFAULT_WORKSPACE_ID, workspaceId: null } : p)));
          }}
        />
      )}
    </AppShell>
  );
}
