"use client";

/**
 * Managing one workspace: who's in it, what members may do, its name, and
 * deleting or leaving it. The owner sees everything; a member sees the
 * people and can leave. See src/lib/workspaces.ts for the rules.
 */
import { useCallback, useEffect, useState } from "react";
import { Crown, Loader2, Mail, X, Check } from "lucide-react";
import { useUser } from "@/components/auth";
import { Dialog } from "@/components/ui/dialog";
import { Button, buttonClass } from "@/components/ui/button";
import { Label, TextInput } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { AvatarDisc, Toggle } from "@/components/sharing/share-controls";
import { SHARING_ENABLED } from "@/lib/feature-flags";
import { cn } from "@/lib/utils";
import type { WorkspaceSummary } from "./use-workspaces";

interface Member {
  id: string;
  userId: string | null;
  email: string | null;
  status: "pending" | "active";
  name: string;
  imageUrl?: string;
}

interface WorkspaceDetail {
  role: "owner" | "editor";
  workspace: {
    id: string;
    name: string;
    membersCanCreate: boolean;
    editorsCanPush: boolean;
    editorsManageBackend: boolean;
    shareOwnerCredits: boolean;
    projectCount: number;
  };
  owner: { userId: string; name: string; imageUrl?: string };
  chatgptOffOnShare: boolean;
  members: Member[];
}

type Switch = "membersCanCreate" | "editorsCanPush" | "editorsManageBackend" | "shareOwnerCredits";

export function WorkspaceDialog({
  workspace,
  open,
  onClose,
  onChanged,
  onGone,
}: {
  workspace: WorkspaceSummary;
  open: boolean;
  onClose: () => void;
  /** Name or permissions changed. */
  onChanged: () => void;
  /** Deleted (owner) or left (member). */
  onGone: (how: "deleted" | "left") => void;
}) {
  const { toast } = useToast();
  const { user } = useUser();
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [tier, setTier] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [inviting, setInviting] = useState(false);
  const [name, setName] = useState(workspace.name);
  const [savingName, setSavingName] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const isOwner = workspace.role === "owner";

  const reload = useCallback(async () => {
    if (!SHARING_ENABLED) return;
    setFailed(false);
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/members`);
      if (!res.ok) throw new Error(String(res.status));
      setDetail((await res.json()) as WorkspaceDetail);
    } catch {
      setFailed(true);
    }
  }, [workspace.id]);

  useEffect(() => {
    if (!open) return;
    setName(workspace.name);
    setConfirmDelete(false);
    setConfirmLeave(false);
    void reload();
    if (isOwner) {
      fetch("/api/usage/credits")
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { tier?: string } | null) => setTier(d?.tier ?? "free"))
        .catch(() => {});
    }
  }, [open, reload, isOwner, workspace.name]);

  const planAllowsSharing = tier === "pro" || tier === "max";

  const invite = async () => {
    const value = email.trim();
    if (!value || inviting) return;
    setInviting(true);
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: value }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      if (res.ok) {
        toast({ title: "Invited", description: data.message });
        setEmail("");
        void reload();
        onChanged();
      } else {
        toast({ title: "Couldn't invite", description: data.error ?? "Something went wrong." });
      }
    } catch {
      toast({ title: "Couldn't reach Botflow", description: "Check the list below, then try again if needed." });
      void reload();
    } finally {
      setInviting(false);
    }
  };

  const remove = async (m: Member) => {
    const selfLeave = !isOwner && m.userId === user?.id;
    setRemovingId(m.id);
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/members/${m.id}`, { method: "DELETE" });
      if (!res.ok) {
        toast({ title: selfLeave ? "Couldn't leave" : "Couldn't remove", description: "Something went wrong." });
        return;
      }
      if (selfLeave) {
        toast({ title: `You left ${workspace.name}`, description: "Its projects are no longer in your list." });
        onGone("left");
        return;
      }
      toast({ title: "Access removed", description: m.email ?? m.name });
      setConfirmingId(null);
      void reload();
      onChanged();
    } finally {
      setRemovingId(null);
    }
  };

  const patch = async (body: Partial<Record<Switch, boolean>> & { name?: string }) => {
    if (detail) setDetail({ ...detail, workspace: { ...detail.workspace, ...body } });
    const res = await fetch(`/api/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (!res?.ok) {
      const data = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
      toast({ title: "Couldn't save", description: data?.error ?? "Something went wrong." });
      void reload();
      return false;
    }
    onChanged();
    return true;
  };

  const saveName = async () => {
    const value = name.trim();
    if (!value || value === workspace.name) return;
    setSavingName(true);
    if (await patch({ name: value })) toast({ title: "Renamed" });
    setSavingName(false);
  };

  const deleteWorkspace = async () => {
    setDeleting(true);
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        toast({ title: "Couldn't delete", description: data.error ?? "Something went wrong." });
        // Some of its projects may already have moved to Default.
        onChanged();
        return;
      }
      const data = (await res.json()) as { movedToDefault?: number };
      toast({
        title: `Deleted ${workspace.name}`,
        description: data.movedToDefault
          ? `${data.movedToDefault} project${data.movedToDefault === 1 ? "" : "s"} moved to Default.`
          : undefined,
      });
      onGone("deleted");
    } finally {
      setDeleting(false);
    }
  };

  const me = detail?.members.find((m) => m.userId === user?.id);
  const projectCount = detail?.workspace.projectCount ?? 0;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={workspace.name}
      description={
        isOwner
          ? (detail?.workspace.membersCanCreate ?? workspace.membersCanCreate)
            ? "People you add can open every project in this workspace and create new ones. Projects stay yours and count toward your plan."
            : "People you add can open every project in this workspace. Projects stay yours."
          : `${detail?.owner.name ?? workspace.ownerName ?? "The owner"} shared this workspace with you.`
      }
      size="md"
    >
      <div className="space-y-6">
        {isOwner && (
          <section>
            <Label htmlFor="workspace-name">Name</Label>
            <div className="mt-1.5 flex items-center gap-2">
              <TextInput
                id="workspace-name"
                value={name}
                maxLength={48}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void saveName()}
                className="h-8 text-[13px]"
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={savingName || !name.trim() || name.trim() === workspace.name}
                onClick={() => void saveName()}
              >
                {savingName ? <Loader2 size={14} className="animate-spin" /> : "Save"}
              </Button>
            </div>
          </section>
        )}

        {SHARING_ENABLED && (
          <section>
            <h3 className="mb-2 text-[13px] font-medium text-fg">People</h3>
            {isOwner &&
              (tier !== null && !planAllowsSharing ? (
                <div className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3 py-2.5">
                  <p className="text-[13px] leading-snug text-fg">Sharing is part of the Pro and Max plans.</p>
                  <a href="/pricing" target="_blank" rel="noopener noreferrer" className={buttonClass({ variant: "primary", size: "sm", className: "shrink-0" })}>
                    Compare plans
                  </a>
                </div>
              ) : (
                <div className="mb-3 flex items-center gap-2">
                  <div className="relative flex-1">
                    <Mail size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle" />
                    <TextInput
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && void invite()}
                      placeholder="teammate@example.com"
                      aria-label="Invite by email"
                      disabled={!detail}
                      className="h-8 pl-8 text-[13px]"
                    />
                  </div>
                  <Button
                    variant={email.trim() ? "primary" : "secondary"}
                    size="sm"
                    disabled={!detail || inviting || !email.trim()}
                    onClick={() => void invite()}
                  >
                    {inviting ? <Loader2 size={14} className="animate-spin" /> : "Invite"}
                  </Button>
                </div>
              ))}
            {isOwner && detail?.chatgptOffOnShare && (
              <p className="-mt-1 mb-3 text-[12px] leading-snug text-muted">
                Sharing turns off your ChatGPT plan for every project in this workspace, for good: personal sign-ins
                can&apos;t live in a sandbox other people can use. Their GPT models will run on your OpenAI key or plan credits instead,
                and an agent of yours running in a project stops the first time a member opens it.
              </p>
            )}

            <div className="space-y-1">
              {!detail && failed && (
                <div className="flex items-center justify-between gap-3 py-1.5">
                  <p className="text-[13px] text-muted">Couldn&apos;t load who has access.</p>
                  <Button variant="secondary" size="xs" onClick={() => void reload()}>
                    Try again
                  </Button>
                </div>
              )}
              {!detail && !failed &&
                [0, 1].map((i) => (
                  <div key={i} className="flex items-center gap-2.5 py-1" aria-hidden={i > 0}>
                    <span className="size-[26px] shrink-0 animate-pulse rounded-full bg-soft" />
                    <span className={cn("h-3 animate-pulse rounded bg-soft", i === 0 ? "w-36" : "w-28")} />
                  </div>
                ))}
              {detail && (
                <div className="flex items-center gap-2.5 py-1">
                  <AvatarDisc id={detail.owner.userId} name={detail.owner.name} imageUrl={detail.owner.imageUrl} size={26} />
                  <span className="flex-1 truncate text-sm text-fg">{isOwner ? `${detail.owner.name} (you)` : detail.owner.name}</span>
                  <span className="flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-muted">
                    <Crown size={10} /> Owner
                  </span>
                  {/* Lines the badge up with the members' remove buttons. */}
                  {isOwner && <span aria-hidden="true" className="w-[17px] shrink-0" />}
                </div>
              )}
              {detail?.members.map((m) => {
                const selfLeave = !isOwner && m.userId === user?.id;
                const canRemove = isOwner || selfLeave;
                return (
                  <div key={m.id} className="group flex items-center gap-2.5 py-1">
                    <AvatarDisc id={m.userId ?? m.email ?? m.id} name={m.name} imageUrl={m.imageUrl} size={26} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-fg">{selfLeave ? `${m.name} (you)` : m.name}</span>
                      {m.email && m.name !== m.email && <span className="block truncate text-[11px] text-muted">{m.email}</span>}
                    </span>
                    <span
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                        m.status === "pending" ? "border-warning-border bg-warning-soft text-warning" : "border-border text-muted",
                      )}
                    >
                      {m.status === "pending" ? "Invited" : "Member"}
                    </span>
                    {canRemove &&
                      (confirmingId === m.id ? (
                        <span className="flex shrink-0 items-center gap-1.5">
                          <span className="text-[11px] text-muted">{selfLeave ? "Leave?" : "Remove?"}</span>
                          <button onClick={() => setConfirmingId(null)} disabled={removingId === m.id} className="p-0.5 text-muted hover:text-fg" aria-label="Cancel">
                            <X size={13} />
                          </button>
                          <button
                            onClick={() => void remove(m)}
                            disabled={removingId === m.id}
                            className="p-0.5 text-danger"
                            aria-label={selfLeave ? "Confirm leave" : "Confirm remove"}
                          >
                            {removingId === m.id ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                          </button>
                        </span>
                      ) : (
                        <button
                          onClick={() => setConfirmingId(m.id)}
                          className="tap-44 shrink-0 p-0.5 text-muted opacity-0 transition-opacity hover:text-danger group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                          aria-label={selfLeave ? "Leave workspace" : `Remove ${m.name}`}
                        >
                          <X size={13} />
                        </button>
                      ))}
                  </div>
                );
              })}
              {detail && detail.members.length === 0 && (
                <p className="py-1 text-xs text-muted">{isOwner ? "Only you so far." : "No one else yet."}</p>
              )}
            </div>
          </section>
        )}

        {isOwner && detail && (
          <section className="space-y-3 border-t border-border pt-4">
            <h3 className="text-[13px] font-medium text-fg">What members can do</h3>
            <Toggle
              checked={detail.workspace.membersCanCreate}
              onChange={(v) => void patch({ membersCanCreate: v })}
              label="Members can create projects"
              hint="New projects belong to you and count toward your plan's project limit."
            />
            <Toggle
              checked={detail.workspace.editorsCanPush}
              onChange={(v) => void patch({ editorsCanPush: v })}
              label="Members can push to GitHub"
              hint="Commits and pushes go to each project's linked repository."
            />
            <Toggle
              checked={detail.workspace.editorsManageBackend}
              onChange={(v) => void patch({ editorsManageBackend: v })}
              label="Members can manage backends"
              hint="Lets members open database dashboards and edit backend env vars (which include deployment secrets)."
            />
            <Toggle
              checked={detail.workspace.shareOwnerCredits}
              onChange={(v) => void patch({ shareOwnerCredits: v })}
              label="Members use my credits"
              hint="Their agent turns in this workspace bill your plan's credits, and they get your plan's models."
            />
            <p className="text-[12px] leading-snug text-muted">These apply to every project in this workspace, in place of each project&apos;s own sharing settings.</p>
          </section>
        )}

        <section className="border-t border-border pt-4">
          {isOwner ? (
            confirmDelete ? (
              <div className="rounded-lg border border-danger-border bg-danger-soft px-3 py-3">
                <p className="text-[13px] leading-snug text-fg">
                  Delete {workspace.name}?{" "}
                  {projectCount > 0
                    ? `Its ${projectCount} project${projectCount === 1 ? "" : "s"} move to your Default workspace. `
                    : ""}
                  {detail && detail.members.length > 0 ? "Members lose access to them." : ""}
                </p>
                <div className="mt-2.5 flex gap-2">
                  <Button size="sm" variant="danger" disabled={deleting} onClick={() => void deleteWorkspace()}>
                    {deleting ? <Loader2 size={14} className="animate-spin" /> : "Delete workspace"}
                  </Button>
                  <Button size="sm" variant="secondary" disabled={deleting} onClick={() => setConfirmDelete(false)}>
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <Button size="sm" variant="danger-outline" onClick={() => setConfirmDelete(true)}>
                Delete workspace
              </Button>
            )
          ) : (
            me &&
            (confirmLeave ? (
              <div className="rounded-lg border border-danger-border bg-danger-soft px-3 py-3">
                <p className="text-[13px] leading-snug text-fg">
                  Leave {workspace.name}? You lose access to its projects until the owner invites you again.
                </p>
                <div className="mt-2.5 flex gap-2">
                  <Button size="sm" variant="danger" disabled={removingId === me.id} onClick={() => void remove(me)}>
                    {removingId === me.id ? <Loader2 size={14} className="animate-spin" /> : "Leave workspace"}
                  </Button>
                  <Button size="sm" variant="secondary" disabled={removingId === me.id} onClick={() => setConfirmLeave(false)}>
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <Button size="sm" variant="danger-outline" onClick={() => setConfirmLeave(true)}>
                Leave workspace
              </Button>
            ))
          )}
        </section>
      </div>
    </Dialog>
  );
}

export function NewWorkspaceDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (workspace: { id: string; name: string }) => void;
}) {
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setName("");
  }, [open]);

  const create = async () => {
    const value = name.trim();
    if (!value || saving) return;
    setSaving(true);
    try {
      const res = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: value }),
      });
      const data = (await res.json().catch(() => ({}))) as { workspace?: { id: string; name: string }; error?: string };
      if (!res.ok || !data.workspace) {
        toast({ title: "Couldn't create the workspace", description: data.error ?? "Something went wrong." });
        return;
      }
      onCreated(data.workspace);
    } catch {
      toast({ title: "Couldn't reach Botflow", description: "Try again in a moment." });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New workspace"
      description="Group projects together. You can share a workspace so others can work on its projects and start new ones."
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim() || saving} onClick={() => void create()}>
            {saving ? <Loader2 size={14} className="animate-spin" /> : "Create workspace"}
          </Button>
        </>
      }
    >
      <Label htmlFor="new-workspace-name">Name</Label>
      <TextInput
        id="new-workspace-name"
        autoFocus
        value={name}
        maxLength={48}
        placeholder="e.g. Client work"
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && void create()}
        className="mt-1.5"
      />
    </Dialog>
  );
}
