export const DEFAULT_OWNER_IDS = [
  "user_3AXfS5TWRWoxbVQtZBs5NH3qbfw",
  "user_320xpm1gJPwkWAuyi0WMD3gpNKd",
];
export function ownerIds(): string[] {
  const configured = process.env.PANEL_ADMIN_USER_IDS;
  return configured === undefined
    ? DEFAULT_OWNER_IDS
    : configured
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
}
/**
 * People who run hackathons (/hackathon-admin) without being site owners:
 * no admin panel, no signing in as other users. Owners are always
 * hackathon admins too. HACKATHON_ADMIN_USER_IDS (comma-separated) REPLACES
 * these defaults when set.
 */
export const DEFAULT_HACKATHON_ADMIN_IDS = [
  "user_3AarAbCz9RLLDFOagg13g3IZGA4", // crogers86, added 2026-12-09
];
export function hackathonAdminIds(): string[] {
  const configured = process.env.HACKATHON_ADMIN_USER_IDS;
  const ids =
    configured === undefined
      ? DEFAULT_HACKATHON_ADMIN_IDS
      : configured
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
  return [...new Set([...ownerIds(), ...ids])];
}
export function safeRedirect(
  value: string | null | undefined,
  fallback = "/",
): string {
  if (
    !value ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\\\r\n]/.test(value)
  )
    return fallback;
  return value;
}
export function requireSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return Boolean(origin && origin === new URL(request.url).origin);
}
