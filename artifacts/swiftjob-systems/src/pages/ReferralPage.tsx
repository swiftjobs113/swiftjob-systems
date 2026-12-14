import { useState, useEffect, useCallback, useRef } from "react";
import { Link } from "wouter";
import {
  Briefcase,
  Clock,
  DollarSign,
  ArrowUpRight,
  ArrowLeft,
  ChevronRight,
  Loader2,
  AlertCircle,
  ShieldCheck,
  Mail,
} from "lucide-react";
import { SiteLayout } from "@/components/site/SiteLayout";
import { analyzeDevice, deviceMeta } from "@/lib/deviceGuard";
import { NextStepFlow, type NextStepConfig } from "@/components/NextStepFlow";
import { trackEvent } from "@/lib/tracking";
import { SUPPORT_EMAIL } from "@/lib/contact";

const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? "";

/** Bounded reveal attempts per fetchRoomLink call: the initial POST plus
 *  retries after server 425 responses. A manual "Try again" in NextStepFlow
 *  starts a fresh bounded loop. */
const MAX_REVEAL_ATTEMPTS = 3;
/** Server clamps the reveal delay to 5–300s; never wait longer than that. */
const MAX_RETRY_AFTER_SECONDS = 300;

interface JobStub {
  slug: string;
  title: string;
}

interface ReferralData {
  referralCode: string;
  fullName: string;
  referredBy: string | null;
  jobTitle: string | null;
  meetingUrl: string | null;
  status: string;
}

interface NextStepPayload {
  backgroundUrl: string;
  roomLink: string;
  delaySeconds: number;
  /** True when a room link will be revealed after the wait (the link itself is
   *  only returned by the reveal endpoint). */
  hasRoomLink?: boolean;
}

type Content = Record<string, string>;

function interpolate(
  template: string,
  name: string,
  position: string,
  code: string,
  referredBy: string,
  hrEmail: string,
): string {
  return template
    .replace(/\{name\}/g, name.split(" ")[0] || name)
    .replace(/\{position\}/g, position)
    .replace(/\{referredBy\}/g, referredBy)
    .replace(/\{code\}/g, code)
    .replace(/\{hrEmail\}/g, hrEmail);
}

export function ReferralPage() {
  const code = (
    window.location.pathname.replace("/referral/", "").replace(/\/$/, "") || ""
  ).toUpperCase();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [referral, setReferral] = useState<ReferralData | null>(null);
  const [content, setContent] = useState<Content>({});
  const [nextStep, setNextStep] = useState<NextStepPayload | null>(null);
  const [tracking, setTracking] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [applyHref, setApplyHref] = useState<string | null>(null);

  // Reveal-retry lifecycle: refs (not state) so a pending 425 wait never
  // re-renders the page or restarts NextStepFlow's countdown effect, and so
  // unmount / flow-close can cancel the wait instead of firing a stray
  // reveal POST afterwards.
  const mountedRef = useRef(true);
  const revealTokenRef = useRef(0);
  const revealSleepRef = useRef<{ timer: number; resolve: () => void } | null>(
    null,
  );

  const cancelRevealSleep = useCallback(() => {
    const pending = revealSleepRef.current;
    if (pending) {
      window.clearTimeout(pending.timer);
      revealSleepRef.current = null;
      pending.resolve();
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      revealTokenRef.current += 1;
      cancelRevealSleep();
    };
  }, [cancelRevealSleep]);

  const waitForReveal = useCallback((ms: number) => {
    return new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => {
        revealSleepRef.current = null;
        resolve();
      }, ms);
      revealSleepRef.current = { timer, resolve };
    });
  }, []);

  /** Record a Continue click (the server's reveal-wait anchor). Best-effort. */
  const recordClick = useCallback(
    async (path?: string) => {
      try {
        const device =
          analyzeDevice().verdict === "mobile" ? "mobile" : "laptop";
        await fetch(`${API_BASE}/api/referrals/${encodeURIComponent(code)}/click`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            device,
            meta: deviceMeta(),
            // Mobile users heading to the job page were redirected, not blocked.
            ...(path ? { path } : {}),
          }),
        });
      } catch {
        /* tracking is best-effort */
      }
    },
    [code],
  );

  const configuredDelaySeconds = nextStep?.delaySeconds ?? 0;

  /**
   * Reveal the room link, honouring the server-side wait: on 425, wait the
   * server-provided retryAfterSeconds (body field, falling back to the
   * Retry-After header) and retry, bounded to MAX_REVEAL_ATTEMPTS POSTs.
   * When the server reports no click anchor — retryAfterSeconds equals the
   * full configured delay (the server sets exactly that when lastClickedAt
   * is missing/unparseable), or an explicit no-click body field if present —
   * re-POST /click once first so the retry has an anchor to wait against.
   * Returns "" on final failure so NextStepFlow surfaces its error UI.
   */
  const fireReveal = useCallback(
    async (
      reportRetryAfter?: (retryAfterSeconds: number) => void,
    ): Promise<string> => {
      const token = ++revealTokenRef.current;
      const isCurrent = () =>
        mountedRef.current && revealTokenRef.current === token;
      let anchorClickRecorded = false;

      for (let attempt = 1; attempt <= MAX_REVEAL_ATTEMPTS; attempt++) {
        if (!isCurrent()) return "";
        let res: Response;
        try {
          res = await fetch(
            `${API_BASE}/api/referrals/${encodeURIComponent(code)}/reveal`,
            { method: "POST" },
          );
        } catch {
          return "";
        }
        if (!isCurrent()) return "";
        if (res.ok) {
          const data = (await res
            .json()
            .catch(() => null)) as { roomLink?: unknown } | null;
          return typeof data?.roomLink === "string" ? data.roomLink : "";
        }
        // Only 425 is retryable here; anything else (or the last attempt)
        // falls through to NextStepFlow's existing error UI.
        if (res.status !== 425 || attempt === MAX_REVEAL_ATTEMPTS) return "";

        const body = (await res
          .json()
          .catch(() => null)) as Record<string, unknown> | null;
        if (!isCurrent()) return "";
        const bodyRetry =
          typeof body?.retryAfterSeconds === "number" &&
          Number.isFinite(body.retryAfterSeconds)
            ? body.retryAfterSeconds
            : Number.NaN;
        const headerRetry = Number.parseInt(
          res.headers.get("Retry-After") ?? "",
          10,
        );
        const retryAfterSeconds = Math.min(
          MAX_RETRY_AFTER_SECONDS,
          Math.max(
            1,
            Math.round(
              Number.isFinite(bodyRetry)
                ? bodyRetry
                : Number.isFinite(headerRetry)
                  ? headerRetry
                  : configuredDelaySeconds || 1,
            ),
          ),
        );

        const serverSaysNoClick =
          body?.clickRequired === true ||
          body?.requiresClick === true ||
          body?.reason === "no_click" ||
          body?.reason === "click_required" ||
          body?.reason === "no_anchor";
        const atFullDelay =
          configuredDelaySeconds > 0 &&
          retryAfterSeconds >= configuredDelaySeconds;
        if (!anchorClickRecorded && (serverSaysNoClick || atFullDelay)) {
          anchorClickRecorded = true;
          await recordClick();
          if (!isCurrent()) return "";
        }

        reportRetryAfter?.(retryAfterSeconds);
        await waitForReveal(retryAfterSeconds * 1000);
        if (!isCurrent()) return "";
      }
      return "";
    },
    [code, configuredDelaySeconds, recordClick, waitForReveal],
  );

  useEffect(() => {
    if (!code) {
      setError("Invalid briefing link.");
      setLoading(false);
      return;
    }
    let cancelled = false;
    fetch(`${API_BASE}/api/referrals/${encodeURIComponent(code)}`)
      .then((res) => {
        if (res.status === 404)
          throw new Error("This briefing could not be found.");
        if (!res.ok)
          throw new Error("Could not load your briefing. Please try again.");
        return res.json();
      })
      .then((data) => {
        if (cancelled) return;
        setReferral(data.referral);
        setContent(data.content || {});
        setNextStep(data.nextStep || null);
        const jobTitle = data.referral?.jobTitle as string | null | undefined;
        // Match the referred position against live openings so candidates
        // without a private room still have somewhere real to apply.
        fetch(`${API_BASE}/api/jobs`)
          .then((res) => (res.ok ? res.json() : { jobs: [] }))
          .then((jobsData) => {
            if (cancelled) return;
            const jobs: JobStub[] = Array.isArray(jobsData.jobs)
              ? jobsData.jobs
              : [];
            const norm = (s: string) =>
              s.toLowerCase().replace(/\s+/g, " ").trim();
            const target = norm(jobTitle ?? "");
            if (!target) return;
            const exact = jobs.find((j) => norm(j.title) === target);
            const partial = exact
              ? null
              : jobs.find(
                  (j) =>
                    norm(j.title).includes(target) ||
                    target.includes(norm(j.title)),
                );
            const matched = exact ?? partial;
            if (matched?.slug) setApplyHref(`/careers/${matched.slug}`);
          })
          .catch(() => {});
        const device =
          analyzeDevice().verdict === "mobile" ? "mobile" : "laptop";
        const body = JSON.stringify({ device, meta: deviceMeta() });
        const attemptVisit = (attemptsLeft: number) => {
          fetch(`${API_BASE}/api/referrals/${encodeURIComponent(code)}/visit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          }).catch(() => {
            if (attemptsLeft > 1) {
              setTimeout(() => attemptVisit(attemptsLeft - 1), 1500);
            }
          });
        };
        attemptVisit(2);
      })
      .catch((err) => {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : "";
          setError(
            message.includes("Unexpected token")
              ? "This briefing is unavailable right now. Please check the link or contact support."
              : message || "Could not load this briefing.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  if (loading) {
    return (
      <SiteLayout title="Loading briefing — SwiftJob">
        <div className="not-found-shell">
          <div
            className="container"
            style={{ textAlign: "center", padding: "140px 0" }}
          >
            <Loader2
              size={40}
              className="spin"
              style={{ margin: "0 auto 20px" }}
            />
            <p style={{ color: "var(--slate-ink)" }}>Loading your briefing…</p>
          </div>
        </div>
      </SiteLayout>
    );
  }

  if (error || !referral) {
    return (
      <SiteLayout title="Briefing Not Found — SwiftJob">
        <div className="not-found-shell">
          <div
            className="container"
            style={{ textAlign: "center", padding: "140px 0" }}
          >
            <AlertCircle
              size={44}
              style={{ margin: "0 auto 20px", color: "#c43b3b" }}
            />
            <h1 style={{ fontSize: "2.4rem", marginBottom: "16px" }}>
              Briefing unavailable
            </h1>
            <p style={{ color: "var(--slate-ink)", marginBottom: "32px" }}>
              {error ||
                "This briefing may have expired or the link may be incorrect."}
            </p>
            <a href={`mailto:${SUPPORT_EMAIL}`} className="button button-blue">
              <Mail size={16} /> Contact support
            </a>
          </div>
        </div>
      </SiteLayout>
    );
  }

  const position = referral.jobTitle ?? "a new role with SwiftJob";
  // The badge stays hidden without a referrer, but interpolated copy always
  // needs an actor — otherwise sentences like "Hi John,  referred you…" render.
  const hasReferrer = Boolean(referral.referredBy?.trim());
  const referredBy = referral.referredBy?.trim() || "";
  const referredByText = referral.referredBy?.trim() || "a member of our team";
  const hrEmail = content.hrEmail || SUPPORT_EMAIL;

  // The Next-step flow runs when the admin has configured a room link
  // (globally or for this referral). Otherwise we keep the previous
  // straight-through behaviour.
  const hasNextStepFlow = Boolean(nextStep && nextStep.hasRoomLink);
  // Candidates without a private room are pointed at the matching job
  // opening (when one exists) instead of a login wall.
  const applyFallback = !hasNextStepFlow && !referral.meetingUrl && !!applyHref;
  const ctaHref = referral.meetingUrl ?? applyHref ?? "/careers";
  const flowCopy = {
    waitTitle: interpolate(content.waitTitle ?? "", referral.fullName, referral.jobTitle ?? "", referral.referralCode, referredBy, hrEmail),
    waitBody: interpolate(content.waitBody ?? "", referral.fullName, referral.jobTitle ?? "", referral.referralCode, referredBy, hrEmail),
    readyTitle: interpolate(content.readyTitle ?? "", referral.fullName, referral.jobTitle ?? "", referral.referralCode, referredBy, hrEmail),
    readyBody: interpolate(content.readyBody ?? "", referral.fullName, referral.jobTitle ?? "", referral.referralCode, referredBy, hrEmail),
    openRoomLabel: interpolate(content.openRoomLabel ?? "", referral.fullName, referral.jobTitle ?? "", referral.referralCode, referredBy, hrEmail),
    roomNote: interpolate(content.roomNote ?? "", referral.fullName, referral.jobTitle ?? "", referral.referralCode, referredBy, hrEmail),
  };

  const handleContinue = async () => {
    if (tracking) return;
    trackEvent("referral_start", { referral: code });
    // Fire tracking (beacon) to the backend regardless of device so the admin
    // is notified of who/when/device. All devices proceed.
    try {
      setTracking(true);
      await recordClick(applyFallback ? "apply-fallback" : undefined);
    } finally {
      setTracking(false);
    }
    if (hasNextStepFlow) {
      setFlowOpen(true);
      return;
    }
    window.location.assign(ctaHref);
  };

  const renderSection = (titleKey: string, bodyKey: string) => {
    const title = content[titleKey] || "";
    const body = content[bodyKey] || "";
    if (!title && !body) return null;
    return (
      <section className="job-section">
        {title && (
          <h2>
            {interpolate(
              title,
              referral.fullName,
              position,
              referral.referralCode,
              referredByText,
              hrEmail,
            )}
          </h2>
        )}
        {body && (
          <p style={{ whiteSpace: "pre-wrap" }}>
            {interpolate(
              body,
              referral.fullName,
              position,
              referral.referralCode,
              referredByText,
              hrEmail,
            )}
          </p>
        )}
      </section>
    );
  };

  return (
    <SiteLayout
      title={content.heroTitle || "You've been referred — SwiftJob"}
      description="A private briefing from SwiftJob."
    >
      {/* Breadcrumb */}
      <div className="job-breadcrumb">
        <div className="container">
          <Link href="/">SwiftJob</Link>
          <ChevronRight size={14} />
          <span>Private briefing</span>
        </div>
      </div>

      {/* Hero */}
      <div className="job-header section-dark">
        <div className="container">
          <div className="job-header-inner">
            <div>
              <span className="job-header-dept">
                {content.heroSubtitle || "A PRIVATE BRIEFING"}
              </span>
              <h1 className="job-header-title">
                {content.heroTitle || "You've been referred"}
              </h1>
              <p
                style={{
                  color: "var(--bp-ui-muted)",
                  fontSize: 15,
                  lineHeight: 1.7,
                  marginTop: 18,
                  maxWidth: 640,
                }}
              >
                {interpolate(
                  content.intro || "",
                  referral.fullName,
                  position,
                  referral.referralCode,
                  referredByText,
                  hrEmail,
                )}
              </p>
              <div className="referral-private-badge">
                <ShieldCheck size={15} /> Private briefing —{" "}
                {referral.referralCode}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Body */}
      <div className="job-body">
        <div className="container">
          <div className="job-layout">
            <div className="job-detail">
              {renderSection("aboutRoleTitle", "aboutRoleBody")}
              {renderSection("roleMetaTitle", "roleMetaBody")}
              {renderSection("whatYouDoTitle", "whatYouDoBody")}
              {renderSection("payTitle", "payBody")}
              {renderSection("howWorksTitle", "howWorksBody")}
              {renderSection("getStartedTitle", "getStartedBody")}
              {renderSection("companyTitle", "companyBody")}

              <section
                className="job-section job-section-eoe"
                style={{ marginTop: 32 }}
              >
                <h2>{content.supportTitle || "Need help?"}</h2>
                <p>
                  {interpolate(
                    content.supportBody ||
                      "If anything isn't responding or you have questions, reach out to HR at {hrEmail}.",
                    referral.fullName,
                    position,
                    referral.referralCode,
                    referredByText,
                    hrEmail,
                  )}
                </p>
                <p>
                  <a href={`mailto:${hrEmail}`} style={{ fontWeight: 700 }}>
                    {hrEmail}
                  </a>
                </p>
              </section>

              {content.securityNote && (
                <p
                  style={{
                    marginTop: 24,
                    fontSize: 13,
                    color: "var(--slate-ink)",
                    opacity: 0.75,
                  }}
                >
                  {interpolate(
                    content.securityNote,
                    referral.fullName,
                    position,
                    referral.referralCode,
                    referredByText,
                    hrEmail,
                  )}
                </p>
              )}
            </div>

            <aside className="job-sidebar">
              <div className="job-sidebar-card">
                <div className="sidebar-dept">SWIFTJOB</div>
                <h3 className="sidebar-title">{position}</h3>
                {hasReferrer && (
                  <span className="referral-referred-by">
                    <ShieldCheck size={13} /> Referred by {referredBy}
                  </span>
                )}
                <div className="sidebar-meta">
                  <div>
                    <Briefcase size={13} />
                    <span>
                      {content.workTypeLabel || "100% remote"}
                    </span>
                  </div>
                  <div>
                    <Clock size={13} />
                    <span>
                      {content.sidebarLaptopNote ||
                        "Fully remote · clear weekly hours"}
                    </span>
                  </div>
                  <div>
                    <DollarSign size={13} />
                    <span>Clear pay &amp; onboarding</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleContinue}
                  disabled={tracking}
                  className="button button-blue sidebar-apply-btn"
                >
                  {tracking ? (
                    <Loader2 size={15} className="spin" />
                  ) : (
                    <ArrowUpRight size={15} />
                  )}
                  {tracking
                    ? "Opening…"
                    : applyFallback
                      ? "Apply for this role"
                      : content.ctaLabel || "Continue to your next step"}
                </button>
                <Link href="/" className="sidebar-back">
                  <ArrowLeft size={13} /> SwiftJob
                </Link>
              </div>
            </aside>
          </div>
        </div>
      </div>

      <div className="sj-sticky-mobile-cta" style={{ zIndex: 40 }}>
        <button
          type="button"
          onClick={handleContinue}
          disabled={tracking}
          className="button button-blue"
          style={{ flex: 1, justifyContent: "center" }}
        >
          {tracking ? (
            <Loader2 size={15} className="spin" />
          ) : (
            <ArrowUpRight size={15} />
          )}
          {tracking
            ? "Opening…"
            : applyFallback
              ? "Apply for this role"
              : content.ctaLabel || "Continue to your next step"}
        </button>
      </div>

      {/* Next-step flow — a transparent wait, then the room link */}
      {hasNextStepFlow && nextStep && (
        <NextStepFlow
          open={flowOpen}
          onClose={() => {
            // Cancel any pending 425 retry wait so no reveal POST fires
            // after the user has closed the flow.
            revealTokenRef.current += 1;
            cancelRevealSleep();
            setFlowOpen(false);
          }}
          config={{ ...nextStep, roomLink: "" }}
          copy={flowCopy}
          fetchRoomLink={fireReveal}
        />
      )}

    </SiteLayout>
  );
}
