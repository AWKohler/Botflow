"use client";

// The devices this user can start a simulator on. The iPhone and the iPad are
// always there; the iPhone Duo only when a host that has it serves them.
import { useEffect, useState } from "react";
import type { PreviewDeviceModel } from "./swift-preview-prefs";

const BASE: PreviewDeviceModel[] = ["iPhone-16-Pro", "iPad-Pro"];

// Per project: a hackathon project may run on hosts its hackathon picked.
const cached = new Map<string, Promise<PreviewDeviceModel[]>>();

function isDevice(value: unknown): value is PreviewDeviceModel {
  return value === "iPhone-16-Pro" || value === "iPad-Pro" || value === "iPhone-Duo";
}

/** Asked once per project per page load; a failure just means the base two. */
export function fetchPreviewDevices(projectId: string): Promise<PreviewDeviceModel[]> {
  const hit = cached.get(projectId);
  if (hit) return hit;
  const pending = fetch(`/api/swift-preview/devices?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { devices?: unknown };
      const devices = Array.isArray(body.devices) ? body.devices.filter(isDevice) : [];
      return devices.length > 0 ? devices : BASE;
    })
    .catch(() => {
      cached.delete(projectId); // try again next time
      return BASE;
    });
  cached.set(projectId, pending);
  return pending;
}

/** `ready` is false until the answer is in; until then `devices` is the base two. */
export function usePreviewDevices(projectId: string): { devices: PreviewDeviceModel[]; ready: boolean } {
  const [result, setResult] = useState<{ devices: PreviewDeviceModel[]; ready: boolean }>({ devices: BASE, ready: false });
  useEffect(() => {
    let live = true;
    void fetchPreviewDevices(projectId).then((devices) => {
      if (live) setResult({ devices, ready: true });
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  return result;
}
