/**
 * Explicit send-attempt tracking and post-delivery CRM logging separation.
 *
 * - Each deliberate Send / Resend generates a fresh `sendAttemptId`.
 * - Network retries of an undelivered attempt reuse the same `sendAttemptId`.
 * - Once Gmail confirms delivery, the attempt is marked `delivered: true`
 *   immediately; any subsequent CRM logging failure is reported separately and
 *   retried without re-dispatching the Gmail message.
 */

export interface SendAttemptState {
  sendAttemptId: string | null;
  delivered: boolean;
  uncertain?: boolean;
  sentAt: string;
  messageId: string | null;
  threadId: string | null;
  activityId: string | null;
  outboxId?: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  inquiryNumbers: string[];
  failedLoggingSteps: string[];
}

export function createSendAttemptId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `attempt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Returns the sendAttemptId to use for a Send click:
 * - If the current attempt already has an id and has NOT yet delivered via Gmail,
 *   reuse that id (network retry / uncertain recovery).
 * - Otherwise (first send or deliberate resend after a completed delivery),
 *   issue a brand-new id.
 */
export function resolveSendAttemptId(
  current: Pick<SendAttemptState, 'sendAttemptId' | 'delivered'> | null | undefined
): string {
  if (current?.sendAttemptId && !current.delivered) {
    return current.sendAttemptId;
  }
  return createSendAttemptId();
}

export function isAttemptBlockedByUncertainty(
  current: Pick<SendAttemptState, 'delivered' | 'uncertain'> | null | undefined
): boolean {
  return Boolean(current?.uncertain && !current?.delivered);
}

export function buildEmailPayloadFingerprint(params: {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
}): string {
  const normList = (arr?: string[]) =>
    (arr || []).map((s) => s.trim().toLowerCase()).filter(Boolean).sort().join(',');
  return [
    normList(params.to),
    normList(params.cc),
    normList(params.bcc),
    params.subject.trim(),
    params.body.trim(),
  ].join('|');
}

export function shouldConfirmDuplicateResend(params: {
  lastDelivery: Pick<SendAttemptState, 'delivered'> | null | undefined;
  deliveredFingerprint: string | null;
  currentFingerprint: string;
}): boolean {
  return Boolean(
    params.lastDelivery?.delivered &&
      params.deliveredFingerprint &&
      params.deliveredFingerprint === params.currentFingerprint
  );
}

export type GmailDispatchOutcome =
  | { action: 'accepted' }
  | { action: 'release_claim'; status: number }
  | { action: 'retain_claim_409'; reason: '5xx' | 'network_timeout' | 'ambiguous_response'; status?: number };

export function classifyGmailDispatchOutcome(outcome: {
  networkError?: boolean;
  parseError?: boolean;
  ok?: boolean;
  status?: number;
}): GmailDispatchOutcome {
  if (outcome.networkError) {
    return { action: 'retain_claim_409', reason: 'network_timeout' };
  }
  if (outcome.ok) {
    if (outcome.parseError) {
      return { action: 'retain_claim_409', reason: 'ambiguous_response', status: outcome.status };
    }
    return { action: 'accepted' };
  }
  const status = outcome.status ?? 500;
  if (status >= 400 && status < 500) {
    return { action: 'release_claim', status };
  }
  return { action: 'retain_claim_409', reason: status >= 500 ? '5xx' : 'ambiguous_response', status };
}

export interface CrmLoggingStep {
  name: string;
  run: () => Promise<void>;
}

/**
 * Runs each CRM logging operation independently after Gmail delivery succeeds.
 * Returns the list of failed step names instead of throwing, so confirmed
 * Gmail delivery is never rolled back or reported as unsent.
 */
export async function executePostDeliveryCrmLogging(
  steps: CrmLoggingStep[]
): Promise<{ failedSteps: string[]; errors: Record<string, string> }> {
  const failedSteps: string[] = [];
  const errors: Record<string, string> = {};

  for (const step of steps) {
    try {
      await step.run();
    } catch (err: any) {
      failedSteps.push(step.name);
      errors[step.name] = err?.message || String(err);
    }
  }

  return { failedSteps, errors };
}
