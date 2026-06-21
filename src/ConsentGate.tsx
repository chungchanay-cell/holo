import { useEffect, useState, useRef } from "react";
import { supabase } from "./supabase";

const CONSENT_CACHE_KEY = "sphota_consent_given";

export default function ConsentGate({ children }: { children: React.ReactNode }) {
  // Immediately check localStorage so returning users never see a blank screen
  const [status, setStatus] = useState<"loading" | "needed" | "given">(() => {
    try {
      return localStorage.getItem(CONSENT_CACHE_KEY) === "1" ? "given" : "loading";
    } catch {
      return "loading";
    }
  });

  // Once status is "given", never let it go back — prevents auth state changes
  // (TOKEN_REFRESHED, etc.) from flipping the screen back to the consent wall.
  const givenRef = useRef(status === "given");
  const subscriptionRef = useRef<{ unsubscribe: () => void } | null>(null);

  function markGiven() {
    givenRef.current = true;
    try { localStorage.setItem(CONSENT_CACHE_KEY, "1"); } catch { /* no-op */ }
    setStatus("given");
    // Immediately tear down the auth listener — no more checks needed
    subscriptionRef.current?.unsubscribe();
    subscriptionRef.current = null;
  }

  useEffect(() => {
    // Already resolved from cache — skip the network call entirely
    if (givenRef.current) return;

    const checkConsent = async (token: string) => {
      // Never downgrade once given
      if (givenRef.current) return;

      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);

        let r: Response;
        try {
          r = await fetch("/api/consent", {
            credentials: "include",
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: controller.signal,
          });
        } catch {
          // Network error / cold-start — fail open so infra issues never block users
          markGiven();
          return;
        } finally {
          clearTimeout(timeout);
        }

        if (!r.ok) { markGiven(); return; }

        let d: any;
        try { d = await r.json(); } catch { markGiven(); return; }

        // Not logged in yet — auth gate handles login, pass through
        if (d.unauthenticated) { markGiven(); return; }

        // Env/table misconfigured — fail open
        if (d._warn) { markGiven(); return; }

        if (d.hasConsented) {
          markGiven();
        } else {
          setStatus("needed");
        }
      } catch {
        markGiven();
      }
    };

    supabase.auth.getSession().then(({ data: { session } }) => {
      checkConsent(session?.access_token ?? "");
    }).catch(() => markGiven());

    // Only re-check on genuine sign-in/sign-out, not token refresh
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "TOKEN_REFRESHED" || event === "INITIAL_SESSION") return;
      if (givenRef.current) { subscription.unsubscribe(); return; }
      checkConsent(session?.access_token ?? "");
    });
    subscriptionRef.current = subscription;

    return () => { subscription.unsubscribe(); subscriptionRef.current = null; };
  }, []);

  const accept = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token ?? "";
      await fetch("/api/consent", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ consentType: "terms_and_privacy", version: "1.0" }),
      });
    } catch {
      // best-effort — don't block the user
    }
    markGiven();
  };

  // Show a spinner instead of null — prevents the blank white screen
  if (status === "loading") {
    return (
      <div style={{
        minHeight: "100vh",
        background: "#080c18",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      }}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 16 }}>
          <div style={{
            width: 36, height: 36,
            border: "3px solid rgba(20,184,166,0.2)",
            borderTopColor: "#14b8a6",
            borderRadius: "50%",
            animation: "spin 0.8s linear infinite",
          }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <p style={{ color: "#8898aa", fontSize: 13, margin: 0 }}>Loading…</p>
        </div>
      </div>
    );
  }

  if (status === "given") return <>{children}</>;

  // Consent screen (only shown when API explicitly says hasConsented: false)
  return (
    <div style={{
      minHeight: "100vh", background: "#080c18", display: "flex",
      alignItems: "flex-start", justifyContent: "center", padding: "20px",
      overflowY: "auto", paddingTop: "24px", paddingBottom: "24px",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    }}>
      <div style={{
        maxWidth: 520, background: "#0f1624",
        border: "1px solid rgba(255,255,255,0.07)",
        borderRadius: 16, padding: "36px 32px",
      }}>
        <h1 style={{ color: "#f0f4f8", fontSize: 22, fontWeight: 700, margin: "0 0 6px" }}>
          Welcome to Sphota
        </h1>
        <p style={{ color: "#8898aa", fontSize: 13, margin: "0 0 24px" }}>
          Before you continue, please review and accept how your data is handled.
          This is required under India's Digital Personal Data Protection Act, 2023.
        </p>

        <div style={{ background: "#0a0f1e", borderRadius: 10, padding: "16px 18px", marginBottom: 24, fontSize: 13, color: "#8898aa", lineHeight: 1.7 }}>
          <strong style={{ color: "#f0f4f8", display: "block", marginBottom: 8 }}>What data we collect and why</strong>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            <li>Your name, email, and clinic details — to create and identify your account</li>
            <li>Patient records you enter — to provide the clinical documentation assistant features</li>
            <li>Session audio — processed in real time for transcription, never stored</li>
            <li>Access logs — to meet legal audit requirements under DPDP Act 2023</li>
          </ul>
          <p style={{ margin: "12px 0 0" }}>
            Data is encrypted at rest. We do not sell your data.
            You may withdraw consent and request erasure at any time from Settings → Account.
          </p>
          <p style={{ margin: "8px 0 0" }}>
            <strong style={{ color: "#f0f4f8" }}>Cross-border transfer notice:</strong>{" "}
            Smart features (transcription, report generation, document scanning) transmit
            de-identified session data to our service providers —
            servers located in the United States. Patient names are removed before
            transmission. By clicking below you consent to this transfer, which is
            necessary to provide the service (DPDP Act 2023, Section 16).
          </p>
          <p style={{ margin: "8px 0 0" }}>
            <strong style={{ color: "#f0f4f8" }}>Data storage:</strong>{" "}
            Your account data and patient records are stored in Supabase (India —
            ap-south-1 region) and encrypted at rest using AES-256-GCM.
          </p>
          <p style={{ margin: "8px 0 0" }}>
            Grievance Officer:{" "}
            <strong style={{ color: "#14b8a6" }}>privacy@sphota.app</strong>
          </p>
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 16 }}>
          <a href="/privacy" target="_blank" style={{ color: "#14b8a6", fontSize: 13, textDecoration: "none" }}>Privacy Policy ↗</a>
          <span style={{ color: "#374151" }}>·</span>
          <a href="/terms" target="_blank" style={{ color: "#14b8a6", fontSize: 13, textDecoration: "none" }}>Terms of Service ↗</a>
        </div>

        <button
          onClick={accept}
          style={{
            width: "100%", padding: "13px", background: "#14b8a6",
            border: "none", borderRadius: 10, color: "#080c18",
            fontSize: 15, fontWeight: 700, cursor: "pointer",
          }}
        >
          I understand and agree
        </button>
        <p style={{ color: "#8898aa", fontSize: 11, margin: "10px 0 0", textAlign: "center" }}>
          You can withdraw consent at any time in Settings → Account → Withdraw Consent.
        </p>
      </div>
    </div>
  );
}
