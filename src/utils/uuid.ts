const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export interface ResolvedSourceEmailInquiry {
  sourceEmailUuid: string | null;
  existingInquiry: { id: string; inquiry_number: string } | null;
}

/**
 * Safely resolves either an internal crm_email_inbox UUID or an external Gmail message_id
 * to the internal UUID and any already-converted crm_inquiries record, never passing
 * non-UUID external IDs into a PostgreSQL uuid column.
 */
export async function resolveSourceEmailInquiry(
  supabaseClient: any,
  rawEmailId: string | null | undefined
): Promise<ResolvedSourceEmailInquiry> {
  const trimmed = typeof rawEmailId === 'string' ? rawEmailId.trim() : '';
  if (!trimmed) {
    return { sourceEmailUuid: null, existingInquiry: null };
  }

  let sourceEmailUuid: string | null = null;
  let convertedInquiryId: string | null = null;

  if (isValidUuid(trimmed)) {
    sourceEmailUuid = trimmed;
  } else {
    const { data: inboxRow } = await supabaseClient
      .from('crm_email_inbox')
      .select('id, converted_to_inquiry')
      .eq('message_id', trimmed)
      .limit(1)
      .maybeSingle();

    if (inboxRow?.id && isValidUuid(inboxRow.id)) {
      sourceEmailUuid = inboxRow.id;
      convertedInquiryId = inboxRow.converted_to_inquiry || null;
    }
  }

  if (convertedInquiryId && isValidUuid(convertedInquiryId)) {
    const { data: convertedInq } = await supabaseClient
      .from('crm_inquiries')
      .select('id, inquiry_number')
      .eq('id', convertedInquiryId)
      .limit(1)
      .maybeSingle();
    if (convertedInq?.id) {
      return { sourceEmailUuid, existingInquiry: convertedInq };
    }
  }

  if (sourceEmailUuid) {
    const { data: existingInq } = await supabaseClient
      .from('crm_inquiries')
      .select('id, inquiry_number')
      .eq('source_email_id', sourceEmailUuid)
      .limit(1)
      .maybeSingle();
    if (existingInq?.id) {
      return { sourceEmailUuid, existingInquiry: existingInq };
    }
  }

  return { sourceEmailUuid, existingInquiry: null };
}
