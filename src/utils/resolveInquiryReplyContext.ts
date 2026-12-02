import { supabase } from '../lib/supabase';
import {
  DEFAULT_COMPANY_SELF_EMAILS,
  buildReplyHeaders,
  buildReplySubject,
  computeGmailReplyAllRecipients,
  extractEmailAddresses,
  normalizeSubjectForMatch,
} from './gmailReplyAll';

export type ReplyContextLookupReason =
  | 'found'
  | 'no_link_or_search_criteria'
  | 'not_found'
  | 'ambiguous'
  | 'lookup_error';

export interface SmartReplyCandidate {
  threadId: string;
  messageId: string;
  subject: string;
  replySubject: string;
  from: string;
  date: string;
  snippet: string;
  to: string[];
  cc: string[];
  inReplyTo?: string;
  references?: string;
  score: number;
  matchReasons: string[];
}

export interface ResolvedInquiryReplyContext {
  found: boolean;
  reason: ReplyContextLookupReason;
  to: string[];
  cc: string[];
  subject: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
  sourceEmailId?: string;
  gmailMessageId?: string;
  matchedViaSearch?: boolean;
  candidates?: SmartReplyCandidate[];
}

const COMPANY_STOP_WORDS = new Set([
  'pt', 'cv', 'tbk', 'ltd', 'inc', 'co', 'corp', 'llc', 'gmbh', 'sa', 'pvt',
  'pharma', 'pharmaceutical', 'pharmaceuticals', 'indonesia', 'india', 'the', 'and',
]);

function tokenizeSignificant(text: string | null | undefined): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !COMPANY_STOP_WORDS.has(w));
}

export function scoreCustomerConversationCandidate(
  candidate: {
    subject?: string | null;
    snippet?: string | null;
    from?: string | null;
    replyTo?: string | null;
    to?: string | null;
    cc?: string | null;
    date?: string | null;
  },
  criteria: {
    contactEmail?: string | null;
    productName?: string | null;
    companyName?: string | null;
    subjectHint?: string | null;
    inquiryNumber?: string | null;
    selfEmails?: readonly string[];
  }
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];

  const selfSet = new Set(
    (criteria.selfEmails && criteria.selfEmails.length > 0
      ? criteria.selfEmails
      : DEFAULT_COMPANY_SELF_EMAILS
    ).map((e) => e.trim().toLowerCase())
  );

  const haystack = `${candidate.subject || ''} ${candidate.snippet || ''}`.toLowerCase();
  const participantEmails = [
    ...extractEmailAddresses(candidate.from),
    ...extractEmailAddresses(candidate.replyTo),
    ...extractEmailAddresses(candidate.to),
    ...extractEmailAddresses(candidate.cc),
  ].map((e) => e.toLowerCase());

  // 1. Contact email / domain match
  const targetEmail = extractEmailAddresses(criteria.contactEmail)[0]?.toLowerCase() || '';
  if (targetEmail) {
    if (participantEmails.includes(targetEmail)) {
      score += 45;
      reasons.push(`Contact email (${targetEmail})`);
    } else {
      const targetDomain = targetEmail.split('@')[1] || '';
      if (
        targetDomain &&
        !targetDomain.endsWith('gmail.com') &&
        !targetDomain.endsWith('yahoo.com') &&
        participantEmails.some((e) => e.endsWith(`@${targetDomain}`) && !selfSet.has(e))
      ) {
        score += 25;
        reasons.push(`Customer domain (@${targetDomain})`);
      }
    }
  }

  // 2. Product name similarity
  const prodNorm = (criteria.productName || '').trim().toLowerCase();
  if (prodNorm.length >= 3) {
    if (haystack.includes(prodNorm)) {
      score += 35;
      reasons.push(`Product match (${criteria.productName})`);
    } else {
      const prodTokens = tokenizeSignificant(prodNorm);
      if (prodTokens.length > 0) {
        const hits = prodTokens.filter((t) => haystack.includes(t));
        if (hits.length > 0) {
          const pts = Math.round((hits.length / prodTokens.length) * 30);
          score += pts;
          reasons.push(`Product keywords (${hits.join(', ')})`);
        }
      }
    }
  }

  // 3. Company / customer identity
  const compTokens = tokenizeSignificant(criteria.companyName);
  if (compTokens.length > 0) {
    const compHaystack = `${haystack} ${(candidate.from || '').toLowerCase()}`;
    const hits = compTokens.filter((t) => compHaystack.includes(t));
    if (hits.length > 0) {
      const pts = Math.min(25, Math.round((hits.length / compTokens.length) * 25));
      score += pts;
      reasons.push(`Customer (${hits.join(', ')})`);
    }
  }

  // 4. Inquiry number match
  const inqNum = (criteria.inquiryNumber || '').trim().toLowerCase();
  if (inqNum && haystack.includes(inqNum)) {
    score += 30;
    reasons.push(`Inquiry # (${criteria.inquiryNumber})`);
  }

  // 5. Subject similarity
  const hintNorm = normalizeSubjectForMatch(criteria.subjectHint);
  const candSubjNorm = normalizeSubjectForMatch(candidate.subject);
  if (hintNorm && candSubjNorm) {
    if (candSubjNorm === hintNorm || candSubjNorm.includes(hintNorm) || hintNorm.includes(candSubjNorm)) {
      score += 20;
      reasons.push('Subject match');
    } else {
      const hintTokens = tokenizeSignificant(hintNorm);
      const hits = hintTokens.filter((t) => candSubjNorm.includes(t));
      if (hits.length > 0) {
        score += Math.min(15, hits.length * 5);
        reasons.push('Subject keywords');
      }
    }
  }

  // 6. Recent email boost (last 7 days)
  if (candidate.date) {
    const ageDays = (Date.now() - new Date(candidate.date).getTime()) / 86400000;
    if (Number.isFinite(ageDays) && ageDays >= -1 && ageDays <= 7) {
      score += 5;
    }
  }

  return { score, reasons };
}

/**
 * Picks the best customer-facing message from a Gmail thread, skipping internal
 * staff messages (Aanvi, Devansh, Kunal, etc.) when an external customer message exists.
 */
function pickCustomerMessageFromThread(threadMessages: any[], selfList: string[]): any {
  const selfSet = new Set(selfList.map((e) => e.toLowerCase()));
  const externalMessages = threadMessages.filter((m) => {
    const fromEmails = [
      ...extractEmailAddresses(m.from),
      ...extractEmailAddresses(m.replyTo),
    ].map((e) => e.toLowerCase());
    return fromEmails.some((e) => !selfSet.has(e));
  });
  if (externalMessages.length > 0) {
    return externalMessages[externalMessages.length - 1];
  }
  return threadMessages[threadMessages.length - 1];
}

const LINK_TYPE_PRIORITY: Record<string, number> = {
  customer_inquiry: 1,
  customer_quote: 2,
  generic: 3,
};

/**
 * Selects the highest-priority customer-side link, excluding any `generic` link
 * that actually belongs to an internal/India supplier thread in kunal_ai_email_reviews.
 */
export function selectPreferredCustomerLink<
  T extends { gmail_message_id?: string | null; gmail_thread_id?: string | null; link_type?: string | null }
>(links: T[], supplierThreadOrMsgIds: ReadonlySet<string>): T | null {
  const candidates = (links || []).filter((l) => {
    const lt = String(l.link_type || '').toLowerCase();
    if (!(lt in LINK_TYPE_PRIORITY)) return false;
    if (lt === 'generic') {
      if (l.gmail_thread_id && supplierThreadOrMsgIds.has(l.gmail_thread_id)) return false;
      if (l.gmail_message_id && supplierThreadOrMsgIds.has(l.gmail_message_id)) return false;
    }
    return Boolean(l.gmail_message_id || l.gmail_thread_id);
  });

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const pa = LINK_TYPE_PRIORITY[String(a.link_type || '').toLowerCase()] ?? 99;
    const pb = LINK_TYPE_PRIORITY[String(b.link_type || '').toLowerCase()] ?? 99;
    return pa - pb;
  });
  return candidates[0];
}

/**
 * Resolves Reply-All recipients and Gmail threading headers for an inquiry
 * that originated from an email. Uses linked IDs when present, and falls back
 * to a strict read-only Gmail search by sender email + subject + date when
 * source_email_id / link rows are missing.
 */
export async function resolveInquiryReplyContext(params: {
  inquiryId: string;
  sourceEmailId?: string | null;
  fallbackSubject: string;
  subjectHint?: string | null;
  contactEmail?: string | null;
  productName?: string | null;
  companyName?: string | null;
  inquiryNumber?: string | null;
  inquiryDate?: string | null;
  selfEmails?: readonly string[];
}): Promise<ResolvedInquiryReplyContext> {
  const {
    inquiryId,
    sourceEmailId,
    fallbackSubject,
    subjectHint,
    contactEmail,
    productName,
    companyName,
    inquiryNumber,
    selfEmails,
  } = params;
  const selfList =
    selfEmails && selfEmails.length > 0
      ? selfEmails.map((e) => e.trim().toLowerCase())
      : [...DEFAULT_COMPANY_SELF_EMAILS];

  let inboxRow: any = null;
  if (sourceEmailId) {
    const { data } = await supabase
      .from('crm_email_inbox')
      .select('id, message_id, thread_id, in_reply_to, from_email, to_email, subject')
      .eq('id', sourceEmailId)
      .maybeSingle();
    inboxRow = data;
  }

  if (!inboxRow) {
    const { data } = await supabase
      .from('crm_email_inbox')
      .select('id, message_id, thread_id, in_reply_to, from_email, to_email, subject')
      .eq('converted_to_inquiry', inquiryId)
      .order('received_date', { ascending: false })
      .limit(1)
      .maybeSingle();
    inboxRow = data;
  }

  let gmailMessageId: string | null = inboxRow?.message_id || null;
  let gmailThreadId: string | null = inboxRow?.thread_id || null;

  if (!gmailMessageId && !gmailThreadId) {
    // Only match customer-side links when resolving customer reply context so
    // India supplier threads (india_rfq / source_reply) are never mixed into customer replies.
    const [{ data: linkRows }, { data: supplierReviews }] = await Promise.all([
      supabase
        .from('email_inquiry_links')
        .select('gmail_message_id, gmail_thread_id, link_type, created_at')
        .eq('inquiry_id', inquiryId)
        .in('link_type', ['customer_inquiry', 'customer_quote', 'generic'])
        .order('created_at', { ascending: false })
        .limit(20),
      supabase
        .from('kunal_ai_email_reviews')
        .select('gmail_message_id, gmail_thread_id')
        .eq('matched_inquiry_id', inquiryId),
    ]);
    const supplierIds = new Set<string>();
    for (const r of supplierReviews || []) {
      if (r.gmail_message_id) supplierIds.add(r.gmail_message_id);
      if (r.gmail_thread_id) supplierIds.add(r.gmail_thread_id);
    }
    const preferred = selectPreferredCustomerLink(linkRows || [], supplierIds);
    if (preferred) {
      gmailMessageId = preferred.gmail_message_id || null;
      gmailThreadId = preferred.gmail_thread_id || null;
    }
  }

  const searchFromEmail = extractEmailAddresses(contactEmail)[0]?.toLowerCase() || '';
  const searchSubject = (subjectHint || '').trim();
  const hasSmartSignals = Boolean(
    searchFromEmail ||
    (productName && productName.trim().length >= 3) ||
    (companyName && companyName.trim().length >= 3) ||
    searchSubject
  );
  const canSearchFallback = !gmailMessageId && !gmailThreadId && hasSmartSignals;

  if (!inboxRow && !gmailMessageId && !gmailThreadId && !canSearchFallback) {
    return {
      found: false,
      reason: 'no_link_or_search_criteria',
      to: [],
      cc: [],
      subject: fallbackSubject,
    };
  }

  // Fetch live Gmail headers (Reply-To, To, CC, Message-ID, References)
  let liveMsg: any = null;
  let lookupReason: ReplyContextLookupReason = 'not_found';
  let ambiguousCandidates: SmartReplyCandidate[] = [];

  if (gmailMessageId || gmailThreadId) {
    try {
      const { data: msgData, error: invokeError } = await supabase.functions.invoke('gmail-inbox-message', {
        body: {
          account: 'crm',
          emailAddress: 'sales@avira.co.id',
          strictMailbox: true,
          messageId: gmailMessageId || undefined,
          threadId: gmailThreadId || undefined,
          includeThread: true,
        },
      });

      if (invokeError) {
        lookupReason = 'lookup_error';
      } else if (msgData?.success) {
        if (Array.isArray(msgData.thread_messages) && msgData.thread_messages.length > 0) {
          liveMsg = pickCustomerMessageFromThread(msgData.thread_messages, selfList);
        } else if (msgData.message) {
          liveMsg = msgData.message;
        }
      }
    } catch (err) {
      console.warn('[resolveInquiryReplyContext] Live Gmail header fetch skipped:', err);
      lookupReason = 'lookup_error';
    }
  }

  if (!liveMsg && !inboxRow && hasSmartSignals) {
    try {
      // Multi-signal search across last 7 days (including archived emails) in sales@avira.co.id
      const queries: string[] = [];
      if (searchFromEmail) {
        queries.push(`newer_than:7d (from:(${searchFromEmail}) OR to:(${searchFromEmail}))`);
      }
      const prodTokens = tokenizeSignificant(productName).slice(0, 3);
      if (prodTokens.length > 0) {
        queries.push(`newer_than:7d (${prodTokens.join(' ')})`);
      }
      const compTokens = tokenizeSignificant(companyName).slice(0, 2);
      if (compTokens.length > 0) {
        queries.push(`newer_than:7d (${compTokens.join(' ')})`);
      }

      const rawMap = new Map<string, any>();
      for (const q of queries.slice(0, 3)) {
        const { data: listData } = await supabase.functions.invoke('gmail-inbox-list', {
          body: {
            account: 'crm',
            emailAddress: 'sales@avira.co.id',
            query: q,
            maxResults: 15,
          },
        });
        if (listData?.success && Array.isArray(listData.messages)) {
          for (const m of listData.messages) {
            const key = m.threadId || m.messageId;
            if (!key || rawMap.has(key)) continue;
            rawMap.set(key, m);
          }
        }
      }

      const scored = Array.from(rawMap.values())
        .map((m) => {
          const s = scoreCustomerConversationCandidate(
            {
              subject: m.subject,
              snippet: m.snippet,
              from: m.from,
              replyTo: m.replyTo,
              to: m.to,
              cc: m.cc,
              date: m.date,
            },
            {
              contactEmail,
              productName,
              companyName,
              subjectHint,
              inquiryNumber,
              selfEmails: selfList,
            }
          );
          return { msg: m, ...s };
        })
        .filter((x) => x.score >= 30)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);

      const resolvedThreads: SmartReplyCandidate[] = [];
      for (const item of scored) {
        const { data: fullData } = await supabase.functions.invoke('gmail-inbox-message', {
          body: {
            account: 'crm',
            emailAddress: 'sales@avira.co.id',
            strictMailbox: true,
            messageId: item.msg.messageId,
            threadId: item.msg.threadId,
            includeThread: true,
          },
        });
        if (!fullData?.success) continue;
        const threadMsgs: any[] =
          Array.isArray(fullData.thread_messages) && fullData.thread_messages.length > 0
            ? fullData.thread_messages
            : fullData.message
              ? [fullData.message]
              : [];
        if (threadMsgs.length === 0) continue;

        const targetMsg = pickCustomerMessageFromThread(threadMsgs, selfList);
        const recips = computeGmailReplyAllRecipients({
          from: targetMsg.from || '',
          replyTo: targetMsg.replyTo || '',
          to: targetMsg.to || '',
          cc: targetMsg.cc || '',
          selfEmails: selfList,
        });
        // Skip internal-only threads that have zero external recipients
        if (recips.to.length === 0 && recips.cc.length === 0) continue;

        const hdrs = buildReplyHeaders(
          targetMsg.rfcMessageId || undefined,
          targetMsg.references || undefined
        );
        resolvedThreads.push({
          threadId: targetMsg.threadId || item.msg.threadId || item.msg.messageId,
          messageId: targetMsg.messageId || item.msg.messageId,
          subject: targetMsg.subject || item.msg.subject || '(No Subject)',
          replySubject: buildReplySubject(targetMsg.subject || item.msg.subject, fallbackSubject),
          from: targetMsg.from || item.msg.from || '',
          date: targetMsg.date || item.msg.date || '',
          snippet: targetMsg.snippet || item.msg.snippet || '',
          to: recips.to,
          cc: recips.cc,
          inReplyTo: hdrs.inReplyTo,
          references: hdrs.references,
          score: item.score,
          matchReasons: item.reasons,
        });
      }

      if (resolvedThreads.length === 1) {
        const only = resolvedThreads[0];
        return {
          found: true,
          reason: 'found',
          to: only.to,
          cc: only.cc,
          subject: only.replySubject,
          threadId: only.threadId,
          inReplyTo: only.inReplyTo,
          references: only.references,
          gmailMessageId: only.messageId,
          matchedViaSearch: true,
        };
      } else if (resolvedThreads.length > 1) {
        const top = resolvedThreads[0];
        const second = resolvedThreads[1];
        if (top.score >= 60 && top.score - second.score >= 25) {
          return {
            found: true,
            reason: 'found',
            to: top.to,
            cc: top.cc,
            subject: top.replySubject,
            threadId: top.threadId,
            inReplyTo: top.inReplyTo,
            references: top.references,
            gmailMessageId: top.messageId,
            matchedViaSearch: true,
          };
        }
        lookupReason = 'ambiguous';
        ambiguousCandidates = resolvedThreads;
      }
    } catch (err) {
      console.warn('[resolveInquiryReplyContext] Smart Gmail search skipped:', err);
      lookupReason = 'lookup_error';
    }
  }

  if (!liveMsg && !inboxRow) {
    return {
      found: false,
      reason: lookupReason,
      to: [],
      cc: [],
      subject: fallbackSubject,
      candidates: ambiguousCandidates.length > 0 ? ambiguousCandidates : undefined,
    };
  }

  const from = liveMsg?.from || inboxRow?.from_email || '';
  const replyTo = liveMsg?.replyTo || '';
  const to = liveMsg?.to || inboxRow?.to_email || '';
  const cc = liveMsg?.cc || '';
  const threadId = liveMsg?.threadId || gmailThreadId || undefined;
  const rfcMessageId = liveMsg?.rfcMessageId || inboxRow?.message_id || undefined;
  const existingRefs = liveMsg?.references || inboxRow?.in_reply_to || undefined;

  const recipients = computeGmailReplyAllRecipients({
    from,
    replyTo,
    to,
    cc,
    selfEmails: selfList,
  });

  const headers = buildReplyHeaders(rfcMessageId, existingRefs);
  const subject = buildReplySubject(liveMsg?.subject || inboxRow?.subject, fallbackSubject);

  return {
    found: true,
    reason: 'found',
    to: recipients.to,
    cc: recipients.cc,
    subject,
    threadId,
    inReplyTo: headers.inReplyTo,
    references: headers.references,
    sourceEmailId: inboxRow?.id,
    gmailMessageId: liveMsg?.messageId || gmailMessageId || undefined,
  };
}
