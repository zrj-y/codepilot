export function stripComment(raw: string): string {
  const hashIdx = raw.indexOf('#');
  const semiIdx = raw.indexOf(';');
  let cut = raw.length;
  if (hashIdx >= 0) cut = Math.min(cut, hashIdx);
  if (semiIdx >= 0) cut = Math.min(cut, semiIdx);
  return raw.slice(0, cut).trim();
}

export function parseValue(rawValue: string): string {
  const cleaned = stripComment(rawValue).trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    return cleaned.slice(1, -1);
  }
  return cleaned;
}
