export const config = { runtime: "nodejs" };

/**
 * DELETE /api/delete-account
 * Deletes the Supabase auth user record for the authenticated caller.
 * This completes DPDP Act 2023 Section 12 (right to erasure) — the data rows
 * are deleted client-side in db.ts:deleteAccount(), this endpoint handles the
 * auth identity which can only be deleted via the service-role admin API.
 */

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

function getSupabaseEnv(): { url: string; key: string } | null {
  let url = process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url) { console.error("[auth] Missing SUPABASE_URL"); return null; }
  if (!key) { console.error("[auth] Missing SUPABASE_SERVICE_ROLE_KEY"); return null; }
  if (!url.startsWith("http")) url = "https://" + url;
  return { url, key };
}

async function verifySupabaseToken(token: string, supabaseUrl: string, serviceKey: string): Promise<string | null> {
  if (!token) return null;
  const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.VITE_SUPABASE_ANON_KEY ?? serviceKey;
  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: anonKey },
    });
    if (!res.ok) return null;
    const user = await res.json() as { id?: string };
    return user?.id ?? null;
  } catch { return null; }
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

function getRequestIp(req: any): string {
  return ((req.headers?.["x-forwarded-for"] ?? req.socket?.remoteAddress ?? "") as string).split(",")[0].trim();
}
// ─────────────────────────────────────────────────────────────────────────────

export default async function handler(req: any, res: any) {
  if (setCors(req, res)) return;
  if (req.method !== "DELETE") return res.status(405).json({ message: "Method not allowed" });

  const token = (req.headers["authorization"] ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ message: "Unauthorized" });

  const env = getSupabaseEnv();
  if (!env) return res.status(500).json({ message: "Server misconfigured" });

  const userId = await verifySupabaseToken(token, env.url, env.key);
  if (!userId) return res.status(401).json({ message: "Unauthorized" });

  try {
    logAuditEvent(env.url, env.key, {
      userId,
      action: "account_deleted",
      resourceType: "auth_user",
      resourceId: userId,
      ip: getRequestIp(req),
      userAgent: req.headers["user-agent"] ?? "",
    });

    const r = await fetch(`${env.url}/auth/v1/admin/users/${userId}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${env.key}`,
        apikey: env.key,
      },
    });

    if (!r.ok) {
      const text = await r.text().catch(() => "");
      console.error(`[sphota/delete-account] Supabase admin delete failed ${r.status}: ${text}`);
      return res.status(500).json({ message: "Failed to delete auth user" });
    }

    return res.status(200).json({ ok: true });
  } catch (err: any) {
    console.error("[sphota/delete-account] Error:", err?.message ?? err);
    return res.status(500).json({ message: "Failed to delete account" });
  }
}
