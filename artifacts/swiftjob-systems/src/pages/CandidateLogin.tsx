import { useState } from "react";
import { Link, useLocation } from "wouter";
import {
  Mail,
  Loader2,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle,
  AlertCircle,
  KeyRound,
} from "lucide-react";
import { SiteLayout } from "@/components/site/SiteLayout";
import { useTurnstile } from "@/lib/turnstile";
import { trackClientEvent } from "@/lib/tracking";

const GOOGLE_CLIENT_ID =
  (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim() || "";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return base64UrlEncode(new Uint8Array(digest));
}

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#FFC107"
        d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 30.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"
      />
      <path
        fill="#FF3D00"
        d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-6.2 0-11.4-4.2-13.3-9.8l-6.5 5C7.6 38.9 15.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.1H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.1 5.6l6.2 5.2C41 35.4 44 30.2 44 24c0-1.3-.1-2.6-.4-3.9z"
      />
    </svg>
  );
}

type Mode = "magic" | "password";

export function CandidateLogin() {
  const loginParams = new URLSearchParams(window.location.search);
  const cameFromApplication =
    loginParams.get("from") === "application";
  const emailFromQuery = loginParams.get("email") ?? "";
  const [mode, setMode] = useState<Mode>("magic");
  const [email, setEmail] = useState(emailFromQuery);
  const [password, setPassword] = useState("");
  const [state, setState] = useState<
    "idle" | "submitting" | "success" | "error"
  >("idle");
  const [message, setMessage] = useState("");
  const turnstile = useTurnstile();

  const startGoogleSignIn = async () => {
    try {
      const verifier = randomBase64Url(32);
      const challenge = await sha256Base64Url(verifier);
      const state = crypto.randomUUID();
      sessionStorage.setItem("sj-google-verifier", verifier);
      sessionStorage.setItem("sj-google-state", state);
      const params = new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        redirect_uri: `${window.location.origin}/login/google/callback`,
        response_type: "code",
        scope: "openid email profile",
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        prompt: "select_account",
      });
      window.location.href = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    } catch {
      setState("error");
      setMessage("Could not start Google sign-in. Please try again.");
    }
  };
  const [, setLocation] = useLocation();

  const handleMagic = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setMessage("Please enter a valid email address.");
      setState("error");
      return;
    }
    if (turnstile.enabled && !turnstile.token) {
      setMessage(
        turnstile.failed
          ? "The security check could not load. Please use password sign-in below, or check your connection and try again."
          : "Please complete the security check first.",
      );
      setState("error");
      return;
    }

    setState("submitting");
    setMessage("");

    try {
      const res = await fetch("/api/auth/magic-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          turnstileToken: turnstile.token ?? undefined,
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to send magic link");

      setState("success");
      setMessage(data.message || "Check your email for a magic link.");
    } catch (err) {
      setState("error");
      setMessage(
        err instanceof Error
          ? err.message
          : "Something went wrong. Please try again.",
      );
      turnstile.reset();
    }
  };

  const handlePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) {
      setMessage("Enter your email and password.");
      setState("error");
      return;
    }
    setState("submitting");
    setMessage("");
    try {
      const res = await fetch("/api/auth/login-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          password,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Sign-in failed");
      localStorage.setItem("candidate_token", data.token);
      trackClientEvent("login_success", {
        properties: { method: "password" },
      });
      setLocation("/candidate");
    } catch (err) {
      setState("error");
      setMessage(err instanceof Error ? err.message : "Something went wrong.");
    }
  };

  return (
    <SiteLayout title="Candidate Portal — SwiftJob">
      <div className="auth-shell">
        <div className="auth-card reveal is-visible">
          <div className="auth-header">
            <h1>
              {cameFromApplication
                ? "Secure your candidate portal"
                : "Access your candidate portal"}
            </h1>
            <p>
              {mode === "magic"
                ? cameFromApplication
                  ? "We’ve prefilled the email you applied with. Send yourself a secure sign-in link to verify ownership and view this application in your portal."
                  : "Enter the email you used to apply. We'll send a secure link; first-time candidates verify their email to activate portal access."
                : "Use the password you set in your candidate portal."}
            </p>
          </div>

          {/* Mode switch (toggle buttons — only one form is mounted at a
              time, so a full tab pattern would be dishonest here) */}
          <div
            className="auth-mode-row"
            hidden={state === "success" && mode === "magic"}
          >
            <button
              type="button"
              aria-pressed={mode === "magic"}
              disabled={state === "submitting"}
              className={`auth-mode-btn${mode === "magic" ? " active" : ""}`}
              onClick={() => {
                setMode("magic");
                setState("idle");
                setMessage("");
              }}
            >
              <Mail size={14} /> Email link
            </button>
            <button
              type="button"
              aria-pressed={mode === "password"}
              disabled={state === "submitting"}
              className={`auth-mode-btn${mode === "password" ? " active" : ""}`}
              onClick={() => {
                setMode("password");
                setState("idle");
                setMessage("");
              }}
            >
              <KeyRound size={14} /> Password
            </button>
          </div>

          {GOOGLE_CLIENT_ID && !(state === "success" && mode === "magic") && (
            <>
              <div className="auth-divider" aria-hidden="true">
                <span>or</span>
              </div>
              <button
                type="button"
                className="button button-outline auth-google-btn"
                disabled={state === "submitting"}
                onClick={() => void startGoogleSignIn()}
              >
                <GoogleMark /> Continue with Google
              </button>
            </>
          )}

          {state === "success" && mode === "magic" ? (
            <div className="auth-success" role="status" aria-live="polite">
              <div className="success-icon">
                <CheckCircle size={48} strokeWidth={1.5} />
              </div>
              <h2 tabIndex={-1} autoFocus>Check your inbox</h2>
              <p>{message}</p>
              <p className="auth-hint">
                The link expires in 15 minutes and can only be used once. If
                you don&apos;t see it within a few minutes, check your spam,
                junk and promotions folders — it is sent to {email.trim()}.
              </p>
              <p className="auth-hint">
                Still nothing? Request a new link and we&apos;ll send a fresh
                one to that address.
              </p>
              <div className="error-actions">
                {/* Plain anchor (not wouter Link): a full reload remounts the
                    form and security check, so a resend works cleanly. */}
                <a
                  href={`/login?email=${encodeURIComponent(email.trim())}${cameFromApplication ? "&from=application" : ""}`}
                  className="button button-outline"
                >
                  Request a new link <ArrowUpRight size={16} />
                </a>
              </div>
            </div>
          ) : mode === "magic" ? (
            <form
              onSubmit={handleMagic}
              className="auth-form"
              noValidate
              aria-busy={state === "submitting"}
            >
              {state === "error" && (
                <div
                  id="auth-error"
                  className="auth-error"
                  role="alert"
                  aria-live="assertive"
                >
                  <AlertCircle size={18} />
                  <span>{message}</span>
                </div>
              )}
              {state === "error" && (
                <p className="auth-hint">
                  Check the email address and try again. If a link you already
                  received has expired or been used, submitting this form
                  requests a fresh one.
                </p>
              )}

              <div className="form-field">
                <label htmlFor="email">Email address</label>
                <div className="input-wrapper">
                  <Mail size={18} className="input-icon" />
                  <input
                    id="email"
                    name="email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    autoComplete="email"
                    required
                    aria-invalid={state === "error" || undefined}
                    aria-describedby={
                      state === "error" ? "auth-error" : undefined
                    }
                    disabled={state === "submitting"}
                    className={state === "error" ? "has-error" : ""}
                  />
                </div>
              </div>

              {turnstile.enabled && (
                <div className="turnstile-row">
                  <div ref={turnstile.ref} className="turnstile-widget" />
                  {turnstile.failed && (
                    <p className="auth-note" role="status">
                      The security check could not load. You can sign in with
                      your password below instead.
                    </p>
                  )}
                </div>
              )}

              <button
                type="submit"
                className="button button-blue auth-submit"
                disabled={
                  state === "submitting" ||
                  (turnstile.enabled && !turnstile.token && !turnstile.failed)
                }
              >
                {state === "submitting" ? (
                  <>
                    <Loader2 size={18} className="spin" aria-hidden="true" />
                    Sending your sign-in link…
                  </>
                ) : (
                  <>
                    Send magic link <ArrowUpRight size={16} />
                  </>
                )}
              </button>

              <p className="auth-note">
                By continuing, you agree to our{" "}
                <Link href="/terms">Terms of Service</Link> and{" "}
                <Link href="/privacy">Privacy Policy</Link>. We&apos;ll only use
                your email to send the sign-in link and application updates.
              </p>
            </form>
          ) : (
            <form
              onSubmit={handlePassword}
              className="auth-form"
              noValidate
              aria-busy={state === "submitting"}
            >
              {state === "error" && (
                <div
                  id="auth-error"
                  className="auth-error"
                  role="alert"
                  aria-live="assertive"
                >
                  <AlertCircle size={18} />
                  <span>{message}</span>
                </div>
              )}

              <div className="form-field">
                <label htmlFor="email-pw">Email address</label>
                <div className="input-wrapper">
                  <Mail size={18} className="input-icon" />
                  <input
                    id="email-pw"
                    name="email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    autoComplete="email"
                    required
                    aria-invalid={state === "error" || undefined}
                    aria-describedby={
                      state === "error" ? "auth-error" : undefined
                    }
                    disabled={state === "submitting"}
                    className={state === "error" ? "has-error" : ""}
                  />
                </div>
              </div>

              <div className="form-field">
                <label htmlFor="password">Password</label>
                <div className="input-wrapper">
                  <KeyRound size={18} className="input-icon" />
                  <input
                    id="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Your portal password"
                    autoComplete="current-password"
                    required
                    aria-invalid={state === "error" || undefined}
                    aria-describedby={
                      state === "error" ? "auth-error" : undefined
                    }
                    disabled={state === "submitting"}
                    className={state === "error" ? "has-error" : ""}
                  />
                </div>
              </div>

              <button
                type="submit"
                className="button button-blue auth-submit"
                disabled={state === "submitting"}
              >
                {state === "submitting" ? (
                  <>
                    <Loader2 size={18} className="spin" aria-hidden="true" />
                    Signing you in…
                  </>
                ) : (
                  <>
                    Sign in <ArrowUpRight size={16} />
                  </>
                )}
              </button>

              <p className="auth-note">
                Forgot your password? Switch to{" "}
                <button
                  type="button"
                  className="auth-linklike"
                  onClick={() => {
                    setMode("magic");
                    setState("idle");
                    setMessage("");
                  }}
                >
                  Email link
                </button>{" "}
                — signing in by email works as your reset, and you can set a new
                password afterwards.
              </p>
            </form>
          )}

          <div className="auth-footer">
            <button
              type="button"
              className="text-link"
              onClick={() => {
                if (window.history.length > 1) {
                  window.history.back();
                } else {
                  setLocation("/");
                }
              }}
            >
              <ArrowLeft size={14} /> Back
            </button>
          </div>
        </div>
      </div>
    </SiteLayout>
  );
}
