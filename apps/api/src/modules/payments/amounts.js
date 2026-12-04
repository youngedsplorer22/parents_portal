/** Rupees as written in configuration ("12980" or "12980.50") -> paise (an integer), or null when it is not a usable amount. */
export function rupeesToMinor(value) {
  if (typeof value !== "string") return null;
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) return null;
  const minor = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || 0);
  return minor > 0 ? minor : null;
}

/** Paise -> "12980.00" (a plain decimal string; the receipt formats it for display). */
export const minorToRupees = (minor) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
