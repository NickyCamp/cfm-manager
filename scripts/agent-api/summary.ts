/** What a tool answered, as counts only: its text names the people who run teams, and the Actions log is public. */
export function countsOnly(out: unknown): string {
  if (Array.isArray(out)) return `${out.length} items`;
  if (!out || typeof out !== "object") return typeof out;
  const lists = Object.entries(out).filter(([, v]) => Array.isArray(v)).map(([k, v]) => `${k}: ${(v as unknown[]).length}`);
  return `${Object.keys(out).length} fields${lists.length ? ` (${lists.join(", ")})` : ""}`;
}
