import { Hono } from "hono";
import { cors } from "hono/cors";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";

import { applicationService } from "./services/applications";
import { jobService, ValidationError } from "./services/jobs";
import { authService } from "./services/auth";
import {
  emailService,
  getSupportMailbox,
  getPublicSiteUrl,
} from "./services/email";
import { emailUnsubscribeService } from "./services/emailUnsubscribe";
import { emailDeliveryService, readBoundedRequestBody } from "./services/emailDelivery";
import { storageService } from "./services/storage";
import { campaignService } from "./services/campaigns";
import {
  assessmentRepository,
  trackForDepartment,
  assessmentBlurbForJob,
  assessmentQuestionCount,
  assessmentTitleForJob,
  typingCheckRequiredForRole,
  type AssessmentResult,
} from "./services/assessments";
import { canAccessRoleAssessment } from "./services/assessmentAccess";
import {
  matchesAdminLoginIdentifier,
  matchesAdminPassword,
} from "./services/adminLogin";
import { gradeAssessment, normalizeAssessmentResponses, sanitizeTyping } from "./services/assessmentAnswerKey";
import {
  techCheckService,
  TechCheckAlreadyCompletedError,
  TechCheckAlreadyRunningError,
  TechCheckNotAvailableError,
  isUsableTechCheckReport,
} from "./services/techcheck";
import {
  CHECKER_LAUNCHER_R2_KEY,
  CHECKER_LAUNCHER_SHA256,
  CHECKER_MSI_R2_KEY,
  CHECKER_MSI_SHA256,
  MAX_CHECKER_LAUNCHER_BYTES,
  MAX_CHECKER_MSI_BYTES,
  buildWindowsBundleBatch,
  buildWindowsBundleFooter,
  buildSingleFileZip,
  sha256Hex,
} from "./services/techcheckPackage";
import {
  referralService,
  publicReferralUrl,
} from "./services/referrals";
import { verifySchemaOnce } from "./services/schema";
import {
  matchesMeetingDownloadSecret,
  meetingDownloadEventSchema,
} from "./services/meetingDownloadEvents";
import { initEnv, getEnv } from "./config";
import type { Env } from "./env";
import type { ApplicationStatus } from "./schema";
import {
  applicationRepository,
  contactRepository,
  referralRepository,
  footprintRepository,
  activityRepository,
  campaignRepository,
  candidateRepository,
  savedJobsRepository,
  type FootprintSummary,
} from "./repositories";
import type { Application } from "./schema";
import { getDb } from "./db";
import { analyticsEvents } from "./schema";
import { desc, gte, sql } from "drizzle-orm";
import { normalizeApplicationAnswers } from "../../shared/application-questions";

type Variables = {
  user: { id: string; email: string; role: string };
};

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

app.use("*", async (c, next) => {
  initEnv(c.env);
  await next();
});

// Never log full URLs: sign-in and technical-check URLs contain bearer secrets.
app.use("*", async (c, next) => {
  await next();
  console.log({ method: c.req.method, status: c.res.status }, "API request completed");
});

function getCorsOrigin(): string {
  try {
    return getEnv().FRONTEND_URL;
  } catch {
    return "https://swiftjob.online";
  }
}

const corsOptions = {
  origin: (origin: string | undefined) => {
    if (!origin) return "*";
    const allowed: string[] = [getCorsOrigin()];
    if (allowed.includes(origin)) return origin;
    return "";
  },
  allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
};
app.use("*", cors(corsOptions));

// Apply response hardening at the API boundary. Keeping these headers in one
// middleware prevents individual handlers from accidentally omitting them.
app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  if (!c.res.headers.has("Referrer-Policy")) {
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  }
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (new URL(c.req.url).protocol === "https:") {
    c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (c.req.path.startsWith("/api/")) {
    c.header("Cache-Control", "no-store");
  }
});

// Verify the migration-owned schema after the CORS and response-hardening
// middleware so even a controlled 503 carries the same boundary headers.
app.use("*", async (c, next) => {
  try {
    await verifySchemaOnce();
    await next();
  } catch (err) {
    console.error({ err }, "Required database schema is unavailable");
    return c.json({ error: "Service temporarily unavailable" }, 503);
  }
});

// Rate limiting (simple in-memory for Workers)
const rateLimits = new Map<string, { count: number; reset: number }>();

// Opportunistic eviction of expired limiter entries. The old code only ever
// overwrote the same key on expiry, so one-off keys (per-email checks, per-IP
// buckets) accumulated for the life of the isolate. A sweep runs at most once
// per interval and only once the map is large, and it inspects a capped
// number of entries per sweep, so ordinary calls stay O(1) and a sweep call
// does bounded work instead of a full-map scan on every request.
const RATE_LIMIT_SWEEP_THRESHOLD = 1000;
const RATE_LIMIT_SWEEP_INTERVAL_MS = 60 * 1000;
const RATE_LIMIT_SWEEP_MAX_INSPECT = 5000;
const RATE_LIMIT_HARD_CAP = 10000;
const RATE_LIMIT_HARD_CAP_TARGET = 8000;
let lastRateLimitSweepAt = 0;

// Hard size cap, independent of the timed expiry sweep: distinct-key
// flooding (unexpired entries) cannot grow the map without limit between
// sweeps. Oldest-inserted entries (Map iteration order) are evicted first
// down to the target size; an evicted bucket simply restarts its count on
// its next hit.
function evictOldestRateLimitsIfOversized(): void {
  if (rateLimits.size < RATE_LIMIT_HARD_CAP) return;
  let excess = rateLimits.size - RATE_LIMIT_HARD_CAP_TARGET;
  for (const key of rateLimits.keys()) {
    if (excess <= 0) break;
    rateLimits.delete(key);
    excess--;
  }
}

function sweepExpiredRateLimits(now: number): void {
  evictOldestRateLimitsIfOversized();
  if (rateLimits.size < RATE_LIMIT_SWEEP_THRESHOLD) return;
  if (now - lastRateLimitSweepAt < RATE_LIMIT_SWEEP_INTERVAL_MS) return;
  lastRateLimitSweepAt = now;
  let inspected = 0;
  for (const [key, entry] of rateLimits) {
    if (++inspected > RATE_LIMIT_SWEEP_MAX_INSPECT) break;
    if (now > entry.reset) rateLimits.delete(key);
  }
}

// Buckets are NAMED, never derived from c.req.path: path-based keys gave every
// distinct parameter value (e.g. each referral code) its own budget, making
// per-code brute force effectively unlimited.
function rateLimit(
  max: number,
  windowMs: number,
  message: string,
  bucket = "api",
  keyFor?: (c: any) => string,
) {
  return async (c: any, next: any) => {
    const ip = c.req.header("cf-connecting-ip") || "unknown";
    const key = keyFor ? keyFor(c) : `${bucket}:${ip}`;
    const now = Date.now();
    sweepExpiredRateLimits(now);
    const limit = rateLimits.get(key);

    if (!limit || now > limit.reset) {
      rateLimits.set(key, { count: 1, reset: now + windowMs });
      return next();
    }

    if (limit.count >= max) {
      return c.json({ error: message }, 429);
    }

    limit.count++;
    return next();
  };
}

// Inline per-key check (e.g. per-email) once the request body has been parsed.
function checkRateLimit(
  key: string,
  max: number,
  windowMs: number,
  message: string,
): boolean {
  const now = Date.now();
  sweepExpiredRateLimits(now);
  const limit = rateLimits.get(key);
  if (!limit || now > limit.reset) {
    rateLimits.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  if (limit.count >= max) {
    return false;
  }
  limit.count++;
  return true;
}

// Parse a JSON body, returning null on malformed or oversized input so
// callers can answer 400 instead of letting the syntax error (or an
// unbounded body) surface as a generic 500 / memory risk. Bodies are
// streamed through readBoundedRequestBody, which rejects over-limit input
// before it is buffered. Default cap is 64 KB; only the admin bulk-import
// routes pass a larger explicit cap. The Resend webhook and unsubscribe
// POST do not use this helper (they already enforce their own bounds),
// and the multipart application route never uses it.
async function parseJson(
  c: any,
  maxBytes: number = 64 * 1024,
): Promise<any> {
  try {
    const text = await readBoundedRequestBody(c.req.raw, maxBytes);
    const body = JSON.parse(text);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return null;
    }
    return body;
  } catch {
    return null;
  }
}

// Fail-closed Turnstile gate: only an explicit development, test or staging
// NODE_ENV disables the secret requirement (wrangler.toml sets NODE_ENV=
// production as a [vars] binding, read via getEnv()/c.env, and
// nodejs_compat may also mirror it into process.env). Production, unset,
// empty or unrecognized values all fail closed, so a dropped or mistyped
// binding cannot silently turn the bot checks off. Values are normalized
// (trim + lowercase) before comparison.
const TURNSTILE_FAIL_OPEN_ENVIRONMENTS = new Set([
  "development",
  "test",
  "staging",
]);

function normalizeNodeEnv(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function mustFailClosedWithoutTurnstileSecret(c?: any): boolean {
  let nodeEnv: string | null = null;
  try {
    nodeEnv = normalizeNodeEnv(
      (getEnv() as Env & { NODE_ENV?: unknown }).NODE_ENV ?? c?.env?.NODE_ENV,
    );
  } catch {
    // Env not initialized yet; fall through to the process.env probe.
  }
  nodeEnv ??= normalizeNodeEnv(
    (
      globalThis as unknown as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process?.env?.NODE_ENV,
  );
  return nodeEnv === null || !TURNSTILE_FAIL_OPEN_ENVIRONMENTS.has(nodeEnv);
}

// Cloudflare Turnstile verification. Returns true when either no secret is
// configured in an explicitly non-production environment (verification
// disabled) or the provided token passes siteverify. When a secret IS
// configured, a missing/invalid token is rejected. In production (and when
// NODE_ENV is unset or unrecognized) a missing secret FAILS CLOSED instead:
// silently running the magic-link and admin-login routes without bot checks
// is worse than refusing them, and the misconfiguration is logged loudly
// (never the secret or the client token). Both callers already map a false
// result to a 400 "Security check failed" response.
async function verifyTurnstile(
  token: string | undefined,
  c: any,
): Promise<boolean> {
  const secret = getEnv().TURNSTILE_SECRET_KEY;
  if (!secret) {
    if (mustFailClosedWithoutTurnstileSecret(c)) {
      console.error(
        { route: c?.req?.path },
        "TURNSTILE_SECRET_KEY is not configured; failing closed",
      );
      return false;
    }
    return true;
  }
  if (!token) {
    return false;
  }
  const ip = c.req.header("cf-connecting-ip") || "";
  const body = new URLSearchParams({
    secret,
    response: token,
    remoteip: ip,
  });
  try {
    const res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", body },
    );
    const data: { success?: boolean } = await res.json();
    return data.success === true;
  } catch (err) {
    console.error({ err }, "Turnstile verification failed");
    return false;
  }
}

const apiLimiter = rateLimit(
  100,
  15 * 60 * 1000,
  "Too many requests, please try again later",
  "api",
);
// Status polling is intentionally isolated from the general API budget. The
// active candidate page polls every five seconds during the ten-minute install
// window, so the normal 100-request limit would otherwise expire valid checks.
const techCheckStatusLimiter = rateLimit(
  300,
  15 * 60 * 1000,
  "Too many status checks, please wait before retrying",
  "tech-check-status",
  (c) =>
    `tech-check-status:${c.req.header("cf-connecting-ip") || "unknown"}:${c.req.path}`,
);
// Public landing reads (stats/activity) get their own generous budget so a
// shared egress IP cannot silently starve the landing page's live numbers.
const publicReadLimiter = rateLimit(
  300,
  15 * 60 * 1000,
  "Too many requests, please try again later",
  "public-read",
  (c) =>
    `public-read:${c.req.header("cf-connecting-ip") || "unknown"}:${c.req.path}`,
);
// Mailbox providers may submit one-click unsubscribe requests from shared
// egress IPs, so give this public action its own generous but bounded budget.
const emailUnsubscribeLimiter = rateLimit(
  500,
  15 * 60 * 1000,
  "Too many email preference requests. Please try again later.",
  "email-unsubscribe",
);
const resendWebhookLimiter = rateLimit(
  1000,
  15 * 60 * 1000,
  "Webhook request limit exceeded",
  "resend-webhook",
);
const applicationLimiter = rateLimit(
  10,
  60 * 60 * 1000,
  "Too many applications submitted, please try again later",
  "apply",
);
const contactLimiter = rateLimit(
  20,
  60 * 60 * 1000,
  "Too many messages submitted, please try again later",
  "contact",
);
// NOTE: applied once at the route handler - a route-level AND global
// registration would consume two budget slots per request.
const magicLinkLimiter = rateLimit(
  5,
  15 * 60 * 1000,
  "Too many sign-in attempts, please try again later",
  "magic",
);
const adminLoginLimiter = rateLimit(
  10,
  15 * 60 * 1000,
  "Too many login attempts, please try again later",
  "login",
);
const referralClickLimiter = rateLimit(
  20,
  15 * 60 * 1000,
  "Too many requests, please try again later",
  "referral",
);
const campaignVisitLimiter = rateLimit(
  40,
  60_000,
  "Too many requests. Please try again shortly.",
  "campaign-visit",
);
const meetingDownloadEventLimiter = rateLimit(
  120,
  15 * 60 * 1000,
  "Too many download events. Please try again later.",
  "meeting-download-event",
);

app.use("/api/*", async (c, next) => {
  const path = c.req.path;
  const isTechCheckStatus =
    path === "/api/tech-check/application-status" ||
    /^\/api\/tech-check\/status\/[a-f0-9]{48}$/i.test(path);
  if (path === "/api/email/unsubscribe") {
    return emailUnsubscribeLimiter(c, next);
  }
  if (path === "/api/webhooks/resend") {
    return resendWebhookLimiter(c, next);
  }
  if (path === "/api/download-events") {
    return meetingDownloadEventLimiter(c, next);
  }
  if (path === "/api/public-stats" || path === "/api/public-activity") {
    return publicReadLimiter(c, next);
  }
  return isTechCheckStatus ? techCheckStatusLimiter(c, next) : apiLimiter(c, next);
});
app.use("/api/applications", applicationLimiter);
app.use("/api/contact", contactLimiter);

// Health check
app.get("/api/healthz", (c) =>
  c.json({ status: "ok", timestamp: new Date().toISOString() }),
);

// This server-to-server endpoint records only an anonymous platform category,
// country-level location, and routing outcome for the meeting download page.
app.post("/api/download-events", async (c) => {
  const expectedSecret = getEnv().MEETING_DOWNLOAD_EVENT_SECRET;
  const authorization = c.req.header("Authorization") || "";
  const providedSecret = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;

  if (!matchesMeetingDownloadSecret(expectedSecret, providedSecret)) {
    return c.json({ error: "Unauthorized" }, expectedSecret ? 401 : 503);
  }

  const parsed = meetingDownloadEventSchema.safeParse(await parseJson(c));
  if (!parsed.success) return c.json({ error: "Invalid download event" }, 400);

  try {
    const { platform, country, result } = parsed.data;
    await activityRepository.record({
      actor: "anonymous",
      action: "download.requested",
      targetType: "meeting_app",
      targetId: result,
      detail: { platform, country, result },
      status: "ok",
    });
    return c.json({ recorded: true }, 202);
  } catch {
    console.error("Failed to record anonymous meeting download event");
    return c.json({ error: "Download event unavailable" }, 503);
  }
});

// Resend signs the exact raw request body. Verify it before parsing, then
// persist only the event identifiers and state needed for delivery health.
app.post("/api/webhooks/resend", async (c) => {
  const secret = getEnv().RESEND_WEBHOOK_SECRET;
  if (!secret) {
    console.error({ route: "/api/webhooks/resend" }, "Resend webhook secret is not configured");
    return c.json({ error: "Webhook is not configured" }, 503);
  }

  let payload: string;
  try {
    payload = await readBoundedRequestBody(c.req.raw, 64 * 1024);
  } catch {
    return c.json({ error: "Invalid webhook request body" }, 413);
  }

  const verified = await emailDeliveryService.verifyWebhook(payload, {
    id: c.req.header("svix-id"),
    timestamp: c.req.header("svix-timestamp"),
    signature: c.req.header("svix-signature"),
  }, secret);
  if (!verified) return c.json({ error: "Invalid webhook signature" }, 401);

  try {
    const result = await emailDeliveryService.processWebhook(verified);
    return c.json({ received: true, ...result });
  } catch (err) {
    console.error({ err, eventType: verified.type }, "Could not persist Resend webhook event");
    return c.json({ error: "Could not process webhook" }, 500);
  }
});

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

app.get("/api/email/unsubscribe", async (c) => {
  const token = c.req.query("token") ?? "";
  if (!(await emailUnsubscribeService.verifyToken(token))) {
    return c.text("This unsubscribe link is invalid. Contact SwiftJob support for help.", 400);
  }

  const actionUrl = new URL("/api/email/unsubscribe", getPublicSiteUrl());
  actionUrl.searchParams.set("token", token);
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Email preferences | SwiftJob</title><style>body{font:16px/1.6 system-ui,sans-serif;background:#f7f7f4;color:#253029;margin:0;padding:32px}.card{max-width:560px;margin:8vh auto;background:#fff;border:1px solid #dfe6dc;border-radius:16px;padding:32px;box-shadow:0 12px 40px #10251d12}h1{font-size:24px;color:#10251d}button{background:#10251d;color:#fff;border:0;border-radius:999px;padding:13px 20px;font:inherit;font-weight:600;cursor:pointer}p{color:#66706a}</style></head><body><main class="card"><h1>Manage SwiftJob email preferences</h1><p>Unsubscribe from optional role invitations and other outreach emails. Application updates and account-security messages will continue.</p><form method="post" action="${escapeHtmlAttribute(actionUrl.toString())}"><button type="submit" name="unsubscribe" value="confirm">Unsubscribe from outreach</button></form></main></body></html>`,
    200,
    {
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    },
  );
});

app.post("/api/email/unsubscribe", async (c) => {
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (contentLength > 2048) return c.text("Invalid request.", 413);

  const token = c.req.query("token") ?? "";
  const body = await c.req.text();
  if (body.length > 2048) return c.text("Invalid request.", 413);
  const form = new URLSearchParams(body);
  const oneClick = form.get("List-Unsubscribe") === "One-Click";
  const confirmed = form.get("unsubscribe") === "confirm";
  if (!oneClick && !confirmed) return c.text("Invalid request.", 400);

  const email = await emailUnsubscribeService.verifyToken(token);
  if (!email) return c.text("This unsubscribe link is invalid.", 400);
  await emailUnsubscribeService.unsubscribe(
    email,
    oneClick ? "one_click" : "outreach_link",
  );
  return c.text("You are unsubscribed from optional SwiftJob outreach emails.", 200);
});

function escapeXml(value: string): string {
  return value.replace(/[<>&'\"]/g, (character) => {
    switch (character) {
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "&":
        return "&amp;";
      case "'":
        return "&apos;";
      case "\"":
        return "&quot;";
      default:
        return character;
    }
  });
}

function publicSiteOrigin(): string {
  try {
    return new URL(getEnv().FRONTEND_URL).origin;
  } catch {
    return "https://swiftjob.online";
  }
}

// Keep the public sitemap tied to the same database-backed job list that the
// careers page uses. This avoids stale job URLs after an admin publishes or
// closes a position between Pages deployments.
app.get("/api/sitemap.xml", async (c) => {
  try {
    const jobs = await jobService.listPublic();
    const base = publicSiteOrigin();
    // Local duplicate of slugifyDepartment (frontend CategoryLanding.tsx)
    // / slugify (services/jobs.ts) — identical mapping, kept inside this
    // handler so the sitemap edit touches no other index.ts region.
    // Keep in sync: "Senior & Executive" -> "senior-executive".
    const slugifyDepartment = (value: string): string =>
      value
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
    // Matches MIN_ROLES_PER_CATEGORY in CategoryLanding.tsx.
    const MIN_ROLES_PER_CATEGORY = 3;
    const lastmodFor = (postedDate: string): string | null => {
      const posted = new Date(postedDate);
      return Number.isNaN(posted.getTime())
        ? null
        : posted.toISOString().slice(0, 10);
    };
    // Indexable core only: /login is noindex, /legal has no route.
    const coreUrls = ["/", "/careers", "/for-employers", "/privacy", "/terms"];
    const jobEntries = jobs.map((job) => ({
      url: `/careers/${job.slug}`,
      lastmod: lastmodFor(job.postedDate),
    }));
    // Category URLs: group the public jobs by canonical department slug
    // and emit /careers/category/<slug> only for departments with
    // >= MIN_ROLES_PER_CATEGORY jobs (same rule as the static generator
    // in generate-sitemap.mjs), <lastmod> = newest postedDate there.
    const categoryMap = new Map<
      string,
      { count: number; lastmod: string | null }
    >();
    for (const job of jobs) {
      const department =
        typeof job.department === "string" ? job.department.trim() : "";
      if (!department) continue;
      const slug = slugifyDepartment(department);
      if (!slug) continue;
      const entry = categoryMap.get(slug) ?? { count: 0, lastmod: null };
      entry.count += 1;
      const lastmod = lastmodFor(job.postedDate);
      if (lastmod && (!entry.lastmod || lastmod > entry.lastmod)) {
        entry.lastmod = lastmod;
      }
      categoryMap.set(slug, entry);
    }
    const categoryEntries = [...categoryMap.entries()]
      .filter(([, entry]) => entry.count >= MIN_ROLES_PER_CATEGORY)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([slug, entry]) => ({
        url: `/careers/category/${slug}`,
        lastmod: entry.lastmod,
      }));
    const entries = [
      ...coreUrls.map((url) => ({ url, lastmod: null as string | null })),
      ...jobEntries,
      ...categoryEntries,
    ]
      .map(
        ({ url, lastmod }) =>
          `  <url><loc>${escapeXml(`${base}${url}`)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`,
      )
      .join("\n");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
    return new Response(xml, {
      headers: {
        "Content-Type": "application/xml; charset=UTF-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error({ err }, "Failed to generate sitemap");
    return c.json({ error: "Failed to generate sitemap" }, 500);
  }
});

// ============================================
// PUBLIC JOBS
// ============================================
app.get("/api/jobs", async (c) => {
  try {
    const jobs = await jobService.listPublic();
    return c.json({ jobs });
  } catch (err) {
    console.error({ err }, "Failed to fetch jobs");
    return c.json({ error: "Failed to retrieve jobs" }, 500);
  }
});

app.get("/api/jobs/:slug", async (c) => {
  try {
    const job = await jobService.getBySlug(c.req.param("slug"));
    if (!job) {
      return c.json({ error: "Job not found" }, 404);
    }
    return c.json({ job });
  } catch (err) {
    console.error({ err }, "Failed to fetch job");
    return c.json({ error: "Failed to retrieve job" }, 500);
  }
});

// ============================================
// APPLICATIONS (PUBLIC - Submit)
// ============================================
const httpUrl = z.string().url().max(2048).refine((value) => /^https?:\/\//i.test(value), "URL must use http or https");
const applicationSchema = z.object({
  jobSlug: z.string().trim().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  position: z.string().trim().min(1).max(160),
  fullName: z.string().trim().min(1).max(160),
  email: z.string().trim().email().max(320),
  phone: z.string().trim().min(1).max(40),
  country: z.string().trim().min(1).max(100),
  city: z.string().trim().min(1).max(100),
  timezone: z.string().trim().min(1).max(100),
  linkedinUrl: z
    .union([httpUrl, z.literal("")])
    .optional()
    .nullable(),
  portfolioUrl: z
    .union([httpUrl, z.literal("")])
    .optional()
    .nullable(),
  yearsExperience: z.string().trim().min(1).max(100),
  education: z.string().trim().min(1).max(200),
  englishProficiency: z.string().trim().min(1).max(100),
  noticePeriod: z.string().trim().min(1).max(100),
  expectedSalary: z.string().trim().min(1).max(160),
  earliestStartDate: z
    .string()
    .date()
    .refine((v) => v >= new Date().toISOString().slice(0, 10), {
      message: "Start date cannot be in the past",
    }),
  skills: z.string().trim().min(1).max(2000),
  relevantExperience: z.string().trim().max(5000).optional().default(""),
  coverLetter: z.string().trim().max(5000).optional().default(""),
  savedResumeApplicationId: z.string().uuid().optional(),
  roleAnswers: z.string().max(40_000).optional(),
  campaignSlug: z.string().trim().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
  referralCode: z.string().trim().toUpperCase().regex(/^SJREF-[A-Z0-9]{8}$/).optional(),
});

app.post("/api/applications", async (c) => {
  // Captured for the 23505 replay guard in the catch block below, which is
  // outside this try block's scope for `parsed` / `job`.
  let submittedEmail: string | null = null;
  let submittedPosition: string | null = null;
  let submittedJobSlug: string | null = null;
  try {
    const submissionKey = c.req.header("Idempotency-Key")?.trim() || null;
    if (submissionKey && !/^[A-Za-z0-9:_-]{16,128}$/.test(submissionKey)) {
      return c.json({ error: "Idempotency-Key must be 16–128 safe characters." }, 400);
    }
    const contentType = c.req.header("Content-Type")?.toLowerCase() ?? "";
    if (
      !contentType.includes("multipart/form-data") &&
      !contentType.includes("application/x-www-form-urlencoded")
    ) {
      return c.json({ error: "Application data must be submitted as a form." }, 400);
    }
    // Reject oversized multipart bodies before formData() buffers them.
    // A legitimate submission is at most the 10 MB resume plus form fields.
    // An absent, non-numeric or non-positive Content-Length is rejected
    // (400) instead of passing the size check: honest browsers/fetch always
    // send it, and treating a missing header as length 0 was the bypass.
    // Residual: formData() still buffers the whole body before any
    // app-level bound applies, so a client that lies about a small length
    // while streaming a huge chunked body is only stopped by platform-level
    // request limits outside this code (plus the per-IP applicationLimiter
    // budget on this route). A true streaming cap would require reading the
    // raw body through a bounded reader instead of formData().
    const rawContentLength = c.req.header("Content-Length")?.trim() ?? "";
    const declaredLength = Number(rawContentLength);
    if (
      !/^\d+$/.test(rawContentLength) ||
      !Number.isFinite(declaredLength) ||
      declaredLength < 1
    ) {
      return c.json({ error: "Invalid Content-Length header." }, 400);
    }
    if (declaredLength > 12 * 1024 * 1024) {
      return c.json({ error: "Application submission is too large." }, 413);
    }
    const formData = await c.req.formData();

    const body: Record<string, string> = {};
    for (const [key, value] of formData.entries()) {
      if (key !== "resume") {
        if (typeof value !== "string") {
          return c.json({ error: `Invalid value for ${key}` }, 400);
        }
        body[key] = value;
      }
    }

    const parsed = applicationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.errors[0].message }, 400);
    }

    const job = await jobService.getBySlug(parsed.data.jobSlug);
    if (!job) return c.json({ error: "This position is no longer available." }, 410);
    submittedEmail = parsed.data.email.trim().toLowerCase();
    submittedPosition = job.title;
    submittedJobSlug = job.slug;

    if (submissionKey) {
      const previous = await applicationRepository.findBySubmissionKey(submissionKey);
      if (previous) {
        if (
          previous.email.trim().toLowerCase() !== parsed.data.email.trim().toLowerCase() ||
          previous.position !== job.title
        ) {
          return c.json({ error: "This submission key is already in use." }, 409);
        }
        return c.json({
          success: true,
          replayed: true,
          applicationId: previous.id,
          referenceCode: previous.referenceCode,
          message: "This application was already received.",
        }, 200);
      }
    }

    const existingForRole = await applicationRepository.findByEmailAndJobSlug(
      parsed.data.email,
      job.slug,
    );
    if (existingForRole) {
      return c.json(
        {
          error:
            "You've already applied for this role. Sign in to your candidate portal to view the application and continue where you left off.",
          duplicate: true,
        },
        409,
      );
    }

    let roleAnswers;
    try {
      roleAnswers = normalizeApplicationAnswers(
        job.applicationQuestions ?? [],
        parsed.data.roleAnswers ?? "[]",
      );
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "Please review the role-specific questions." },
        400,
      );
    }

    const savedResumeApplicationId = parsed.data.savedResumeApplicationId;
    const resumeField = formData.get("resume") as unknown as File | string | null;
    if (typeof resumeField === "string") {
      return c.json({ error: "The uploaded resume field is invalid." }, 400);
    }
    const file = resumeField;
    if (file && file.size > 0 && savedResumeApplicationId) {
      return c.json({ error: "Choose your saved CV or upload a new one, not both." }, 400);
    }
    if ((!file || file.size <= 0) && !savedResumeApplicationId) {
      return c.json({ error: "Please upload a PDF, DOC, or DOCX resume, or choose your saved CV." }, 400);
    }
    if (file && file.size > 10 * 1024 * 1024) return c.json({ error: "File size must not exceed 10 MB." }, 400);

    let savedResume: { path: string; filename: string | null } | undefined;
    if (savedResumeApplicationId) {
      const token = getCandidateToken(c);
      const session = token ? await authService.validateSessionToken(token) : null;
      if (!session?.valid) {
        return c.json({ error: "Sign in again to use the CV saved in your candidate account." }, 401);
      }
      if (session.email !== parsed.data.email.trim().toLowerCase()) {
        return c.json({ error: "Use the email address for the signed-in candidate account when reusing its CV." }, 403);
      }
      // Prefer the profile-owned CV copy (independent of any single
      // application); fall back to the carrier application's own resume.
      const profileForResume = await candidateRepository.getProfile(session.email);
      let profileCopyMissing = false;
      if (
        profileForResume?.resumePath &&
        profileForResume.resumePath.startsWith("resumes/profile-")
      ) {
        // Verify the profile-owned object still exists in R2 before
        // selecting it; a missing object must fall back to the carrier
        // resume (or 404 below), never surface as a 500 from duplicate().
        if (await storageService.getObject(profileForResume.resumePath)) {
          savedResume = {
            path: profileForResume.resumePath,
            filename: profileForResume.resumeFilename,
          };
        } else {
          profileCopyMissing = true;
        }
      }
      if (!savedResume) {
        const sourceApplication = await applicationRepository.findById(savedResumeApplicationId);
        if (!sourceApplication || sourceApplication.email.trim().toLowerCase() !== session.email) {
          return c.json(
            {
              error: profileCopyMissing
                ? "The saved CV is no longer available. Upload it again to continue."
                : "The saved CV could not be verified for this account.",
            },
            404,
          );
        }
        if (
          !sourceApplication.resumePath ||
          !(await storageService.getObject(sourceApplication.resumePath))
        ) {
          return c.json({ error: "The saved CV is no longer available. Upload it again to continue." }, 404);
        }
        savedResume = {
          path: sourceApplication.resumePath,
          filename: sourceApplication.resumeFilename,
        };
      }
    }
    let resumeFile:
      | {
          buffer: ArrayBuffer;
          originalname: string;
          mimetype: string;
          size: number;
        }
      | undefined;

    if (file && file.size > 0) {
      const buffer = await file.arrayBuffer();
      resumeFile = {
        buffer,
        originalname: file.name,
        mimetype: file.type,
        size: file.size,
      };
      const fileCheck = storageService.validateFile(resumeFile);
      if (!fileCheck.valid) return c.json({ error: fileCheck.error }, 400);
    }

    const {
      jobSlug,
      savedResumeApplicationId: _savedResumeApplicationId,
      roleAnswers: _serializedRoleAnswers,
      ...applicationInput
    } = parsed.data;
    const application = await applicationService.create(
      { ...applicationInput, jobSlug, position: job.title, submissionKey, roleAnswers },
      resumeFile,
      savedResume,
    );

    // Applications are allowed before sign-in, so don't create or overwrite a
    // candidate profile from an unverified email address. A candidate who
    // later signs in through the emailed magic link can see all applications
    // for that verified address; the profile endpoint can then seed a first
    // profile from the latest application. Referral attribution is independent
    // of account verification and remains attached to this application.
    if (parsed.data.referralCode) {
      try {
        await candidateRepository.attachApplication({
          code: parsed.data.referralCode,
          referredEmail: application.email,
          applicationId: application.id,
          jobSlug,
          rewardCents: job.referralRewardCents ?? 4000,
        });
      } catch (referralError) {
        console.error({ referralError, applicationId: application.id }, "Referral attribution failed");
      }
    }

    // Keep the Worker alive until the async emails finish sending (isolate may
    // otherwise freeze as soon as the response is returned).
    c.executionCtx.waitUntil(applicationService.sendEmailsAsync(application));

    console.log(
      { applicationId: application.id, position: application.position },
      "New application received",
    );

    return c.json(
      {
        success: true,
        applicationId: application.id,
        referenceCode: application.referenceCode,
        message:
          "Application submitted successfully. Check your email for confirmation.",
      },
      201,
    );
  } catch (err) {
    if ((err as { code?: string })?.code === "23505") {
      const key = c.req.header("Idempotency-Key")?.trim();
      if (key) {
        const previous = await applicationRepository.findBySubmissionKey(key);
        if (previous) {
          // Mirror the pre-check above: never hand one submission's
          // identifiers to a caller whose email/position do not match.
          if (
            !submittedEmail ||
            !submittedPosition ||
            previous.email.trim().toLowerCase() !== submittedEmail ||
            previous.position !== submittedPosition
          ) {
            return c.json({ error: "This submission key is already in use." }, 409);
          }
          return c.json({ success: true, replayed: true, applicationId: previous.id, referenceCode: previous.referenceCode, message: "This application was already received." }, 200);
        }
      }
      // Duplicate race without a submission-key row: the unique violation
      // came from a concurrent insert of the same (email, role). Fall back
      // to the same guarded 409 instead of a 500.
      const raced =
        submittedEmail && submittedJobSlug
          ? await applicationRepository.findByEmailAndJobSlug(
              submittedEmail,
              submittedJobSlug,
            )
          : null;
      if (raced) {
        return c.json(
          {
            error:
              "You've already applied for this role. Sign in to your candidate portal to view the application and continue where you left off.",
            duplicate: true,
          },
          409,
        );
      }
    }
    console.error({ err }, "Failed to submit application");
    return c.json(
      { error: "An unexpected error occurred. Please try again." },
      500,
    );
  }
});

// ============================================
// CONTACT FORM
// ============================================
const contactSchema = z.object({
  firstName: z.string().min(1).max(100),
  email: z.string().email(),
  interest: z.enum([
    "Build or staff a team",
    "Find my next role",
    "Hiring advice",
    "Something else",
    "Hiring a team",
    "Filling a specific role",
    "Finding work",
  ]),
  message: z.string().min(10).max(5000),
});

app.post("/api/contact", async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const parsed = contactSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.errors[0].message }, 400);
    }

    await emailService.sendContactNotification(parsed.data);

    console.log(
      { from: parsed.data.email, interest: parsed.data.interest },
      "New contact message",
    );

    return c.json(
      {
        success: true,
        message: "Message sent successfully. We'll be in touch shortly.",
      },
      201,
    );
  } catch (err) {
    console.error({ err }, "Failed to send contact message");
    return c.json(
      { error: "An unexpected error occurred. Please try again." },
      500,
    );
  }
});

// ============================================
// PUBLIC STATS (homepage / careers hero numbers)
// ============================================
app.get("/api/public-stats", async (c) => {
  try {
    // The read-only startup guard has already verified referral_content exists.
    const [stats, content] = await Promise.all([
      campaignRepository.publicStats(),
      referralService.getContent(),
    ]);
    return c.json(
      {
        ...stats,
        employedSoFar: (content.employedSoFarDisplay ?? "").trim() || null,
        countriesDisplay: (content.countriesDisplay ?? "").trim() || null,
      },
      200,
      { "Cache-Control": "public, max-age=60" },
    );
  } catch (err) {
    console.error({ err }, "Failed to load public stats");
    return c.json({ error: "Failed to load stats" }, 500);
  }
});

app.get("/api/public-activity", async (c) => {
  try {
    const rows = await applicationRepository.recentPublicActivity(8);
    const activity = rows
      .filter((r) => r.position?.trim())
      .map((r) => ({
        position: r.position.trim(),
        country: r.country?.trim() ? r.country.trim() : null,
        appliedAt:
          r.createdAt instanceof Date
            ? r.createdAt.toISOString()
            : String(r.createdAt),
      }));
    return c.json(
      { activity },
      200,
      { "Cache-Control": "public, max-age=60" },
    );
  } catch (err) {
    console.error({ err }, "Failed to load public activity");
    return c.json({ error: "Failed to load activity" }, 500);
  }
});

// ============================================
// ASSESSMENTS (PUBLIC - candidates)
// ============================================
app.get("/api/assessments/:applicationId", async (c) => {
  try {
    const applicationId = c.req.param("applicationId");
    const email = (c.req.query("email") ?? "").trim().toLowerCase();
    const referenceCode = (c.req.query("ref") ?? "").trim().toUpperCase();
    const jobSlugParam = c.req.query("job") ?? "";

    const application = await applicationRepository.findById(applicationId);
    if (
      !application ||
      (application.email ?? "").trim().toLowerCase() !== email ||
      !referenceCode || application.referenceCode.toUpperCase() !== referenceCode ||
      (application.jobSlug && jobSlugParam && application.jobSlug !== jobSlugParam)
    ) {
      return c.json(
        {
          ok: false,
          error:
            "We couldn't verify this application. Please use the link from your confirmation email, or sign in to your candidate portal.",
        },
        404,
      );
    }

    // The role assessment is gated by both the admin's shortlist decision and
    // the separate, application-bound technical check.
    const techCheck = await techCheckService.getApplicationStatus(applicationId);
    const assessmentAvailable = canAccessRoleAssessment(
      application.status,
      techCheck.status,
    );
    const existing =
      await assessmentRepository.findForApplication(applicationId);
    const detailed = assessmentAvailable && existing?.status === "in_progress"
      ? await assessmentRepository.getDetailed(applicationId)
      : null;
    const job =
      (await jobService.getBySlug(application.jobSlug ?? "")) ??
      (await jobService.getBySlug(""));
    const jobTitle = job?.title ?? application.position;
    const department = job?.department ?? application.position;
    // Prefer the stored draft's track snapshot over live recomputation.
    const track = existing?.track ?? trackForDepartment(department);
    const needsAssessment = assessmentAvailable && track !== "none" && existing?.status !== "completed";
    const typingRequired = typingCheckRequiredForRole(
      job
        ? {
            title: job.title,
            responsibilities: job.responsibilities,
            requiredQualifications: job.requiredQualifications,
            skills: job.skills,
          }
        : { title: jobTitle },
    );

    return c.json({
      ok: true,
      applicationId,
      jobSlug: job?.slug ?? "",
      jobTitle,
      needsAssessment,
      assessmentRequired: track !== "none",
      assessmentAvailable,
      track: track === "none" ? "none" : track,
      assessmentTitle: assessmentTitleForJob(jobTitle, track),
      assessmentBlurb: assessmentBlurbForJob(jobTitle, track),
      // A stored completed assessment stays visible as completed even after
      // the application moves off Shortlisted (when it reads as locked).
      status:
        existing?.status === "completed"
          ? "completed"
          : !assessmentAvailable
            ? "locked"
            : existing?.status === "in_progress"
              ? "in_progress"
              : "not_started",
      // Hardware specs stay on the dedicated tech-check status endpoints;
      // this payload only carries what the assessment page uses.
      techCheck: {
        required: true,
        status: techCheck.status,
        checkedAt: techCheck.checkedAt,
        typingRequired,
        typingRecorded: sanitizeTyping(detailed?.systemCheck?.typing) !== null,
      },
      draft: detailed
        ? {
            responses: detailed.responses,
            systemCheck: detailed.systemCheck,
            updatedAt: detailed.updatedAt,
          }
        : null,
      result:
        existing &&
        (assessmentAvailable || existing.status === "completed")
          ? {
              score: existing.score,
              maxScore: existing.maxScore,
              completedAt: existing.completedAt,
            }
          : null,
    });
  } catch (err) {
    console.error({ err }, "Failed to load assessment");
    return c.json({ ok: false, error: "Failed to load assessment" }, 500);
  }
});

app.post("/api/assessments/:applicationId", async (c) => {
  try {
    const applicationId = c.req.param("applicationId");
    const body = await parseJson(c);
    if (body === null) return c.json({ error: "Invalid request body." }, 400);

    const email = (body.email ?? "").trim().toLowerCase();
    const referenceCode = String(body.referenceCode ?? "").trim().toUpperCase();
    const application = await applicationRepository.findById(applicationId);
    if (
      !application ||
      (application.email ?? "").trim().toLowerCase() !== email ||
      !referenceCode || application.referenceCode.toUpperCase() !== referenceCode
    ) {
      return c.json(
        {
          ok: false,
          error: "We couldn't verify this application. Please check your link.",
        },
        404,
      );
    }

    if (application.status !== "Shortlisted") {
      return c.json(
        {
          ok: false,
          code: "assessment_locked",
          error: "The role assessment becomes available if the recruitment team advances your application. You can still complete your technical check in the candidate portal.",
        },
        403,
      );
    }

    const requestedJobSlug = typeof body.jobSlug === "string" ? body.jobSlug.trim() : "";
    if (application.jobSlug && requestedJobSlug !== application.jobSlug) {
      return c.json({ ok: false, error: "This assessment link is for a different role." }, 400);
    }
    const job = await jobService.getBySlug(application.jobSlug ?? requestedJobSlug);
    const jobMatches = job && (!application.jobSlug || job.slug === application.jobSlug);
    // Prefer the job captured when the application was submitted. If an old
    // application has no stored slug, retain the title fallback for migration.
    const jobSlug = jobMatches ? job.slug : (application.jobSlug ?? "");
    const track = trackForDepartment(
      jobMatches ? job.department : application.position,
    );
    const recordedTechCheck = await techCheckService.getApplicationStatus(applicationId);
    if (
      recordedTechCheck.status !== "completed" ||
      !isUsableTechCheckReport(recordedTechCheck.specs)
    ) {
      return c.json(
        { ok: false, error: "The required technology check must be completed before submitting." },
        400,
      );
    }

    const clientSystemCheck =
      body.systemCheck &&
      typeof body.systemCheck === "object" &&
      !Array.isArray(body.systemCheck)
        ? body.systemCheck as Record<string, unknown>
        : {};
    const checkedOs = String(recordedTechCheck.specs.os ?? "");
    const systemCheck: Record<string, unknown> = {
      ...clientSystemCheck,
      tool: {
        platform: "windows",
        verified: true,
        specs: recordedTechCheck.specs,
        checkedAt: recordedTechCheck.checkedAt,
      },
    };
    const typing = sanitizeTyping(clientSystemCheck.typing);
    if (typing) {
      systemCheck.typing = typing;
    } else {
      delete systemCheck.typing;
    }
    if (track === "none") {
      return c.json(
        { ok: false, error: "This role does not require an assessment." },
        400,
      );
    }

    const previousAssessment = await assessmentRepository.findForApplication(
      applicationId,
    );
    // Once a draft row exists its track is the snapshot for this attempt:
    // a mid-flight job edit must not silently re-key grading.
    const effectiveTrack = previousAssessment?.track ?? track;
    const normalizedResponses = normalizeAssessmentResponses(
      effectiveTrack,
      body.responses ?? {},
      { requireComplete: true },
    );
    if (!normalizedResponses) {
      return c.json(
        { ok: false, error: "Please answer every question before submitting." },
        400,
      );
    }

    // The score is computed SERVER-SIDE from the submitted responses using
    // the answer key - a client-supplied score is never trusted.
    const { score, maxScore } = gradeAssessment(effectiveTrack, normalizedResponses);

    if (previousAssessment?.status === "completed") {
      return c.json(
        {
          ok: false,
          code: "assessment_completed",
          error: "This assessment has already been submitted.",
          status: previousAssessment.status,
          score: previousAssessment.score,
          maxScore: previousAssessment.maxScore,
          completedAt: previousAssessment.completedAt,
        },
        409,
      );
    }
    const result = await assessmentRepository.save(
      applicationId,
      jobSlug,
      effectiveTrack,
      systemCheck,
      normalizedResponses,
      score,
      maxScore,
    );
    if (!result.saved) {
      return c.json(
        {
          ok: false,
          code: "assessment_completed",
          error: "This assessment has already been submitted.",
          status: result.status,
          score: result.score,
          maxScore: result.maxScore,
          completedAt: result.completedAt,
        },
        409,
      );
    }

    if (previousAssessment?.status !== "completed" && result.status === "completed") {
      try {
        await footprintRepository.record({
          subjectType: "candidate",
          subjectId: applicationId,
          event: "assessmentCompleted",
          device: "candidate",
          meta: { jobSlug, track },
        });
      } catch (timelineError) {
        console.error(
          { timelineError, applicationId },
          "Assessment was saved but its timeline event could not be recorded",
        );
      }
    }

    return c.json({
      ok: true,
      status: result.status,
      score: result.score,
      maxScore: result.maxScore,
      completedAt: result.completedAt,
    });
  } catch (err) {
    console.error({ err }, "Failed to save assessment");
    return c.json({ error: "Failed to save assessment" }, 500);
  }
});

app.post("/api/assessments/:applicationId/draft", async (c) => {
  try {
    const applicationId = c.req.param("applicationId");
    const body = await parseJson(c);
    if (body === null) return c.json({ error: "Invalid request body." }, 400);

    const email = (body.email ?? "").trim().toLowerCase();
    const referenceCode = String(body.referenceCode ?? "").trim().toUpperCase();
    const application = await applicationRepository.findById(applicationId);
    if (
      !application ||
      (application.email ?? "").trim().toLowerCase() !== email ||
      !referenceCode ||
      application.referenceCode.toUpperCase() !== referenceCode
    ) {
      return c.json(
        { ok: false, error: "We couldn't verify this application. Please return to your candidate portal." },
        404,
      );
    }

    if (application.status !== "Shortlisted") {
      return c.json(
        {
          ok: false,
          code: "assessment_locked",
          error: "Assessment progress can be saved after the recruitment team advances your application.",
        },
        403,
      );
    }

    const recordedTechCheck = await techCheckService.getApplicationStatus(applicationId);
    if (
      recordedTechCheck.status !== "completed" ||
      !isUsableTechCheckReport(recordedTechCheck.specs)
    ) {
      return c.json(
        {
          ok: false,
          code: "tech_check_required",
          error: "Complete the technical check before saving role-assessment progress.",
        },
        403,
      );
    }

    const requestedJobSlug = typeof body.jobSlug === "string" ? body.jobSlug.trim() : "";
    if (application.jobSlug && requestedJobSlug !== application.jobSlug) {
      return c.json({ ok: false, error: "This assessment link is for a different role." }, 400);
    }
    const job = await jobService.getBySlug(application.jobSlug ?? requestedJobSlug);
    const jobMatches = job && (!application.jobSlug || job.slug === application.jobSlug);
    const jobSlug = jobMatches ? job.slug : (application.jobSlug ?? "");
    const track = trackForDepartment(jobMatches ? job.department : application.position);
    if (track === "none") {
      return c.json({ ok: false, error: "This role does not require a role assessment." }, 400);
    }

    const previousAssessment = await assessmentRepository.findForApplication(
      applicationId,
    );
    const effectiveTrack = previousAssessment?.track ?? track;
    const normalizedResponses = normalizeAssessmentResponses(
      effectiveTrack,
      body.responses ?? {},
      { requireComplete: false },
    );
    if (!normalizedResponses) {
      return c.json({ ok: false, error: "Invalid assessment progress." }, 400);
    }
    const draftSystemCheck: Record<string, unknown> =
      body.systemCheck &&
      typeof body.systemCheck === "object" &&
      !Array.isArray(body.systemCheck)
        ? { ...(body.systemCheck as Record<string, unknown>) }
        : {};
    const typing = sanitizeTyping(draftSystemCheck.typing);
    if (typing) {
      draftSystemCheck.typing = typing;
    } else {
      delete draftSystemCheck.typing;
    }
    const result = await assessmentRepository.saveDraft(
      applicationId,
      jobSlug,
      effectiveTrack,
      draftSystemCheck,
      normalizedResponses,
    );
    if (!result.saved) {
      // Lost the race to a completed submission: saveDraft wrote nothing,
      // so mirror the submit handler's 409 instead of reporting success.
      return c.json(
        {
          ok: false,
          code: "assessment_completed",
          error: "This assessment has already been submitted.",
          status: result.status,
          score: result.score,
          maxScore: result.maxScore,
          completedAt: result.completedAt,
        },
        409,
      );
    }
    if (!previousAssessment && result.status === "in_progress") {
      try {
        await footprintRepository.record({
          subjectType: "candidate",
          subjectId: applicationId,
          event: "assessmentStarted",
          device: "candidate",
          meta: { jobSlug, track },
        });
      } catch (timelineError) {
        console.error(
          { timelineError, applicationId },
          "Assessment progress was saved but its start event could not be recorded",
        );
      }
    }
    return c.json({ ok: true, status: result.status, updatedAt: result.updatedAt });
  } catch (err) {
    console.error({ err }, "Failed to save assessment draft");
    return c.json({ error: "Failed to save assessment progress" }, 500);
  }
});

// ============================================
// TECH CHECK (one-time downloadable system checker)
// ============================================
// The technical check is Windows-PC only. These server-side gates apply to
// token issuance, the checker download, checker start, and report submit.
// Mobile browsers — including desktop-site mode, whose UA and client hints
// still expose the mobile platform — are rejected before any file is
// served. Browser signals can be spoofed by a determined caller, so this
// is a strict client gate rather than cryptographic device attestation;
// the one-time, application-bound token and completed-report checks remain
// the server-side authority for the assessment unlock.
const WINDOWS_CHECKER_USER_AGENT = "SwiftJobWindowsChecker/1.0";
const MOBILE_CLIENT_RE =
  /Android|iPhone|iPad|iPod|Windows Phone|webOS|BlackBerry|Opera Mini|Mobile/i;

function hasMobileClientHint(c: any): boolean {
  if (c.req.header("sec-ch-ua-mobile")?.trim() === "?1") return true;
  const platform = c.req.header("sec-ch-ua-platform")?.trim();
  return Boolean(platform && !/windows/i.test(platform));
}

function isWindowsBrowserUserAgent(userAgent: string): boolean {
  if (!userAgent || MOBILE_CLIENT_RE.test(userAgent)) return false;
  return /Windows NT/i.test(userAgent);
}

function isWindowsBrowserRequest(c: any): boolean {
  return (
    !hasMobileClientHint(c) &&
    isWindowsBrowserUserAgent(c.req.header("user-agent") || "")
  );
}

function isWindowsCheckerRequest(c: any): boolean {
  if (hasMobileClientHint(c)) return false;
  const userAgent = c.req.header("user-agent") || "";
  return userAgent === WINDOWS_CHECKER_USER_AGENT || isWindowsBrowserUserAgent(userAgent);
}

function windowsPcRequiredResponse(c: any): Response {
  return c.json(
    {
      ok: false,
      code: "windows_pc_required",
      error:
        "The SwiftJob technical check must be downloaded and completed on a Windows PC. Please open this page on a Windows computer to continue.",
    },
    403,
    { "Cache-Control": "no-store" },
  );
}

async function verifyTechCheckOwnership(
  applicationId: string,
  email: string,
  referenceCode: string,
): Promise<boolean> {
  const application = await applicationRepository.findById(applicationId);
  if (!application) return false;
  return (
    (application.email ?? "").trim().toLowerCase() ===
      email.trim().toLowerCase() &&
    application.referenceCode.trim().toUpperCase() ===
      referenceCode.trim().toUpperCase()
  );
}

app.post("/api/tech-check/token", async (c) => {
  try {
    const parsedBody = await parseJson(c);
    if (parsedBody === null) {
      return c.json({ ok: false, error: "Invalid request body" }, 400, {
        "Cache-Control": "no-store",
      });
    }
    const body = parsedBody as Record<string, unknown>;
    if (!isWindowsBrowserRequest(c)) return windowsPcRequiredResponse(c);
    const applicationId = String(body.applicationId ?? "");
    const email = String(body.email ?? "");
    const referenceCode = String(body.referenceCode ?? "");
    if (!(await verifyTechCheckOwnership(applicationId, email, referenceCode))) {
      return c.json(
        { ok: false, error: "We couldn't verify this application." },
        404,
        { "Cache-Control": "no-store" },
      );
    }
    const { token, expiresAt } =
      await techCheckService.issueToken(applicationId);
    return c.json({ ok: true, token, expiresAt, platform: "windows" }, 200, {
      "Cache-Control": "no-store",
    });
  } catch (err) {
    if (err instanceof TechCheckAlreadyRunningError) {
      return c.json(
        { ok: false, inProgress: true, error: err.message },
        409,
        { "Cache-Control": "no-store" },
      );
    }
    if (err instanceof TechCheckAlreadyCompletedError) {
      return c.json(
        { ok: false, completed: true, error: err.message },
        409,
        { "Cache-Control": "no-store" },
      );
    }
    if (err instanceof TechCheckNotAvailableError) {
      return c.json(
        { ok: false, error: err.message },
        403,
        { "Cache-Control": "no-store" },
      );
    }
    console.error({ err }, "Failed to issue tech check token");
    return c.json({ error: "Failed to issue tech check token" }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

app.post("/api/tech-check/start/:token", async (c) => {
  try {
    if (!isWindowsCheckerRequest(c)) return windowsPcRequiredResponse(c);
    const started = await techCheckService.start(c.req.param("token"));
    if (!started) {
      return c.json(
        { ok: false, error: "This checker link has expired or was already used." },
        410,
        { "Cache-Control": "no-store" },
      );
    }
    return c.json({ ok: true, ...started }, 200, {
      "Cache-Control": "no-store",
    });
  } catch (err) {
    console.error({ err }, "Failed to start the technical check");
    return c.json({ error: "Could not start the technical check." }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

app.post("/api/tech-check/application-status", async (c) => {
  try {
    const parsedBody = await parseJson(c);
    if (parsedBody === null) {
      return c.json({ ok: false, error: "Invalid request body" }, 400, {
        "Cache-Control": "no-store",
      });
    }
    const body = parsedBody as Record<string, unknown>;
    const applicationId = String(body.applicationId ?? "");
    const email = String(body.email ?? "");
    const referenceCode = String(body.referenceCode ?? "");
    if (!(await verifyTechCheckOwnership(applicationId, email, referenceCode))) {
      return c.json({ ok: false, error: "We couldn't verify this application." }, 404, {
        "Cache-Control": "no-store",
      });
    }
    return c.json(
      { ok: true, ...(await techCheckService.getApplicationStatus(applicationId)) },
      200,
      { "Cache-Control": "no-store" },
    );
  } catch (err) {
    console.error({ err }, "Failed to read application technical-check status");
    return c.json({ error: "Failed to read technical-check status." }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

app.get("/api/tech-check/download/:token", async (c) => {
  try {
    if (!isWindowsBrowserRequest(c)) return windowsPcRequiredResponse(c);
    const status = await techCheckService.getStatus(c.req.param("token"));
    if (!status || !status.valid || status.used) {
      return c.json(
        {
          error:
            "This checker link is no longer valid. Request a fresh one from the application page.",
        },
        410,
        { "Cache-Control": "no-store" },
      );
    }
    if (await techCheckService.isTokenApplicationBlocked(c.req.param("token"))) {
      return c.json(
        {
          ok: false,
          error:
            "This technical check is no longer available for this application.",
        },
        403,
        { "Cache-Control": "no-store" },
      );
    }
    if (c.req.query("platform") === "macos") {
      return windowsPcRequiredResponse(c);
    }
    const origin = new URL(c.req.url).origin;

    const [launcherObject, msiObject] = await Promise.all([
      getEnv().R2_BUCKET.get(CHECKER_LAUNCHER_R2_KEY),
      getEnv().R2_BUCKET.get(CHECKER_MSI_R2_KEY),
    ]);
    if (
      !launcherObject ||
      launcherObject.size <= 0 ||
      launcherObject.size > MAX_CHECKER_LAUNCHER_BYTES ||
      !msiObject ||
      msiObject.size <= 0 ||
      msiObject.size > MAX_CHECKER_MSI_BYTES
    ) {
      return c.json({ error: "The Windows checker package is unavailable." }, 503, {
        "Cache-Control": "no-store",
      });
    }

    const [launcher, msi] = await Promise.all([
      launcherObject.arrayBuffer().then((bytes) => new Uint8Array(bytes)),
      msiObject.arrayBuffer().then((bytes) => new Uint8Array(bytes)),
    ]);
    if (
      launcher.byteLength !== launcherObject.size ||
      (await sha256Hex(launcher)) !== CHECKER_LAUNCHER_SHA256 ||
      msi.byteLength !== msiObject.size ||
      (await sha256Hex(msi)) !== CHECKER_MSI_SHA256
    ) {
      console.error("The stored Windows checker package failed its integrity check.");
      return c.json({ error: "The Windows checker package is unavailable." }, 503, {
        "Cache-Control": "no-store",
      });
    }

    const batch = new TextEncoder().encode(
      buildWindowsBundleBatch(origin, c.req.param("token")),
    );
    const footer = buildWindowsBundleFooter(
      launcher.byteLength,
      batch.byteLength,
      msi.byteLength,
    );
    const bundleSize =
      launcher.byteLength +
      batch.byteLength +
      msi.byteLength +
      footer.byteLength;
    const executable = new Uint8Array(bundleSize);
    let offset = 0;
    for (const part of [launcher, batch, msi, footer]) {
      executable.set(part, offset);
      offset += part.byteLength;
    }
    const archive = buildSingleFileZip(
      "SwiftJob-SystemChecker.exe",
      executable,
    );
    return new Response(archive, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition":
          'attachment; filename="SwiftJob-SystemChecker.zip"',
        "Content-Length": String(archive.byteLength),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    console.error({ err }, "Failed to build tech check tool");
    return c.json({ error: "Failed to build tech check tool" }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

app.get("/api/tech-check/download/msi/:token", async (c) => {
  return c.json(
    { error: "The MSI is included in the single-file SwiftJob System Checker." },
    404,
    { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  );
});

app.post("/api/tech-check/report/:token", async (c) => {
  try {
    if (!isWindowsCheckerRequest(c)) return windowsPcRequiredResponse(c);
    const body = await parseJson(c);
    if (body === null || !body || typeof body !== "object") {
      return c.json({ error: "Invalid report" }, 400, {
        "Cache-Control": "no-store",
      });
    }
    // Keep the report allow-listed, small, and useful enough to verify that the
    // generated checker actually reported an operating system and hardware.
    const specs: Record<string, unknown> = {};
    const allowedFields = new Set([
      "deviceType",
      "manufacturer",
      "model",
      "os",
      "osVersion",
      "osBuild",
      "systemArchitecture",
      "systemType",
      "cpu",
      "cores",
      "threads",
      "cpuMaxGHz",
      "ramGB",
      "ramAvailableGB",
      "gpu",
      "storage",
      "storageTotalGB",
      "storageFreeGB",
      "diskFreeGB",
      "benchmark",
      "screen",
      "checkedAt",
    ]);
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (!allowedFields.has(k)) continue;
      const maxLength = k === "gpu" || k === "storage" || k === "benchmark" ? 600 : 200;
      if (
        typeof v === "string" &&
        v.trim().length > 0 &&
        v.length <= maxLength
      ) {
        specs[k] = v.trim();
      } else if (
        typeof v === "number" &&
        Number.isFinite(v) &&
        v >= 0 &&
        v <= 1_000_000_000
      ) {
        specs[k] = v;
      }
    }
    if (!isUsableTechCheckReport(specs)) {
      return c.json(
        { error: "The system checker report is incomplete. Run the checker again." },
        400,
        { "Cache-Control": "no-store" },
      );
    }
    if (!/windows/i.test(String(specs.os ?? ""))) {
      return c.json(
        { error: "The SwiftJob technical check must be completed on a Windows PC." },
        400,
        { "Cache-Control": "no-store" },
      );
    }
    const applicationId = await techCheckService.consumeWithReport(
      c.req.param("token"),
      specs,
    );
    if (!applicationId) {
      return c.json(
        { error: "This checker has already been used or has expired." },
        410,
        { "Cache-Control": "no-store" },
      );
    }

    // The one-use token is bound to an application, so the HR notice can be
    // sent exactly once and identify the right candidate without accepting an
    // application ID from the report payload. Keep hardware details out of
    // email; the authorized application record remains the source of truth.
    c.executionCtx.waitUntil(
      (async () => {
        try {
          const application = await applicationService.getById(applicationId);
          if (!application) {
            console.warn(
              { applicationId },
              "Technical check was saved, but its application no longer exists; HR notice skipped",
            );
            return;
          }
          const timelineWrite = footprintRepository
            .record({
              subjectType: "candidate",
              subjectId: application.id,
              event: "techCheckCompleted",
              device: "checker",
              meta: { referenceCode: application.referenceCode },
            })
            .catch((timelineError) => {
              console.error(
                { timelineError, applicationId },
                "Technical check was saved, but the candidate timeline event could not be recorded",
              );
            });
          const hrNotice = applicationService.trySend(
            "technical-check completion notification",
            () => emailService.sendTechCheckCompletionNotification({
              applicationId: application.id,
              referenceCode: application.referenceCode,
              fullName: application.fullName,
              position: application.position,
            }),
          );
          await Promise.all([timelineWrite, hrNotice]);
        } catch (notificationError) {
          console.error(
            { notificationError, applicationId },
            "Technical check was saved, but the HR notification could not be prepared",
          );
        }
      })(),
    );
    return c.json({ ok: true }, 200, { "Cache-Control": "no-store" });
  } catch (err) {
    console.error({ err }, "Failed to record tech check report");
    return c.json({ error: "Failed to record report" }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

app.get("/api/tech-check/status/:token", async (c) => {
  try {
    const status = await techCheckService.getStatus(c.req.param("token"));
    if (!status) {
      return c.json({ ok: false, error: "Unknown token" }, 404, {
        "Cache-Control": "no-store",
      });
    }
    return c.json(
      {
        ok: true,
        used: status.used,
        valid: status.valid,
        expired: status.expired,
        startedAt: status.startedAt,
        expiresAt: status.expiresAt,
        specs: status.used ? status.specs : null,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  } catch (err) {
    console.error({ err }, "Failed to read tech check status");
    return c.json({ error: "Failed to read status" }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

// Upload-speed measurement sink: accepts a body, drains it, returns nothing.
// Nothing is stored; Cloudflare caps body size well above what we need.
app.post("/api/tech-check/upload", async (c) => {
  try {
    let bytes = 0;
    const reader = c.req.raw.body?.getReader();
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value?.byteLength ?? 0;
        if (bytes > 8 * 1024 * 1024) break;
      }
    }
    return c.json({ ok: true, received: bytes });
  } catch {
    return c.json({ ok: false }, 500);
  }
});

// ============================================
// CAMPAIGNS (PUBLIC - Landing pages)
// ============================================
app.get("/api/campaigns/:slug", async (c) => {
  try {
    const result = await campaignService.getPublic(c.req.param("slug"));
    if (!result) {
      return c.json({ error: "Campaign not found" }, 404);
    }
    return c.json({
      campaign: {
        slug: result.campaign.slug,
        channel: result.campaign.channel,
        utmSource: result.campaign.utmSource,
        headline: result.campaign.headline,
        subheadline: result.campaign.subheadline,
        ctaLabel: result.campaign.ctaLabel,
        jobSlug: result.campaign.jobSlug,
      },
      job: result.job,
    });
  } catch (err) {
    console.error({ err }, "Failed to load campaign");
    return c.json({ error: "Failed to load campaign" }, 500);
  }
});

app.post("/api/campaigns/:slug/visit", campaignVisitLimiter, async (c) => {
  try {
    const body = (await parseJson(c)) ?? {};
    const device =
      typeof body?.device === "string" ? body.device.slice(0, 20) : "unknown";
    const clickedCta = body?.clickedCta === true;
    const userAgent = c.req.header("user-agent") ?? undefined;
    const recorded = await campaignService.recordVisit({
      slug: c.req.param("slug"),
      device,
      clickedCta,
      userAgent,
    });
    if (!recorded) {
      return c.json({ error: "Campaign not found" }, 404);
    }
    return c.json({ success: true });
  } catch (err) {
    console.error({ err }, "Failed to record campaign visit");
    return c.json({ error: "Failed to record visit" }, 500);
  }
});

// ============================================
// CANDIDATE AUTH (Magic Link)
// ============================================
const magicLinkSchema = z.object({
  email: z.string().trim().email(),
  turnstileToken: z.string().nullish().transform((value) => value ?? undefined),
});

async function findPersonName(email: string): Promise<string | undefined> {
  try {
    const contact = await contactRepository.findByEmail(email);
    if (contact?.firstName) return contact.firstName;
    if (contact?.fullName) return contact.fullName;

    const apps = await applicationRepository.findByEmail(email);
    if (apps[0]?.fullName) return apps[0].fullName;

    const referral = await referralRepository.findByEmail(email);
    if (referral?.fullName) return referral.fullName;
  } catch (err) {
    console.warn(
      { err, email },
      "Name lookup failed, sending unpersonalized email",
    );
  }
  return undefined;
}

app.post("/api/auth/magic-link", magicLinkLimiter, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "A valid email address is required" }, 400);
    }
    const parsed = magicLinkSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "A valid email address is required" }, 400);
    }

    const normalized = parsed.data.email.toLowerCase().trim();

    // Verify the captcha BEFORE counting against the per-email budget:
    // otherwise anyone can burn a victim's 3/hour allowance with
    // captcha-less requests and lock them out of magic-link sign-in.
    const captchaOk = await verifyTurnstile(parsed.data.turnstileToken, c);
    if (!captchaOk) {
      return c.json({ error: "Security check failed, please try again" }, 400);
    }

    const ok = checkRateLimit(
      `magiclink:email:${normalized}`,
      3,
      60 * 60 * 1000,
      "Too many sign-in attempts for this email, please try again later",
    );
    if (!ok) {
      return c.json(
        {
          error:
            "Too many sign-in attempts for this email, please try again later",
        },
        429,
      );
    }

    const token = await authService.generateMagicToken(normalized);
    const linkUrl = authService.buildMagicLinkUrl(token);

    const fullName = await findPersonName(normalized);

    await emailService.sendMagicLink({ email: normalized, linkUrl, fullName });

    console.log({ email: normalized }, "Magic link sent");
    return c.json({
      success: true,
      message: "Check your email for a magic link.",
    });
  } catch (err) {
    console.error({ err }, "Failed to send magic link");
    return c.json({ error: "Failed to send magic link" }, 500);
  }
});

app.get("/api/auth/verify", async (c) => {
  try {
    const token = c.req.query("token");
    if (!token) {
      return c.json({ error: "Token is required" }, 400);
    }

    const email = await authService.consumeMagicToken(token);
    if (!email) {
      return c.json({ error: "Invalid or expired token" }, 401);
    }

    const sessionToken = await authService.generateSessionToken(email);
    console.log({ email }, "Magic link verified, session issued");

    // Set the session as an HttpOnly cookie as well, so browsers that send it
    // transparently are authenticated without relying on localStorage storage.
    setCandidateCookie(c, sessionToken);

    return c.json({ token: sessionToken, email });
  } catch (err) {
    console.error({ err }, "Failed to verify magic link");
    return c.json({ error: "Invalid or expired token" }, 401);
  }
});

// ============================================
// GOOGLE SIGN-IN (OAuth authorization code + PKCE)
// ============================================
const googleAuthLimiter = rateLimit(
  20,
  15 * 60 * 1000,
  "Too many sign-in attempts, please try again later",
  "google-auth",
);

const googleAuthSchema = z.object({
  code: z.string().min(10).max(4096),
  codeVerifier: z.string().min(43).max(128),
  redirectUri: z.string().url().max(300),
});

function isAllowedGoogleRedirect(redirectUri: string): boolean {
  const { FRONTEND_URL, NODE_ENV } = getEnv();
  const allowed = new Set<string>();
  try {
    allowed.add(new URL("/login/google/callback", FRONTEND_URL).toString());
  } catch {
    // Misconfigured FRONTEND_URL: only loopback dev URIs below can match.
  }
  if (NODE_ENV !== "production") {
    allowed.add("http://127.0.0.1:4179/login/google/callback");
    allowed.add("http://localhost:5173/login/google/callback");
    allowed.add("http://localhost:4179/login/google/callback");
  }
  return allowed.has(redirectUri);
}

app.post("/api/auth/google", googleAuthLimiter, async (c) => {
  try {
    const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = getEnv();
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
      return c.json(
        { error: "Google sign-in is not configured.", code: "google_not_configured" },
        503,
      );
    }
    const parsed = googleAuthSchema.safeParse(await parseJson(c));
    if (!parsed.success) {
      return c.json({ error: "Invalid Google sign-in request." }, 400);
    }
    const { code, codeVerifier, redirectUri } = parsed.data;
    if (!isAllowedGoogleRedirect(redirectUri)) {
      return c.json({ error: "Invalid redirect URI." }, 400);
    }
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
        code_verifier: codeVerifier,
      }),
    });
    if (!tokenRes.ok) {
      return c.json({ error: "Google sign-in failed. Please try again." }, 401);
    }
    const tokenData = (await tokenRes.json()) as { access_token?: string };
    if (!tokenData.access_token) {
      return c.json({ error: "Google sign-in failed. Please try again." }, 401);
    }
    const userRes = await fetch(
      "https://openidconnect.googleapis.com/v1/userinfo",
      { headers: { Authorization: `Bearer ${tokenData.access_token}` } },
    );
    if (!userRes.ok) {
      return c.json({ error: "Google sign-in failed. Please try again." }, 401);
    }
    const user = (await userRes.json()) as {
      email?: string;
      email_verified?: boolean;
    };
    if (!user.email || user.email_verified !== true) {
      return c.json(
        { error: "Google account email is not verified." },
        401,
      );
    }
    const email = user.email.trim().toLowerCase();
    const sessionToken = await authService.generateSessionToken(email);
    console.log({ email }, "Google sign-in verified, session issued");
    setCandidateCookie(c, sessionToken);
    return c.json({ token: sessionToken, email });
  } catch (err) {
    console.error({ err }, "Google sign-in failed");
    return c.json({ error: "Google sign-in failed. Please try again." }, 500);
  }
});

// ============================================
// CANDIDATE PASSWORD ACCOUNTS
// ============================================
const candidatePasswordSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8).max(200),
});

// Application references are public submission receipts, not proof of email ownership.
app.post("/api/auth/register", candidateAuth, rateLimit(10, 15 * 60 * 1000,
  "Too many password changes, please try again later", "candidate-password-change",
  (c) => `candidate-password-change:${c.get("user").email}`), async (c) => {
  try {
    const parsed = z.object({
      password: z.string().min(8).max(200),
      email: z.string().trim().email().optional(),
    }).safeParse(await parseJson(c));
    if (!parsed.success) {
      return c.json(
        {
          error:
            "A password of 8 to 200 characters is required.",
        },
        400,
      );
    }
    const email = c.get("user").email;
    if (parsed.data.email && parsed.data.email.toLowerCase() !== email) {
      return c.json({ error: "You can only change your own password." }, 403);
    }
    await authService.setPasswordAccount(email, parsed.data.password);
    await authService.revokeAllSessions(email);
    const token = await authService.generateSessionToken(email);
    setCandidateCookie(c, token);
    return c.json({ ok: true, token, email });
  } catch (err) {
    console.error({ err }, "Password registration failed");
    return c.json(
      { error: "Could not set your password. Please try again." },
      500,
    );
  }
});

const candLoginLimiter = rateLimit(
  10,
  15 * 60 * 1000,
  "Too many sign-in attempts, please try again later",
  "cand-login",
);

app.post("/api/auth/login-password", candLoginLimiter, async (c) => {
  try {
    const parsed = candidatePasswordSchema.safeParse(await parseJson(c));
    if (!parsed.success) {
      return c.json({ error: "Email and password are required." }, 400);
    }
    const email = parsed.data.email.trim().toLowerCase();
    // Per-email throttle alongside the per-IP limiter above, mirroring the
    // magic-link pattern, so one account cannot be guessed from many IPs.
    const emailLoginOk = checkRateLimit(
      `loginpassword:email:${email}`,
      5,
      60 * 60 * 1000,
      "Too many sign-in attempts for this email, please try again later",
    );
    if (!emailLoginOk) {
      return c.json(
        {
          error:
            "Too many sign-in attempts for this email, please try again later",
        },
        429,
      );
    }
    const sessionToken = await authService.loginWithPassword(
      email,
      parsed.data.password,
    );
    if (!sessionToken) {
      return c.json({ error: "Incorrect email or password." }, 401);
    }
    setCandidateCookie(c, sessionToken);
    return c.json({ token: sessionToken, email });
  } catch (err) {
    console.error({ err }, "Password login failed");
    return c.json({ error: "Sign-in failed. Please try again." }, 500);
  }
});

// Logout for candidates: revokes the server-side session and clears the
// HttpOnly cookie. Safe to call even when unauthenticated.
app.post("/api/auth/logout", async (c) => {
  const token = getCandidateToken(c);

  if (token) {
    try {
      await authService.revokeSession(token);
    } catch (err) {
      console.error({ err }, "Failed to revoke session on logout");
      return c.json({ error: "Could not sign out. Please try again." }, 503);
    }
  }

  c.header(
    "Set-Cookie",
    "swiftjob_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
  );
  return c.json({ success: true });
});

// ============================================
// ADMIN AUTH (JWT)
// ============================================
const adminLoginSchema = z.object({
  email: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(200),
  turnstileToken: z.string().optional(),
});

app.post("/api/admin/login", adminLoginLimiter, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Admin email or username and password are required" }, 400);
    }
    const parsed = adminLoginSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Admin email or username and password are required" }, 400);
    }

    const captchaOk = await verifyTurnstile(parsed.data.turnstileToken, c);
    if (!captchaOk) {
      return c.json({ error: "Security check failed, please try again" }, 400);
    }

    const { ADMIN_EMAIL, ADMIN_USERNAME, ADMIN_PASSWORD, JWT_SECRET } = getEnv();

    if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
      throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD must be set");
    }
    // An empty/short secret makes HS256 tokens forgeable - refuse to issue.
    if (!JWT_SECRET || JWT_SECRET.length < 16) {
      throw new Error("JWT_SECRET must be set to at least 16 characters");
    }

    if (
      !matchesAdminLoginIdentifier(
        parsed.data.email,
        ADMIN_EMAIL,
        ADMIN_USERNAME,
      ) ||
      !matchesAdminPassword(parsed.data.password, ADMIN_PASSWORD)
    ) {
      console.warn({ identifier: parsed.data.email }, "Failed admin login attempt");
      return c.json({ error: "Invalid credentials" }, 401);
    }

    const adminEmail = ADMIN_EMAIL.trim().toLowerCase();
    const token = await new SignJWT({ email: adminEmail, role: "admin" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("1d")
      .sign(new TextEncoder().encode(JWT_SECRET));

    activityRepository
      .record({ actor: adminEmail, action: "admin.login", targetType: "admin", targetEmail: adminEmail, status: "ok" })
      .catch((err) => console.error({ err }, "Failed to log activity"));
    return c.json({ token, user: { email: adminEmail, role: "admin" } });
  } catch (err) {
    console.error({ err }, "Admin login error");
    return c.json({ error: "Login failed" }, 500);
  }
});

async function verifyAdminJwt(
  token: string,
): Promise<{ email: string; role: string } | null> {
  try {
    const { JWT_SECRET } = getEnv();
    // Fail closed, mirroring the candidate guard in services/auth.ts: an
    // empty/short secret would make HS256 tokens forgeable with a known key.
    if (!JWT_SECRET || JWT_SECRET.length < 16) {
      return null;
    }
    const { payload } = await jwtVerify(
      token,
      new TextEncoder().encode(JWT_SECRET),
      { algorithms: ["HS256"] },
    );
    const role = payload.role as string;
    const email = payload.email;
    if (
      (role !== "admin" && role !== "hr") ||
      typeof email !== "string" ||
      email.trim().toLowerCase() !== email ||
      !email.includes("@") ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }
    return { email, role };
  } catch {
    return null;
  }
}

// Admin auth middleware
const adminAuth = async (c: any, next: any) => {
  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return c.json({ error: "Missing or invalid authorization header" }, 401);
  }

  const token = authHeader.slice(7);
  const decoded = await verifyAdminJwt(token);
  if (!decoded) {
    return c.json({ error: "Invalid or expired token" }, 401);
  }
  c.set("user", {
    id: decoded.email,
    email: decoded.email,
    role: decoded.role,
  });
  return next();
};

// Candidate auth middleware
function setCandidateCookie(c: any, token: string) {
  c.header("Set-Cookie", `swiftjob_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${7 * 24 * 3600}`);
}

function getCandidateToken(c: any): string | null {
  const authHeader = c.req.header("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }
  const match = c.req.header("Cookie")?.match(/(?:^|;\s*)swiftjob_session=([^;]+)/);
  try { return match ? decodeURIComponent(match[1]) : null; } catch { return null; }
}

async function candidateAuth(c: any, next: any) {
  const token = getCandidateToken(c);

  if (!token) {
    return c.json({ error: "Missing or invalid authorization header" }, 401);
  }

  const validation = await authService.validateSessionToken(token);
  if (!validation) {
    return c.json({ error: "Invalid or expired token" }, 401);
  }
  if (!validation.valid) {
    return c.json({ error: "Session expired or revoked" }, 401);
  }

  c.set("user", {
    id: validation.email,
    email: validation.email,
    role: "candidate",
  });
  return next();
}

// First-party analytics ingestion. Public by design: most events are
// anonymous. Identity is derived server-side only (HMAC-SHA256 of the
// verified email, keyed by JWT_SECRET) -- client-supplied actor fields are
// rejected by .strict(), so raw PII can never be stored in
// analytics_events.actor_key. No route-level rate
// limiter here: the global apiLimiter on /api/* already applies.
// Analytics paths are stored and returned as pathnames only. Query strings
// can carry credentials/PII (magic-link tokens, emails, reference codes)
// and must never be persisted or echoed to the admin summary.
function analyticsPathname(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  const pathname = value.split(/[?#]/)[0];
  return pathname ? pathname : null;
}

// Keyed actor key for analytics: `v1:` + HMAC-SHA256(normalized email,
// JWT_SECRET) as hex. Keying (instead of the previous unsalted SHA-256 for
// candidates and plaintext email for admins) stops a leaked analytics table
// from being dictionary-reversed into email addresses. Returns null when no
// usable secret is configured rather than falling back to a
// reversible/plaintext key; the secret itself is never logged. The `v1:`
// prefix versions the stored keys: JWT_SECRET is reused as the pepper (no
// separate env var), so rotating it re-keys future actor keys and splits
// actor history at the rotation boundary, with no re-keying path. The admin
// summary never selects actor_key, so summary aggregates are unaffected; the
// format is internal to ingestion/dedup only.
async function analyticsActorKey(email: string): Promise<string | null> {
  try {
    const secret = getEnv().JWT_SECRET;
    if (!secret || secret.length < 16) return null;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(email.trim().toLowerCase()),
    );
    const hex = Array.from(
      new Uint8Array(signature),
      (byte) => byte.toString(16).padStart(2, "0"),
    )
      .join("")
      .toUpperCase();
    return `v1:${hex}`;
  } catch {
    return null;
  }
}

const analyticsText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length ? value : null))
    .nullable()
    .optional();

const analyticsEventSchema = z
  .object({
    eventName: z.enum([
      "page_view",
      "job_view",
      "job_search",
      "apply_start",
      "apply_submit",
      "login_success",
      "locale_changed",
      "currency_changed",
      "job_save",
      "job_unsave",
      "campaign_cta_click",
      "contact_submit",
    ]),
    occurredAt: z.string().trim().min(1).max(40).optional().nullable(),
    sessionId: analyticsText(128),
    entityType: analyticsText(80),
    entityId: analyticsText(160),
    jobSlug: analyticsText(120),
    source: analyticsText(120),
    medium: analyticsText(120),
    campaign: analyticsText(120),
    path: z
      .string()
      .trim()
      .max(512)
      .transform((value) => analyticsPathname(value))
      .nullable()
      .optional(),
    locale: analyticsText(35),
    country: z
      .string()
      .trim()
      .transform((value) => {
        const upper = value.toUpperCase();
        return /^[A-Z]{2}$/.test(upper) ? upper : null;
      })
      .optional(),
    device: analyticsText(40), // accepted, but server-derived device wins below
    properties: z.record(z.unknown()).optional().nullable(),
  })
  .strict();

app.post("/api/analytics/events", async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const parsed = analyticsEventSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid analytics event" }, 400);
    }
    const data = parsed.data;

    let actorType = "anonymous";
    let actorKey: string | null = null;
    try {
      const candidateToken = getCandidateToken(c);
      const candidate = candidateToken
        ? await authService.validateSessionToken(candidateToken)
        : null;
      if (candidate?.valid && candidate.email) {
        actorType = "candidate";
        actorKey = await analyticsActorKey(candidate.email);
      } else {
        const authorization = c.req.header("Authorization") || "";
        const bearer = authorization.startsWith("Bearer ")
          ? authorization.slice(7)
          : "";
        const admin = bearer ? await verifyAdminJwt(bearer) : null;
        if (admin) {
          actorType = "admin";
          actorKey = await analyticsActorKey(admin.email);
        }
      }
    } catch {
      actorType = "anonymous";
      actorKey = null;
    }

    const now = new Date();
    const parsedOccurredAt = data.occurredAt ? new Date(data.occurredAt) : now;
    const occurredAt =
      Number.isNaN(parsedOccurredAt.getTime()) ||
      parsedOccurredAt.getTime() > now.getTime() + 5 * 60 * 1000
        ? now
        : parsedOccurredAt;

    const cfCountry = (c.req.header("cf-ipcountry") || "").toUpperCase();
    const country = /^[A-Z]{2}$/.test(cfCountry)
      ? cfCountry
      : (data.country ?? null);

    await getDb().insert(analyticsEvents).values({
      occurredAt,
      actorType,
      actorKey,
      sessionId: data.sessionId ?? null,
      eventName: data.eventName,
      entityType: data.entityType ?? null,
      entityId: data.entityId ?? null,
      jobSlug: data.jobSlug ?? null,
      source: data.source ?? null,
      medium: data.medium ?? null,
      campaign: data.campaign ?? null,
      path: analyticsPathname(data.path),
      locale: data.locale ?? null,
      country,
      device: detectDeviceType(c.req.header("user-agent") || ""),
      properties: sanitizeMeta(data.properties ?? undefined) ?? {},
    });
    return c.json({ recorded: true }, 202);
  } catch (err) {
    console.error({ err }, "Failed to record analytics event");
    return c.json({ error: "Failed to record analytics event" }, 500);
  }
});

// Admin analytics summary for the Overview insights panel. Aggregates only;
// no candidate PII is selected or returned.
app.get("/api/admin/analytics/summary", adminAuth, async (c) => {
  try {
    const rawDays = parseInt(c.req.query("days") || "7", 10);
    const days = Number.isFinite(rawDays)
      ? Math.min(30, Math.max(1, rawDays))
      : 7;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const db = getDb();

    const byEventRows = await db
      .select({
        eventName: analyticsEvents.eventName,
        count: sql<number>`count(*)::int`,
      })
      .from(analyticsEvents)
      .where(gte(analyticsEvents.occurredAt, since))
      .groupBy(analyticsEvents.eventName)
      .orderBy(desc(sql`count(*)`));

    const byJobRows = await db
      .select({
        jobSlug: analyticsEvents.jobSlug,
        eventName: analyticsEvents.eventName,
        count: sql<number>`count(*)::int`,
      })
      .from(analyticsEvents)
      .where(sql`${gte(analyticsEvents.occurredAt, since)} AND ${analyticsEvents.jobSlug} IS NOT NULL`)
      .groupBy(analyticsEvents.jobSlug, analyticsEvents.eventName);

    const recentRows = await db
      .select({
        eventName: analyticsEvents.eventName,
        occurredAt: analyticsEvents.occurredAt,
        jobSlug: analyticsEvents.jobSlug,
        path: analyticsEvents.path,
      })
      .from(analyticsEvents)
      .where(gte(analyticsEvents.occurredAt, since))
      .orderBy(desc(analyticsEvents.occurredAt))
      .limit(10);

    const byEvent: Record<string, number> = {};
    let totalEvents = 0;
    for (const row of byEventRows) {
      byEvent[row.eventName] = row.count;
      totalEvents += row.count;
    }

    const jobMap = new Map<string, { jobSlug: string; views: number; applies: number }>();
    for (const row of byJobRows) {
      if (!row.jobSlug) continue;
      const entry = jobMap.get(row.jobSlug) ?? {
        jobSlug: row.jobSlug,
        views: 0,
        applies: 0,
      };
      if (row.eventName === "job_view") entry.views += row.count;
      if (row.eventName === "apply_submit") entry.applies += row.count;
      jobMap.set(row.jobSlug, entry);
    }
    const byJob = [...jobMap.values()]
      .filter((j) => j.views > 0 || j.applies > 0)
      .sort((a, b) => b.views + b.applies - (a.views + a.applies))
      .slice(0, 8);

    return c.json({
      days,
      totalEvents,
      byEvent,
      byJob,
      recent: recentRows.map((r) => ({
        eventName: r.eventName,
        occurredAt:
          r.occurredAt instanceof Date
            ? r.occurredAt.toISOString()
            : String(r.occurredAt),
        jobSlug: r.jobSlug,
        // Defence in depth for rows stored before ingest stripping: the
        // summary only ever returns a pathname, never a query string.
        path: analyticsPathname(r.path),
      })),
    });
  } catch (err) {
    console.error({ err }, "Failed to fetch analytics summary");
    return c.json({ error: "Failed to fetch analytics summary" }, 500);
  }
});

const candidateProfileSchema = z.object({
  fullName: z.string().trim().min(1).max(160).optional(),
  phone: z.string().trim().max(40).optional().nullable(),
  country: z.string().trim().max(100).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  timezone: z.string().trim().max(100).optional().nullable(),
  address: z.string().trim().max(240).optional().nullable(),
  linkedinUrl: z.union([httpUrl, z.literal("")]).optional().nullable(),
  portfolioUrl: z.union([httpUrl, z.literal("")]).optional().nullable(),
  headline: z.string().trim().max(180).optional().nullable(),
  skills: z.string().trim().max(2000).optional().nullable(),
  experienceSummary: z.string().trim().max(5000).optional().nullable(),
  education: z.string().trim().max(500).optional().nullable(),
});

function candidateReferralBaseUrl(): string {
  return (getEnv().FRONTEND_URL || "https://swiftjob.online").replace(/\/$/, "");
}

const CANDIDATE_REFERRAL_MIN_REWARD_CENTS = 4000;
const CANDIDATE_REFERRAL_MAX_REWARD_CENTS = 10000;

function candidateReferralReward(job: { referralRewardCents?: number | null } | null | undefined) {
  return {
    rewardCents: job?.referralRewardCents ?? null,
    rewardRangeCents: {
      min: CANDIDATE_REFERRAL_MIN_REWARD_CENTS,
      max: CANDIDATE_REFERRAL_MAX_REWARD_CENTS,
    },
  };
}

// Public destination for account-owned referral links. It reveals only the
// linked role and reward; the owner's identity and account data stay private.
app.get("/api/candidate-referrals/:code", async (c) => {
  try {
    const code = c.req.param("code").trim().toUpperCase();
    if (!/^SJREF-[A-Z0-9]{8}$/.test(code)) return c.json({ error: "Referral link not found" }, 404);
    const link = await candidateRepository.findReferralLink(code);
    if (!link) return c.json({ error: "Referral link not found" }, 404);
    const job = link.jobSlug ? await jobService.getBySlug(link.jobSlug) : null;
    const reward = candidateReferralReward(job);
    return c.json({
      code: link.code,
      jobSlug: link.jobSlug,
      job: job ? { slug: job.slug, title: job.title, summary: job.summary, ...reward } : null,
      ...reward,
    });
  } catch (err) {
    console.error({ err }, "Failed to load candidate referral link");
    return c.json({ error: "Unable to load referral link" }, 500);
  }
});

async function candidateWorkflowView(application: Application) {
  const job = application.jobSlug
    ? await jobService.getBySlug(application.jobSlug)
    : null;
  const track = trackForDepartment(job?.department ?? application.position);
  const techCheck = await techCheckService.getApplicationStatus(application.id);
  const assessmentAvailable = canAccessRoleAssessment(
    application.status,
    techCheck.status,
  );
  // Load the assessment independently of availability so a stored
  // completed result stays visible after the status moves off Shortlisted.
  const existing = await assessmentRepository.findForApplication(
    application.id,
  );
  // C-V3-04: a completed row is loaded even when no longer available so its
  // status/score/answered count are returned below instead of a masked
  // "locked". Only the mcq count is exposed here, never the responses.
  // Draft detail for in-progress rows remains availability-gated.
  const detailed =
    (assessmentAvailable && existing?.status === "in_progress") ||
    existing?.status === "completed"
      ? await assessmentRepository.getDetailed(application.id)
      : null;
  const mcq = detailed?.responses?.mcq ?? {};
  const answered = Object.keys(mcq).length;
  const total = assessmentQuestionCount(track);
  const jobTitle = job?.title ?? application.position;
  const typingRequired = typingCheckRequiredForRole(
    job
      ? {
          title: job.title,
          responsibilities: job.responsibilities,
          requiredQualifications: job.requiredQualifications,
          skills: job.skills,
        }
      : { title: jobTitle },
  );
  const assessmentCompleted = existing?.status === "completed";
  const totalChecks =
    track === "none" ? 1 : assessmentAvailable || assessmentCompleted ? 2 : 1;
  const completedChecks =
    (techCheck.status === "completed" ? 1 : 0) +
    (assessmentCompleted ? 1 : 0);
  return {
    techCheck: {
      required: true,
      status: techCheck.status,
      checkedAt: techCheck.checkedAt,
      typingRequired,
    },
    assessment: {
      required: track !== "none",
      available: assessmentAvailable,
      track,
      title: assessmentTitleForJob(jobTitle, track),
      blurb: assessmentBlurbForJob(jobTitle, track),
      status: assessmentCompleted
        ? "completed"
        : !assessmentAvailable
          ? "locked"
          : existing?.status === "in_progress"
            ? "in_progress"
            : "not_started",
      answered,
      total,
      score: existing?.score ?? null,
      maxScore: existing?.maxScore ?? null,
      completedAt: existing?.completedAt ?? null,
      updatedAt: existing?.updatedAt ?? null,
      completedChecks,
      totalChecks,
    },
  };
}

function candidateApplicationView(
  application: Application,
  nextStep: Record<string, unknown>,
  workflow: Record<string, unknown> = {},
) {
  const {
    id, createdAt, position, fullName, email, phone, country, city, timezone,
    linkedinUrl, portfolioUrl, yearsExperience, education, englishProficiency,
    noticePeriod, expectedSalary, earliestStartDate, skills, relevantExperience,
    coverLetter, roleAnswers, resumePath, resumeFilename, status, referenceCode,
    jobSlug,
  } = application;
  const view: Record<string, unknown> = {
    id, createdAt, position, fullName, email, phone, country, city, timezone,
    linkedinUrl, portfolioUrl, yearsExperience, education, englishProficiency,
    noticePeriod, expectedSalary, earliestStartDate, skills, relevantExperience,
    coverLetter, roleAnswers, resumePath, resumeFilename, status, referenceCode,
    jobSlug,
    ...workflow,
    nextStep: status === "Shortlisted" ? nextStep : { backgroundUrl: "", roomLink: "", delaySeconds: 0 },
  };
  if (status === "Shortlisted") {
    view.meetLink = application.meetLink;
    view.interviewInstructions = application.interviewInstructions;
    view.meetingKey = application.meetingKey;
  }
  return view;
}

// ============================================
// ADMIN ROUTES
// ============================================
app.get("/api/admin/stats", adminAuth, async (c) => {
  try {
    const applications = await applicationService.list();
    const stats = {
      total: applications.length,
      byStatus: applications.reduce(
        (acc, a) => {
          acc[a.status] = (acc[a.status] || 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      ),
      byPosition: applications.reduce(
        (acc, a) => {
          acc[a.position] = (acc[a.position] || 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      ),
      recentApplications: applications.slice(0, 10).map((a) => ({
        // Trim to what the Overview actually renders - full rows would leak
        // cover letters and phone numbers into a dashboard payload.
        id: a.id,
        fullName: a.fullName,
        position: a.position,
        status: a.status,
        createdAt: a.createdAt,
      })),
    };
    return c.json({ stats });
  } catch (err) {
    console.error({ err }, "Failed to fetch stats");
    return c.json({ error: "Failed to retrieve statistics" }, 500);
  }
});

app.get("/api/admin/email-delivery/summary", adminAuth, async (c) => {
  try {
    return c.json(await emailDeliveryService.summary());
  } catch (err) {
    console.error({ err }, "Failed to retrieve email delivery summary");
    return c.json({ error: "Failed to retrieve email delivery summary" }, 500);
  }
});

app.get("/api/admin/applications", adminAuth, async (c) => {
  try {
    const rawPage = parseInt(c.req.query("page") || "1", 10);
    const rawLimit = parseInt(c.req.query("limit") || "20", 10);
    if (!Number.isFinite(rawPage) || !Number.isFinite(rawLimit)) {
      return c.json({ error: "Invalid page/limit" }, 400);
    }
    const page = Math.max(1, rawPage);
    const limit = Math.min(100, Math.max(1, rawLimit));
    const status = c.req.query("status");
    const search = c.req.query("search");
    const footprint = c.req.query("footprint");

    let applications = await applicationService.list();

    const summaries = await footprintRepository.summaryForApplications(
      applications.map((a) => a.id),
    );
    const enriched: (Application & { footprint: FootprintSummary | null })[] =
      applications.map((a) => ({
        ...a,
        footprint: summaries.get(a.id) ?? null,
      }));

    if (footprint) {
      applications = enriched.filter((a) =>
        matchesFootprintFilter(a.footprint, footprint),
      );
    } else {
      applications = enriched;
    }

    if (status) {
      applications = applications.filter((a) => a.status === status);
    }

    if (search) {
      const s = search.trim().toLowerCase();
      applications = applications.filter(
        (a) =>
          // HR deep links carry the application UUID (?search=<id>): match
          // it exactly so emailed "Review application" buttons land on the row.
          a.id.toLowerCase() === s ||
          a.fullName.toLowerCase().includes(s) ||
          a.email.toLowerCase().includes(s) ||
          a.position.toLowerCase().includes(s) ||
          // The confirmation email promises the reference code can be used to
          // find an application - make that true in admin search.
          a.referenceCode
            .toLowerCase()
            .replace(/-/g, "")
            .includes(s.replace(/-/g, "")),
      );
    }

    const total = applications.length;
    const start = (page - 1) * limit;
    const paginated = applications.slice(start, start + limit);
    const assessmentSummaries =
      await assessmentRepository.listSummariesForApplications(
        paginated.map((a) => a.id),
      );
    const withAssessments = paginated.map((a) => ({
      ...a,
      assessment: assessmentSummaries.get(a.id) ?? null,
    }));

    return c.json({
      applications: withAssessments,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error({ err }, "Failed to fetch applications");
    return c.json({ error: "Failed to retrieve applications" }, 500);
  }
});

app.get("/api/admin/applications/:id/assessment", adminAuth, async (c) => {
  try {
    const applicationId = c.req.param("id");
    const application = await applicationRepository.findById(applicationId);
    if (!application) {
      return c.json({ error: "Application not found" }, 404, {
        "Cache-Control": "no-store",
      });
    }

    const [assessment, techCheck] = await Promise.all([
      assessmentRepository.getDetailed(applicationId),
      techCheckService.getApplicationStatus(applicationId),
    ]);
    const storedCheck = assessment?.systemCheck ?? {};
    const storedTool =
      storedCheck.tool && typeof storedCheck.tool === "object" &&
      !Array.isArray(storedCheck.tool)
        ? storedCheck.tool as Record<string, unknown>
        : {};
    const systemCheck =
      techCheck.status === "completed" && techCheck.specs
        ? {
            ...storedCheck,
            tool: { ...storedTool, verified: true, specs: techCheck.specs },
          }
        : storedCheck;

    const detail = assessment
      ? { ...assessment, systemCheck }
      : techCheck.status === "completed"
        ? {
            id: `tech-check-${applicationId}`,
            applicationId,
            jobSlug: application.jobSlug ?? "",
            track: "none",
            status: "completed",
            score: null,
            maxScore: null,
            completedAt: techCheck.checkedAt,
            createdAt: application.createdAt,
            updatedAt: techCheck.checkedAt ?? application.createdAt,
            systemCheck,
            responses: null,
          }
        : null;

    return c.json({ assessment: detail }, 200, {
      "Cache-Control": "no-store",
    });
  } catch (err) {
    console.error({ err }, "Failed to fetch application assessment details");
    return c.json({ error: "Failed to retrieve assessment details" }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

app.get("/api/admin/applications/:id", adminAuth, async (c) => {
  try {
    const application = await applicationService.getById(c.req.param("id"));
    if (!application) {
      return c.json({ error: "Application not found" }, 404);
    }
    return c.json({ application });
  } catch (err) {
    console.error({ err }, "Failed to fetch application");
    return c.json({ error: "Failed to retrieve application" }, 500);
  }
});

const validStatuses = ["New", "Reviewing", "Shortlisted", "Rejected", "Hired"];

app.patch("/api/admin/applications/:id/status", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const {
      status,
      meetLink,
      interviewInstructions,
      meetingKey,
      backgroundUrl,
      roomLink,
      nextStepDelay,
      notifyCandidate,
    } = body as {
      status: string;
      meetLink?: string | null;
      interviewInstructions?: string | null;
      meetingKey?: string | null;
      backgroundUrl?: string | null;
      roomLink?: string | null;
      nextStepDelay?: number | null;
      notifyCandidate?: boolean;
    };

    if (!validStatuses.includes(status)) {
      return c.json({ error: "Invalid status" }, 400);
    }
    if (
      notifyCandidate !== undefined &&
      typeof notifyCandidate !== "boolean"
    ) {
      return c.json({ error: "notifyCandidate must be a boolean" }, 400);
    }

    // Validation failures are client errors - they must return 400 with the
    // reason, not fall through to the generic 500 below.
    const validateNextStepUrl = (value: unknown, label: string) => {
      if (value === undefined) return undefined;
      if (value === null || value === "") return null;
      if (typeof value !== "string" || !isHttpUrl(value.trim())) {
        throw new ValidationError(`${label} must be a valid http(s) URL`);
      }
      return value.trim();
    };
    let delay: number | null | undefined;
    try {
      if (nextStepDelay !== undefined) {
        if (nextStepDelay === null || nextStepDelay === 0) {
          delay = null;
        } else if (
          typeof nextStepDelay !== "number" ||
          !Number.isFinite(nextStepDelay)
        ) {
          throw new ValidationError("Wait time must be a number of seconds");
        } else {
          delay = Math.max(5, Math.min(300, Math.round(nextStepDelay)));
        }
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    let backgroundUrlValidated: string | null | undefined;
    let roomLinkValidated: string | null | undefined;
    try {
      backgroundUrlValidated = validateNextStepUrl(
        backgroundUrl,
        "Background link",
      );
      roomLinkValidated = validateNextStepUrl(roomLink, "Room link");
    } catch (err) {
      if (err instanceof ValidationError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    const result = await applicationService.updateStatus(
      c.req.param("id"),
      status as ApplicationStatus,
      {
        meetLink,
        interviewInstructions,
        meetingKey,
        backgroundUrl: backgroundUrlValidated,
        roomLink: roomLinkValidated,
        nextStepDelay: delay,
        notifyCandidate,
      },
    );
    if (!result) {
      return c.json({ error: "Application not found" }, 404);
    }

    logActivity(c, {
      action: "application.status_changed",
      targetType: "application",
      targetId: result.application.id,
      targetEmail: result.application.email,
      detail: {
        status,
        notifyRequested: result.notification.requested,
        notifySent: result.notification.sent,
      },
      status: "ok",
    });
    console.log(
      {
        applicationId: result.application.id,
        status,
        candidateEmailRequested: result.notification.requested,
        candidateEmailSent: result.notification.sent,
      },
      "Application status updated",
    );
    return c.json(result);
  } catch (err) {
    if ((err as Error)?.name === "ApplicationStatusConflictError") {
      return c.json(
        {
          error:
            "This application was just updated by someone else. Refresh the list and try again.",
          conflict: true,
        },
        409,
      );
    }
    console.error({ err }, "Failed to update application status");
    return c.json({ error: "Failed to update application status" }, 500);
  }
});

app.get("/api/admin/applications/:id/resume", adminAuth, async (c) => {
  try {
    const application = await applicationService.getById(c.req.param("id"));
    if (!application) {
      return c.json({ error: "Application not found" }, 404);
    }
    if (!application.resumePath) {
      return c.json({ error: "No resume uploaded" }, 404);
    }
    const object = await storageService.getObject(application.resumePath);
    if (!object) {
      return c.json({ error: "Resume not found in storage" }, 404);
    }
    const contentType = object.httpMetadata?.contentType ?? "application/pdf";
    const contentDisposition = application.resumeFilename
      ? `attachment; filename="${application.resumeFilename.replace(/[\"\r\n]/g, "")}"`
      : 'attachment; filename="resume"';
    return c.body(object.body as any, 200, {
      "Content-Type": contentType,
      "Content-Disposition": contentDisposition,
      "Cache-Control": "private, no-store",
    });
  } catch (err) {
    console.error({ err }, "Failed to download resume");
    return c.json({ error: "Failed to download resume" }, 500);
  }
});

app.delete("/api/admin/applications/:id", adminAuth, async (c) => {
  try {
    const deleted = await applicationService.deleteApplication(
      c.req.param("id"),
    );
    if (!deleted) {
      return c.json({ error: "Application not found" }, 404);
    }
    logActivity(c, {
      action: "application.deleted",
      targetType: "application",
      targetId: c.req.param("id"),
      status: "ok",
    });
    console.log({ applicationId: c.req.param("id") }, "Application deleted");
    return c.json({ success: true, message: "Application deleted" });
  } catch (err) {
    console.error({ err }, "Failed to delete application");
    return c.json({ error: "Failed to delete application" }, 500);
  }
});

// ============================================
// ADMIN JOBS
// ============================================
app.get("/api/admin/jobs", adminAuth, async (c) => {
  try {
    const jobs = await jobService.listAdmin();
    return c.json({ jobs });
  } catch (err) {
    console.error({ err }, "Failed to fetch jobs");
    return c.json({ error: "Failed to retrieve jobs" }, 500);
  }
});

app.get("/api/admin/jobs/:id", adminAuth, async (c) => {
  try {
    const job = await jobService.getById(c.req.param("id"));
    if (!job) {
      return c.json({ error: "Job not found" }, 404);
    }
    return c.json({ job });
  } catch (err) {
    console.error({ err }, "Failed to fetch job");
    return c.json({ error: "Failed to retrieve job" }, 500);
  }
});

app.post("/api/admin/jobs", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const job = await jobService.create(body);
    logActivity(c, {
      action: "job.created",
      targetType: "job",
      targetId: job.id,
      detail: { slug: job.slug, title: job.title },
      status: "ok",
    });
    console.log({ jobId: job.id, slug: job.slug }, "Job created");
    return c.json({ job }, 201);
  } catch (err) {
    if (err instanceof ValidationError) {
      return c.json({ error: err.message }, 400);
    }
    console.error({ err }, "Failed to create job");
    return c.json({ error: "Failed to create job" }, 500);
  }
});

app.put("/api/admin/jobs/:id", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const job = await jobService.update(c.req.param("id"), body);
    if (!job) {
      return c.json({ error: "Job not found" }, 404);
    }
    logActivity(c, {
      action: "job.updated",
      targetType: "job",
      targetId: job.id,
      detail: { slug: job.slug, title: job.title, isActive: job.isActive },
      status: "ok",
    });
    console.log({ jobId: job.id, slug: job.slug }, "Job updated");
    return c.json({ job });
  } catch (err) {
    if (err instanceof ValidationError) {
      return c.json({ error: err.message }, 400);
    }
    console.error({ err }, "Failed to update job");
    return c.json({ error: "Failed to update job" }, 500);
  }
});

app.delete("/api/admin/jobs/:id", adminAuth, async (c) => {
  try {
    const deleted = await jobService.delete(c.req.param("id"));
    if (!deleted) {
      return c.json({ error: "Job not found" }, 404);
    }
    logActivity(c, {
      action: "job.deleted",
      targetType: "job",
      targetId: c.req.param("id"),
      status: "ok",
    });
    console.log({ jobId: c.req.param("id") }, "Job deleted");
    return c.json({ success: true, message: "Job deleted" });
  } catch (err) {
    console.error({ err }, "Failed to delete job");
    return c.json({ error: "Failed to delete job" }, 500);
  }
});

// ============================================
// ADMIN CAMPAIGNS
// ============================================
const campaignSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase-with-dashes"),
  channel: z.string().min(1).max(40),
  utmSource: z.string().max(80).optional().nullable(),
  jobSlug: z.string().max(80).optional().nullable(),
  headline: z.string().min(1).max(200),
  subheadline: z.string().max(300).default(""),
  ctaLabel: z.string().min(1).max(60).default("Apply now"),
  isEnabled: z.boolean().default(true),
});

app.get("/api/admin/campaigns", adminAuth, async (c) => {
  try {
    const campaigns = await campaignService.listWithStats();
    return c.json({ campaigns });
  } catch (err) {
    console.error({ err }, "Failed to fetch campaigns");
    return c.json({ error: "Failed to retrieve campaigns" }, 500);
  }
});

app.post("/api/admin/campaigns", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) return c.json({ error: "Invalid request body" }, 400);
    const parsed = campaignSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.errors[0].message }, 400);
    }
    const campaign = await campaignService.create({
      name: parsed.data.name,
      slug: parsed.data.slug,
      channel: parsed.data.channel,
      utmSource: parsed.data.utmSource ?? null,
      jobSlug: parsed.data.jobSlug || null,
      headline: parsed.data.headline,
      subheadline: parsed.data.subheadline,
      ctaLabel: parsed.data.ctaLabel,
      isEnabled: parsed.data.isEnabled,
    });
    logActivity(c, {
      action: "admin.campaign_created",
      targetType: "campaign",
      targetId: campaign.id,
      detail: { slug: campaign.slug },
    });
    return c.json({ campaign }, 201);
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.includes("slug already exists")) {
      return c.json({ error: message }, 409);
    }
    console.error({ err }, "Failed to create campaign");
    return c.json(
      { error: message || "Failed to create campaign" },
      message ? 400 : 500,
    );
  }
});

app.put("/api/admin/campaigns/:id", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) return c.json({ error: "Invalid request body" }, 400);
    const parsed = campaignSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.errors[0].message }, 400);
    }
    const campaign = await campaignService.update(c.req.param("id"), {
      name: parsed.data.name,
      slug: parsed.data.slug,
      channel: parsed.data.channel,
      utmSource: parsed.data.utmSource ?? null,
      jobSlug: parsed.data.jobSlug || null,
      headline: parsed.data.headline,
      subheadline: parsed.data.subheadline,
      ctaLabel: parsed.data.ctaLabel,
      isEnabled: parsed.data.isEnabled,
    });
    if (!campaign) {
      return c.json({ error: "Campaign not found" }, 404);
    }
    logActivity(c, {
      action: "admin.campaign_updated",
      targetType: "campaign",
      targetId: campaign.id,
      detail: { slug: campaign.slug },
    });
    return c.json({ campaign });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.includes("slug already exists")) {
      return c.json({ error: message }, 409);
    }
    console.error({ err }, "Failed to update campaign");
    return c.json(
      { error: message || "Failed to update campaign" },
      message ? 400 : 500,
    );
  }
});

app.delete("/api/admin/campaigns/:id", adminAuth, async (c) => {
  try {
    const deleted = await campaignService.remove(c.req.param("id"));
    if (!deleted) {
      return c.json({ error: "Campaign not found" }, 404);
    }
    logActivity(c, {
      action: "admin.campaign_deleted",
      targetType: "campaign",
      targetId: c.req.param("id"),
    });
    return c.json({ success: true, message: "Campaign deleted" });
  } catch (err) {
    console.error({ err }, "Failed to delete campaign");
    return c.json({ error: "Failed to delete campaign" }, 500);
  }
});

// ============================================
// CANDIDATE ROUTES
// ============================================
// Next-step configuration for an application: the per-application overrides
// win; anything blank falls back to the global defaults (referral_content),
// and the room link finally falls back to the application's own meet link.
async function resolveApplicationNextStep(
  application: {
    backgroundUrl?: string | null;
    roomLink?: string | null;
    meetLink?: string | null;
    nextStepDelay?: number | null;
  },
  preloadedGlobal?: Record<string, string>,
): Promise<{ backgroundUrl: string; roomLink: string; delaySeconds: number }> {
  const global = preloadedGlobal ?? (await referralService.getContent());
  const delayRaw =
    application.nextStepDelay ?? parseInt(global.nextStepDelay ?? "", 10);
  return {
    backgroundUrl: "",
    roomLink: (
      application.roomLink ||
      application.meetLink ||
      global.roomLink ||
      ""
    ).trim(),
    delaySeconds: Number.isFinite(delayRaw)
      ? Math.max(5, Math.min(300, delayRaw))
      : 12,
  };
}

app.get("/api/candidate/applications", candidateAuth, async (c) => {
  try {
    const user = c.get("user");
    const applications = await applicationService.findByEmail(user.email);
    // Cache the global content once per request instead of an N+1 query per
    // application. Next-step machinery only ships for shortlisted candidates -
    // rejected/new applicants must never receive room links in the payload.
    const globalContent = await referralService.getContent();
    const withNextStep = [];
    for (const application of applications) {
      const workflow = await candidateWorkflowView(application);
      withNextStep.push(candidateApplicationView(application,
        application.status === "Shortlisted" ? await resolveApplicationNextStep(application, globalContent) : {},
        workflow));
    }
    return c.json({ applications: withNextStep });
  } catch (err) {
    console.error({ err }, "Failed to retrieve applications");
    return c.json({ error: "Failed to retrieve applications" }, 500);
  }
});

app.get("/api/candidate/profile", candidateAuth, async (c) => {
  try {
    const email = c.get("user").email;
    let profile = await candidateRepository.getProfile(email);
    const applications = await applicationService.findByEmail(email);
    const latestForSeed = applications[0];
    // Seed source is the first application (newest-first) that actually
    // has a resume; the latest application may have none.
    const firstWithResumeForSeed = applications.find(
      (application) => application.resumePath,
    );
    // Seed (or re-seed) the profile CV as a profile-owned COPY so deleting
    // the source application cannot break the saved CV.
    let copiedResume: { path: string; filename: string | null } | null = null;
    let seedCopyFailed = false;
    if (firstWithResumeForSeed?.resumePath && (!profile || !profile.resumePath)) {
      try {
        const copied = await storageService.duplicateForProfile(
          firstWithResumeForSeed.resumePath,
          firstWithResumeForSeed.resumeFilename,
        );
        copiedResume = { path: copied.key, filename: copied.filename };
      } catch {
        // Fall back to the carrier path (legacy shared claim) instead of
        // dropping the saved CV; the migration below retries on a later read.
        seedCopyFailed = true;
        console.warn("Profile resume copy failed; falling back to the carrier resume.");
        copiedResume = firstWithResumeForSeed?.resumePath
          ? { path: firstWithResumeForSeed.resumePath, filename: firstWithResumeForSeed.resumeFilename }
          : null;
      }
    }
    if (!profile) {
      profile = await candidateRepository.upsertProfile(email, latestForSeed ? {
        fullName: latestForSeed.fullName,
        phone: latestForSeed.phone,
        country: latestForSeed.country,
        city: latestForSeed.city,
        timezone: latestForSeed.timezone,
        linkedinUrl: latestForSeed.linkedinUrl,
        portfolioUrl: latestForSeed.portfolioUrl,
        skills: latestForSeed.skills,
        experienceSummary: latestForSeed.relevantExperience,
        education: latestForSeed.education,
        resumePath: copiedResume?.path ?? null,
        resumeFilename: copiedResume?.filename ?? null,
      } : {});
    } else if (copiedResume) {
      profile = await candidateRepository.upsertProfile(email, {
        resumePath: copiedResume.path,
        resumeFilename: copiedResume.filename,
      });
    }
    // Legacy migration: a profile still pointing at a shared application
    // resume gets its own profile-owned copy. Once the copied key is stored
    // the profile- prefix guard stops this running on every later read.
    // Skipped in the same request as a failed seed copy (handled above).
    if (
      !seedCopyFailed &&
      profile.resumePath &&
      !profile.resumePath.startsWith("resumes/profile-")
    ) {
      const legacyResumePath = profile.resumePath;
      const legacyCarrier = applications.find(
        (application) => application.resumePath === legacyResumePath,
      );
      if (legacyCarrier) {
        try {
          const copied = await storageService.duplicateForProfile(
            legacyResumePath,
            legacyCarrier.resumeFilename,
          );
          profile = await candidateRepository.upsertProfile(email, {
            resumePath: copied.key,
            resumeFilename: copied.filename,
          });
        } catch {
          console.warn("Profile resume migration copy failed; keeping the shared resume reference.");
        }
      }
    }
    // A profile-owned path is only a claim: verify the object exists
    // before offering it. A missing object clears the claim so the seed
    // above can re-copy from an application on the next read.
    let isProfileOwnedResume = Boolean(
      profile.resumePath && profile.resumePath.startsWith("resumes/profile-"),
    );
    if (isProfileOwnedResume && profile.resumePath) {
      try {
        const object = await storageService.getObject(profile.resumePath);
        if (!object) {
          profile = await candidateRepository.upsertProfile(email, {
            resumePath: null,
            resumeFilename: null,
          });
          isProfileOwnedResume = false;
        }
      } catch {
        // Storage hiccup: keep the claim; the apply-time check still gates use.
      }
    }
    const matchingResumeApplication = profile.resumePath
      ? applications.find((application) => application.resumePath === profile.resumePath)
      : undefined;
    const publicProfile = {
      fullName: profile.fullName,
      phone: profile.phone,
      country: profile.country,
      city: profile.city,
      timezone: profile.timezone,
      address: profile.address,
      linkedinUrl: profile.linkedinUrl,
      portfolioUrl: profile.portfolioUrl,
      headline: profile.headline,
      skills: profile.skills,
      experienceSummary: profile.experienceSummary,
      education: profile.education,
      // Never claim a saved CV the apply endpoint cannot actually offer.
      // Legacy shared-ref profiles match an application by path; copied
      // profiles are claimed via the profile-owned object itself.
      resumeFilename:
        matchingResumeApplication || isProfileOwnedResume
          ? profile.resumeFilename
          : null,
    };
    const latest = applications[0];
    return c.json({
      email,
      profile: publicProfile,
      applicationDefaults: latest ? {
        fullName: latest.fullName,
        phone: latest.phone,
        country: latest.country,
        city: latest.city,
        timezone: latest.timezone,
        linkedinUrl: latest.linkedinUrl,
        portfolioUrl: latest.portfolioUrl,
        yearsExperience: latest.yearsExperience,
        education: latest.education,
        englishProficiency: latest.englishProficiency,
        noticePeriod: latest.noticePeriod,
        expectedSalary: latest.expectedSalary,
        earliestStartDate: latest.earliestStartDate,
        skills: latest.skills,
        relevantExperience: latest.relevantExperience,
      } : null,
      savedResume: matchingResumeApplication && profile.resumeFilename
        ? {
            applicationId: matchingResumeApplication.id,
            filename: profile.resumeFilename,
          }
        : isProfileOwnedResume && profile.resumeFilename
          ? {
              // The apply endpoint uses the profile-owned copy directly
              // (profile-first branch, carrier id not consulted), so a
              // profile-owned CV stays offerable even when no application
              // remains; the nil UUID is only a placeholder carrier token.
              applicationId: latest?.id ?? "00000000-0000-0000-0000-000000000000",
              filename: profile.resumeFilename,
            }
          : null,
    });
  } catch (err) {
    console.error({ err }, "Failed to retrieve candidate profile");
    return c.json({ error: "Failed to retrieve profile" }, 500);
  }
});

app.get("/api/candidate/saved-jobs", candidateAuth, async (c) => {
  try {
    const rows = await savedJobsRepository.listForCandidate(c.get("user").email);
    return c.json({
      savedJobs: rows.map((r) => ({
        slug: r.jobSlug,
        title: r.title,
        savedAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
      })),
    });
  } catch (err) {
    console.error({ err }, "Failed to list saved jobs");
    return c.json({ error: "Failed to list saved jobs" }, 500);
  }
});

const savedJobSchema = z.object({
  jobSlug: z.string().trim().min(1).max(120),
  title: z.string().trim().max(300).optional().default(""),
});

app.post("/api/candidate/saved-jobs", candidateAuth, async (c) => {
  try {
    const parsed = savedJobSchema.safeParse(await parseJson(c));
    if (!parsed.success) return c.json({ error: "Invalid saved job" }, 400);
    const row = await savedJobsRepository.add(
      c.get("user").email,
      parsed.data.jobSlug,
      parsed.data.title,
    );
    return c.json({ savedJob: { slug: row.jobSlug, title: row.title } }, 201);
  } catch (err) {
    console.error({ err }, "Failed to save job");
    return c.json({ error: "Failed to save job" }, 500);
  }
});

app.delete("/api/candidate/saved-jobs/:slug", candidateAuth, async (c) => {
  try {
    await savedJobsRepository.remove(c.get("user").email, c.req.param("slug"));
    return c.json({ success: true });
  } catch (err) {
    console.error({ err }, "Failed to remove saved job");
    return c.json({ error: "Failed to remove saved job" }, 500);
  }
});

app.patch("/api/candidate/profile", candidateAuth, async (c) => {
  try {
    const parsed = candidateProfileSchema.safeParse(await parseJson(c));
    if (!parsed.success) return c.json({ error: parsed.error.errors[0]?.message ?? "Invalid profile" }, 400);
    const profile = await candidateRepository.upsertProfile(c.get("user").email, parsed.data);
    return c.json({ profile });
  } catch (err) {
    console.error({ err }, "Failed to update candidate profile");
    return c.json({ error: "Failed to update profile" }, 500);
  }
});

app.get("/api/candidate/referrals", candidateAuth, async (c) => {
  try {
    const email = c.get("user").email;
    await candidateRepository.ensureDefaultReferralLink(email);
    const [links, referrals] = await Promise.all([
      candidateRepository.listReferralLinks(email),
      candidateRepository.listReferrals(email),
    ]);
    const enrichedLinks = await Promise.all(links.map(async (link) => {
      const job = link.jobSlug ? await jobService.getBySlug(link.jobSlug) : null;
      const reward = candidateReferralReward(job);
      return {
        code: link.code,
        jobSlug: link.jobSlug,
        jobTitle: job?.title ?? "Any open position",
        ...reward,
        url: `${candidateReferralBaseUrl()}/r/${link.code}`,
      };
    }));
    const totals = referrals.reduce((acc, row) => {
      acc.total += 1;
      if (row.status === "hired") acc.hired += 1;
      if (row.payoutStatus === "paid") acc.paidCents += row.rewardCents;
      else if (row.status === "hired") acc.pendingCents += row.rewardCents;
      return acc;
    }, { total: 0, hired: 0, pendingCents: 0, paidCents: 0 });
    return c.json({ links: enrichedLinks, referrals, totals });
  } catch (err) {
    console.error({ err }, "Failed to retrieve candidate referrals");
    return c.json({ error: "Failed to retrieve referrals" }, 500);
  }
});

app.post("/api/candidate/referrals", candidateAuth, async (c) => {
  try {
    const body = (await parseJson(c)) ?? {};
    const jobSlug = typeof body.jobSlug === "string" && body.jobSlug.trim() ? body.jobSlug.trim() : null;
    if (jobSlug && !(await jobService.getBySlug(jobSlug))) return c.json({ error: "That position is not available." }, 400);
    const link = await candidateRepository.createReferralLink(c.get("user").email, jobSlug);
    const job = jobSlug ? await jobService.getBySlug(jobSlug) : null;
    const reward = candidateReferralReward(job);
    return c.json({ link: { code: link.code, jobSlug, jobTitle: job?.title ?? "Any open position", ...reward, url: `${candidateReferralBaseUrl()}/r/${link.code}` } }, 201);
  } catch (err) {
    console.error({ err }, "Failed to create candidate referral link");
    return c.json({ error: "Failed to create referral link" }, 500);
  }
});

app.delete("/api/candidate/referrals/:code", candidateAuth, async (c) => {
  try {
    const removed = await candidateRepository.deactivateReferralLink(
      c.get("user").email,
      c.req.param("code"),
    );
    if (!removed) return c.json({ error: "Referral link not found" }, 404);
    return c.json({ ok: true });
  } catch (err) {
    console.error({ err }, "Failed to revoke candidate referral link");
    return c.json({ error: "Failed to revoke referral link" }, 500);
  }
});

app.get("/api/candidate/applications/:id", candidateAuth, async (c) => {
  try {
    const user = c.get("user");
    const application = await applicationService.getById(c.req.param("id"));
    if (!application) {
      return c.json({ error: "Application not found" }, 404);
    }
    if (application.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
      return c.json(
        { error: "You do not have access to this application" },
        403,
      );
    }
    return c.json({ application: candidateApplicationView(application,
      application.status === "Shortlisted" ? await resolveApplicationNextStep(application) : {},
      await candidateWorkflowView(application)) });
  } catch (err) {
    console.error({ err }, "Failed to retrieve application");
    return c.json({ error: "Failed to retrieve application" }, 500);
  }
});

// Retired endpoint kept for old clients. SwiftJob no longer fetches
// third-party background URLs on behalf of candidates.
app.post(
  "/api/candidate/applications/:id/background",
  candidateAuth,
  async (c) => {
    return c.json({ error: "Background URL loading has been retired." }, 410);
  },
);

app.get("/api/candidate/applications/:id/resume", candidateAuth, async (c) => {
  try {
    const user = c.get("user");
    const application = await applicationService.getById(c.req.param("id"));
    if (!application) {
      return c.json({ error: "Application not found" }, 404);
    }
    if (application.email.toLowerCase() !== user.email.toLowerCase()) {
      return c.json(
        { error: "You do not have access to this application" },
        403,
      );
    }
    if (!application.resumePath) {
      return c.json({ error: "No resume uploaded" }, 404);
    }
    const object = await storageService.getObject(application.resumePath);
    if (!object) {
      return c.json({ error: "Resume not found in storage" }, 404);
    }
    const contentType = object.httpMetadata?.contentType ?? "application/pdf";
    const contentDisposition = application.resumeFilename
      ? `attachment; filename="${application.resumeFilename.replace(/[\"\r\n]/g, "")}"`
      : 'attachment; filename="resume"';
    return c.body(object.body as any, 200, {
      "Content-Type": contentType,
      "Content-Disposition": contentDisposition,
      "Cache-Control": "private, no-store",
    });
  } catch (err) {
    console.error({ err }, "Failed to download resume");
    return c.json({ error: "Failed to retrieve application" }, 500);
  }
});

app.post("/api/candidate/footprint", candidateAuth, async (c) => {
  try {
    const user = c.get("user");
    const body = (await parseJson(c)) ?? {};
    const applicationId =
      typeof body?.applicationId === "string" ? body.applicationId : "";
    const allowedEvents = [
      "visit",
      "proceed",
      "download",
      "blocked",
      "roomRevealed",
    ] as const;
    const event = allowedEvents.includes(body?.event)
      ? (body.event as (typeof allowedEvents)[number])
      : "visit";
    if (!applicationId) {
      return c.json({ error: "applicationId is required" }, 400);
    }
    const application = await applicationService.getById(applicationId);
    if (!application) {
      return c.json({ error: "Application not found" }, 404);
    }
    if (application.email.toLowerCase() !== user.email.toLowerCase()) {
      return c.json(
        { error: "You do not have access to this application" },
        403,
      );
    }
    const clientDevice = typeof body?.device === "string" ? body.device : "";
    const device = /^(mobile|laptop)$/i.test(clientDevice)
      ? clientDevice.toLowerCase()
      : detectDeviceType(c.req.header("user-agent") || "");
    await footprintRepository.record({
      subjectType: "candidate",
      subjectId: applicationId,
      event,
      device,
      userAgent: c.req.header("user-agent") ?? undefined,
      meta: sanitizeMeta(body?.meta),
    });
    return c.json({ success: true, device });
  } catch (err) {
    console.error({ err }, "Failed to record candidate footprint");
    return c.json({ error: "Failed to record footprint" }, 500);
  }
});

// ============================================
// REFERRALS - Public
// ============================================
app.get("/api/referrals/:code", async (c) => {
  try {
    const referral = await referralService.getByCode(c.req.param("code"));
    if (!referral) {
      return c.json({ error: "Referral not found" }, 404);
    }
    const content = await referralService.getContentForReferral(referral);
    const nextStep = await referralService.getNextStepForReferral(
      c.req.param("code"),
    );
    // ReferralPage only navigates straight to meetingUrl when there is NO
    // next-step flow (hasRoomLink false); getNextStepForReferral falls back
    // to meetingUrl as the room link, so a set meetingUrl always implies
    // hasRoomLink true, the flow opens, and the link is fetched from the
    // reveal endpoint after the wait. Omitting meetingUrl here (while a
    // room link exists) therefore cannot break that page, and it stops a
    // code holder from bypassing the reveal wait. The configured room /
    // background URLs must not ride along in the content spread either.
    const {
      roomLink: _contentRoomLink,
      backgroundUrl: _contentBackgroundUrl,
      ...safeContent
    } = content;
    return c.json({
      referral: {
        referralCode: referral.referralCode,
        fullName: referral.fullName,
        referredBy: referral.referredBy,
        jobTitle: referral.jobTitle,
        meetingUrl: nextStep.roomLink ? null : referral.meetingUrl,
        status: referral.status,
      },
      content: {
        ...safeContent,
        hrEmail: getSupportMailbox(),
      },
      nextStep: {
        backgroundUrl: "",
        delaySeconds: nextStep.delaySeconds,
        // Do not ship the room link in the page payload. It is only returned
        // by the reveal endpoint after the wait.
        hasRoomLink: Boolean(nextStep.roomLink),
        roomLink: "",
      },
    });
  } catch (err) {
    console.error(
      `Failed to load referral: ${err instanceof Error ? err.message : String(err)}`,
    );
    return c.json({ error: "Failed to load referral" }, 500);
  }
});

app.post("/api/referrals/:code/visit", referralClickLimiter, async (c) => {
  try {
    const body = (await parseJson(c)) ?? {};
    const clientDevice = typeof body?.device === "string" ? body.device : "";
    const meta = sanitizeMeta(body?.meta);
    const device = /^(mobile|laptop)$/i.test(clientDevice)
      ? clientDevice.toLowerCase()
      : meta?.verdict === "mobile"
        ? "mobile"
        : detectDeviceType(c.req.header("user-agent") || "");
    const recorded = await referralService.recordVisit(
      c.req.param("code"),
      device,
      meta,
    );
    return c.json({ success: true, device, recorded });
  } catch (err) {
    console.error({ err }, "Failed to record referral visit");
    return c.json({ error: "Failed to record visit" }, 500);
  }
});

// Record that a referral clicked "continue" (public). The device type is
// derived server-side from the User-Agent header rather than trusted from the
// client body, and it is rate-limited per IP to prevent click/metadata fraud.
function detectDeviceType(userAgent: string): "mobile" | "laptop" {
  const ua = (userAgent || "").toLowerCase();
  const mobile =
    /mobile|iphone|ipad|android|ios|windows phone|blackberry|opera mini|ucbrowser/i.test(
      ua,
    );
  return mobile ? "mobile" : "laptop";
}

// Accepts only flat objects of primitive values (strings/numbers/booleans) so
// clients can send device-signal breakdowns without injecting arbitrary data.
function sanitizeMeta(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (Object.keys(out).length >= 40) break;
    if (typeof v === "string") {
      if (v.length <= 200) out[k] = v;
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

function matchesFootprintFilter(
  footprint: {
    visits: number;
    clicks: number;
    blocked: number;
    hesitant: boolean;
  } | null,
  filter: string,
): boolean {
  if (!footprint) {
    return filter === "not_visited" || filter === "not_clicked";
  }
  switch (filter) {
    case "visited":
      return footprint.visits > 0;
    case "not_visited":
      return footprint.visits === 0;
    case "clicked":
    case "proceeded":
      return footprint.clicks > 0;
    case "not_clicked":
      return footprint.clicks === 0;
    // The admin label is "Visited but not proceeded" - never-engaged
    // candidates must not pollute this segment.
    case "not_proceeded":
      return footprint.visits > 0 && footprint.clicks === 0;
    case "hesitant":
      return footprint.hesitant;
    case "blocked":
      return footprint.blocked > 0;
    default:
      return true;
  }
}

app.post("/api/referrals/:code/click", referralClickLimiter, async (c) => {
  try {
    const body = (await parseJson(c)) ?? {};
    const meta = sanitizeMeta(body?.meta);
    const metaMobile = meta?.verdict === "mobile";
    const device = metaMobile
      ? "mobile"
      : detectDeviceType(c.req.header("user-agent") || "");
    // The client reports when this click continues to the apply fallback -
    // a mobile user who was redirected was NOT blocked and must not be
    // recorded as blocked.
    const applyFallback =
      typeof body?.path === "string" && body.path === "apply-fallback";

    const referral = await referralService.recordClick(
      c.req.param("code"),
      device,
      meta,
    );
    if (!referral) {
      return c.json({ error: "Referral not found" }, 404);
    }

    // A "click" from a mobile device means the user tried to proceed and was
    // blocked - record that attempt so the admin can follow up. The client
    // guard's verdict (meta) is trusted over the UA because desktop-site mode
    // spoofs the UA header.
    if (device === "mobile" && !applyFallback) {
      await footprintRepository.record({
        subjectType: "referral",
        subjectId: referral.id,
        event: "blocked",
        device,
        userAgent: c.req.header("user-agent") ?? undefined,
        meta: { ...(meta ?? {}), reason: "mobile-device-blocked" },
      });
    }

    // Throttle the HR notification: one eager candidate refreshing the page
    // must not flood the inbox. Max 2 emails per referral per hour; the click
    // itself is always recorded.
    if (checkRateLimit(`clicknote:${referral.id}`, 2, 60 * 60 * 1000, "")) {
      const clickedAt = referral.lastClickedAt ?? new Date();
      c.executionCtx.waitUntil(
        emailService
          .sendReferralClickNotification({
            fullName: referral.fullName,
            referredBy: referral.referredBy,
            position: referral.jobTitle ?? "this role",
            referralCode: referral.referralCode,
            deviceType: device,
            clickedAt,
          })
          .catch((err) =>
            console.error({ err }, "Failed to notify admin of click"),
          ),
      );
    }

    return c.json({
      success: true,
      device,
      clickCount: referral.clickCount,
      allowed: device === "laptop",
    });
  } catch (err) {
    console.error({ err }, "Failed to record referral click");
    return c.json({ error: "Failed to record click" }, 500);
  }
});

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

app.post("/api/referrals/:code/background", referralClickLimiter, async (c) => {
  return c.json({ error: "Background URL loading has been retired." }, 410);
});

// The candidate's room link was surfaced after the wait - recorded so admins
// see the full sequence (visit -> click -> background -> roomRevealed).
app.post("/api/referrals/:code/reveal", referralClickLimiter, async (c) => {
  try {
    const code = c.req.param("code");
    const nextStep = await referralService.getNextStepForReferral(code);
    // Server-side wait enforcement: when a delay is configured, the room
    // link is only revealed once at least delaySeconds have elapsed since
    // the most recent recorded click (lastClickedAt, set when the visitor
    // presses Continue, immediately before the client countdown starts).
    // Too-early reveals get 425 with retryAfterSeconds; the client retry
    // succeeds once the elapsed time reaches the delay, since lastClickedAt
    // only moves on a new click. A delay of 0/unset (including an unknown
    // code, where getNextStepForReferral returns 0) keeps the previous
    // no-delay behavior.
    const delaySeconds = nextStep.delaySeconds;
    if (Number.isFinite(delaySeconds) && delaySeconds > 0) {
      const referral = await referralService.getByCode(code);
      if (referral) {
        const rawClickedAt = referral.lastClickedAt;
        const clickedAtMs =
          rawClickedAt instanceof Date
            ? rawClickedAt.getTime()
            : rawClickedAt
              ? new Date(String(rawClickedAt)).getTime()
              : Number.NaN;
        const delayMs = delaySeconds * 1000;
        const elapsedMs = Date.now() - clickedAtMs;
        if (!Number.isFinite(clickedAtMs) || elapsedMs < delayMs) {
          const retryAfterSeconds = Number.isFinite(clickedAtMs)
            ? Math.max(1, Math.ceil((delayMs - elapsedMs) / 1000))
            : delaySeconds;
          return c.json(
            {
              success: false,
              error:
                "Your room is still being prepared. Please wait a moment and try again.",
              requiresClick: !Number.isFinite(clickedAtMs),
              retryAfterSeconds,
            },
            425,
            { "Retry-After": String(retryAfterSeconds) },
          );
        }
      }
    }
    c.executionCtx.waitUntil(
      referralService
        .recordRoomRevealed(code)
        .catch((err) => console.error({ err }, "Failed to log reveal")),
    );
    // The room link is only returned here, after the wait completes, so the
    // page payload never exposes it ahead of the reveal.
    return c.json({ success: true, roomLink: nextStep.roomLink || null });
  } catch (err) {
    console.error({ err }, "Failed to record reveal");
    return c.json({ error: "Failed to record reveal" }, 500);
  }
});

// Fire-and-forget audit logging for admin actions. Never throws into the
// caller: a failed audit row is logged and the main action still succeeded.
function logActivity(
  c: any,
  input: Omit<Parameters<typeof activityRepository.record>[0], "actor">,
): void {
  const actor =
    (c.get("user") as { email?: string } | undefined)?.email ?? "admin";
  const guarded = activityRepository
    .record({ ...input, actor })
    .catch((err) => console.error({ err }, "Failed to log activity"));
  try {
    // Keep the audit write alive past the response on Workers; without an
    // execution context (tests/CLI) the caught promise still runs.
    c.executionCtx?.waitUntil(guarded);
  } catch {
    // Execution context unavailable: floating caught promise is fine.
  }
}

// ============================================
// MAIL & ACTIVITY (ADMIN)
// ============================================
const mailSendSchema = z.object({
  recipients: z
    .array(
      z.object({
        email: z.string().email(),
        fullName: z.string().optional(),
      }),
    )
    .min(1)
    .max(100),
  mode: z.enum(["referral", "custom"]),
  referredBy: z.string().optional(),
  jobSlug: z.string().trim().min(1).optional(),
  subject: z.string().optional(),
  body: z.string().optional(),
});

app.post("/api/admin/mail/send", adminAuth, async (c) => {
  try {
    const raw = await parseJson(c);
    if (raw === null) {
      return c.json(
        { error: "Invalid payload: valid recipient emails are required" },
        400,
      );
    }
    const parsed = mailSendSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid payload: valid recipient emails are required" },
        400,
      );
    }
    const { recipients, mode, referredBy, jobSlug, subject, body } = parsed.data;
    const actor = (c.get("user") as { email?: string })?.email ?? "admin";

    let referralJobTitle: string | undefined;
    if (mode === "referral") {
      const selectedSlug = jobSlug?.trim();
      if (!selectedSlug) {
        return c.json(
          { error: "Choose an open role before sending a referral invite." },
          400,
        );
      }
      const selectedJob = await jobService.getBySlug(selectedSlug);
      if (!selectedJob) {
        return c.json(
          { error: "That role is no longer open. Choose another open role." },
          400,
        );
      }
      // Always use the database title for the referral record and email. The
      // admin UI sends a slug so a hand-edited title cannot drift from the job.
      referralJobTitle = selectedJob.title;
    }

    let sentCount = 0;
    let createdCount = 0;
    const failed: Array<{ email: string; error: string }> = [];
    const results: Array<{
      email: string;
      created?: boolean;
      sent: boolean;
      code?: string | null;
      error?: string;
    }> = [];

    // Referral mode burns several DB subrequests + a Resend send per
    // recipient - check the daily budget ONCE up front and process the batch
    // with bounded concurrency so large blasts can actually complete.
    let toProcess = recipients;
    if (mode === "referral") {
      const budget = await referralService.getSendStatus();
      if (budget.remaining <= 0) {
        return c.json(
          { error: "Daily send limit reached. No messages were sent." },
          429,
        );
      }
      // Enforce the daily budget server-side: never process more than the
      // remaining allowance, however the batch was composed client-side.
      if (recipients.length > budget.remaining) {
        toProcess = recipients.slice(0, budget.remaining);
      }
    }

    const processRecipient = async (recipient: {
      email: string;
      fullName?: string;
    }) => {
      const email = recipient.email.trim().toLowerCase();
      try {
        if (mode === "referral") {
          const out = await referralService.sendInvitationToRecipient({
            email,
            fullName: recipient.fullName,
            referredBy,
            jobTitle: referralJobTitle,
            skipStatusCheck: true,
          });
          if (out.created) createdCount++;
          if (out.sent) {
            sentCount++;
            results.push({
              email,
              created: out.created,
              sent: true,
              code: out.referral?.referralCode ?? null,
            });
          } else {
            failed.push({ email, error: out.error ?? "Send failed" });
            results.push({
              email,
              created: out.created,
              sent: false,
              error: out.error ?? "Send failed",
            });
          }
          await activityRepository.record({
            actor,
            action: "mail.referral_sent",
            targetType: "referral",
            targetId: out.referral?.id,
            targetEmail: email,
            detail: {
              code: out.referral?.referralCode ?? null,
              created: out.created,
              referredBy: referredBy?.trim() || null,
              jobTitle: referralJobTitle ?? null,
            },
            status: out.sent ? "ok" : "failed",
            error: out.sent ? null : (out.error ?? "Send failed"),
          });
        } else {
          const cleanSubject = (subject ?? "").trim();
          const cleanBody = (body ?? "").trim();
          if (!cleanSubject) throw new Error("Subject is required");
          if (!cleanBody) throw new Error("Message body is required");
          await emailService.sendCustomEmail({
            email,
            subject: cleanSubject,
            body: cleanBody,
          });
          sentCount++;
          results.push({ email, sent: true });
          await activityRepository.record({
            actor,
            action: "mail.custom_sent",
            targetType: "email",
            targetEmail: email,
            detail: { subject: cleanSubject },
            status: "ok",
          });
        }
      } catch (err) {
        const message = (err as Error).message || "Send failed";
        failed.push({ email, error: message });
        results.push({ email, sent: false, error: message });
        await activityRepository
          .record({
            actor,
            action:
              mode === "referral" ? "mail.referral_sent" : "mail.custom_sent",
            targetType: mode === "referral" ? "referral" : "email",
            targetEmail: email,
            detail: { mode },
            status: "failed",
            error: message,
          })
          .catch(() => {});
      }
    };

    // Bounded-concurrency pool (4) - sequential processing of up to 100
    // recipients cannot finish inside Worker wall-clock/subrequest limits.
    const queue = [...toProcess];
    const workers = Array.from({ length: 4 }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (!next) break;
        await processRecipient(next);
      }
    });
    await Promise.all(workers);

    return c.json({
      sent: sentCount,
      created: createdCount,
      skipped: recipients.length - toProcess.length,
      failed,
      results,
    });
  } catch (err) {
    console.error({ err }, "Mail send failed");
    return c.json({ error: "Mail send failed" }, 500);
  }
});

app.get("/api/admin/activities", adminAuth, async (c) => {
  try {
    const limit = Math.min(
      200,
      Math.max(1, parseInt(c.req.query("limit") || "50")),
    );
    const action = c.req.query("action") || undefined;
    const email = c.req.query("email") || undefined;
    const events = await activityRepository.list({ limit, action, email });
    const total = await activityRepository.count({ action, email });
    return c.json({ events, total });
  } catch (err) {
    console.error({ err }, "Failed to fetch activities");
    return c.json({ error: "Failed to fetch activities" }, 500);
  }
});

// ============================================
// REFERRALS (ADMIN)
// ============================================
const candidateReferralUpdateSchema = z.object({
  status: z.enum(["applied", "hired", "rejected"]).optional(),
  payoutStatus: z.enum(["pending", "paid"]).optional(),
}).refine((value) => value.status !== undefined || value.payoutStatus !== undefined, {
  message: "Provide a status or payoutStatus to update",
});

app.get("/api/admin/candidate-referrals", adminAuth, async (c) => {
  try {
    const referrals = await candidateRepository.listAllReferrals();
    const enriched = await Promise.all(referrals.map(async (referral) => {
      const job = referral.jobSlug ? await jobService.getBySlug(referral.jobSlug) : null;
      return { ...referral, jobTitle: job?.title ?? referral.jobSlug ?? "Any open position" };
    }));
    return c.json({ referrals: enriched });
  } catch (err) {
    console.error({ err }, "Failed to fetch candidate referral rewards");
    return c.json({ error: "Failed to fetch candidate referral rewards" }, 500);
  }
});

app.patch("/api/admin/candidate-referrals/:id", adminAuth, async (c) => {
  try {
    const parsed = candidateReferralUpdateSchema.safeParse(await parseJson(c));
    if (!parsed.success) return c.json({ error: parsed.error.errors[0]?.message ?? "Invalid referral update" }, 400);
    const updated = await candidateRepository.updateReferral(c.req.param("id"), parsed.data);
    if (!updated) return c.json({ error: "Candidate referral not found" }, 404);
    logActivity(c, {
      action: "admin.candidate_referral_updated",
      targetType: "candidate_referral",
      targetId: updated.id,
      detail: { status: updated.status, payoutStatus: updated.payoutStatus },
    });
    return c.json({ referral: updated });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to update candidate referral";
    if (message.includes("must be marked hired")) return c.json({ error: message }, 400);
    console.error({ err }, "Failed to update candidate referral");
    return c.json({ error: "Failed to update candidate referral" }, 500);
  }
});

app.get("/api/admin/referrals", adminAuth, async (c) => {
  try {
    const status = c.req.query("status") || undefined;
    const search = c.req.query("search") || undefined;
    const footprint = c.req.query("footprint") || undefined;
    const data = await referralService.list({ status, search, footprint });
    const summaries = await footprintRepository.summaryForReferrals(
      data.referrals.map((r) => r.id),
    );
    const enriched = data.referrals.map((r) => ({
      ...r,
      footprint: summaries.get(r.id) ?? null,
    }));
    return c.json({ ...data, referrals: enriched });
  } catch (err) {
    console.error({ err }, "Failed to fetch referrals");
    return c.json({ error: "Failed to fetch referrals" }, 500);
  }
});

app.get("/api/admin/referrals/status", adminAuth, async (c) => {
  try {
    const status = await referralService.getSendStatus();
    return c.json({ status });
  } catch (err) {
    console.error({ err }, "Failed to fetch referral send status");
    return c.json({ error: "Failed to fetch send status" }, 500);
  }
});

app.get("/api/admin/referrals/content", adminAuth, async (c) => {
  try {
    const content = await referralService.getContent();
    return c.json({ content });
  } catch (err) {
    console.error({ err }, "Failed to fetch referral content");
    return c.json({ error: "Failed to fetch referral content" }, 500);
  }
});

// A single referral's effective content (global defaults merged with any
// per-referral overrides) - used to seed the per-referral editor so admins
// edit what the referral actually sees instead of the global defaults alone.
app.get("/api/admin/referrals/:id/content", adminAuth, async (c) => {
  try {
    const referral = await referralService.getById(c.req.param("id"));
    if (!referral) {
      return c.json({ error: "Referral not found" }, 404);
    }
    const content = await referralService.getContentForReferral(referral);
    return c.json({ content });
  } catch (err) {
    console.error({ err }, "Failed to fetch referral content");
    return c.json({ error: "Failed to fetch referral content" }, 500);
  }
});

function sanitizeSettingsContent(
  content: Record<string, unknown>,
): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(content)) {
    if (typeof value !== "string") return null;
    if (value.length > 4000) return null;
    out[key] = value;
  }
  const roomLink = out.roomLink?.trim();
  if (roomLink && !isHttpUrl(roomLink)) return null;
  return out;
}

app.put("/api/admin/referrals/content", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const content = body?.content;
    if (!content || typeof content !== "object") {
      return c.json({ error: "Invalid content" }, 400);
    }
    const sanitized = sanitizeSettingsContent(
      content as Record<string, unknown>,
    );
    if (!sanitized) {
      return c.json({ error: "Invalid content values" }, 400);
    }
    const saved = await referralService.setContent(sanitized);
    logActivity(c, {
      action: "admin.content_saved",
      targetType: "settings",
      detail: { fields: Object.keys(content) },
    });
    return c.json({ content: saved });
  } catch (err) {
    console.error({ err }, "Failed to save referral content");
    return c.json({ error: "Failed to save referral content" }, 500);
  }
});

// Apply a content override to a specific set of referrals, or to all.
// body: { content, ids?: string[], applyToAll?: boolean }
app.post("/api/admin/referrals/content/apply", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const content = body?.content;
    if (!content || typeof content !== "object") {
      return c.json({ error: "Invalid content" }, 400);
    }
    const applyToAll = body?.applyToAll === true;
    const ids = Array.isArray(body?.ids)
      ? body.ids.filter((id: unknown) => typeof id === "string")
      : [];
    const sanitized = sanitizeSettingsContent(
      content as Record<string, unknown>,
    );
    if (!sanitized) {
      return c.json({ error: "Invalid content values" }, 400);
    }

    if (!applyToAll && ids.length === 0) {
      // No explicit targets: apply nothing (never silently apply to all).
      return c.json({ applied: "none" });
    }
    if (applyToAll) {
      await referralService.setContentOverridesAll(sanitized);
      logActivity(c, {
        action: "admin.content_applied_all",
        targetType: "referral",
        detail: { fields: Object.keys(sanitized) },
      });
      return c.json({ applied: "all" });
    }

    await referralService.setContentOverrides(ids, sanitized);
    logActivity(c, {
      action: "admin.content_applied_selected",
      targetType: "referral",
      detail: { ids: ids.length, fields: Object.keys(sanitized) },
    });
    return c.json({ success: true, applied: ids.length });
  } catch (err) {
    console.error({ err }, "Failed to apply referral content");
    return c.json({ error: "Failed to apply referral content" }, 500);
  }
});

// Clear overrides for a set of referrals (optionally specific keys).
// body: { "ids": string[], "keys"?: string[] }
app.post("/api/admin/referrals/content/reset", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const ids = Array.isArray(body?.ids)
      ? body.ids.filter((id: unknown) => typeof id === "string")
      : [];
    const keys = Array.isArray(body?.keys)
      ? body.keys.filter((k: unknown) => typeof k === "string")
      : undefined;
    await referralService.clearContentOverrides(ids, keys);
    logActivity(c, {
      action: "admin.content_reset",
      targetType: "referral",
      detail: { ids: ids.length, keys: keys?.length ?? "all" },
    });
    return c.json({ success: true, cleared: ids.length });
  } catch (err) {
    console.error({ err }, "Failed to clear referral content");
    return c.json({ error: "Failed to clear referral content" }, 500);
  }
});

app.post("/api/admin/referrals", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const fullName = (body?.fullName ?? "").trim();
    if (!fullName) {
      return c.json({ error: "Full name is required" }, 400);
    }
    const referral = await referralService.create({
      fullName,
      email: (body?.email ?? "").trim().toLowerCase() || null,
      referredBy: (body?.referredBy ?? "").trim() || null,
      jobTitle: (body?.jobTitle ?? "").trim() || null,
      meetingUrl: (body?.meetingUrl ?? "").trim() || null,
    });
    console.log(
      { referralId: referral.id, code: referral.referralCode },
      "Referral created",
    );
    logActivity(c, {
      action: "admin.referral_created",
      targetType: "referral",
      targetId: referral.id,
      targetEmail: referral.email ?? undefined,
      detail: { code: referral.referralCode },
    });
    return c.json(
      { referral, link: publicReferralUrl(referral.referralCode) },
      201,
    );
  } catch (err) {
    console.error({ err }, "Failed to create referral");
    return c.json(
      { error: (err as Error).message || "Failed to create referral" },
      400,
    );
  }
});

app.post("/api/admin/referrals/import", adminAuth, async (c) => {
  try {
    // Bulk rows legitimately exceed the 64 KB default cap; still bounded.
    const body = await parseJson(c, 2 * 1024 * 1024);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const rows = Array.isArray(body?.rows) ? body.rows : [];
    if (!rows.length) {
      return c.json({ error: "No rows to import" }, 400);
    }
    const result = await referralService.importMany(rows);
    console.log(
      { created: result.created.length, skipped: result.skipped.length },
      "Referrals imported",
    );
    logActivity(c, {
      action: "admin.referrals_imported",
      targetType: "referral",
      detail: {
        created: result.created.length,
        skipped: result.skipped.length,
      },
    });
    return c.json(result, 201);
  } catch (err) {
    console.error({ err }, "Failed to import referrals");
    return c.json(
      { error: (err as Error).message || "Failed to import referrals" },
      500,
    );
  }
});

app.patch("/api/admin/referrals/:id", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const referral = await referralService.update(c.req.param("id"), {
      ...(body?.fullName !== undefined
        ? { fullName: (body.fullName ?? "").trim() }
        : {}),
      ...(body?.email !== undefined
        ? { email: (body.email ?? "").trim().toLowerCase() || null }
        : {}),
      ...(body?.referredBy !== undefined
        ? { referredBy: (body.referredBy ?? "").trim() || null }
        : {}),
      ...(body?.jobTitle !== undefined
        ? { jobTitle: (body.jobTitle ?? "").trim() || null }
        : {}),
      ...(body?.meetingUrl !== undefined
        ? { meetingUrl: (body.meetingUrl ?? "").trim() || null }
        : {}),
      ...(body?.phone !== undefined
        ? { phone: (body.phone ?? "").trim() || null }
        : {}),
      ...(body?.city !== undefined
        ? { city: (body.city ?? "").trim() || null }
        : {}),
      ...(body?.country !== undefined
        ? { country: (body.country ?? "").trim() || null }
        : {}),
      ...(body?.address !== undefined
        ? { address: (body.address ?? "").trim() || null }
        : {}),
      ...(body?.zipCode !== undefined
        ? { zipCode: (body.zipCode ?? "").trim() || null }
        : {}),
      ...(body?.source !== undefined
        ? { source: (body.source ?? "").trim() || null }
        : {}),
      ...(body?.notes !== undefined
        ? { notes: (body.notes ?? "").trim() || null }
        : {}),
    });
    if (!referral) {
      return c.json({ error: "Referral not found" }, 404);
    }
    logActivity(c, {
      action: "admin.referral_updated",
      targetType: "referral",
      targetId: referral.id,
      targetEmail: referral.email ?? undefined,
    });
    return c.json({ referral });
  } catch (err) {
    console.error({ err }, "Failed to update referral");
    return c.json({ error: "Failed to update referral" }, 500);
  }
});

app.post("/api/admin/referrals/send", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const ids = Array.isArray(body?.ids)
      ? body.ids.filter((id: unknown) => typeof id === "string")
      : [];
    if (!ids.length) {
      return c.json({ error: "Select at least one referral to send" }, 400);
    }
    const result = await referralService.sendToReferrals(ids, body?.count);
    logActivity(c, {
      action: "admin.referrals_sent",
      targetType: "referral",
      detail: {
        sent: result.sent,
        failed: (result.failed ?? []).length,
      },
      status: (result.failed ?? []).length ? "failed" : "ok",
    });
    return c.json(result);
  } catch (err) {
    console.error({ err }, "Failed to send referrals");
    return c.json(
      { error: (err as Error).message || "Failed to send referrals" },
      500,
    );
  }
});

app.put("/api/admin/referrals/limit", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const rawLimit = Number(body?.limit);
    if (!Number.isFinite(rawLimit)) {
      return c.json({ error: "A valid daily limit is required" }, 400);
    }
    if (rawLimit < 1 || rawLimit > 100000) {
      return c.json(
        { error: "Daily limit must be between 1 and 100000" },
        400,
      );
    }
    const limit = Math.round(rawLimit);
    const settings = await referralService.setDailySendLimit(limit);
    logActivity(c, {
      action: "admin.daily_limit_updated",
      targetType: "settings",
      detail: { limit, requested: rawLimit, persisted: settings },
    });
    return c.json({ settings });
  } catch (err) {
    console.error({ err }, "Failed to update referral limit");
    return c.json({ error: "Failed to update referral limit" }, 500);
  }
});

app.delete("/api/admin/referrals/:id", adminAuth, async (c) => {
  try {
    const deleted = await referralService.delete(c.req.param("id"));
    if (!deleted) {
      return c.json({ error: "Referral not found" }, 404);
    }
    logActivity(c, {
      action: "admin.referral_deleted",
      targetType: "referral",
      targetId: c.req.param("id"),
    });
    return c.json({ success: true, message: "Referral deleted" });
  } catch (err) {
    console.error({ err }, "Failed to delete referral");
    return c.json({ error: "Failed to delete referral" }, 500);
  }
});

// ============================================
// CONTACTS (ADMIN)
// ============================================
app.get("/api/admin/footprints", adminAuth, async (c) => {
  try {
    const subjectType = c.req.query("subjectType");
    const subjectId = c.req.query("subjectId");
    if (!subjectType || !subjectId) {
      return c.json({ error: "subjectType and subjectId are required" }, 400);
    }
    const type = subjectType === "candidate" ? "candidate" : "referral";
    const events = await footprintRepository.listBySubject(
      type,
      subjectId,
      100,
    );
    return c.json({ events });
  } catch (err) {
    console.error({ err }, "Failed to fetch footprint events");
    return c.json({ error: "Failed to fetch footprint events" }, 500);
  }
});

app.get("/api/admin/contacts", adminAuth, async (c) => {
  try {
    const rawPage = parseInt(c.req.query("page") || "1", 10);
    const rawLimit = parseInt(c.req.query("limit") || "20", 10);
    if (!Number.isFinite(rawPage) || !Number.isFinite(rawLimit)) {
      return c.json({ error: "Invalid page/limit" }, 400);
    }
    const page = Math.max(1, rawPage);
    const limit = Math.min(100, Math.max(1, rawLimit));
    const search = c.req.query("search") || undefined;
    const footprint = c.req.query("footprint") || undefined;

    const total = await contactRepository.countAll({ search, footprint });
    const contacts = await contactRepository.list({
      search,
      footprint,
      from: (page - 1) * limit,
      limit,
    });

    const emails = contacts
      .map((contact) => contact.email)
      .filter((e): e is string => Boolean(e));
    const referralByEmail =
      await footprintRepository.findByEmailsForReferrals(emails);
    const referralIds = [...referralByEmail.values()].map((r) => r.id);
    const summaries =
      await footprintRepository.summaryForReferrals(referralIds);
    const enriched = contacts.map((contact) => {
      const ref = contact.email
        ? referralByEmail.get(contact.email.toLowerCase())
        : undefined;
      return {
        ...contact,
        footprint: ref ? (summaries.get(ref.id) ?? null) : null,
      };
    });

    return c.json({
      contacts: enriched,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error({ err }, "Failed to fetch contacts");
    return c.json({ error: "Failed to retrieve contacts" }, 500);
  }
});

app.delete("/api/admin/contacts/:id", adminAuth, async (c) => {
  try {
    const deleted = await contactRepository.delete(c.req.param("id"));
    if (!deleted) {
      return c.json({ error: "Contact not found" }, 404);
    }
    logActivity(c, {
      action: "admin.contact_deleted",
      targetType: "contact",
      targetId: c.req.param("id"),
    });
    return c.json({ success: true, message: "Contact deleted" });
  } catch (err) {
    console.error({ err }, "Failed to delete contact");
    return c.json({ error: "Failed to delete contact" }, 500);
  }
});

app.post("/api/admin/contacts/delete-many", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const ids = Array.isArray(body?.ids)
      ? body.ids.filter((id: unknown) => typeof id === "string")
      : [];
    if (!ids.length) {
      return c.json({ error: "Select at least one contact to delete" }, 400);
    }
    const deleted = await contactRepository.deleteMany(ids);
    logActivity(c, {
      action: "admin.contacts_deleted",
      targetType: "contact",
      detail: { count: deleted },
    });
    return c.json({ success: true, deleted });
  } catch (err) {
    console.error({ err }, "Failed to delete contacts");
    return c.json({ error: "Failed to delete contacts" }, 500);
  }
});

app.post("/api/admin/contacts/import", adminAuth, async (c) => {
  try {
    // Bulk rows legitimately exceed the 64 KB default cap; still bounded.
    const body = await parseJson(c, 2 * 1024 * 1024);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const rows = Array.isArray(body?.rows) ? body.rows : [];
    if (!rows.length) {
      return c.json({ error: "No rows to import" }, 400);
    }
    const result = await contactRepository.importMany(rows);
    logActivity(c, {
      action: "admin.contacts_imported",
      targetType: "contact",
      detail: {
        created: result.created,
        updated: result.updated,
        skipped: result.skipped.length,
      },
    });
    return c.json(result);
  } catch (err) {
    console.error({ err }, "Failed to import contacts");
    return c.json({ error: "Failed to import contacts" }, 500);
  }
});

// Clear ALL referrals (bulk data operation). Requires an explicit typed
// confirmation in the body so a stray call can never wipe the referral table.
app.delete("/api/admin/referrals", adminAuth, async (c) => {
  try {
    const body = (await parseJson(c)) ?? {};
    if (body?.confirm !== "DELETE ALL") {
      return c.json(
        {
          error:
            'Confirmation required: send { "confirm": "DELETE ALL" } to clear every referral.',
        },
        400,
      );
    }
    const deleted = await referralService.clearAll();
    logActivity(c, {
      action: "admin.referrals_cleared",
      targetType: "referral",
      detail: { deleted },
    });
    return c.json({ success: true, deleted });
  } catch (err) {
    console.error({ err }, "Failed to clear referrals");
    return c.json({ error: "Failed to clear referrals" }, 500);
  }
});

// Create referrals from contacts (selected ids, or all contacts when omitted)
app.post("/api/admin/referrals/from-contacts", adminAuth, async (c) => {
  try {
    const body = await parseJson(c);
    if (body === null) {
      return c.json({ error: "Invalid request body" }, 400);
    }
    const ids = Array.isArray(body?.ids)
      ? body.ids.filter((id: unknown) => typeof id === "string")
      : undefined;
    const result = await referralService.createFromContacts(ids, {
      referredBy:
        typeof body?.referredBy === "string" ? body.referredBy : undefined,
      jobTitle: typeof body?.jobTitle === "string" ? body.jobTitle : undefined,
    });
    logActivity(c, {
      action: "admin.referrals_from_contacts",
      targetType: "referral",
      detail: {
        created: result.created.length,
        skipped: result.skipped.length,
        selectedOnly: Array.isArray(ids) && ids.length > 0,
      },
    });
    return c.json(result);
  } catch (err) {
    console.error({ err }, "Failed to create referrals from contacts");
    return c.json({ error: "Failed to create referrals from contacts" }, 500);
  }
});

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },
  async scheduled(_controller, env, ctx) {
    initEnv(env);
    ctx.waitUntil(
      emailDeliveryService.pruneExpiredEvents().catch((err: unknown) => {
        console.error({ err }, "Failed to prune expired email delivery events");
      }),
    );
  },
} satisfies ExportedHandler<Env>;
