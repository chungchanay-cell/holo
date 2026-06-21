export const config = { runtime: "nodejs" };

// /api/consent
//   GET  → check consent status
//   POST → record consent
//   POST ?action=withdraw → withdraw consent

// ── Inlined helpers (no _shared import — Vercel ESM cannot resolve it from api/ root) ──
function setCors(req: any, res: any): boolean {
  const origin: string = req.headers["origin"] ?? "";
  if (!origin) {
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
    if (req.method === "OPTIONS") { res.status(204).end(); return true; }
    return false;
  }
  const allowed = (process.env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const isVercelPreview = origin.endsWith(".vercel.app");
  const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  const isAllowed = isLocalhost || process.env.NODE_ENV !== "production" || isVercelPreview || allowed.includes(origin);
  res.setHeader("Access-Control-Allow-Origin", isAllowed ? origin : "null");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  res.setHeader("Vary", "Origin");
  if (req.method === "OPTIONS") { res.status(204).end(); return true; }
  return false;
}

function getRequestIp(req: any): string {
  return ((req.headers?.["x-forwarded-for"] ?? req.socket?.remoteAddress ?? "") as string).split(",")[0].trim();
}

function logAuditEvent(supabaseUrl: string, serviceKey: string, event: any): void {
  fetch(`${supabaseUrl}/rest/v1/audit_logs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${serviceKey}`,
      apikey: serviceKey,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({
      user_id: event.userId,
      action: event.action,
      resource_type: event.resourceType ?? null,
      resource_id: event.resourceId ?? null,
      ip: event.ip ?? null,
      user_agent: event.userAgent ?? null,
      details: event.details ?? null,
    }),
  }).catch((err) => console.warn("[sphota/audit] Failed:", err?.message ?? err));
}
// ─────────────────────────────────────────────────────────────────────────────

async function getSupabaseCtx(req: any): Promise<{
  supabaseUrl: string;
  serviceKey: string;
  userId: string;
} | null> {
  const supabaseUrl = (process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL ?? "").replace(/^(?!https?:\/\/)/, "https://");
  const serviceKey  = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";

  if (!supabaseUrl || supabaseUrl === "https://" || !serviceKey) {
    return { supabaseUrl, serviceKey, userId: "__misconfigured__" };
  }

  const token = (req.headers["authorization"] ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return { supabaseUrl, serviceKey, userId: "" };
  }

  try {
    const authRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: serviceKey },
    });
    if (!authRes.ok) return { supabaseUrl, serviceKey, userId: "" };
    const user = await authRes.json() as { id?: string };
    return { supabaseUrl, serviceKey, userId: user?.id ?? "" };
  } catch {
    return { supabaseUrl, serviceKey, userId: "" };
  }
}

export default async function handler(req: any, res: any) {
  try {
    if (setCors(req, res)) return;

    // ── GET: check consent status ───────────────────────────────────────────
    if (req.method === "GET") {
      let ctx: Awaited<ReturnType<typeof getSupabaseCtx>>;
      try {
        ctx = await getSupabaseCtx(req);
      } catch {
        return res.status(200).json({ hasConsented: true, _warn: "ctx_error" });
      }

      if (!ctx || ctx.userId === "__misconfigured__") {
        return res.status(200).json({ hasConsented: true, _warn: "misconfigured" });
      }

      if (!ctx.userId) {
        return res.status(200).json({ unauthenticated: true, hasConsented: false });
      }

      try {
        const r = await fetch(
          `${ctx.supabaseUrl}/rest/v1/consent_log` +
          `?user_id=eq.${encodeURIComponent(ctx.userId)}` +
          `&consent_type=eq.terms_and_privacy` +
          `&withdrawn_at=is.null` +
          `&order=given_at.desc&limit=1`,
          {
            headers: {
              Authorization: `Bearer ${ctx.serviceKey}`,
              apikey: ctx.serviceKey,
              Accept: "application/json",
            },
          }
        );

        if (!r.ok) {
          console.warn("[sphota/consent] consent_log table unavailable — showing consent screen");
          return res.status(200).json({ hasConsented: false, _warn: "table_unavailable" });
        }

        const rows = await r.json() as any[];
        const row = rows?.[0] ?? null;
        return res.status(200).json({ hasConsented: !!row, givenAt: row?.given_at ?? null });

      } catch {
        console.warn("[sphota/consent] Unexpected error checking consent — showing consent screen");
        return res.status(200).json({ hasConsented: false, _warn: "check_failed" });
      }
    }

    // ── POST: record or withdraw consent ───────────────────────────────────
    if (req.method === "POST") {
      let ctx: Awaited<ReturnType<typeof getSupabaseCtx>>;
      try {
        ctx = await getSupabaseCtx(req);
      } catch {
        return res.status(200).json({ ok: true, _warn: "not_persisted" });
      }

      if (!ctx || !ctx.userId || ctx.userId === "__misconfigured__") {
        return res.status(200).json({ ok: true, _warn: "not_persisted" });
      }

      const body = req.body ?? {};
      const isWithdraw =
        req.query?.action === "withdraw" ||
        body.action === "withdraw";

      if (isWithdraw) {
        try {
          await fetch(
            `${ctx.supabaseUrl}/rest/v1/consent_log` +
            `?user_id=eq.${encodeURIComponent(ctx.userId)}` +
            `&consent_type=eq.terms_and_privacy&withdrawn_at=is.null`,
            {
              method: "PATCH",
              headers: {
                Authorization: `Bearer ${ctx.serviceKey}`,
                apikey: ctx.serviceKey,
                "Content-Type": "application/json",
                Prefer: "return=minimal",
              },
              body: JSON.stringify({ withdrawn_at: new Date().toISOString() }),
            }
          );
        } catch { /* best-effort */ }
        try {
          logAuditEvent(ctx.supabaseUrl, ctx.serviceKey, {
            userId: ctx.userId,
            action: "consent_withdrawn",
            resourceType: "consent_log",
            ip: getRequestIp(req),
            userAgent: req.headers["user-agent"] ?? "",
          });
        } catch { /* best-effort */ }
        return res.status(200).json({ ok: true });
      }

      const { consentType = "terms_and_privacy", version = "1.0" } = body;
      const ip = (req.headers["x-forwarded-for"] ?? req.socket?.remoteAddress ?? "")
        .toString().split(",")[0].trim();
      const userAgent = req.headers["user-agent"] ?? "";

      try {
        await fetch(`${ctx.supabaseUrl}/rest/v1/consent_log`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ctx.serviceKey}`,
            apikey: ctx.serviceKey,
            "Content-Type": "application/json",
            Prefer: "return=minimal",
          },
          body: JSON.stringify({
            user_id: ctx.userId,
            consent_type: consentType,
            consent_version: version,
            ip: ip || null,
            user_agent: userAgent || null,
          }),
        });
      } catch { /* best-effort */ }

      try {
        logAuditEvent(ctx.supabaseUrl, ctx.serviceKey, {
          userId: ctx.userId,
          action: "consent_given",
          resourceType: "consent_log",
          ip: getRequestIp(req),
          userAgent: req.headers["user-agent"] ?? "",
          details: `type=${consentType} version=${version}`,
        });
      } catch { /* best-effort */ }

      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ message: "Method not allowed" });

  } catch (err) {
    console.error("[sphota/consent] Unhandled error:", err);
    return res.status(200).json({ hasConsented: true, _warn: "unhandled_error" });
  }
}
