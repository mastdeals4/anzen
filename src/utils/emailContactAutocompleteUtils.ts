export interface EmailContactSuggestion {
  id: string;
  email: string;
  displayName: string;
  companyName?: string;
  source: 'crm' | 'saved';
}

export interface CrmContactSearchRow {
  id: string;
  company_name?: string | null;
  contact_person?: string | null;
  email?: string | null;
}

export interface SavedEmailContactLike {
  id: string;
  name: string;
  email: string;
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidRecipientEmail(value: string): boolean {
  return SIMPLE_EMAIL_RE.test(value.trim());
}

/**
 * Splits a comma/semicolon/newline-separated email string into unique valid emails
 * (preserving order and original casing of first occurrence).
 */
export function parseUniqueRecipientList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(raw ?? '').split(/[,;\n]+/)) {
    const email = part.trim();
    if (!isValidRecipientEmail(email)) continue;
    const lower = email.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(email);
  }
  return out;
}

/**
 * Expands a single `crm_contacts` row (which may contain multiple comma/semicolon-separated
 * emails in `email` and multiple semicolon-separated names in `contact_person`) into
 * individual selectable autocomplete suggestions.
 */
export function expandCrmContactRowToSuggestions(
  row: CrmContactSearchRow
): EmailContactSuggestion[] {
  const rawEmail = String(row.email ?? '').trim();
  if (!rawEmail) return [];

  const companyName = String(row.company_name ?? '').trim() || undefined;
  const contactPerson = String(row.contact_person ?? '').trim();
  const emails = parseUniqueRecipientList(rawEmail);

  return emails.map((email, idx) => ({
    id: `crm:${row.id}:${idx}:${email.toLowerCase()}`,
    email,
    displayName: contactPerson || companyName || email,
    companyName,
    source: 'crm' as const,
  }));
}

/**
 * Merges CRM contact suggestions and Saved Email Contacts matching `query`,
 * excluding any email already present in `excludeEmails`, without auto-selecting.
 */
export function buildUnifiedEmailSuggestions(params: {
  query: string;
  crmRows: CrmContactSearchRow[];
  savedContacts: SavedEmailContactLike[];
  excludeEmails?: string[];
  limit?: number;
}): EmailContactSuggestion[] {
  const { query, crmRows, savedContacts, excludeEmails = [], limit = 15 } = params;
  const q = query.trim().toLowerCase();
  const excluded = new Set(excludeEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const results: EmailContactSuggestion[] = [];

  // 1. Saved Email Contacts matching query
  for (const saved of savedContacts) {
    const email = (saved.email || '').trim();
    if (!isValidRecipientEmail(email)) continue;
    const lower = email.toLowerCase();
    if (excluded.has(lower) || seen.has(lower)) continue;
    const name = (saved.name || '').trim() || email;
    if (
      q &&
      !name.toLowerCase().includes(q) &&
      !lower.includes(q)
    ) {
      continue;
    }
    seen.add(lower);
    results.push({
      id: `saved:${saved.id || lower}`,
      email,
      displayName: name,
      source: 'saved',
    });
  }

  // 2. CRM Contacts expanded per email
  for (const row of crmRows) {
    const expanded = expandCrmContactRowToSuggestions(row);
    for (const item of expanded) {
      const lower = item.email.toLowerCase();
      if (excluded.has(lower) || seen.has(lower)) continue;
      if (
        q &&
        !lower.includes(q) &&
        !item.displayName.toLowerCase().includes(q) &&
        !(item.companyName || '').toLowerCase().includes(q)
      ) {
        continue;
      }
      seen.add(lower);
      results.push(item);
      if (results.length >= limit) return results;
    }
  }

  return results.slice(0, limit);
}
