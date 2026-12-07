import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, X-Agent-Secret, X-Cron-Secret",
};

interface OutstandingItem {
  id: string;
  inquiry_number: string;
  company_name: string;
  product_name: string;
  specification: string | null;
  quantity: string;
  supplier_name: string | null;
  supplier_country: string | null;
  source_type: string | null;
  source_status: string;
  document_status: string;
  kunal_price_status: string;
  purchase_price: number | null;
  price_ready: boolean | null;
  quote_status: string | null;
  pipeline_status: string | null;
  last_sourcing_sent_at: string | null;
  last_reminder_sent_at: string | null;
  reminder_count: number | null;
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

function formatJakartaDateDisplay(dateInput: Date | string = new Date()): string {
  const d = typeof dateInput === "string" ? new Date(dateInput) : dateInput;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(d);
}

function calculateOriginalAgingDays(sourcingSentAt: string): number {
  const ms = Date.now() - new Date(sourcingSentAt).getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 86400000)) : 0;
}

function deriveRoute(item: OutstandingItem): "india" | "china" | "local" {
  const source = (item.source_type || "").trim().toLowerCase();
  if (source === "china") return "china";
  if (source === "local") return "local";
  if (source === "india") return "india";
  const country = (item.supplier_country || "").trim().toLowerCase();
  if (country === "china") return "china";
  if (country === "local" || country === "indonesia") return "local";
  const supplier = (item.supplier_name || "").toLowerCase();
  if (supplier.includes("china")) return "china";
  if (supplier.includes("local")) return "local";
  return "india";
}

function hasReceivedPrice(item: OutstandingItem, pricedInquiryIds: Set<string>): boolean {
  return (
    item.kunal_price_status === "entered" ||
    (item.purchase_price !== null && Number(item.purchase_price) > 0) ||
    item.price_ready === true ||
    item.source_status === "received" ||
    pricedInquiryIds.has(item.id)
  );
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function alertAdminsOfFailure(
  supabase: ReturnType<typeof createClient>,
  title: string,
  message: string
): Promise<void> {
  try {
    const { data: admins } = await supabase
      .from("user_profiles")
      .select("id")
      .eq("role", "admin")
      .neq("is_active", false);
    const rows = (admins || []).map((a: { id: string }) => ({
      user_id: a.id,
      type: "sourcing_reminder_failure",
      title,
      message,
      is_read: false,
    }));
    if (rows.length > 0) {
      await supabase.from("notifications").insert(rows);
    }
  } catch (e) {
    console.error("[daily-sourcing-reminder] Failed to insert admin notification:", e);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";

  // 1. Strict authentication: Cron/Agent secret OR Service Role JWT OR active Admin/Manager JWT
  const authHeader = req.headers.get("Authorization") || "";
  const jwt = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const agentSecretHeader = req.headers.get("X-Agent-Secret") || req.headers.get("X-Cron-Secret") || "";
  const expectedAgentSecret = Deno.env.get("AGENT_SECRET") || Deno.env.get("CRON_SECRET");
  const isCronCall = Boolean(expectedAgentSecret && agentSecretHeader === expectedAgentSecret);

  let isAuthorized = jwt === supabaseServiceKey || isCronCall;

  if (!isAuthorized && jwt && anonKey) {
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: `Bearer ${jwt}` } },
    });
    const { data: userData } = await userClient.auth.getUser();
    if (userData?.user) {
      const adminClient = createClient(supabaseUrl, supabaseServiceKey);
      const { data: prof } = await adminClient
        .from("user_profiles")
        .select("role, is_active")
        .eq("id", userData.user.id)
        .maybeSingle();
      if (prof?.is_active !== false && ["admin", "manager"].includes(String(prof?.role || "").toLowerCase())) {
        isAuthorized = true;
      }
    }
  }

  if (!isAuthorized) {
    return new Response(
      JSON.stringify({ success: false, code: "UNAUTHORIZED", error: "Valid auth token or agent secret required." }),
      { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey);
  const body = (req.method === "POST" ? await req.json().catch(() => ({})) : {}) as {
    dryRun?: boolean;
    testRecipient?: string;
    force?: boolean;
  };
  const dryRun = body.dryRun === true;
  const testRecipient = typeof body.testRecipient === "string" && body.testRecipient.includes("@")
    ? body.testRecipient.trim()
    : null;
  const now = new Date();
  const nowIso = now.toISOString();
  const todayJakarta = getJakartaDateKey(now);
  const todayDisplay = formatJakartaDateDisplay(now);

  let runId: string | null = null;

  try {
    // 2. Idempotency check (skip duplicate daily send for same Jakarta date unless dryRun/test)
    if (!dryRun && !testRecipient && !body.force) {
      const { data: existingSent } = await supabase
        .from("daily_sourcing_reminder_runs")
        .select("id, status, item_count, completed_at")
        .eq("route", "india")
        .eq("run_date", todayJakarta)
        .eq("status", "sent")
        .maybeSingle();

      if (existingSent) {
        return new Response(
          JSON.stringify({
            success: true,
            skipped: true,
            reason: `Daily India reminder already sent for ${todayJakarta}.`,
            run: existingSent,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // 3. Query sent India inquiries that are not closed/unavailable
    const { data: rawItems, error: fetchErr } = await supabase
      .from("crm_inquiries")
      .select(
        "id, inquiry_number, company_name, product_name, specification, quantity, supplier_name, supplier_country, source_type, source_status, document_status, kunal_price_status, purchase_price, price_ready, quote_status, pipeline_status, last_sourcing_sent_at, last_reminder_sent_at, reminder_count"
      )
      .not("last_sourcing_sent_at", "is", null)
      .eq("is_archived", false)
      .neq("source_status", "unavailable")
      .neq("source_status", "received")
      .order("last_sourcing_sent_at", { ascending: true });

    if (fetchErr) throw fetchErr;

    const candidateItems = (rawItems || []) as OutstandingItem[];
    const candidateIds = candidateItems.map((i) => i.id);

    const pricedInquiryIds = new Set<string>();
    if (candidateIds.length > 0) {
      const { data: optRows } = await supabase
        .from("crm_inquiry_pricing_options")
        .select("inquiry_id, source_price")
        .eq("is_archived", false)
        .in("inquiry_id", candidateIds)
        .gt("source_price", 0);
      for (const o of optRows || []) {
        if ((o as { inquiry_id?: string }).inquiry_id) {
          pricedInquiryIds.add((o as { inquiry_id: string }).inquiry_id);
        }
      }
    }

    // Filter strictly to India-routed, open, price-pending inquiries sent on a previous Jakarta calendar day
    const indiaPending = candidateItems.filter((item) => {
      if (deriveRoute(item) !== "india") return false;
      if (item.quote_status === "won" || item.quote_status === "lost") return false;
      if (item.pipeline_status === "won" || item.pipeline_status === "lost") return false;
      if (hasReceivedPrice(item, pricedInquiryIds)) return false;
      const sentDayJakarta = getJakartaDateKey(item.last_sourcing_sent_at!);
      return sentDayJakarta < todayJakarta;
    });

    if (indiaPending.length === 0) {
      if (!dryRun && !testRecipient) {
        await supabase.from("daily_sourcing_reminder_runs").insert({
          run_date: todayJakarta,
          route: "india",
          status: "skipped_empty",
          item_count: 0,
          completed_at: new Date().toISOString(),
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          skipped: true,
          runDate: todayJakarta,
          itemCount: 0,
          message: "No pending India inquiries eligible for daily reminder.",
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 4. Load recipient configuration from Settings (sourcing_email_recipients)
    const { data: recRow } = await supabase
      .from("sourcing_email_recipients")
      .select("to_emails, cc_emails, bcc_emails")
      .eq("route", "india")
      .maybeSingle();

    const configuredTo = Array.isArray(recRow?.to_emails) ? recRow.to_emails.filter(Boolean) : [];
    const configuredCc = Array.isArray(recRow?.cc_emails) ? recRow.cc_emails.filter(Boolean) : [];
    const configuredBcc =
      Array.isArray(recRow?.bcc_emails) && recRow.bcc_emails.length > 0
        ? recRow.bcc_emails.filter(Boolean)
        : ["sales@avira.co.id"];

    const toList = testRecipient ? [testRecipient] : configuredTo;
    const ccList = testRecipient ? [] : configuredCc;
    const bccList = testRecipient ? [] : configuredBcc;

    if (toList.length === 0) {
      const errMsg = "India email recipients are not configured in Settings -> CRM -> Email Recipients.";
      if (!dryRun) {
        await supabase.from("daily_sourcing_reminder_runs").insert({
          run_date: todayJakarta,
          route: "india",
          status: "failed",
          item_count: indiaPending.length,
          error_message: errMsg,
          completed_at: new Date().toISOString(),
        });
        await alertAdminsOfFailure(supabase, "Daily India Reminder Failed (No Recipients)", errMsg);
      }
      return new Response(
        JSON.stringify({ success: false, code: "NO_RECIPIENTS", error: errMsg }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 5. Verify Kunal's Gmail connection exists before attempting send (never fall back to Sales)
    const { data: kunalConn } = await supabase
      .from("gmail_connections")
      .select("id, email_address, is_connected, refresh_token")
      .ilike("email_address", "kunal@avira.co.id")
      .eq("is_connected", true)
      .maybeSingle();

    if (!kunalConn || !kunalConn.refresh_token) {
      const errMsg = "Kunal's Gmail connection (kunal@avira.co.id) is disconnected or missing refresh token.";
      if (!dryRun) {
        await supabase.from("daily_sourcing_reminder_runs").insert({
          run_date: todayJakarta,
          route: "india",
          status: "failed",
          item_count: indiaPending.length,
          recipient_to: toList,
          recipient_cc: ccList,
          recipient_bcc: bccList,
          error_message: errMsg,
          completed_at: new Date().toISOString(),
        });
        await alertAdminsOfFailure(supabase, "Daily India Reminder Failed (Kunal Gmail Disconnected)", errMsg);
      }
      return new Response(
        JSON.stringify({ success: false, code: "KUNAL_GMAIL_DISCONNECTED", error: errMsg }),
        { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 6. Retrieve permanent India Supplier RFQ link token from Vault (never generated daily)
    const { data: activeToken } = await supabase.rpc("get_active_supplier_rfq_token", { p_route: "india" });
    if (!activeToken || typeof activeToken !== "string") {
      const errMsg = "No active India Supplier RFQ token is configured. Generate one in Settings -> CRM -> Email Recipients.";
      if (!dryRun) {
        await supabase.from("daily_sourcing_reminder_runs").insert({
          run_date: todayJakarta,
          route: "india",
          status: "failed",
          item_count: indiaPending.length,
          recipient_to: toList,
          recipient_cc: ccList,
          recipient_bcc: bccList,
          error_message: errMsg,
          completed_at: new Date().toISOString(),
        });
        await alertAdminsOfFailure(supabase, "Daily India Reminder Failed (No Active RFQ Link Token)", errMsg);
      }
      return new Response(
        JSON.stringify({ success: false, code: "NO_ACTIVE_SUPPLIER_TOKEN", error: errMsg }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const baseAppUrl = (Deno.env.get("PUBLIC_APP_URL") || "https://www.avira.co.id").replace(/\/+$/, "");
    const sheetUrl = `${baseAppUrl}/supplier/rfq#token=${activeToken}`;
    const subject = `Avira Pharma — Pending RFQs — ${todayDisplay}`;
    const emailHtml = `
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1f2937;line-height:1.6;">
        <p>Dear Team,</p>
        <p>There are currently <strong>${indiaPending.length}</strong> RFQ product lines awaiting supplier pricing.</p>
        <p>Please update the pending prices and documents using our live RFQ spreadsheet.</p>
        <p style="margin:20px 0;">
          <a href="${sheetUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background-color:#2563eb;color:#ffffff;font-weight:700;font-size:13px;letter-spacing:0.4px;text-decoration:none;padding:12px 22px;border-radius:6px;">
            OPEN AVIRA RFQ SHEET
          </a>
        </p>
        <p style="margin-top:16px;">Regards,<br/><strong>Kunal Lunkad</strong></p>
      </div>
    `.trim();

    if (dryRun) {
      return new Response(
        JSON.stringify({
          success: true,
          dryRun: true,
          runDate: todayJakarta,
          from: "kunal@avira.co.id",
          replyTo: "kunal@avira.co.id",
          to: toList,
          cc: ccList,
          bcc: bccList,
          subject,
          sheetUrl,
          itemCount: indiaPending.length,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Create processing record first (unless testRecipient)
    if (!testRecipient) {
      const { data: runRow } = await supabase
        .from("daily_sourcing_reminder_runs")
        .insert({
          run_date: todayJakarta,
          route: "india",
          status: "processing",
          item_count: indiaPending.length,
          recipient_to: toList,
          recipient_cc: ccList,
          recipient_bcc: bccList,
        })
        .select("id")
        .single();
      runId = runRow?.id || null;
    }

    // 7. Send consolidated email via send-bulk-email strictly from kunal@avira.co.id
    const sendRes = await fetch(`${supabaseUrl}/functions/v1/send-bulk-email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${supabaseServiceKey}`,
      },
      body: JSON.stringify({
        requiredSenderEmail: "kunal@avira.co.id",
        replyTo: "kunal@avira.co.id",
        workflowType: "pricing_reminder",
        toEmails: toList,
        cc: ccList,
        bcc: bccList,
        subject,
        body: emailHtml,
        isHtml: true,
        senderName: "Kunal Lunkad",
      }),
    });

    const sendJson = await sendRes.json().catch(() => ({}));
    if (!sendRes.ok || sendJson?.success !== true) {
      const errMsg = sendJson?.error || `send-bulk-email HTTP ${sendRes.status}`;
      if (runId) {
        await supabase
          .from("daily_sourcing_reminder_runs")
          .update({
            status: "failed",
            error_message: errMsg,
            completed_at: new Date().toISOString(),
          })
          .eq("id", runId);
      }
      if (!testRecipient) {
        await alertAdminsOfFailure(supabase, "Daily India Reminder Send Failed", errMsg);
      }
      return new Response(
        JSON.stringify({ success: false, error: errMsg, sendJson }),
        { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 8. Confirmed delivery: update reminder_count + last_reminder_sent_at ONLY (never reset last_sourcing_sent_at)
    if (!testRecipient) {
      for (const item of indiaPending) {
        await supabase
          .from("crm_inquiries")
          .update({
            last_reminder_sent_at: nowIso,
            reminder_count: (item.reminder_count ?? 0) + 1,
          })
          .eq("id", item.id);

        await supabase.from("crm_inquiry_timeline").insert({
          inquiry_id: item.id,
          event_type: "reminder_sent",
          event_title: "Daily Consolidated India Reminder Sent",
          event_description: `Included in 09:00 WIB daily India reminder (${sheetUrl}) to ${toList.join(", ")}`,
          event_timestamp: nowIso,
        });
      }

      if (runId) {
        await supabase
          .from("daily_sourcing_reminder_runs")
          .update({
            status: "sent",
            gmail_message_id: sendJson?.messageId || null,
            completed_at: new Date().toISOString(),
          })
          .eq("id", runId);
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        runDate: todayJakarta,
        testMode: Boolean(testRecipient),
        from: "kunal@avira.co.id",
        to: toList,
        cc: ccList,
        bcc: bccList,
        itemCount: indiaPending.length,
        sheetUrl,
        gmailMessageId: sendJson?.messageId || null,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : "Failed to execute daily reminder";
    if (runId) {
      await supabase
        .from("daily_sourcing_reminder_runs")
        .update({
          status: "failed",
          error_message: errMsg,
          completed_at: new Date().toISOString(),
        })
        .eq("id", runId);
    }
    if (!dryRun && !testRecipient) {
      await alertAdminsOfFailure(supabase, "Daily India Reminder Error", errMsg);
    }
    return new Response(
      JSON.stringify({ success: false, error: errMsg }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
