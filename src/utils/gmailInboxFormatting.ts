export interface ParsedParticipant {
  name: string;
  email: string;
  display: string;
}

/**
 * Parses a single RFC 2822 address string like `"Maria Monica" <purchasing.bahanaktif@erela.id>`
 * or `user@domain.com` into `{ name, email, display }`.
 */
export function parseEmailParticipant(raw: string | null | undefined): ParsedParticipant {
  const value = (raw || '').trim();
  if (!value) return { name: '', email: '', display: '' };

  const match = value.match(/^(.*?)\s*<([^<>@\s]+@[^<>@\s]+)>$/);
  if (!match) {
    return { name: '', email: value, display: value };
  }
  const name = match[1].replace(/^["']|["']$/g, '').trim();
  const email = match[2].trim();
  return {
    name,
    email,
    display: name ? `${name} <${email}>` : email,
  };
}

/**
 * Parses comma/semicolon-separated RFC 2822 recipient headers into structured participants.
 */
export function parseEmailParticipantList(raw: string | string[] | null | undefined): ParsedParticipant[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const results: ParsedParticipant[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item || typeof item !== 'string') continue;
    // Split on commas outside double quotes
    const parts: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < item.length; i++) {
      const ch = item[i];
      if (ch === '"') inQuotes = !inQuotes;
      if ((ch === ',' || ch === ';') && !inQuotes) {
        parts.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    if (current) parts.push(current);

    for (const part of parts) {
      const parsed = parseEmailParticipant(part);
      if (!parsed.email) continue;
      const key = parsed.email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(parsed);
    }
  }

  return results;
}

/**
 * Formats a date/timestamp in Asia/Jakarta local time with exact date and time
 * (e.g. `27 Nov 2026, 16:28 WIB`), leaving the underlying value untouched.
 */
export function formatJakartaDateTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'N/A';
  const date = typeof value === 'number' ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  return `${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')} WIB`;
}

/**
 * Builds the Gmail API `q` parameter for Inbox/Sent browsing or full-mailbox search
 * (including archived emails).
 */
export function buildGmailSearchQuery(
  searchText: string,
  folder: 'inbox' | 'sent',
  isSearchMode: boolean
): string {
  const trimmed = (searchText || '').trim();
  if (!isSearchMode || !trimmed) {
    return folder === 'sent' ? 'in:sent' : 'in:inbox';
  }
  // When searching in Sent folder, scope to Sent; when searching in Inbox/All,
  // omit `in:inbox` so archived historical messages are also found.
  if (folder === 'sent' && !/\bin:/i.test(trimmed)) {
    return `in:sent (${trimmed})`;
  }
  return trimmed;
}

/**
 * Merges paginated conversation items without duplicates (keyed by gmailMessageId or id)
 * and keeps them sorted newest-first by timestamp.
 */
export function mergePaginatedConversations<
  T extends { id: string; gmailMessageId?: string; timestamp: string }
>(existing: T[], incoming: T[]): T[] {
  const map = new Map<string, T>();
  for (const item of existing) {
    const key = item.gmailMessageId ? `gmail:${item.gmailMessageId}` : item.id;
    map.set(key, item);
  }
  for (const item of incoming) {
    const key = item.gmailMessageId ? `gmail:${item.gmailMessageId}` : item.id;
    const prev = map.get(key);
    map.set(key, prev ? { ...prev, ...item } : item);
  }
  return Array.from(map.values()).sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
}
