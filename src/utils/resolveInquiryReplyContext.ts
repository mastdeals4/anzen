import { supabase } from '../lib/supabase';
import {
  DEFAULT_COMPANY_SELF_EMAILS,
  buildReplyHeaders,
  buildReplySubject,
  computeGmailReplyAllRecipients,
  extractEmailAddresses,
} from './gmailReplyAll';

export type ReplyContextLookupReason =
  | 'found'
  | 'no_link_or_search_criteria'
  | 'not_found'
  | 'ambiguous'
  | 'lookup_error';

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
  inquiryDate?: string | null;
  selfEmails?: readonly string[];
}): Promise<ResolvedInquiryReplyContext> {
  const {
    inquiryId,
    sourceEmailId,
    fallbackSubject,
    subjectHint,
    contactEmail,
    inquiryDate,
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
    const { data: linkRow } = await supabase
      .from('email_inquiry_links')
      .select('gmail_message_id, gmail_thread_id')
      .eq('inquiry_id', inquiryId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (linkRow) {
      gmailMessageId = linkRow.gmail_message_id || null;
      gmailThreadId = linkRow.gmail_thread_id || null;
    }
  }

  if (!gmailMessageId && !gmailThreadId) {
    const { data: reviewRow } = await supabase
      .from('kunal_ai_email_reviews')
      .select('gmail_message_id, gmail_thread_id')
      .eq('matched_inquiry_id', inquiryId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (reviewRow) {
      gmailMessageId = reviewRow.gmail_message_id || null;
      gmailThreadId = reviewRow.gmail_thread_id || null;
    }
  }

  const searchFromEmail = extractEmailAddresses(contactEmail)[0]?.toLowerCase() || '';
  const searchSubject = (subjectHint || '').trim();
  const canSearchFallback = !gmailMessageId && !gmailThreadId && Boolean(searchFromEmail && searchSubject);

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

  if (gmailMessageId || gmailThreadId || canSearchFallback) {
    try {
      const { data: msgData, error: invokeError } = await supabase.functions.invoke('gmail-inbox-message', {
        body: {
          account: 'crm',
          emailAddress: 'sales@avira.co.id',
          messageId: gmailMessageId || undefined,
          threadId: gmailThreadId || undefined,
          searchSubject: canSearchFallback ? searchSubject : undefined,
          searchFromEmail: canSearchFallback ? searchFromEmail : undefined,
          searchBeforeDate: canSearchFallback && inquiryDate ? inquiryDate : undefined,
          includeThread: true,
        },
      });

      if (invokeError) {
        lookupReason = 'lookup_error';
      } else if (msgData?.code === 'AMBIGUOUS_MATCH') {
        lookupReason = 'ambiguous';
      } else if (msgData?.success) {
        if (Array.isArray(msgData.thread_messages) && msgData.thread_messages.length > 0) {
          const targetId = gmailMessageId || msgData.message?.messageId;
          liveMsg =
            msgData.thread_messages.find((m: any) => m.messageId === targetId) ||
            msgData.thread_messages[msgData.thread_messages.length - 1];
        } else if (msgData.message) {
          liveMsg = msgData.message;
        }
      }
    } catch (err) {
      console.warn('[resolveInquiryReplyContext] Live Gmail header fetch skipped:', err);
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
