import { useState, useEffect } from "react";
import {
  Send,
  Loader2,
  AlertCircle,
  UsersRound,
  Link2,
  Search,
  CheckCircle2,
  Mail,
  X,
} from "lucide-react";
import { handleAdminUnauthorized, isUnauthorized } from "@/lib/adminAuth";
import { adminFetch } from "@/lib/adminApi";
import type { Job } from "@/data/jobs";
import { parseMailRecipients } from "@/lib/mailRecipients";

const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? "";

/** An active job past its expiresAt is not an open destination (EOD expiry). */
function isExpiredJob(expiresAt?: string | null): boolean {
  if (!expiresAt) return false;
  const raw = /^\d{4}-\d{2}-\d{2}$/.test(expiresAt)
    ? `${expiresAt}T23:59:59.999Z`
    : expiresAt;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) && t <= Date.now();
}

interface PickItem {
  id: string;
  name: string;
  email: string | null;
}

interface SendResult {
  email: string;
  created?: boolean;
  sent: boolean;
  code?: string | null;
  error?: string;
}

interface SendResponse {
  sent: number;
  created: number;
  skipped?: number;
  failed: Array<{ email: string; error: string }>;
  results: SendResult[];
}

type MailLocale = "en-US" | "en-GB" | "en-CA" | "en-IE" | "fr-CA";

const MAIL_LOCALE_OPTIONS: Array<{ value: MailLocale; label: string }> = [
  { value: "en-US", label: "English (US)" },
  { value: "en-GB", label: "English (UK)" },
  { value: "en-CA", label: "English (Canada)" },
  { value: "en-IE", label: "English (Ireland)" },
  { value: "fr-CA", label: "French (Canada)" },
];

type SenderProfile = "careers" | "updates" | "hiring";

const SENDER_OPTIONS: Array<{ value: SenderProfile; label: string }> = [
  { value: "updates", label: "SwiftJob Updates — campaigns & referrals" },
  { value: "careers", label: "SwiftJob Careers — sign-in & application mail" },
  { value: "hiring", label: "SwiftJob Hiring — hiring outreach" },
];

const MAIL_LOCALE_STORAGE_KEY = "admin-mail-locale";

function isMailLocale(value: string | null): value is MailLocale {
  return MAIL_LOCALE_OPTIONS.some((option) => option.value === value);
}

function readStoredMailLocale(): MailLocale {
  try {
    const stored = localStorage.getItem(MAIL_LOCALE_STORAGE_KEY);
    if (isMailLocale(stored)) return stored;
  } catch {
    // Storage unavailable (private mode): fall through to the default.
  }
  return "en-US";
}

/**
 * Display-only prefill for the test-send field: reads the email claim the
 * server put in the admin JWT at login. No stats/profile endpoint returns
 * the admin email, and login discards user.email, so this is the only
 * existing source. Never used for authorization — the API verifies the
 * token signature (adminAuth) on every send, and the filled address stays
 * editable in the recipients box for review before sending.
 */
function getEmailClaimFromToken(token: string): string {
  try {
    const payloadPart = token.split(".")[1];
    if (!payloadPart) return "";
    const base64 = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const claim: unknown = JSON.parse(atob(padded));
    const email =
      claim && typeof claim === "object" && "email" in claim
        ? (claim as { email: unknown }).email
        : undefined;
    return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      ? email
      : "";
  } catch {
    return "";
  }
}

interface EmailDeliverySummary {
  generatedAt: string;
  periodDays: number;
  events: Record<string, number>;
  suppressedRecipients: number;
}

export function MailAdmin({ token }: { token: string }) {
  const [recipientsText, setRecipientsText] = useState("");
  const [mode, setMode] = useState<"referral" | "custom">("referral");
  const [referredBy, setReferredBy] = useState("");
  const [jobSlug, setJobSlug] = useState("");
  const [availableJobs, setAvailableJobs] = useState<Job[]>([]);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  // The mail-send schema (workers-api mailSendSchema, zod without .strict())
  // has no locale field, so an unknown "locale" key is stripped server-side.
  // The selection is therefore saved on this device only and deliberately
  // NOT added to the send payload, so sends cannot be rejected or misread.
  const [locale, setLocale] = useState<MailLocale>(readStoredMailLocale);
  const [sender, setSender] = useState<SenderProfile>("updates");
  const [testEmail, setTestEmail] = useState(() => getEmailClaimFromToken(token));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<SendResponse | null>(null);
  const [picking, setPicking] = useState<"contacts" | "referrals" | null>(null);
  const [deliverySummary, setDeliverySummary] = useState<EmailDeliverySummary | null>(null);
  const [deliveryLoading, setDeliveryLoading] = useState(true);
  const [deliveryError, setDeliveryError] = useState("");

  const recipientParse = parseMailRecipients(recipientsText);
  const recipients = recipientParse.recipients;

  useEffect(() => {
    if (mode !== "referral") return;
    let cancelled = false;
    setJobsLoading(true);
    fetch(`${API_BASE}/api/admin/jobs`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (res) => {
        if (isUnauthorized(res)) {
          handleAdminUnauthorized();
          return null;
        }
        if (!res.ok) throw new Error("Failed to load open roles.");
        return (await res.json()) as {
          jobs?: Array<Job & { isActive?: boolean }>;
        };
      })
      .then((data) => {
        if (!cancelled && data) {
          setAvailableJobs(
            (data.jobs ?? []).filter(
              (job) => job.isActive !== false && !isExpiredJob(job.expiresAt),
            ),
          );
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setAvailableJobs([]);
          setError(
            err instanceof Error ? err.message : "Failed to load open roles.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setJobsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode]);

  useEffect(() => {
    let cancelled = false;
    setDeliveryLoading(true);
    setDeliveryError("");
    adminFetch("/api/admin/email-delivery/summary")
      .then((res) => res.json() as Promise<EmailDeliverySummary>)
      .then((summary) => {
        if (!cancelled) setDeliverySummary(summary);
      })
      .catch((err) => {
        if (!cancelled) {
          setDeliveryError(
            err instanceof Error ? err.message : "Delivery summary is unavailable.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setDeliveryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleLocaleChange = (value: string) => {
    if (!isMailLocale(value)) return;
    setLocale(value);
    try {
      localStorage.setItem(MAIL_LOCALE_STORAGE_KEY, value);
    } catch {
      // Storage unavailable: keep the in-memory selection for this visit.
    }
  };

  // Fills (never sends) the recipient list with the admin's own address so
  // the existing send path and pre-send checklist can be reviewed first.
  const fillTestRecipient = () => {
    const parsed = parseMailRecipients(testEmail);
    if (parsed.invalidLines.length > 0 || parsed.recipients.length !== 1) {
      setError("Enter your own valid email address for a test send.");
      return;
    }
    setError("");
    setResult(null);
    setRecipientsText(parsed.recipients[0].email);
  };

  const handleSend = async () => {
    setError("");
    setResult(null);
    if (recipients.length === 0) {
      setError("Enter at least one email address.");
      return;
    }
    if (recipientParse.invalidLines.length > 0) {
      setError(
        `Fix ${recipientParse.invalidLines.length} invalid recipient line${recipientParse.invalidLines.length === 1 ? "" : "s"} before sending.`,
      );
      return;
    }
    if (recipients.length > 100) {
      setError("Maximum 100 recipients per send.");
      return;
    }
    if (mode === "referral" && !jobSlug) {
      setError("Choose an open role before sending a referral invite.");
      return;
    }
    // Custom mode needs a real subject and body — without this the server
    // accepts the request but fails every recipient silently.
    if (mode === "custom") {
      const problems: string[] = [];
      if (!subject.trim()) problems.push("a subject");
      if (!body.trim()) problems.push("a message body");
      if (problems.length) {
        setError(
          `Custom messages need ${problems.join(" and ")} before sending.`,
        );
        return;
      }
    }
    setSending(true);
    try {
      const res = await fetch(`${API_BASE}/api/admin/mail/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          recipients,
          mode,
          sender,
          referredBy: referredBy.trim() || undefined,
          jobSlug: mode === "referral" ? jobSlug : undefined,
          subject: subject.trim() || undefined,
          body,
        }),
      });
      if (isUnauthorized(res)) {
        handleAdminUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as SendResponse | null;
      if (!res.ok)
        throw new Error(
          (data as { error?: string } | null)?.error || "Failed to send mail",
        );
      setResult(data as SendResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send mail");
    } finally {
      setSending(false);
    }
  };

  const duplicateOnly =
    result &&
    result.sent === 0 &&
    result.failed.length > 0 &&
    result.failed.every((item) => item.error === "Already sent");

  // Summary of the checks handleSend already enforces, shown earlier so
  // problems are visible before the admin presses Send; Send is disabled
  // while any required check fails so the button never contradicts it.
  const checklist: Array<{ ok: boolean; label: string }> = [
    {
      ok:
        recipients.length > 0 &&
        recipients.length <= 100 &&
        recipientParse.invalidLines.length === 0,
      label: `${recipients.length} of 100 recipients${
        recipientParse.invalidLines.length > 0
          ? ` — ${recipientParse.invalidLines.length} invalid line${recipientParse.invalidLines.length === 1 ? "" : "s"} to fix`
          : ""
      }`,
    },
    ...(mode === "referral"
      ? [
          {
            ok: Boolean(jobSlug),
            label: jobSlug ? "Open role selected" : "Choose an open role",
          },
        ]
      : [
          {
            ok: Boolean(subject.trim()),
            label: subject.trim() ? "Subject present" : "Subject missing",
          },
          {
            ok: Boolean(body.trim()),
            label: body.trim()
              ? "Message body present"
              : "Message body missing",
          },
        ]),
    {
      ok: true,
      label:
        "Outreach unsubscribe attached automatically (List-Unsubscribe)",
    },
    {
      ok: true,
      label: `Language ${locale} — saved on this device only for now`,
    },
  ];

  return (
    <>
      <div className="admin-header-bar">
        <h1 className="admin-title">Send mail</h1>
        <span className="admin-count">
          {recipients.length} recipient{recipients.length === 1 ? "" : "s"}
        </span>
      </div>

      <section className="admin-panel" aria-labelledby="email-delivery-title">
        <h2 id="email-delivery-title" className="admin-panel-title">
          Email delivery · last 30 days
        </h2>
        {deliveryLoading ? (
          <p className="admin-panel-hint">Loading provider delivery events…</p>
        ) : deliveryError ? (
          <p className="admin-panel-hint" role="status">
            Delivery tracking is not available yet. {deliveryError}
          </p>
        ) : deliverySummary ? (
          <>
            <div className="admin-stats-grid">
              <div className="admin-stat-card"><Mail size={18} /><span>Accepted by Resend</span><strong>{deliverySummary.events["email.sent"] ?? 0}</strong></div>
              <div className="admin-stat-card"><CheckCircle2 size={18} /><span>Delivered to mail server</span><strong>{deliverySummary.events["email.delivered"] ?? 0}</strong></div>
              <div className="admin-stat-card"><AlertCircle size={18} /><span>Permanent bounces</span><strong>{deliverySummary.events["email.bounced"] ?? 0}</strong></div>
              <div className="admin-stat-card"><AlertCircle size={18} /><span>Spam complaints</span><strong>{deliverySummary.events["email.complained"] ?? 0}</strong></div>
              <div className="admin-stat-card"><Loader2 size={18} /><span>Delayed</span><strong>{deliverySummary.events["email.delivery_delayed"] ?? 0}</strong></div>
              <div className="admin-stat-card"><X size={18} /><span>Failed or suppressed</span><strong>{(deliverySummary.events["email.failed"] ?? 0) + (deliverySummary.events["email.suppressed"] ?? 0)}</strong></div>
              <div className="admin-stat-card"><UsersRound size={18} /><span>Suppressed addresses</span><strong>{deliverySummary.suppressedRecipients}</strong></div>
            </div>
            <p className="admin-panel-hint">
              “Delivered” means the receiving mail server accepted the message; it does not confirm inbox placement. Counts are provider events, not a spam-folder guarantee.
            </p>
          </>
        ) : (
          <p className="admin-panel-hint">No delivery events are available yet.</p>
        )}
      </section>

      {error && (
        <div className="admin-alert">
          <AlertCircle size={18} />
          <span>{error}</span>
        </div>
      )}

      <div className="mail-layout">
        <div className="mail-compose">
          <div className="admin-panel">
            <h3 className="admin-panel-title">Recipients</h3>
            <p className="admin-panel-hint">
              One recipient per line — email, &quot;Name &lt;email&gt;&quot;, or
              &quot;Name email&quot;. You can also pick people from your database.
            </p>
            <textarea
              value={recipientsText}
              onChange={(e) => setRecipientsText(e.target.value)}
              placeholder={"name@example.com\nJane Smith <jane@example.com>"}
              rows={6}
              aria-label="Email recipients, one per line"
              className="filter-input admin-input mail-recipient-input"
            />
            {recipientParse.invalidLines.length > 0 && (
              <div className="mail-recipient-validation invalid" role="alert">
                <strong>
                  {recipientParse.invalidLines.length} invalid line
                  {recipientParse.invalidLines.length === 1 ? "" : "s"} — sending is disabled until corrected.
                </strong>
                <ul>
                  {recipientParse.invalidLines.slice(0, 4).map((line, index) => (
                    <li key={`${index}-${line}`}>{line}</li>
                  ))}
                  {recipientParse.invalidLines.length > 4 && (
                    <li>And {recipientParse.invalidLines.length - 4} more.</li>
                  )}
                </ul>
              </div>
            )}
            {recipientParse.duplicateEmails.length > 0 && (
              <p className="mail-recipient-validation duplicate" role="status">
                {recipientParse.duplicateEmails.length} duplicate address
                {recipientParse.duplicateEmails.length === 1 ? "" : "es"} will be sent only once.
              </p>
            )}
            {recipients.length > 100 && (
              <p className="mail-recipient-validation invalid" role="alert">
                The limit is 100 unique recipients per send. Remove at least {recipients.length - 100}.
              </p>
            )}
            <div className="mail-pick-actions">
              <button
                className="button button-outline button-sm"
                onClick={() => setPicking("contacts")}
              >
                <UsersRound size={15} /> Add from contacts
              </button>
              <button
                className="button button-outline button-sm"
                onClick={() => setPicking("referrals")}
              >
                <Link2 size={15} /> Add from referrals
              </button>
            </div>
            {recipients.length > 0 && (
              <div className="recipient-chips">
                {recipients.slice(0, 8).map((r) => (
                  <span key={r.email} className="recipient-chip">
                    {r.fullName ? `${r.fullName} <${r.email}>` : r.email}
                  </span>
                ))}
                {recipients.length > 8 && (
                  <span className="recipient-chip recipient-chip-more">
                    +{recipients.length - 8} more in the list above
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="admin-panel">
            <h3 className="admin-panel-title">Message</h3>
            <p className="admin-panel-hint" role="status">
              Choose who this mail is sent from. Updates (the{" "}
              <code>news.</code> subdomain) is the safe default for referrals
              and campaigns — its reputation is separate, so bulk mail can
              never hurt sign-in or application emails. Use Careers only for
              account-related messages. Every send still suppresses
              unsubscribed, hard-bounced and complaining addresses
              automatically.
            </p>
            <div className="mb-3">
              <label className="admin-field-label" htmlFor="mail-sender">
                Send from
              </label>
              <select
                id="mail-sender"
                value={sender}
                onChange={(e) => setSender(e.target.value as SenderProfile)}
                className="filter-input admin-input"
              >
                {SENDER_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="mb-3">
              <label className="admin-field-label" htmlFor="mail-locale">
                Message language
              </label>
              <select
                id="mail-locale"
                value={locale}
                onChange={(e) => handleLocaleChange(e.target.value)}
                className="filter-input admin-input"
              >
                {MAIL_LOCALE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label} ({option.value})
                  </option>
                ))}
              </select>
              <p className="admin-panel-hint">
                Template localization coming with backend support — this
                choice is saved on this device only and is not sent with
                the message yet.
              </p>
            </div>
            <div className="mail-mode-toggle">
              <button
                className={`mail-mode-btn${mode === "referral" ? " active" : ""}`}
                onClick={() => setMode("referral")}
              >
                Referral invite
              </button>
              <button
                className={`mail-mode-btn${mode === "custom" ? " active" : ""}`}
                onClick={() => setMode("custom")}
              >
                Custom message
              </button>
            </div>

            {mode === "referral" ? (
              <>
                <p className="admin-panel-hint">
                  Each recipient gets their own private referral link and the
                  branded briefing email. Anyone without a referral yet is
                  created automatically.
                </p>
                <div className="grid md:grid-cols-2 gap-4">
                  <div className="mb-1">
                    <label className="admin-field-label">
                      Referrer name <span className="opt">(optional)</span>
                    </label>
                    <input
                      value={referredBy}
                      onChange={(e) => setReferredBy(e.target.value)}
                      placeholder="e.g. Tracy Miller"
                      className="filter-input admin-input"
                    />
                  </div>
                  <div className="mb-1">
                    <label className="admin-field-label">
                      Job for this invitation <span className="req">*</span>
                    </label>
                    <select
                      required
                      value={jobSlug}
                      onChange={(e) => setJobSlug(e.target.value)}
                      disabled={jobsLoading}
                      className="filter-input admin-input"
                    >
                      <option value="">
                        {jobsLoading ? "Loading open roles…" : "Select an open role"}
                      </option>
                      {availableJobs.map((job) => (
                        <option key={job.slug} value={job.slug}>
                          {job.title}
                        </option>
                      ))}
                    </select>
                    <p className="admin-panel-hint">
                      The selected open role is saved with the referral and used
                      in the invitation email.
                    </p>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="mb-3">
                  <label className="admin-field-label">
                    Subject <span className="req">*</span>
                  </label>
                  <input
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    placeholder="Your message subject"
                    className="filter-input admin-input"
                  />
                </div>
                <div className="mb-3">
                  <label className="admin-field-label">
                    Message <span className="req">*</span>
                  </label>
                  <textarea
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    rows={7}
                    placeholder="Write your message here. One paragraph per blank line."
                    className="filter-input admin-input"
                  />
                </div>
                <div className="mb-3">
                  <label className="admin-field-label" htmlFor="mail-test-email">
                    Test send
                  </label>
                  <p className="admin-panel-hint">
                    “Send test to me” replaces the recipient list with your
                    own address only — nothing is sent until you review the
                    message and press Send below. In referral mode a test
                    would create a referral record, so test sends use a
                    custom message.
                  </p>
                  <div
                    style={{
                      display: "flex",
                      gap: 8,
                      alignItems: "flex-start",
                      flexWrap: "wrap",
                    }}
                  >
                    <input
                      id="mail-test-email"
                      type="email"
                      value={testEmail}
                      onChange={(e) => setTestEmail(e.target.value)}
                      placeholder="Your own email address"
                      aria-label="Your email address for a test send"
                      className="filter-input admin-input"
                      style={{ flex: "1 1 220px", minWidth: 0 }}
                    />
                    <button
                      type="button"
                      className="button button-outline button-sm"
                      onClick={fillTestRecipient}
                      disabled={sending || !testEmail.trim()}
                    >
                      <Mail size={15} /> Send test to me
                    </button>
                  </div>
                </div>
              </>
            )}

            <div aria-label="Pre-send checklist" style={{ marginTop: 8 }}>
              <p className="admin-panel-hint" style={{ marginBottom: 6 }}>
                Before you send
              </p>
              <ul
                style={{
                  listStyle: "none",
                  margin: 0,
                  padding: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                {checklist.map((item) => (
                  <li
                    key={item.label}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      fontSize: 13,
                    }}
                  >
                    <span
                      style={{
                        color: item.ok ? "#49634B" : "#9f2d27",
                        display: "inline-flex",
                        flexShrink: 0,
                      }}
                    >
                      {item.ok ? (
                        <CheckCircle2 size={14} />
                      ) : (
                        <AlertCircle size={14} />
                      )}
                    </span>
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="mail-send-row">
              <button
                onClick={handleSend}
                disabled={
                  sending ||
                  recipients.length === 0 ||
                  recipientParse.invalidLines.length > 0 ||
                  recipients.length > 100 ||
                  checklist.some((item) => !item.ok)
                }
                className="button button-blue"
              >
                {sending ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  <Send size={16} />
                )}{" "}
                {sending
                  ? " Sending…"
                  : `Send to ${recipients.length} recipient${recipients.length === 1 ? "" : "s"}`}
              </button>
            </div>
          </div>
        </div>

        {result && (
          <div className="admin-panel mail-result">
            <h3 className="admin-panel-title">
              {result.failed.length === 0 && !(result.skipped ?? 0) ? (
                <>
                  <CheckCircle2 size={16} /> Delivery result
                </>
              ) : (
                <>
                  <AlertCircle size={16} /> Delivery result —{" "}
                  {result.sent === 0
                    ? duplicateOnly
                      ? "no new messages sent"
                      : "nothing was sent"
                    : "partially delivered"}
                </>
              )}
            </h3>
            <p>
              <strong>{result.sent}</strong> delivered ·{" "}
              <strong>{result.created}</strong> referral
              {result.created === 1 ? "" : "s"} created ·{" "}
              <strong>{result.failed.length}</strong> failed
              {(result.skipped ?? 0) > 0 && (
                <>
                  {" "}· <strong>{result.skipped}</strong> not sent (daily
                  send limit)
                </>
              )}
            </p>
            {result.results.length > 0 && (
              <ul className="mail-result-list">
                {result.results.map((r) => (
                  <li key={r.email}>
                    <span
                      className={`mail-result-dot ${r.sent ? "ok" : "fail"}`}
                    />
                    <span>
                      {r.email}
                      {r.created && (
                        <span className="mail-result-tag">new referral</span>
                      )}
                      {r.code && (
                        <span className="mail-result-tag">{r.code}</span>
                      )}
                    </span>
                    {r.error && (
                      <span className="mail-result-error">
                        {r.error === "Already sent"
                          ? "Already sent — duplicate invitation prevented"
                          : r.error}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {picking && (
        <PickerModal
          token={token}
          source={picking}
          onClose={() => setPicking(null)}
          onAdd={(items) => {
            const seen = new Set(
              parseMailRecipients(recipientsText).recipients.map((r) => r.email),
            );
            const additions = items
              .filter((i) => i.email && !seen.has(i.email.toLowerCase()))
              .map((i) => `${i.name} <${i.email}>`);
            setRecipientsText((prev) => {
              const next = prev.trim();
              return next
                ? `${next}\n${additions.join("\n")}`
                : additions.join("\n");
            });
            setPicking(null);
          }}
        />
      )}
    </>
  );
}

const PICKER_PAGE_SIZE = 100;

// Contacts "Load more" must key off the server page count, not the
// email-filtered item count: `pagination.total` counts every contact and
// the picker drops rows without an email, so comparing filtered length to
// total never terminates when some contacts lack an email. Fallbacks (only
// if the server omits its totals) compare raw rows received — before the
// email filter — against total, then against a full page.
function pickerHasMore(
  source: "contacts" | "referrals",
  data: unknown,
  currentPage: number,
  receivedOnPage: number,
  receivedSoFar: number,
): boolean {
  if (source !== "contacts") return false;
  const record = (data ?? {}) as {
    pagination?: { total?: unknown; totalPages?: unknown };
    total?: unknown;
    totalPages?: unknown;
  };
  const totalPages = record.pagination?.totalPages ?? record.totalPages;
  if (totalPages != null) {
    const parsed = Number(totalPages);
    if (Number.isFinite(parsed)) return currentPage < parsed;
  }
  const total = record.pagination?.total ?? record.total;
  if (total != null) {
    const parsed = Number(total);
    if (Number.isFinite(parsed)) return receivedSoFar < parsed;
  }
  return receivedOnPage >= PICKER_PAGE_SIZE;
}

function PickerModal({
  token,
  source,
  onClose,
  onAdd,
}: {
  token: string;
  source: "contacts" | "referrals";
  onClose: () => void;
  onAdd: (items: PickItem[]) => void;
}) {
  const [items, setItems] = useState<PickItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [page, setPage] = useState(1);
  const [receivedCount, setReceivedCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    // The referrals endpoint has no pagination: it returns the full list
    // with no pagination total, so page/limit only apply to contacts and
    // "Load more" only ever applies there.
    fetch(
      `${API_BASE}/api/admin/${source}${source === "contacts" ? `?page=1&limit=${PICKER_PAGE_SIZE}` : ""}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    )
      .then((res) => {
        if (isUnauthorized(res)) {
          handleAdminUnauthorized();
          return null;
        }
        if (!res.ok) throw new Error("Failed to load list");
        return res.json();
      })
      .then((data) => {
        if (cancelled || !data) return;
        const rows = source === "contacts" ? data.contacts : data.referrals;
        const received = Array.isArray(rows) ? rows.length : 0;
        const mapped: PickItem[] = (Array.isArray(rows) ? rows : [])
          .filter((r) => r.email)
          .map((r) => ({
            id: r.id,
            name: r.fullName || r.email,
            email: r.email,
          }));
        setItems(mapped);
        setPage(1);
        setReceivedCount(received);
        setHasMore(pickerHasMore(source, data, 1, received, received));
      })
      .catch(() => {
        if (!cancelled) setError("Failed to load list");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, source]);

  const loadMore = async () => {
    // Referrals are unpaginated (pickerHasMore gates them off), so this only runs for contacts.
    if (source !== "contacts") return;
    setLoadingMore(true);
    setError("");
    try {
      const res = await fetch(
        `${API_BASE}/api/admin/${source}?page=${page + 1}&limit=${PICKER_PAGE_SIZE}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (isUnauthorized(res)) {
        handleAdminUnauthorized();
        return;
      }
      if (!res.ok) throw new Error("Failed to load more");
      const data = await res.json();
      const rows = data.contacts;
      const received = Array.isArray(rows) ? rows.length : 0;
      const mapped: PickItem[] = (Array.isArray(rows) ? rows : [])
        .filter((r) => r.email)
        .map((r) => ({
          id: r.id,
          name: r.fullName || r.email,
          email: r.email,
        }));
      const next = [
        ...items,
        ...mapped.filter((m) => !items.some((i) => i.id === m.id)),
      ];
      const nextReceived = receivedCount + received;
      setItems(next);
      setPage((p) => p + 1);
      setReceivedCount(nextReceived);
      setHasMore(
        pickerHasMore(source, data, page + 1, received, nextReceived),
      );
    } catch {
      setError("Failed to load more");
    } finally {
      setLoadingMore(false);
    }
  };

  const filtered = items.filter((i) => {
    const q = searchInput.toLowerCase();
    if (!q) return true;
    return (
      i.name.toLowerCase().includes(q) ||
      (i.email ?? "").toLowerCase().includes(q)
    );
  });

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content shortlist-modal picker-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <h2>
              {source === "contacts"
                ? "Add from contacts"
                : "Add from referrals"}
            </h2>
            <span className="modal-position">
              {items.length} with email · {filtered.filter((i) => selected.has(i.id)).length} selected
            </span>
          </div>
          <button onClick={onClose} className="modal-close" aria-label="Close">
            <X size={20} />
          </button>
        </div>
        <div className="modal-body">
          <div className="search-wrapper" style={{ marginBottom: 12 }}>
            <Search size={18} />
            <input
              type="search"
              placeholder="Search by name or email..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              className="filter-input"
            />
          </div>
          {error && (
            <div className="admin-alert">
              <AlertCircle size={16} />
              <span>{error}</span>
            </div>
          )}
          {loading ? (
            <div className="admin-loading" style={{ padding: 30 }}>
              <Loader2 size={26} className="animate-spin" />
              <p>Loading…</p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="admin-empty">
              <Mail size={36} />
              <p>No {source} with an email address found.</p>
            </div>
          ) : (
            <div className="picker-list">
              {filtered.map((i) => (
                <label key={i.id} className="picker-row">
                  <input
                    type="checkbox"
                    checked={selected.has(i.id)}
                    onChange={() => toggle(i.id)}
                  />
                  <div className="picker-info">
                    <div className="picker-name">{i.name}</div>
                    <div className="picker-email">{i.email}</div>
                  </div>
                </label>
              ))}
            </div>
          )}
          {hasMore && !loading && (
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="button button-sm button-outline picker-load-more"
            >
              {loadingMore ? (
                <Loader2 size={15} className="animate-spin" />
              ) : (
                <UsersRound size={15} />
              )}
              {loadingMore ? " Loading…" : " Load more"}
            </button>
          )}
        </div>
        <div className="modal-footer">
          <div className="modal-status-row">
            <button
              type="button"
              onClick={onClose}
              className="button button-sm button-outline"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={filtered.filter((i) => selected.has(i.id)).length === 0}
              onClick={() => onAdd(filtered.filter((i) => selected.has(i.id)))}
              className="button button-blue"
            >
              <UsersRound size={15} /> Add{" "}
              {filtered.filter((i) => selected.has(i.id)).length} to recipients
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
