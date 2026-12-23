/** One CSV cell. A spreadsheet runs a cell that starts with = + - @ (or a tab or return before one) as a formula,
 *  and names are whatever people typed: those get a leading quote mark. A plain number stays as it is. */
export function csvCell(v: unknown): string {
  const raw = String(v ?? "");
  const s = /^[=+\-@\t\r]/.test(raw) && !/^-?\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
