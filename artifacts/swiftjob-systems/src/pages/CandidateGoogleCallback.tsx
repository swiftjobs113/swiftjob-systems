import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "wouter";
import { AlertCircle, ArrowUpRight, Loader2 } from "lucide-react";
import { SiteLayout } from "@/components/site/SiteLayout";
import { trackClientEvent } from "@/lib/tracking";

const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? "";

/**
 * Google OAuth callback: exchanges the authorization code (with the PKCE
 * verifier stashed at sign-in start) for a SwiftJob candidate session.
 * Mirrors CandidateVerify's states; the one-time code is single-use, so
 * redeem attempts are guarded against StrictMode double-effects.
 */
export function CandidateGoogleCallback() {
  const [searchParams] = useSearchParams();
  const [error, setError] = useState("");
  const attemptedRef = useRef(false);

  useEffect(() => {
    if (attemptedRef.current) return;
    attemptedRef.current = true;

    const code = searchParams.get("code");
    const state = searchParams.get("state");
    const expectedState = sessionStorage.getItem("sj-google-state");
    const verifier = sessionStorage.getItem("sj-google-verifier");
    sessionStorage.removeItem("sj-google-state");
    sessionStorage.removeItem("sj-google-verifier");

    if (!code || !verifier || !state || state !== expectedState) {
      setError("Google sign-in link is invalid or expired. Please try again.");
      return;
    }

    void (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/auth/google`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code,
            codeVerifier: verifier,
            redirectUri: `${window.location.origin}/login/google/callback`,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          token?: string;
          error?: string;
        };
        if (!res.ok || !data.token) {
          throw new Error(data.error || "Google sign-in failed. Please try again.");
        }
        localStorage.setItem("candidate_token", data.token);
        window.dispatchEvent(new Event("candidate-session-change"));
        trackClientEvent("login_success", {
          properties: { method: "google" },
        });
        window.history.replaceState(null, "", window.location.pathname);
        window.location.href = "/candidate";
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Google sign-in failed. Please try again.",
        );
      }
    })();
  }, [searchParams]);

  return (
    <SiteLayout title="Google Sign In — SwiftJob">
      <div className="auth-shell">
        <div className="auth-card reveal is-visible">
          {error ? (
            <div className="auth-error-state" role="alert">
              <div className="error-icon">
                <AlertCircle size={48} strokeWidth={1.5} />
              </div>
              <h2>Google sign-in failed</h2>
              <p>{error}</p>
              <div className="error-actions">
                <Link href="/login" className="button button-blue">
                  Back to sign-in <ArrowUpRight size={16} />
                </Link>
              </div>
            </div>
          ) : (
            <div
              className="auth-verifying"
              role="status"
              aria-live="polite"
              aria-busy="true"
            >
              <Loader2 size={48} className="spin" aria-hidden="true" />
              <h2>Finishing Google sign-in…</h2>
              <p>Please wait while we securely sign you in.</p>
            </div>
          )}
        </div>
      </div>
    </SiteLayout>
  );
}
