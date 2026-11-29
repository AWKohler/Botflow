"use client";

import { useCallback, useEffect, useState } from "react";

/** One row of GET /api/workspaces (src/lib/workspaces.ts WorkspaceSummary). */
export interface WorkspaceSummary {
  /** "default" for the viewer's own Default workspace. */
  id: string;
  name: string;
  role: "owner" | "editor";
  isDefault: boolean;
  ownerId: string;
  ownerName: string | null;
  canCreate: boolean;
  memberCount: number;
  membersCanCreate: boolean;
  editorsCanPush: boolean;
  editorsManageBackend: boolean;
  shareOwnerCredits: boolean;
  /** Owner's view: anyone else has ever been invited. */
  everShared: boolean;
  /** Shared with the viewer: what a project they create there may use, on
   *  the owner's plan. Null for the viewer's own workspaces. */
  creation: { swift: boolean; managedConvex: boolean; muhkoo: boolean } | null;
}

export const DEFAULT_WORKSPACE_ID = "default";

/**
 * The signed-in user's workspaces. `enabled: false` (e.g. signed out) skips
 * the request and reports just a Default workspace, so callers that hide
 * workspace UI until there are several never flash it.
 */
export function useWorkspaces(enabled = true) {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    try {
      const res = await fetch("/api/workspaces");
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { workspaces: WorkspaceSummary[] };
      setWorkspaces(data.workspaces);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (enabled) void reload();
    else setWorkspaces(null);
  }, [enabled, reload]);

  return { workspaces, failed, reload, setWorkspaces };
}
