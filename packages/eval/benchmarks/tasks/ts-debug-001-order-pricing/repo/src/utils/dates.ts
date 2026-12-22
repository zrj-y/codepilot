export function isExpired(expiresAt: string | undefined, nowIso: string | undefined): boolean {
  if (!expiresAt || !nowIso) return false;
  return Date.parse(nowIso) > Date.parse(expiresAt);
}
