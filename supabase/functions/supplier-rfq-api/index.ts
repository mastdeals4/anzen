import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, X-Supplier-Token",
};

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const ALLOWED_DOC_TYPES = new Set(["COA", "MSDS", "GMP", "TDS", "OTHER"]);

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateSecureTokenHex(byteLen = 32): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isIndiaInquiry(row: {
  last_sourcing_sent_at?: string | null;
  source_type?: string | null;
  supplier_country?: string | null;
  supplier_name?: string | null;
  quote_status?: string | null;
  pipeline_status?: string | null;
}): boolean {
  if (!row.last_sourcing_sent_at) return false;
  const src = (row.source_type || "").trim().toLowerCase();
  const country = (row.supplier_country || "").trim().toLowerCase();
  const supplier = (row.supplier_name || "").trim().toLowerCase();
  if (src === "china" || src === "local" || country === "china" || supplier.includes("china")) {
    return false;
  }
  const qStatus = (row.quote_status || "").toLowerCase();
  const pStatus = (row.pipeline_status || "").toLowerCase();
  if (qStatus === "won" || qStatus === "lost" || pStatus === "won" || pStatus === "lost") {
    return false;
  }
  return true;
}

function getJakartaDateKey(dateInput: Date | string = new Date()): string {
  const d = typeof dateInput === "string" ? new Date(dateInput) : dateInput;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function calculateJakartaAgingDays(lastSourcingSentAt: string): number {
  const sentKey = getJakartaDateKey(lastSourcingSentAt);
  const todayKey = getJakartaDateKey(new Date());
  const sentMs = Date.parse(`${sentKey}T00:00:00Z`);
  const todayMs = Date.parse(`${todayKey}T00:00:00Z`);
  if (!Number.isFinite(sentMs) || !Number.isFinite(todayMs)) return 0;
  return Math.max(0, Math.round((todayMs - sentMs) / 86400000));
}

async function validateSupplierToken(
  adminClient: ReturnType<typeof createClient>,
  rawToken: string
): Promise<{ ok: true; tokenId: string; route: string } | { ok: false; error: string }> {
  const trimmed = (rawToken || "").trim();
  if (trimmed.length < 32) {
    return { ok: false, error: "This RFQ link is invalid or incomplete." };
  }
  const tokenHash = await sha256Hex(trimmed);
  const { data: tok, error } = await adminClient
    .from("supplier_access_tokens")
    .select("id, route, expires_at, revoked_at")
    .eq("token_hash", tokenHash)
    .eq("route", "india")
    .maybeSingle();

  if (error || !tok) {
    return { ok: false, error: "This RFQ link is invalid or has been replaced." };
  }
  if (tok.revoked_at) {
    return { ok: false, error: "This RFQ link has been revoked. Please request the latest link from Kunal." };
  }
  if (tok.expires_at && new Date(tok.expires_at).getTime() <= Date.now()) {
    return { ok: false, error: "This RFQ link has expired. Please request a refreshed link from Kunal." };
  }

  await adminClient
    .from("supplier_access_tokens")
    .update({ last_used_at: new Date().toISOString() })
    .eq("id", tok.id);

  return { ok: true, tokenId: tok.id, route: tok.route };
}

async function verifyAdminUser(
  req: Request,
  supabaseUrl: string,
  anonKey: string,
  adminClient: ReturnType<typeof createClient>
): Promise<{ ok: true; userId: string } | { ok: false; status: number; error: string }> {
  const authHeader = req.headers.get("Authorization") || "";
  const jwt = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!jwt) return { ok: false, status: 401, error: "Authentication required." };

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
  });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) {
    return { ok: false, status: 401, error: "Invalid session." };
  }

  const { data: profile } = await adminClient
    .from("user_profiles")
    .select("role, is_active")
    .eq("id", userData.user.id)
    .maybeSingle();

  const isOwner = userData.user.id === "1075a773-bb55-4296-bc71-af2eab9a0780";
  const isAdmin = profile?.is_active !== false && (String(profile?.role || "").toLowerCase() === "admin" || isOwner);
  if (!isAdmin) {
    return { ok: false, status: 403, error: "Only Admin or Kunal can manage supplier access links." };
  }

  return { ok: true, userId: userData.user.id };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const baseAppUrl = (Deno.env.get("PUBLIC_APP_URL") || "https://www.avira.co.id").replace(/\/+$/, "");
  const adminClient = createClient(supabaseUrl, serviceRoleKey);

  try {
    const contentType = req.headers.get("content-type") || "";
    let action = "";
    let token = req.headers.get("X-Supplier-Token") || "";
    let jsonBody: Record<string, any> = {};
    let formData: FormData | null = null;

    if (contentType.includes("multipart/form-data")) {
      formData = await req.formData();
      action = String(formData.get("action") || "upload_doc");
      if (!token) token = String(formData.get("token") || "");
    } else {
      jsonBody = (await req.json().catch(() => ({}))) as Record<string, any>;
      action = String(jsonBody.action || "load");
      if (!token) token = String(jsonBody.token || "");
    }

    // ── ADMIN ACTIONS (Authenticated Admin / Kunal only) ────────────────────
    if (action.startsWith("admin_")) {
      const authRes = await verifyAdminUser(req, supabaseUrl, anonKey, adminClient);
      if (!authRes.ok) {
        return json({ success: false, error: authRes.error }, authRes.status);
      }

      if (action === "admin_status") {
        const [{ data: activeToken }, { data: activeRaw }] = await Promise.all([
          adminClient
            .from("supplier_access_tokens")
            .select("id, label, token_prefix, expires_at, revoked_at, created_at, last_used_at")
            .eq("route", "india")
            .is("revoked_at", null)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
          adminClient.rpc("get_active_supplier_rfq_token", { p_route: "india" }),
        ]);
        const activeTokenStr = typeof activeRaw === "string" && activeRaw ? activeRaw : null;
        return json({
          success: true,
          tokenMeta: activeToken || null,
          permanentUrl: activeTokenStr ? `${baseAppUrl}/supplier/rfq#token=${activeTokenStr}` : null,
        });
      }

      if (action === "admin_revoke") {
        await adminClient
          .from("supplier_access_tokens")
          .update({ revoked_at: new Date().toISOString() })
          .eq("route", "india")
          .is("revoked_at", null);
        await adminClient.rpc("clear_supplier_rfq_token_from_vault", { p_route: "india" });
        return json({ success: true, revoked: true });
      }

      if (action === "admin_generate") {
        const expiresInDays = jsonBody.expiresInDays ? Number(jsonBody.expiresInDays) : null;
        const expiresAt =
          expiresInDays && Number.isFinite(expiresInDays) && expiresInDays > 0
            ? new Date(Date.now() + expiresInDays * 86400000).toISOString()
            : null;

        await adminClient
          .from("supplier_access_tokens")
          .update({ revoked_at: new Date().toISOString() })
          .eq("route", "india")
          .is("revoked_at", null);

        const rawToken = generateSecureTokenHex(32);
        const tokenHash = await sha256Hex(rawToken);
        const tokenPrefix = rawToken.slice(0, 8);

        const { data: inserted, error: insErr } = await adminClient
          .from("supplier_access_tokens")
          .insert({
            route: "india",
            label: "India Live RFQ Sheet",
            token_hash: tokenHash,
            token_prefix: tokenPrefix,
            expires_at: expiresAt,
            created_by: authRes.userId,
          })
          .select("id, label, token_prefix, expires_at, created_at")
          .single();

        if (insErr) throw insErr;

        const { error: vaultErr } = await adminClient.rpc("store_supplier_rfq_token_in_vault", {
          p_route: "india",
          p_token: rawToken,
        });
        if (vaultErr) throw vaultErr;

        return json({
          success: true,
          tokenMeta: inserted,
          permanentUrl: `${baseAppUrl}/supplier/rfq#token=${rawToken}`,
        });
      }

      return json({ success: false, error: "Unsupported admin action." }, 400);
    }

    // ── SUPPLIER TOKEN VALIDATION ───────────────────────────────────────────
    const tokenCheck = await validateSupplierToken(adminClient, token);
    if (!tokenCheck.ok) {
      return json({ success: false, code: "INVALID_TOKEN", error: tokenCheck.error }, 401);
    }

    // ── 1. LOAD INDIA SUPPLIER SPREADSHEET ──────────────────────────────────
    if (action === "load") {
      const todayIso = new Date().toISOString().split("T")[0];
      const [coRes, inqRes] = await Promise.all([
        adminClient
          .from("company_profiles")
          .select("company_name, company_logo_url")
          .lte("effective_from", todayIso)
          .order("effective_from", { ascending: false })
          .limit(1)
          .maybeSingle(),
        adminClient
          .from("crm_inquiries")
          .select(
            "id, last_sourcing_sent_at, inquiry_number, aceerp_no, product_name, specification, quantity, supplier_name, supplier_country, source_type, delivery_date, delivery_date_expected, reminder_count, last_reminder_sent_at, source_status, document_status, kunal_price_status, purchase_price, price_ready, quote_status, pipeline_status, coa_required, coa_sent_at, sample_required, sample_sent_at, agency_letter_required, agency_letter_sent_at, others_required, others_sent_at"
          )
          .not("last_sourcing_sent_at", "is", null)
          .eq("is_archived", false)
          .order("last_sourcing_sent_at", { ascending: false })
          .limit(500),
      ]);

      if (inqRes.error) throw inqRes.error;

      const eligibleInqs = (inqRes.data || []).filter((ci: any) => {
        if (!isIndiaInquiry(ci)) return false;
        const pricePending =
          ci.source_status !== "unavailable" &&
          ci.kunal_price_status !== "entered" &&
          !(ci.purchase_price !== null && Number(ci.purchase_price) > 0) &&
          !ci.price_ready;
        const docsPending = ["pending", "partial"].includes(String(ci.document_status || "pending").toLowerCase());
        return pricePending || docsPending;
      });

      const inqIds = eligibleInqs.map((i: any) => i.id);
      const optByInq = new Map<string, any>();
      const docsByInq = new Map<string, any[]>();

      if (inqIds.length > 0) {
        const [optRes, docRes] = await Promise.all([
          adminClient
            .from("crm_inquiry_pricing_options")
            .select("inquiry_id, source_price, source_currency, offered_make, moq, lead_time, availability, remark, submitted_by_email, submitted_at, source_channel, is_selected, updated_at, created_at")
            .eq("is_archived", false)
            .in("inquiry_id", inqIds)
            .eq("source_type", "india")
            .order("updated_at", { ascending: false }),
          adminClient
            .from("crm_product_documents")
            .select("id, inquiry_id, document_type, display_file_name, original_file_name, storage_path, created_at")
            .in("inquiry_id", inqIds)
            .order("created_at", { ascending: false }),
        ]);

        for (const opt of optRes.data || []) {
          const prev = optByInq.get(opt.inquiry_id);
          if (!prev || (opt.source_channel === "supplier_sheet" && prev.source_channel !== "supplier_sheet")) {
            optByInq.set(opt.inquiry_id, opt);
          }
        }
        for (const doc of docRes.data || []) {
          if (!docsByInq.has(doc.inquiry_id)) docsByInq.set(doc.inquiry_id, []);
          docsByInq.get(doc.inquiry_id)!.push({
            id: doc.id,
            document_type: doc.document_type,
            file_name: doc.display_file_name || doc.original_file_name,
            storage_path: doc.storage_path,
            created_at: doc.created_at,
          });
        }
      }

      // Return ONLY safe supplier-facing fields (no customer name, no selling price, no landed cost)
      const rows = eligibleInqs.map((ci: any) => {
        const opt = optByInq.get(ci.id);
        return {
          inquiry_id: ci.id,
          last_sourcing_sent_at: ci.last_sourcing_sent_at,
          inquiry_number: ci.inquiry_number,
          aceerp_no: ci.aceerp_no || null,
          product_name: ci.product_name,
          specification: ci.specification || null,
          quantity: ci.quantity || null,
          preferred_make: ci.supplier_name || null,
          delivery_date: ci.delivery_date_expected || ci.delivery_date || null,
          aging_days: calculateJakartaAgingDays(ci.last_sourcing_sent_at),
          reminder_count: ci.reminder_count ?? 0,
          last_reminder_sent_at: ci.last_reminder_sent_at || null,
          source_status: ci.source_status || "sent",
          document_status: ci.document_status || "pending",
          kunal_price_status: ci.kunal_price_status || "pending",
          coa_required: ci.coa_required ?? true,
          coa_sent_at: ci.coa_sent_at || null,
          sample_required: Boolean(ci.sample_required),
          sample_sent_at: ci.sample_sent_at || null,
          agency_letter_required: Boolean(ci.agency_letter_required),
          agency_letter_sent_at: ci.agency_letter_sent_at || null,
          others_required: Boolean(ci.others_required),
          others_sent_at: ci.others_sent_at || null,
          price_ready: Boolean(ci.price_ready),
          has_purchase_price: Boolean(ci.purchase_price !== null && Number(ci.purchase_price) > 0),
          source_price: opt?.source_price ?? null,
          source_currency: opt?.source_currency || "INR",
          offered_make: opt?.offered_make || null,
          moq: opt?.moq || null,
          lead_time: opt?.lead_time || null,
          availability: opt?.availability || (ci.source_status === "unavailable" ? "na" : "available"),
          remark: opt?.remark || null,
          submitted_by_email: opt?.submitted_by_email || null,
          submitted_at: opt?.submitted_at || null,
          documents: docsByInq.get(ci.id) || [],
        };
      });

      return json({
        success: true,
        company: {
          company_name: coRes.data?.company_name || "",
          company_logo_url: coRes.data?.company_logo_url || null,
        },
        rows,
      });
    }

    // ── 2. SAVE SUPPLIER RESPONSE ───────────────────────────────────────────
    if (action === "save") {
      const inquiryId = String(jsonBody.inquiryId || "").trim();
      if (!inquiryId) return json({ success: false, error: "inquiryId is required." }, 400);

      const { data: inq, error: inqErr } = await adminClient
        .from("crm_inquiries")
        .select("id, inquiry_number, last_sourcing_sent_at, source_type, supplier_country, supplier_name, quote_status, pipeline_status, source_status, document_status")
        .eq("id", inquiryId)
        .maybeSingle();

      if (inqErr || !inq) {
        return json({ success: false, error: "Inquiry not found." }, 404);
      }
      if (!isIndiaInquiry(inq)) {
        return json({ success: false, error: "Access denied: inquiry is not assigned to India." }, 403);
      }

      const rawPrice = jsonBody.price;
      const price = rawPrice === null || rawPrice === undefined || rawPrice === "" ? null : Number(rawPrice);
      if (price !== null && (!Number.isFinite(price) || price < 0)) {
        return json({ success: false, error: "Invalid price value." }, 400);
      }

      const currUpper = String(jsonBody.currency || "INR").trim().toUpperCase();
      const currency = ["INR", "USD", "EUR", "CNY", "IDR"].includes(currUpper) ? currUpper : "INR";
      const availLower = String(jsonBody.availability || "available").trim().toLowerCase();
      const availability = ["available", "partial", "na"].includes(availLower) ? availLower : "available";
      const offeredMake = String(jsonBody.offeredMake || "").trim() || null;
      const moq = String(jsonBody.moq || "").trim() || null;
      const leadTime = String(jsonBody.leadTime || "").trim() || null;
      const remark = String(jsonBody.remark || "").trim() || null;
      const nowIso = new Date().toISOString();

      const { data: existingOpt } = await adminClient
        .from("crm_inquiry_pricing_options")
        .select("id")
        .eq("inquiry_id", inquiryId)
        .eq("source_type", "india")
        .eq("source_channel", "supplier_sheet")
        .maybeSingle();

      const optPayload = {
        inquiry_id: inquiryId,
        source_type: "india",
        source_channel: "supplier_sheet",
        offered_make: offeredMake,
        source_price: price,
        source_currency: currency,
        availability,
        document_status: inq.document_status || "pending",
        supplier: "India Supplier Sheet",
        moq,
        remark,
        is_selected: false,
        submitted_by_email: "India Supplier Sheet",
        submitted_at: nowIso,
        updated_at: nowIso,
      };

      let optionId: string | null = null;
      if (existingOpt?.id) {
        const { error: updErr } = await adminClient
          .from("crm_inquiry_pricing_options")
          .update(optPayload)
          .eq("id", existingOpt.id);
        if (updErr) throw updErr;
        optionId = existingOpt.id;
      } else {
        const { data: insOpt, error: insErr } = await adminClient
          .from("crm_inquiry_pricing_options")
          .insert({
            ...optPayload,
            lead_time: "2–3 months",
          })
          .select("id")
          .single();
        if (insErr) throw insErr;
        optionId = insOpt?.id || null;
      }

      const nextSourceStatus =
        availability === "na"
          ? "unavailable"
          : price !== null && price > 0
            ? "received"
            : inq.source_status;

      await adminClient
        .from("crm_inquiries")
        .update({ source_status: nextSourceStatus })
        .eq("id", inquiryId);

      await adminClient.from("crm_inquiry_timeline").insert({
        inquiry_id: inquiryId,
        event_type: "supplier_sheet_submission",
        event_title: "India Supplier Sheet Updated",
        event_description: `Submitted via live RFQ sheet: ${price !== null ? `${currency} ${price}` : "NA"} (${offeredMake || "Make pending"})`,
        event_timestamp: nowIso,
      });

      return json({
        success: true,
        option_id: optionId,
        submitted_at: nowIso,
        source_status: nextSourceStatus,
      });
    }

    // ── 3. UPLOAD PRIVATE DOCUMENT ──────────────────────────────────────────
    if (action === "upload_doc" && formData) {
      const inquiryId = String(formData.get("inquiryId") || "").trim();
      const rawDocType = String(formData.get("documentType") || "OTHER").trim().toUpperCase();
      const documentType = ALLOWED_DOC_TYPES.has(rawDocType) ? rawDocType : "OTHER";
      const file = formData.get("file");

      if (!inquiryId || !(file instanceof File)) {
        return json({ success: false, error: "inquiryId and file are required." }, 400);
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        return json({ success: false, error: "File exceeds 15 MB limit." }, 400);
      }

      const { data: inq } = await adminClient
        .from("crm_inquiries")
        .select("id, product_name, supplier_name, specification, last_sourcing_sent_at, source_type, supplier_country, quote_status, pipeline_status")
        .eq("id", inquiryId)
        .maybeSingle();

      if (!inq || !isIndiaInquiry(inq)) {
        return json({ success: false, error: "Access denied: inquiry is not assigned to India." }, 403);
      }

      const cleanName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const storagePath = `supplier-rfqs/${inquiryId}/${Date.now()}_${cleanName}`;
      const bytes = new Uint8Array(await file.arrayBuffer());

      const { error: uploadErr } = await adminClient.storage
        .from("crm-documents")
        .upload(storagePath, bytes, {
          contentType: file.type || "application/octet-stream",
          upsert: false,
        });
      if (uploadErr) throw uploadErr;

      const { data: optRow } = await adminClient
        .from("crm_inquiry_pricing_options")
        .select("id")
        .eq("inquiry_id", inquiryId)
        .eq("source_type", "india")
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      const { data: docRow, error: docErr } = await adminClient
        .from("crm_product_documents")
        .insert({
          inquiry_id: inquiryId,
          pricing_option_id: optRow?.id || null,
          product_name: inq.product_name,
          make: inq.supplier_name,
          specification: inq.specification,
          document_type: documentType,
          display_file_name: file.name,
          original_file_name: file.name,
          storage_bucket: "crm-documents",
          storage_path: storagePath,
          file_size: file.size,
          mime_type: file.type || "application/octet-stream",
        })
        .select("id, document_type, display_file_name, storage_path, created_at")
        .single();

      if (docErr) throw docErr;

      await adminClient.from("crm_inquiry_timeline").insert({
        inquiry_id: inquiryId,
        event_type: "supplier_document_uploaded",
        event_title: `Supplier Uploaded ${documentType}`,
        event_description: `Uploaded ${file.name} (${documentType}) via live India RFQ sheet`,
        event_timestamp: new Date().toISOString(),
      });

      return json({
        success: true,
        document: {
          id: docRow.id,
          document_type: docRow.document_type,
          file_name: docRow.display_file_name,
          storage_path: docRow.storage_path,
          created_at: docRow.created_at,
        },
      });
    }

    // ── 4. DOWNLOAD PRIVATE DOCUMENT (Signed URL) ───────────────────────────
    if (action === "download_doc") {
      const docId = String(jsonBody.docId || "").trim();
      if (!docId) return json({ success: false, error: "docId is required." }, 400);

      const { data: doc } = await adminClient
        .from("crm_product_documents")
        .select("id, inquiry_id, storage_bucket, storage_path")
        .eq("id", docId)
        .maybeSingle();

      if (!doc || !doc.storage_path) {
        return json({ success: false, error: "Document not found." }, 404);
      }

      const { data: inq } = await adminClient
        .from("crm_inquiries")
        .select("id, last_sourcing_sent_at, source_type, supplier_country, supplier_name, quote_status, pipeline_status")
        .eq("id", doc.inquiry_id)
        .maybeSingle();

      if (!inq || !isIndiaInquiry(inq)) {
        return json({ success: false, error: "Access denied." }, 403);
      }

      const { data: signed, error: signErr } = await adminClient.storage
        .from(doc.storage_bucket || "crm-documents")
        .createSignedUrl(doc.storage_path, 300);

      if (signErr || !signed?.signedUrl) {
        return json({ success: false, error: "Could not generate download link." }, 500);
      }

      return json({ success: true, signedUrl: signed.signedUrl });
    }

    return json({ success: false, error: "Unsupported action." }, 400);
  } catch (err: any) {
    return json({ success: false, error: err?.message || "Internal error" }, 500);
  }
});
