export type InquiryDateRangePreset =
  | 'last_7_days'
  | 'this_month'
  | 'last_1_month'
  | 'last_2_months'
  | 'last_3_months'
  | 'all_history'
  | 'custom';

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
 * Shifts an ISO YYYY-MM-DD date by a signed number of calendar months.
 */
export function addCalendarMonths(isoDate: string, deltaMonths: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1 + deltaMonths, d));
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
  now: Date = new Date(),
  customRange?: { startDate?: string | null; endDate?: string | null }
): { startDate: string | null; endDate: string | null } {
  if (preset === 'all_history') {
    return { startDate: null, endDate: null };
  }

  if (preset === 'custom') {
    return {
      startDate: customRange?.startDate || null,
      endDate: customRange?.endDate || null,
    };
  }

  const todayJakarta = formatJakartaDate(now);

  if (preset === 'this_month') {
    return {
      startDate: `${todayJakarta.slice(0, 7)}-01`,
      endDate: todayJakarta,
    };
  }

  if (preset === 'last_1_month') {
    return {
      startDate: addCalendarMonths(todayJakarta, -1),
      endDate: todayJakarta,
    };
  }

  if (preset === 'last_2_months') {
    return {
      startDate: addCalendarMonths(todayJakarta, -2),
      endDate: todayJakarta,
    };
  }

  if (preset === 'last_3_months') {
    return {
      startDate: addCalendarMonths(todayJakarta, -3),
      endDate: todayJakarta,
    };
  }

  return {
    startDate: addCalendarDays(todayJakarta, -6),
    endDate: todayJakarta,
  };
}
