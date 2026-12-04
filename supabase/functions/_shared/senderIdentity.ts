export const SALES_MAILBOX_EMAIL = "sales@avira.co.id";
export const SALES_LEGACY_MAILBOX_EMAIL = "sales@sapharmajaya.co.id";
export const KUNAL_MAILBOX_EMAIL = "kunal@avira.co.id";

export const DEFAULT_SENDER_DISPLAY_NAMES = {
  sales: "SAPJ Sales Team",
  kunal: "Kunal Lunkad",
} as const;

export interface SenderDisplayNameConfig {
  sales?: string | null;
  kunal?: string | null;
}

/**
 * Strips CR/LF/tabs and collapses whitespace to prevent MIME header injection.
 * Falls back to `fallback` when the trimmed result is empty.
 */
export function normalizeSenderDisplayName(
  value: string | null | undefined,
  fallback: string
): string {
  const cleaned = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || fallback;
}

/**
 * Resolves the canonical sender display name for the actual sending Gmail account.
 * Never uses the logged-in employee's personal name.
 */
export function resolveMailboxDisplayName(
  sendingEmail: string | null | undefined,
  configured: SenderDisplayNameConfig = {}
): string {
  const normalized = String(sendingEmail ?? "").trim().toLowerCase();
  if (normalized === KUNAL_MAILBOX_EMAIL) {
    return normalizeSenderDisplayName(
      configured.kunal,
      DEFAULT_SENDER_DISPLAY_NAMES.kunal
    );
  }
  if (
    normalized === SALES_MAILBOX_EMAIL ||
    normalized === SALES_LEGACY_MAILBOX_EMAIL
  ) {
    return normalizeSenderDisplayName(
      configured.sales,
      DEFAULT_SENDER_DISPLAY_NAMES.sales
    );
  }
  return "";
}

export function buildSenderDisplayNameMapFromRows(
  rows: Array<{ route?: string | null; sender_display_name?: string | null }> | null | undefined
): SenderDisplayNameConfig {
  const out: SenderDisplayNameConfig = {};
  for (const row of rows || []) {
    if (row.route === "sender_sales") {
      out.sales = row.sender_display_name ?? null;
    } else if (row.route === "sender_kunal") {
      out.kunal = row.sender_display_name ?? null;
    }
  }
  return out;
}
