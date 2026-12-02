import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const RATE_WINDOW_SECONDS = 300;
const MAX_ATTEMPTS_PER_WINDOW = 10;

function getAllowedCorsOrigin(req: Request): string {
  const origin = (req.headers.get("Origin") || "").trim();
  const configured = (Deno.env.get("APP_ALLOWED_ORIGINS") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const defaultAllowed = [
    "http://localhost:5173",
    "http://localhost:4173",
    "https://dkrtsqienlhpouohmfki.supabase.co",
  ];
  const allowList = [...defaultAllowed, ...configured];

  if (
    origin &&
    (allowList.includes(origin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin))
  ) {
    return origin;
  }
  return defaultAllowed[0];
}

function buildCorsHeaders(req: Request) {
  return {
    "Access-Control-Allow-Origin": getAllowedCorsOrigin(req),
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
  };
}

function json(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...buildCorsHeaders(req), "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: buildCorsHeaders(req) });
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
