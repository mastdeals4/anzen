import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const RATE_WINDOW_SECONDS = 300;
const MAX_ATTEMPTS_PER_WINDOW = 10;

const ALLOWED_EXACT_ORIGINS = new Set([
  "https://app.sapharmajaya.co.id",
  "https://sapharmajaya.co.id",
  "http://localhost:5173",
  "http://localhost:4173",
  "https://dkrtsqienlhpouohmfki.supabase.co",
  "https://bolt.new",
]);

function isApprovedOrigin(origin: string): boolean {
  if (!origin) return false;
  if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)) return true;
  if (/^https:\/\/[a-z0-9.-]+\.webcontainer-api\.io$/i.test(origin)) return true;
  return false;
}

function buildCorsHeaders(req: Request): Record<string, string> {
  const origin = (req.headers.get("Origin") || "").trim();
  if (origin && isApprovedOrigin(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Vary": "Origin",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
    };
  }
  return {
    "Vary": "Origin",
  };
}

function json(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...buildCorsHeaders(req), "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  const origin = (req.headers.get("Origin") || "").trim();
  if (origin && !isApprovedOrigin(origin)) {
    return json(req, { error: "Origin not allowed" }, 403);
  }

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: buildCorsHeaders(req) });
  }
  if (req.method !== "POST") {
    return json(req, { error: "Method not allowed" }, 405);
  }

  try {
    const body = await req.json().catch(() => ({}));
    const rawUsername = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";

    if (!rawUsername || !password) {
      return json(req, { error: "Invalid username or password" }, 400);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("cf-connecting-ip") ||
      "unknown";

    // Durable cross-instance rate limiting backed by PostgreSQL
    const [{ data: ipLimited }, { data: userLimited }] = await Promise.all([
      supabaseAdmin.rpc("check_username_login_rate_limit", {
        p_key: `ip:${clientIp}`,
        p_max_attempts: MAX_ATTEMPTS_PER_WINDOW,
        p_window_seconds: RATE_WINDOW_SECONDS,
      }),
      supabaseAdmin.rpc("check_username_login_rate_limit", {
        p_key: `user:${rawUsername}`,
        p_max_attempts: MAX_ATTEMPTS_PER_WINDOW,
        p_window_seconds: RATE_WINDOW_SECONDS,
      }),
    ]);

    if (ipLimited === true || userLimited === true) {
      return json(
        req,
        { error: "Too many login attempts. Please wait a few minutes and try again." },
        429
      );
    }

    // Exact normalized username match; reject ambiguous duplicate accounts
    const { data: profiles } = await supabaseAdmin
      .from("user_profiles")
      .select("id, username, email, is_active")
      .ilike("username", rawUsername)
      .limit(2);

    const exactMatches = (profiles || []).filter(
      (p: any) => String(p.username || "").trim().toLowerCase() === rawUsername
    );

    if (exactMatches.length !== 1 || !exactMatches[0]?.email) {
      return json(req, { error: "Invalid username or password" }, 401);
    }

    const profile = exactMatches[0];
    const authClient = createClient(supabaseUrl, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: signInData, error: signInError } = await authClient.auth.signInWithPassword({
      email: profile.email,
      password,
    });

    if (signInError || !signInData?.session || !signInData?.user) {
      return json(req, { error: "Invalid username or password" }, 401);
    }

    // Strictly require is_active === true (rejects false AND null)
    if (profile.is_active !== true) {
      await authClient.auth.signOut().catch(() => {});
      return json(req, { error: "Account is inactive. Please contact administrator." }, 403);
    }

    return json(req, {
      session: {
        access_token: signInData.session.access_token,
        refresh_token: signInData.session.refresh_token,
      },
      user: {
        id: signInData.user.id,
      },
    });
  } catch {
    return json(req, { error: "Authentication failed" }, 500);
  }
});
