export type InquiryDateRangePreset = 'last_7_days' | 'this_month' | 'all_history';

export const JAKARTA_TIME_ZONE = 'Asia/Jakarta';
export const INQUIRY_PAGE_SIZE = 100;

/**
 * Formats a Date as YYYY-MM-DD in Asia/Jakarta calendar time (UTC+7).
 */
export function formatJakartaDate(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: JAKARTA_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Adds a signed number of calendar days to an ISO YYYY-MM-DD date string.
 */
export function addCalendarDays(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Returns inclusive [startDate, endDate] YYYY-MM-DD bounds in Asia/Jakarta.
 * "last_7_days" includes today plus the preceding 6 calendar days (7 days total).
 */
export function getJakartaDateBounds(
  preset: InquiryDateRangePreset,
  now: Date = new Date()
): { startDate: string | null; endDate: string | null } {
  if (preset === 'all_history') {
    return { startDate: null, endDate: null };
  }

  const todayJakarta = formatJakartaDate(now);

  if (preset === 'this_month') {
    return {
      startDate: `${todayJakarta.slice(0, 7)}-01`,
      endDate: todayJakarta,
    };
  }

  return {
    startDate: addCalendarDays(todayJakarta, -6),
    endDate: todayJakarta,
  };
}
