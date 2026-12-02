import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { requireRole } from "../_shared/security.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

interface EmailAttachmentInput {
  filename: string;
  mimeType?: string;
  size?: number;
  attachmentId?: string;
  contentBase64?: string;
}

interface EmailParseRequest {
  emailSubject: string;
  emailBody: string;
  emailBodyHtml?: string | null;
  fromEmail: string;
  fromName?: string;
  receivedDate?: string;
  gmailMessageId?: string;
  attachments?: EmailAttachmentInput[];
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
}

function htmlToStructuredEmailText(html: string): string {
  if (!html) return '';
  let text = html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  text = text.replace(/<table[\s\S]*?<\/table>/gi, (tableHtml) => {
    const rows: string[] = [];
    const trMatches = tableHtml.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    for (const tr of trMatches) {
      const cells = tr.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) || [];
      const cleanCells = cells.map((cell) =>
        decodeHtmlEntities(
          cell
            .replace(/<br\s*\/?>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
        )
      );
      if (cleanCells.some((c) => c.length > 0)) {
        rows.push(`| ${cleanCells.join(' | ')} |`);
      }
    }
    return rows.length > 0 ? `\n${rows.join('\n')}\n` : '\n';
  });

  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ');

  return decodeHtmlEntities(text)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface ProductLine {
  productName: string;
  specification?: string;
  quantity: string;
  make?: string;
  itemNumber?: string;
  etdPo?: string;
  supplierName?: string;
  supplierCountry?: string;
  deliveryDate?: string;
  deliveryTerms?: string;
}

interface ParsedInquiry {
  products: ProductLine[];
  productName: string;
  specification?: string;
  quantity: string;
  supplierName?: string;
  supplierCountry?: string;
  companyName: string;
  contactPerson?: string;
  contactEmail: string;
  contactPhone?: string;
  coaRequested: boolean;
  msdsRequested: boolean;
  sampleRequested: boolean;
  priceRequested: boolean;
  agencyLetterRequested?: boolean;
  otherRequests?: boolean;
  purposeIcons: string[];
  deliveryDateExpected?: string;
  deliveryTerms?: string | null;
  purchasePrice?: string | null;
  purchasePriceCurrency?: string | null;
  offeredPrice?: string | null;
  offeredPriceCurrency?: string | null;
  urgency: 'low' | 'medium' | 'high' | 'urgent';
  remarks?: string;
  confidence: 'high' | 'medium' | 'low';
  confidenceScore: number;
  detectedLanguage: string;
  autoDetectedCompany: boolean;
  autoDetectedContact: boolean;
}

const SUPPORTED_ATTACHMENT_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.csv',
  '.txt',
]);

const SUPPORTED_ATTACHMENT_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'text/plain',
]);

function isSupportedDocumentAttachment(att: unknown): boolean {
  if (!att || typeof att !== 'object') return false;
  const record = att as { filename?: unknown; mimeType?: unknown };
  const filename = typeof record.filename === 'string' ? record.filename.trim().toLowerCase() : '';
  if (!filename) return false;
  const dotIdx = filename.lastIndexOf('.');
  const ext = dotIdx >= 0 ? filename.slice(dotIdx) : '';
  if (SUPPORTED_ATTACHMENT_EXTENSIONS.has(ext)) return true;
  const mime = typeof record.mimeType === 'string' ? record.mimeType.trim().toLowerCase() : '';
  return mime.length > 0 && SUPPORTED_ATTACHMENT_MIMES.has(mime);
}

function hasUsableSupportedAttachment(attachments: unknown): boolean {
  return Array.isArray(attachments) && attachments.some(isSupportedDocumentAttachment);
}

const MAX_PDF_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

function isPdfAttachment(att: EmailAttachmentInput): boolean {
  const filename = typeof att.filename === 'string' ? att.filename.trim().toLowerCase() : '';
  const mime = typeof att.mimeType === 'string' ? att.mimeType.trim().toLowerCase() : '';
  return filename.endsWith('.pdf') || mime === 'application/pdf';
}

function normalizeAndValidatePdfBase64(
  rawBase64: unknown,
  filename: string
): { ok: true; cleanBase64: string; byteLength: number } | { ok: false; error: string } {
  if (typeof rawBase64 !== 'string' || !rawBase64.trim()) {
    return { ok: false, error: `Missing PDF content for attachment "${filename}"` };
  }
  const stripped = rawBase64.trim().replace(/^data:application\/pdf;base64,/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(stripped) || stripped.length % 4 !== 0) {
    return { ok: false, error: `Malformed base64 PDF content for attachment "${filename}"` };
  }
  let binary: string;
  try {
    binary = atob(stripped);
  } catch {
    return { ok: false, error: `Unreadable base64 PDF content for attachment "${filename}"` };
  }
  const byteLength = binary.length;
  if (byteLength === 0) {
    return { ok: false, error: `Empty PDF content for attachment "${filename}"` };
  }
  if (byteLength > MAX_PDF_ATTACHMENT_BYTES) {
    return { ok: false, error: `PDF attachment "${filename}" exceeds maximum allowed size of 10 MB` };
  }
  // Verify %PDF- magic header
  if (!binary.startsWith('%PDF-')) {
    return { ok: false, error: `Invalid or corrupted PDF header for attachment "${filename}"` };
  }
  return { ok: true, cleanBase64: stripped, byteLength };
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchAttachmentBase64ViaGmailView(
  supabaseUrl: string,
  authHeader: string,
  messageId: string,
  att: EmailAttachmentInput
): Promise<string | null> {
  if (!authHeader || !messageId || !att.attachmentId) return null;
  const resp = await fetch(`${supabaseUrl}/functions/v1/gmail-attachment-view`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': authHeader,
    },
    body: JSON.stringify({
      messageId,
      attachmentId: att.attachmentId,
      filename: att.filename,
      mimeType: att.mimeType || 'application/pdf',
    }),
  });
  if (!resp.ok) return null;
  const buf = new Uint8Array(await resp.arrayBuffer());
  if (buf.length === 0 || buf.length > MAX_PDF_ATTACHMENT_BYTES) return null;
  return uint8ArrayToBase64(buf);
}

function extractCleanEmailAddress(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const angleMatch = trimmed.match(/<([^>\s]+@[^>\s]+)>/);
  if (angleMatch?.[1]) return angleMatch[1].trim().toLowerCase();
  const plainMatch = trimmed.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return plainMatch ? plainMatch[0].toLowerCase() : trimmed.toLowerCase();
}

function logParseFailure(step: string, err: unknown, extra?: Record<string, unknown>) {
  const errorName = err instanceof Error ? err.name : 'UnknownError';
  const errorMessage = err instanceof Error ? err.message : String(err);
  console.error(JSON.stringify({
    fn: 'parse-pharma-email',
    level: 'error',
    step,
    error_name: errorName,
    error_message: errorMessage.slice(0, 500),
    ...(extra || {}),
  }));
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  let currentStep = 'auth';
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const authResult = await requireRole(req, supabaseUrl, supabaseServiceKey, ["admin", "manager", "sales"], corsHeaders);
    if (!authResult.ok) return authResult.response;

    currentStep = 'parse_request';
    let payload: EmailParseRequest;
    try {
      payload = await req.json();
    } catch (jsonErr) {
      logParseFailure(currentStep, jsonErr);
      return new Response(
        JSON.stringify({ success: false, error: 'Invalid JSON request body' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const emailSubject = typeof payload?.emailSubject === 'string' ? payload.emailSubject : '';
    const emailBody = typeof payload?.emailBody === 'string' ? payload.emailBody : '';
    const emailBodyHtml = typeof payload?.emailBodyHtml === 'string' ? payload.emailBodyHtml : null;
    const fromEmail = typeof payload?.fromEmail === 'string' ? payload.fromEmail : '';
    const fromName = typeof payload?.fromName === 'string' ? payload.fromName : undefined;
    const receivedDate = typeof payload?.receivedDate === 'string' ? payload.receivedDate : undefined;
    const gmailMessageId = typeof payload?.gmailMessageId === 'string' ? payload.gmailMessageId.trim() : '';
    const attachments = Array.isArray(payload?.attachments) ? payload.attachments : undefined;

    const hasSupportedAttachment = hasUsableSupportedAttachment(attachments);
    if (!emailSubject.trim() && !emailBody.trim() && !emailBodyHtml?.trim() && !hasSupportedAttachment) {
      return new Response(
        JSON.stringify({ success: false, error: 'Email subject, body, or a supported attachment is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    currentStep = 'attachment_content';
    const validatedPdfAttachments: Array<{ filename: string; cleanBase64: string; byteLength: number }> = [];
    const authHeader = req.headers.get('Authorization') || '';
    if (attachments && attachments.length > 0) {
      for (const att of attachments) {
        if (!att || typeof att !== 'object' || !isPdfAttachment(att)) continue;
        const safeName = typeof att.filename === 'string' && att.filename.trim() ? att.filename.trim() : 'attachment.pdf';
        if (typeof att.size === 'number' && att.size > MAX_PDF_ATTACHMENT_BYTES) {
          return new Response(
            JSON.stringify({ success: false, error: `PDF attachment "${safeName}" exceeds maximum allowed size of 10 MB` }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        let rawB64 = att.contentBase64;
        if (!rawB64 && gmailMessageId && att.attachmentId) {
          rawB64 = (await fetchAttachmentBase64ViaGmailView(supabaseUrl, authHeader, gmailMessageId, att)) ?? undefined;
        }

        const check = normalizeAndValidatePdfBase64(rawB64, safeName);
        if (!check.ok) {
          logParseFailure(currentStep, new Error(check.error), { filename: safeName });
          return new Response(
            JSON.stringify({ success: false, error: check.error }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
        validatedPdfAttachments.push({
          filename: safeName,
          cleanBase64: check.cleanBase64,
          byteLength: check.byteLength,
        });
      }
    }

    currentStep = 'sender_extraction';
    const structuredEmailBody = emailBodyHtml
      ? htmlToStructuredEmailText(emailBodyHtml)
      : (/<table|<tr|<td|<p|<div|<br/i.test(emailBody) ? htmlToStructuredEmailText(emailBody) : emailBody);

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    let actualFromEmail = extractCleanEmailAddress(fromEmail);
    let actualFromName = fromName;
    let isForwarded = false;

    const internalDomains = ['anzen.co.in', 'avira.co.id', 'sapharmajaya.co.id'];
    const fromDomain = actualFromEmail.includes('@') ? actualFromEmail.split('@')[1]?.toLowerCase() : undefined;

    if (fromDomain && internalDomains.includes(fromDomain)) {
      isForwarded = true;

      const fwdEmailMatch = structuredEmailBody.match(/From:\s*([^<\n]+)\s*<([^>]+)>|From:\s*([^\n@]+@[^\n\s]+)/i);
      if (fwdEmailMatch) {
        actualFromEmail = extractCleanEmailAddress(fwdEmailMatch[2] || fwdEmailMatch[3] || actualFromEmail);
        actualFromName = fwdEmailMatch[1]?.trim() || fromName;
      } else {
        const simpleEmailMatch = structuredEmailBody.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
        if (simpleEmailMatch && !internalDomains.some((d) => simpleEmailMatch[1].toLowerCase().includes(d))) {
          actualFromEmail = simpleEmailMatch[1].toLowerCase();
        }
      }
    }

    currentStep = 'domain_lookup';
    const rawDomain = actualFromEmail.includes('@') ? actualFromEmail.split('@')[1]?.toLowerCase() : undefined;
    const domain = rawDomain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(rawDomain) ? rawDomain : undefined;
    let companyFromDomain: string | null = null;
    let autoDetectedCompany = false;

    if (domain) {
      const { data: domainMapping, error: domainErr } = await supabase
        .from('crm_company_domain_mapping')
        .select('company_name, confidence_score, match_count')
        .eq('email_domain', domain)
        .maybeSingle();

      if (domainErr) {
        logParseFailure(currentStep, domainErr, { sub_step: 'crm_company_domain_mapping_select' });
      }

      if (domainMapping?.company_name) {
        companyFromDomain = domainMapping.company_name;
        autoDetectedCompany = true;

        await supabase
          .from('crm_company_domain_mapping')
          .update({
            match_count: (domainMapping.match_count || 0) + 1,
            last_matched: new Date().toISOString(),
          })
          .eq('email_domain', domain);
      } else if (actualFromEmail) {
        const safeEmail = actualFromEmail.replace(/[,()]/g, '');
        const { data: contactMatch, error: contactErr } = await supabase
          .from('crm_contacts')
          .select('company_name')
          .or(`email.ilike.${safeEmail},email.ilike.%@${domain}`)
          .eq('is_active', true)
          .limit(1)
          .maybeSingle();
        if (contactErr) {
          logParseFailure(currentStep, contactErr, { sub_step: 'crm_contacts_select' });
        }
        if (contactMatch?.company_name) {
          companyFromDomain = contactMatch.company_name;
          autoDetectedCompany = true;
        }
      }
    }

    const openaiApiKey = Deno.env.get('OPENAI_API_KEY');
    if (!openaiApiKey) {
      const safeFallbackContact =
        actualFromName && actualFromName !== 'Email Sender' && !actualFromName.includes('@')
          ? actualFromName
          : null;
      return new Response(
        JSON.stringify({
          success: false,
          error: 'OpenAI API key not configured. Please add OPENAI_API_KEY to Supabase Edge Function secrets.',
          fallbackData: {
            productName: '',
            specification: null,
            quantity: '',
            companyName: companyFromDomain || safeFallbackContact || '',
            contactPerson: safeFallbackContact,
            contactEmail: actualFromEmail,
            remarks: null,
            coaRequested: false,
            msdsRequested: false,
            sampleRequested: false,
            priceRequested: true,
            purposeIcons: ['price'],
            urgency: 'medium' as const,
            confidence: 'low' as const,
            confidenceScore: 0.3,
            detectedLanguage: 'unknown',
            autoDetectedCompany,
            autoDetectedContact: false,
          }
        }),
        {
          status: 503,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
          },
        }
      );
    }

    const systemPrompt = `You are an AI assistant specialized in parsing PHARMACEUTICAL INDUSTRY INQUIRY emails ONLY.

CRITICAL: Only extract data from emails that are legitimate pharmaceutical/chemical product inquiries or quotation requests.

IMPORTANT: Many inquiries contain MULTIPLE PRODUCTS. You must extract ALL products as an array.

**CRITICAL: EACH TABLE ROW = ONE PRODUCT ENTRY**
- If you see the SAME product name with DIFFERENT quantities (e.g., Sodium Diclofenac 1000kg, 2000kg, 5000kg), create SEPARATE product objects for EACH quantity
- DO NOT combine multiple quantities into one product
- Each quantity variation is a distinct inquiry that requires separate quotation
- Example: "Sodium Diclofenac" appearing with [1000 kg, 2000 kg, 5000 kg] = 3 SEPARATE products in the array
- Even if product name repeats, treat each row as a unique product entry
- Customer wants pricing for each quantity tier separately

**LANGUAGE DETECTION & TRANSLATION:**
- Detect if email is in Indonesian (Bahasa Indonesia) or other languages
- If Indonesian: Translate ALL content to English before processing
- Common Indonesian columns to recognize and translate:
  * "NAMA" = Product Name
  * "ORIGIN" = Supplier/Origin/Manufacturer
  * "QTY" = Quantity
  * "SATUAN" = Unit (KG, gram, etc.)
  * "TGL DATANG" = Delivery Date / Expected Arrival Date
  * "Permintaan Penawaran Harga" = Price Quotation Request
- Preserve technical terms (API names, specifications like BP/USP/EP)

REJECT these email types (set isInquiry: false):
- Marketing emails (Amazon, Google, YouTube, Instagram, StackBlitz, etc.)
- Social media notifications
- Promotional content
- Service announcements
- Newsletter subscriptions
- Account confirmations
- Partnership pitches from marketing agencies
- Any email NOT related to pharmaceutical/chemical product purchases

ACCEPT only these:
- Emails requesting price quotations for pharmaceutical/chemical products
- Inquiry emails with product names like APIs, excipients, raw materials
- Emails with pharmaceutical technical terms (API, USP, EP, BP, GMP, COA, MSDS, etc.)
- Business inquiries from pharmaceutical companies, distributors, or manufacturers
- Keywords: "Permintaan Penawaran Harga", "quotation", "inquiry", "penawaran", "bahan baku"

Extract information for VALID inquiries:

**MULTIPLE PRODUCTS:** Extract ALL products from the email. Many emails contain tables with columns like:
- NO. / # (row number)
- NAMA / Product Name
- ORIGIN / Supplier / Manufacturer (PER PRODUCT)
- QTY / Quantity
- SATUAN / Unit
- TGL DATANG / Delivery Date (PER PRODUCT)

**CRITICAL: ONE ROW = ONE PRODUCT (EVEN IF NAME REPEATS):**
- Parse table ROW BY ROW
- Each row becomes ONE product object in the array
- If product name is blank in a row but quantity exists, use the product name from above (merged cells)
- Example table:
  | Product Name         | Quantity  |
  | Sodium Diclofenac   | 1000 kg   | ← Product 1
  |                     | 2000 kg   | ← Product 2 (same name, different qty)
  |                     | 5000 kg   | ← Product 3 (same name, different qty)
  | Ranitidine HCI      | 300 kg    | ← Product 4

  Result: 4 separate products in the array, NOT 1 product with combined quantities

**CRITICAL: Extract PER-PRODUCT data:**
For EACH ROW extract:
1. Product name (e.g., "ESCITALOPRAM OXALATE", "ATRACURIUM BESYLATE (EXPORT)")
2. Specification/Grade (e.g., "BP, Powder", "USP", "EP")
3. Quantity with units (e.g., "25 KG", "6 KG")
4. Make/Manufacturer preference if mentioned (e.g., "ANY MAKE", "SPECIFIC BRAND")
5. **Supplier/Origin/Manufacturer for THIS product** (from ORIGIN column)
6. **Delivery date for THIS product** (from TGL DATANG / delivery date column)
7. Item number if in table (e.g., "153109", "117535")
8. Delivery terms if mentioned (FOB, CIF, EXW, etc.)

General inquiry info:
8. Company name from signature or header
9. Contact person name (extract from HTML if needed - look for actual names, not HTML tags)
10. Contact email (extract from proper email format, ignore HTML class names)
11. Whether COA (Certificate of Analysis) is requested
12. Whether MSDS (Material Safety Data Sheet) is requested
13. Whether sample is requested
14. Whether price quotation is requested
15. Urgency level
16. Phone/WhatsApp number
17. Confidence score (0.0 to 1.0) - Set BELOW 0.4 for non-pharma emails

Common pharmaceutical specifications to extract:
- Pharmacopeia standards: BP (British), USP (US), EP (European), IP (Indian), JP (Japanese)
- Physical forms: Powder, Granules, Liquid, Crystals, Tablets
- Grades: Pharma Grade, Food Grade, Industrial Grade, Technical Grade, GMP Certified
- Combine specification parts: "India BP, Powder 150 KG" → specification: "India BP, Powder"

Return a JSON object:
{
  "isInquiry": boolean,
  "products": [
    {
      "productName": string,
      "specification": string | null,
      "quantity": string,
      "make": string | null (e.g., "ANY MAKE", "SPECIFIC BRAND"),
      "supplierName": string | null (extract from ORIGIN column for THIS product),
      "supplierCountry": string | null (extract country from origin),
      "deliveryDate": "YYYY-MM-DD" | null (from TGL DATANG column for THIS product),
      "deliveryTerms": string | null (FOB, CIF, etc.),
      "itemNumber": string | null,
      "etdPo": "YYYY-MM-DD" | null
    }
  ],
  "productName": string,
  "specification": string | null,
  "quantity": string,
  "supplierName": string | null,
  "supplierCountry": string | null,
  "companyName": string (CUSTOMER company name from signature, NOT supplier),
  "contactPerson": string | null (actual person name, NOT HTML tags),
  "contactEmail": string (actual email like "name@company.com", NOT HTML),
  "contactPhone": string | null,
  "coaRequested": boolean,
  "msdsRequested": boolean,
  "sampleRequested": boolean,
  "priceRequested": boolean,
  "purposeIcons": string[],
  "deliveryDateExpected": "YYYY-MM-DD" | null,
  "urgency": "low" | "medium" | "high" | "urgent",
  "remarks": string | null,
  "confidence": "high" | "medium" | "low",
  "confidenceScore": number,
  "detectedLanguage": string (e.g., "Indonesian", "English"),
  "rejectionReason": string | null
}

**CRITICAL EXTRACTION RULES:**
- NEVER use the email subject, company name (e.g. "PT NOVELL"), or email heading as productName. Extract actual product names from the email body or HTML table rows.
- Extract PER-PRODUCT supplier/origin, itemNumber (Item Code), quantity + unit, and ETD PO / delivery dates from table columns.
- Keep quotation submission deadlines (e.g., "submit quotation by 4 December 2026") separate from product ETD PO / delivery dates. Never put the quotation deadline into a product's deliveryDate or etdPo.
- Parse numeric dates using DD/MM/YYYY (Indonesian/UK locale): e.g. "02/01/2027" -> "2027-01-02", "09/03/2027" -> "2027-03-09".
- NEVER invent specification, purchasePrice, or offeredPrice when absent in the email — leave them null.
- For contact person: Extract actual name (e.g., "John Smith"), NOT HTML like "strong class=..."
- For contact email: Extract actual email (e.g., "john@company.com"), NOT HTML tags
- If email is in Indonesian, translate product names and remarks to English
- "products" array contains ALL products with their individual supplier/origin, itemNumber, etdPo, and delivery dates
- "productName", "specification", "quantity" are for backward compatibility (use first product)

IMPORTANT: All dates must be in YYYY-MM-DD format.`;

    const allEmailAddresses: string[] = [];
    const emailRegex = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
    let match;
    while ((match = emailRegex.exec(structuredEmailBody)) !== null) {
      const foundEmail = match[1].toLowerCase();
      if (!internalDomains.some((d) => foundEmail.includes(d)) && !allEmailAddresses.includes(foundEmail)) {
        allEmailAddresses.push(foundEmail);
      }
    }
    if (actualFromEmail && !allEmailAddresses.includes(actualFromEmail.toLowerCase())) {
      allEmailAddresses.unshift(actualFromEmail.toLowerCase());
    }

    const attachmentNote = Array.isArray(attachments) && attachments.length > 0
      ? `\nATTACHMENTS: ${attachments.map((a) => a.filename).filter(Boolean).join(', ')}`
      : '';
    const bodyForPrompt = structuredEmailBody.trim()
      ? structuredEmailBody
      : (hasSupportedAttachment ? '(Attachment-only email; no subject/body text provided. Infer inquiry/document context from attachments and sender.)' : '');

    const userPrompt = `Parse this pharmaceutical inquiry email:

SUBJECT: ${emailSubject}
FROM: ${actualFromName && actualFromName !== 'Email Sender' ? actualFromName : ''} <${actualFromEmail}>
${isForwarded ? `\nNOTE: This email was FORWARDED from internal team. Extract the ORIGINAL sender's details from the forwarded email body (look for "From:", "Date:", lines).` : ''}
${companyFromDomain ? `\nKNOWN COMPANY (from domain): ${companyFromDomain}` : ''}
${receivedDate ? `\nEMAIL RECEIVED DATE (DO NOT use as deliveryDateExpected): ${receivedDate}` : ''}
${allEmailAddresses.length > 1 ? `\nALL EMAIL ADDRESSES FOUND: ${allEmailAddresses.join(', ')}` : ''}${attachmentNote}

BODY (HTML tables have been converted to pipe-delimited rows):
${bodyForPrompt}

**CRITICAL EXTRACTION INSTRUCTIONS:**
1. Distinguish EMAIL RECEIVED DATE from REQUESTED DELIVERY / ARRIVAL DATE. Never use RECEIVED DATE as deliveryDateExpected. Never invent a delivery date if none is stated.
2. NEVER copy the email body into "remarks". Set "remarks" to null unless there are extra commercial/packaging/regulatory/delivery instructions not already captured in structured fields.
3. Never invent specification, purchasePrice, or offeredPrice if not explicitly stated (return null).
4. Customer companyName is the BUYER (from email signature/header/domain, e.g., "PT Erela"), NEVER the supplier/factory and NEVER "Email Sender".
5. Also extract agencyLetterRequested (boolean), otherRequests (boolean), and deliveryTerms (string | null).

EXTRACT ALL PRODUCTS. If email contains a table with multiple products, extract each row as a separate product in the products array.

Respond with a JSON object containing the extracted information.`;

    currentStep = 'openai_request';
    const userMessageContent: string | Array<Record<string, unknown>> =
      validatedPdfAttachments.length > 0
        ? [
            { type: 'text', text: userPrompt },
            ...validatedPdfAttachments.map((pdf) => ({
              type: 'file',
              file: {
                filename: pdf.filename,
                file_data: `data:application/pdf;base64,${pdf.cleanBase64}`,
              },
            })),
          ]
        : userPrompt;

    const openaiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiApiKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessageContent }
        ],
        temperature: 0.3,
        response_format: { type: 'json_object' }
      }),
    });

    if (!openaiResponse.ok) {
      const errorText = await openaiResponse.text();
      throw new Error(`OpenAI API error (${openaiResponse.status}): ${errorText.slice(0, 300)}`);
    }

    currentStep = 'openai_parse';
    const openaiData = await openaiResponse.json();
    const rawContent = openaiData?.choices?.[0]?.message?.content;
    if (!rawContent || typeof rawContent !== 'string') {
      throw new Error('OpenAI returned empty message content');
    }
    const aiResponse = JSON.parse(rawContent);

    const purposeIcons: string[] = [];
    if (aiResponse.priceRequested || aiResponse.price_requested || aiResponse.price) purposeIcons.push('price');
    if (aiResponse.coaRequested || aiResponse.coa_requested || aiResponse.coa) purposeIcons.push('coa');
    if (aiResponse.msdsRequested || aiResponse.msds_requested || aiResponse.msds) purposeIcons.push('msds');
    if (aiResponse.sampleRequested || aiResponse.sample_requested || aiResponse.sample) purposeIcons.push('sample');
    if (purposeIcons.length === 0) purposeIcons.push('price');

    const extractedCompany = aiResponse.companyName || aiResponse.company_name || aiResponse.company;
    const sanitizedExtractedCompany =
      extractedCompany && !['email sender', 'unknown', 'unknown company'].includes(String(extractedCompany).trim().toLowerCase())
        ? String(extractedCompany).trim()
        : null;
    const finalCompanyName = companyFromDomain || sanitizedExtractedCompany || '';

    if (!companyFromDomain && sanitizedExtractedCompany && domain) {
      await supabase
        .from('crm_company_domain_mapping')
        .insert({
          email_domain: domain,
          company_name: sanitizedExtractedCompany,
          confidence_score: aiResponse.confidenceScore || 0.7,
          is_verified: false,
          match_count: 1,
        });
    }

    const products = Array.isArray(aiResponse.products) ? aiResponse.products : [];
    const firstProduct = products[0] || {};
    const cleanedSubjectForCheck = (emailSubject || '').replace(/^(?:re|fwd|fw)\s*:\s*/gi, '').trim().toLowerCase();
    const rawResolvedProduct = firstProduct.productName || aiResponse.productName || aiResponse.product_name || (products.length > 1 ? 'Multiple Products' : '');
    const isSubjectAsProduct =
      rawResolvedProduct &&
      cleanedSubjectForCheck &&
      (rawResolvedProduct.trim().toLowerCase() === cleanedSubjectForCheck ||
        (finalCompanyName && rawResolvedProduct.trim().toLowerCase() === finalCompanyName.trim().toLowerCase()));
    const resolvedProductName = isSubjectAsProduct ? '' : rawResolvedProduct;

    const isValidInquiry = aiResponse.isInquiry !== false &&
                           (aiResponse.confidenceScore || aiResponse.confidence_score || 0.7) >= 0.4 &&
                           Boolean(resolvedProductName);

    const cleanRemarks =
      aiResponse.remarks &&
      typeof aiResponse.remarks === 'string' &&
      aiResponse.remarks.trim().length > 0 &&
      aiResponse.remarks.trim() !== structuredEmailBody.trim()
        ? aiResponse.remarks.trim()
        : null;

    const parsedInquiry: ParsedInquiry = {
      products: products.map((p: any) => ({
        productName: p.productName || p.product_name || '',
        specification: p.specification || p.spec || p.grade || null,
        quantity: p.quantity || '',
        make: p.make || p.manufacturer || null,
        supplierName: p.supplierName || p.supplier_name || p.supplier || p.make || p.manufacturer || null,
        supplierCountry: p.supplierCountry || p.supplier_country || p.country || p.origin || null,
        deliveryDate: p.deliveryDate || p.delivery_date || p.tglDatang || p.tgl_datang || null,
        deliveryTerms: p.deliveryTerms || p.delivery_terms || null,
        itemNumber: p.itemNumber || p.item_number || null,
        etdPo: p.etdPo || p.etd_po || p.etd || null,
      })),
      productName: resolvedProductName,
      specification: firstProduct.specification || aiResponse.specification || aiResponse.spec || aiResponse.grade || null,
      quantity: firstProduct.quantity || aiResponse.quantity || '',
      supplierName: firstProduct.supplierName || aiResponse.supplierName || aiResponse.supplier_name || aiResponse.supplier || null,
      supplierCountry: firstProduct.supplierCountry || aiResponse.supplierCountry || aiResponse.supplier_country || aiResponse.country || null,
      companyName: finalCompanyName,
      contactPerson: aiResponse.contactPerson || aiResponse.contact_person || aiResponse.contact || (actualFromName && actualFromName !== 'Email Sender' ? actualFromName : null),
      contactEmail: actualFromEmail,
      contactPhone: aiResponse.contactPhone || aiResponse.contact_phone || aiResponse.phone || aiResponse.whatsapp || null,
      coaRequested: Boolean(aiResponse.coaRequested || aiResponse.coa_requested || aiResponse.coa),
      msdsRequested: Boolean(aiResponse.msdsRequested || aiResponse.msds_requested || aiResponse.msds),
      sampleRequested: Boolean(aiResponse.sampleRequested || aiResponse.sample_requested || aiResponse.sample),
      priceRequested: aiResponse.priceRequested ?? aiResponse.price_requested ?? aiResponse.price ?? true,
      agencyLetterRequested: Boolean(aiResponse.agencyLetterRequested || aiResponse.agency_letter_requested),
      otherRequests: Boolean(aiResponse.otherRequests || aiResponse.other_requests),
      purposeIcons,
      deliveryDateExpected: aiResponse.deliveryDateExpected || aiResponse.delivery_date || aiResponse.deliveryDate || firstProduct.deliveryDate || firstProduct.delivery_date || null,
      deliveryTerms: aiResponse.deliveryTerms || aiResponse.delivery_terms || firstProduct.deliveryTerms || firstProduct.delivery_terms || null,
      purchasePrice: aiResponse.purchasePrice || null,
      purchasePriceCurrency: aiResponse.purchasePriceCurrency || null,
      offeredPrice: aiResponse.offeredPrice || null,
      offeredPriceCurrency: aiResponse.offeredPriceCurrency || null,
      urgency: aiResponse.urgency || 'medium',
      remarks: cleanRemarks,
      confidence: isValidInquiry ? (aiResponse.confidence || 'medium') : 'low',
      confidenceScore: isValidInquiry ? (aiResponse.confidenceScore || aiResponse.confidence_score || 0.7) : 0.1,
      detectedLanguage: aiResponse.detectedLanguage || aiResponse.language || 'unknown',
      autoDetectedCompany,
      autoDetectedContact: false,
    };

    return new Response(
      JSON.stringify({
        success: true,
        data: parsedInquiry,
        allEmailAddresses: allEmailAddresses,
        isForwarded: isForwarded,
        rawAiResponse: aiResponse
      }),
      {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
        },
      }
    );
  } catch (error) {
    logParseFailure(currentStep, error);
    return new Response(
      JSON.stringify({
        success: false,
        step: currentStep,
        error: error instanceof Error ? error.message : 'Failed to parse email'
      }),
      {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
        },
      }
    );
  }
});
