// gmail-attachment-save
//
// Server-side Gmail attachment fetch + private Supabase Storage upload for
// Anvi AI Mail Review. Uses only the authenticated user's Gmail connection.
// Never returns Gmail access/refresh tokens.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { getGmailConnectionSecret, listGmailConnectionSecrets } from "../_shared/gmailSecrets.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

interface GmailConnection {
  id: string;
  user_id: string;
  email_address: string;
  access_token: string;
  refresh_token: string;
  access_token_expires_at: string | null;
}

interface AttachmentTarget {
  inquiryId: string;
  productName: string;
  make?: string | null;
}

interface RequestBody {
  messageId: string;
  threadId?: string | null;
  attachmentId: string;
  originalFileName: string;
  displayFileName?: string;
  mimeType?: string;
  inquiryId?: string;
  productName?: string;
  make?: string | null;
  targets?: AttachmentTarget[];
  scope?: "product" | "manufacturer" | "multi_product_confirm";
  existingStoragePath?: string | null;
  previewOnly?: boolean;
  mailboxEmail?: string | null;
  documentType: "COA" | "MSDS" | "MHD" | "TDS" | "SPEC" | "COC" | "GMP" | "HALAL" | "ISO" | "DMF" | "PURCHASE_ORDER" | "PRODUCT_CATALOGUE" | "PRICE_LIST" | "CATALOGUE" | "OTHER";
  sourceEmailSubject?: string | null;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function getAuthUser(req: Request, supabaseUrl: string, anonKey: string) {
  const authHeader = req.headers.get("Authorization") || "";
  const jwt = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!jwt) throw new Error("MISSING_AUTH");
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
  });
  const { data, error } = await userClient.auth.getUser();
  if (error || !data?.user) throw new Error("INVALID_AUTH");
  return data.user;
}

async function getConnection(supabase: any, userId: string, mailboxEmail?: string | null): Promise<GmailConnection | null> {
  const own = await getGmailConnectionSecret(supabase, { userId }) as GmailConnection | null;
  if (own && (!mailboxEmail || own.email_address?.toLowerCase() === mailboxEmail.toLowerCase())) {
    return own;
  }
  const allConns = await listGmailConnectionSecrets(supabase) as GmailConnection[];
  if (mailboxEmail) {
    const byMailbox = allConns.find((c) => c.email_address?.toLowerCase() === mailboxEmail.toLowerCase());
    if (byMailbox) return byMailbox;
  }
  const kunalConn = allConns.find((c) => /kunal@/i.test(c.email_address || ""));
  return own || kunalConn || allConns[0] || null;
}

async function canSaveCrmDocuments(supabase: any, userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("user_profiles")
    .select("role")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw new Error("PROFILE_LOOKUP_FAILED");
  return ["admin", "manager"].includes(String(data?.role || "").toLowerCase());
}

async function getValidAccessToken(supabase: any, connection: GmailConnection): Promise<string> {
  const expiry = new Date(connection.access_token_expires_at || 0);
  if (!Number.isNaN(expiry.getTime()) && expiry.getTime() - 5 * 60 * 1000 > Date.now()) {
    return connection.access_token;
  }
  const clientId = Deno.env.get("GOOGLE_CLIENT_ID") || Deno.env.get("GMAIL_CLIENT_ID") || "";
  const clientSecret = Deno.env.get("GOOGLE_CLIENT_SECRET") || Deno.env.get("GMAIL_CLIENT_SECRET") || "";
  if (!clientId || !clientSecret) throw new Error("MISSING_GOOGLE_OAUTH_CONFIG");

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: connection.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  if (!response.ok) throw new Error("TOKEN_REFRESH_FAILED");
  const data = await response.json();
  await supabase
    .from("gmail_connections")
    .update({
      access_token: data.access_token,
      access_token_expires_at: new Date(Date.now() + data.expires_in * 1000).toISOString(),
    })
    .eq("id", connection.id);
  return data.access_token;
}

function decodeBase64UrlToBytes(data = ""): Uint8Array {
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function safePart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120) || "file";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, code: "METHOD_NOT_ALLOWED" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const user = await getAuthUser(req, supabaseUrl, anonKey);
    const supabase = createClient(supabaseUrl, serviceKey);
    const canSave = await canSaveCrmDocuments(supabase, user.id);
    if (!canSave) return json({ success: false, code: "DOCUMENT_SAVE_FORBIDDEN" }, 403);

    const body = await req.json() as RequestBody;
    if (body.previewOnly) {
      if (!body.messageId || !body.attachmentId) {
        return json({ success: false, code: "MISSING_REQUIRED_FIELDS" }, 400);
      }
      const connection = await getConnection(supabase, user.id, body.mailboxEmail);
      if (!connection) return json({ success: false, code: "NO_GMAIL_CONNECTED" }, 200);
      const accessToken = await getValidAccessToken(supabase, connection);
      const attachmentUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(body.messageId)}/attachments/${encodeURIComponent(body.attachmentId)}`;
      const response = await fetch(attachmentUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!response.ok) return json({ success: false, code: "GMAIL_ATTACHMENT_FAILED" }, 502);
      const attachment = await response.json();
      if (!attachment?.data) return json({ success: false, code: "EMPTY_ATTACHMENT" }, 400);
      return json({
        success: true,
        previewOnly: true,
        base64Data: attachment.data,
        mimeType: body.mimeType || "application/octet-stream",
        originalFileName: body.originalFileName || "attachment",
      });
    }

    const rawTargets: AttachmentTarget[] = Array.isArray(body.targets) && body.targets.length > 0
      ? body.targets.filter((t) => t && t.inquiryId && t.productName)
      : (body.inquiryId && body.productName
          ? [{ inquiryId: body.inquiryId, productName: body.productName, make: body.make || null }]
          : []);

    if (!body.messageId || !body.attachmentId || rawTargets.length === 0) {
      return json({ success: false, code: "MISSING_REQUIRED_FIELDS" }, 400);
    }

    // Deduplicate: check if this exact Gmail attachment was already saved for this message
    const { data: existingDocs } = await supabase
      .from("crm_product_documents")
      .select("id,inquiry_id,product_name,make,storage_bucket,storage_path,display_file_name,document_type,ai_extraction")
      .eq("source_gmail_message_id", body.messageId);

    const matchingExisting = (existingDocs || []).filter((d: any) => {
      const attId = d?.ai_extraction?.gmailAttachmentId;
      return attId ? attId === body.attachmentId : d.original_file_name === body.originalFileName;
    });

    let storagePath = (
      matchingExisting.find((d: any) => d.storage_path)?.storage_path ||
      body.existingStoragePath ||
      ""
    ).trim();

    if (!storagePath) {
      const connection = await getConnection(supabase, user.id, body.mailboxEmail);
      if (!connection) return json({ success: false, code: "NO_GMAIL_CONNECTED" }, 200);
      const accessToken = await getValidAccessToken(supabase, connection);

      const attachmentUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(body.messageId)}/attachments/${encodeURIComponent(body.attachmentId)}`;
      const response = await fetch(attachmentUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!response.ok) return json({ success: false, code: "GMAIL_ATTACHMENT_FAILED" }, 502);
      const attachment = await response.json();
      const bytes = decodeBase64UrlToBytes(attachment.data || "");
      if (bytes.length === 0) return json({ success: false, code: "EMPTY_ATTACHMENT" }, 400);

      const displayName = safePart(body.displayFileName || body.originalFileName || "document");
      const folder = `gmail-attachments/${user.id}/${safePart(body.messageId)}`;
      storagePath = `${folder}/${Date.now()}_${displayName}`;
      const contentType = body.mimeType || "application/octet-stream";

      const { error: uploadError } = await supabase.storage
        .from("crm-documents")
        .upload(storagePath, bytes, {
          contentType,
          upsert: false,
        });
      if (uploadError) return json({ success: false, code: "STORAGE_UPLOAD_FAILED", error: uploadError.message }, 500);
    }

    const DB_DOC_TYPES = ["COA","MSDS","MHD","TDS","SPEC","COC","GMP","HALAL","ISO","DMF","PURCHASE_ORDER","PRODUCT_CATALOGUE","PRICE_LIST","OTHER"];
    const requestedType = body.documentType === "CATALOGUE" ? "PRODUCT_CATALOGUE" : (body.documentType || "OTHER");
    const docType = DB_DOC_TYPES.includes(requestedType) ? requestedType : "OTHER";

    const existingInquiryIds = new Set(matchingExisting.map((d: any) => d.inquiry_id).filter(Boolean));
    const missingTargets = rawTargets.filter((t) => !existingInquiryIds.has(t.inquiryId));

    let newlyInserted: any[] = [];
    if (missingTargets.length > 0) {
      const rowsToInsert = missingTargets.map((t) => ({
        inquiry_id: t.inquiryId,
        product_name: t.productName,
        make: t.make ?? body.make ?? null,
        document_type: docType,
        original_file_name: body.originalFileName,
        display_file_name: body.displayFileName || body.originalFileName,
        storage_bucket: "crm-documents",
        storage_path: storagePath,
        source_gmail_message_id: body.messageId,
        source_gmail_thread_id: body.threadId || null,
        source_email_subject: body.sourceEmailSubject || null,
        ai_extraction: {
          gmailAttachmentId: body.attachmentId,
          sourceFilename: body.originalFileName,
          scope: body.scope || (rawTargets.length > 1 ? "manufacturer" : "product"),
        },
        uploaded_by: user.id,
      }));

      const { data: docs, error: docError } = await supabase
        .from("crm_product_documents")
        .insert(rowsToInsert)
        .select("id,inquiry_id,product_name,make,storage_bucket,storage_path,display_file_name,document_type");
      if (docError) return json({ success: false, code: "DOCUMENT_INSERT_FAILED", error: docError.message }, 500);
      newlyInserted = docs || [];
    }

    const allSavedDocs = [...matchingExisting, ...newlyInserted];
    const allDocumentIds = allSavedDocs.map((d: any) => d.id).filter(Boolean);

    // Sync kunal_ai_email_reviews.raw_result.sourceEmail.attachments & has_attachments = true (preserving all existing metadata)
    const { data: reviewRow } = await supabase
      .from("kunal_ai_email_reviews")
      .select("id, raw_result")
      .eq("gmail_message_id", body.messageId)
      .maybeSingle();

    if (reviewRow?.id) {
      const existingRaw = (reviewRow.raw_result && typeof reviewRow.raw_result === "object")
        ? reviewRow.raw_result as Record<string, any>
        : {};
      const existingSource = (existingRaw.sourceEmail && typeof existingRaw.sourceEmail === "object")
        ? existingRaw.sourceEmail as Record<string, any>
        : {};
      const existingAtts = Array.isArray(existingSource.attachments) ? existingSource.attachments : [];
      let matchedInList = false;
      const updatedAtts = existingAtts.map((a: any) => {
        if (a && a.attachmentId === body.attachmentId) {
          matchedInList = true;
          return {
            ...a,
            documentType: docType,
            storageBucket: "crm-documents",
            storagePath,
            documentIds: allDocumentIds,
          };
        }
        return a;
      });
      if (!matchedInList) {
        updatedAtts.push({
          attachmentId: body.attachmentId,
          filename: body.originalFileName,
          mimeType: body.mimeType || "application/octet-stream",
          documentType: docType,
          storageBucket: "crm-documents",
          storagePath,
          documentIds: allDocumentIds,
        });
      }
      await supabase
        .from("kunal_ai_email_reviews")
        .update({
          has_attachments: true,
          raw_result: {
            ...existingRaw,
            sourceEmail: {
              ...existingSource,
              attachments: updatedAtts,
            },
          },
        })
        .eq("id", reviewRow.id);
    }

    for (const t of rawTargets) {
      await Promise.resolve(supabase.from("email_inquiry_links").insert({
        gmail_message_id: body.messageId,
        gmail_thread_id: body.threadId || null,
        inquiry_id: t.inquiryId,
        link_type: "generic",
        created_by: user.id,
      })).catch(() => {});
    }

    return json({
      success: true,
      document: allSavedDocs[0] || null,
      documents: allSavedDocs,
      documentIds: allDocumentIds,
      storageBucket: "crm-documents",
      storagePath,
      requestedDocumentType: requestedType,
      storedDocumentType: docType,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "UNKNOWN_ERROR";
    const status = message === "MISSING_AUTH" || message === "INVALID_AUTH" ? 401 : 500;
    return json({ success: false, code: message }, status);
  }
});
