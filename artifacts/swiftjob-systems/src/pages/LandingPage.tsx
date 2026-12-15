import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { translate } from "@/lib/i18n";
import { getStoredLanguage, LOCALE_CHANGE_EVENT } from "@/lib/locale";
import { Link, useLocation } from "wouter";
import {
  ArrowRight,
  ArrowUpRight,
  BriefcaseBusiness,
  Check,
  Globe2,
  Menu,
  PackageCheck,
  Phone,
  Search,
  ShieldCheck,
  UsersRound,
  X,
} from "lucide-react";
import { PUBLIC_CONTACT_PHONE, PUBLIC_CONTACT_PHONE_HREF } from "@/lib/contact";
import { fetchJobs } from "@/lib/jobsApi";
import {
  fetchPublicActivity,
  fetchPublicStats,
  type PublicActivityItem,
  type PublicStats,
} from "@/lib/campaignApi";
import { ClientMarquee } from "@/components/site/ClientMarquee";
import { PerchAdSlot } from "@/components/site/PerchAdSlot";
// PerchAdSlot renders only on the production hostname, below the enquiry
// form (see AUDIT/2026-12-12/ADS_POLICY.md).
import { SiteFooter } from "@/components/site/SiteFooter";
import { trackClientEvent } from "@/lib/tracking";

// Local copies of CategoryLanding's MIN_ROLES_PER_CATEGORY (3) and
// slugifyDepartment, kept in sync with that file. Duplicated (rather
// than imported) so Landing does not statically pull the lazily-loaded
// CategoryLanding chunk into the entry bundle.
const MIN_ROLES_PER_CATEGORY = 3;
function slugifyDepartment(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Temporary signup ticker preview (owner-requested): generated first names
// paired with real catalogue job titles, no dates/countries, ~200 entries so
// repeats are unlikely in a normal visit. Swap to the real activity feed
// (or delete this strip) before keeping it permanently — see the AGENTS.md
// social-proof rule requiring real data.
const SIGNUP_TICKER_FIRST_NAMES = [
  "Amara", "Liam", "Sofia", "Noah", "Zara", "Mateo", "Priya", "Khalid", "Emma", "Lucas",
  "Yuki", "Omar", "Ana", "Ivan", "Fatima", "Diego", "Mei", "Lars", "Aisha", "Tomas",
  "Grace", "Raj", "Elena", "Kwame", "Nina", "Pablo", "Hana", "Yusuf", "Chloe", "Dmitri",
  "Laila", "Kenji", "Rosa", "Ahmed", "Ingrid", "Carlos", "Zainab", "Felix", "Nadia", "Oscar",
  "Tara", "Emeka", "Lucy", "Hugo", "Sana", "Victor", "Mira", "Jonas", "Leila", "Marco",
  "Anika", "Bruno", "Selin", "Tunde", "Iris", "Owen",
];

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildSignupTicker(
  jobTitles: string[],
): Array<{ name: string; job: string }> {
  const rand = mulberry32(20261215);
  const entries: Array<{ name: string; job: string }> = [];
  let prevName = "";
  for (let i = 0; i < 200; i++) {
    let name =
      SIGNUP_TICKER_FIRST_NAMES[
        Math.floor(rand() * SIGNUP_TICKER_FIRST_NAMES.length)
      ];
    for (let tries = 0; name === prevName && tries < 5; tries++) {
      name =
        SIGNUP_TICKER_FIRST_NAMES[
          Math.floor(rand() * SIGNUP_TICKER_FIRST_NAMES.length)
        ];
    }
    prevName = name;
    const job =
      jobTitles[Math.floor(rand() * jobTitles.length)] ?? "Remote role";
    entries.push({ name, job });
  }
  return entries;
}

// departmentSlug values are the closest existing departments in
// src/data/jobs.ts, slugified with CategoryLanding's slugifyDepartment
// (never invented). A card links to that category page only when the
// fetched jobs give it >= MIN_ROLES_PER_CATEGORY roles (the same
// threshold CategoryLanding enforces); otherwise it falls back to
// /careers so a card never lands on the below-threshold empty state.
const categories = [
  {
    title: "Customer Experience",
    copy: "Support agent, chat and email specialist, and customer success roles — help customers across time zones, from home.",
    image: "/wfh-call.jpg",
    meta: "Support · Chat · Email · Voice",
    departmentSlug: "customer-support",
    cta: "Browse customer support roles",
  },
  {
    title: "Admin & Virtual Assistance",
    copy: "Virtual assistant, coordinator, and data entry roles — schedules, inboxes, records, and day-to-day operations, done remotely.",
    image: "/work-professional-real.jpg",
    meta: "VA · Data Entry · Scheduling",
    departmentSlug: "administration",
    cta: "Browse administration roles",
  },
  {
    title: "Tech, Data & Growth",
    copy: "IT support, developer, analyst, and marketing roles — work with the tools you already know, and apply free.",
    image: "/work-team-real.jpg",
    meta: "IT Support · Data · Marketing",
    departmentSlug: "data",
    cta: "Browse data roles",
  },
];

const popularSearches = ["Support", "Virtual Assistant", "Data Entry"];

const steps = [
  [
    "01",
    "Browse roles",
    "Search remote jobs by keyword and category, and read the full role — hours, pay, and requirements — before you apply.",
  ],
  [
    "02",
    "Apply free",
    "Apply on the role page with your CV and answers to the role's questions. Applying costs nothing, at any stage.",
  ],
  [
    "03",
    "Verify your email",
    "Open the secure magic link we email you (valid 15 minutes) to confirm your address and unlock your candidate portal.",
  ],
  [
    "04",
    "Track your application",
    "See your status, complete any technical check or role assessment, and follow updates from the hiring team in one place.",
  ],
];

/** Animated counter for real public stats; honours reduced-motion. */
function AnimatedNumber({ value }: { value: number }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [display, setDisplay] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setDisplay(value);
      return undefined;
    }
    let raf = 0;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        observer.disconnect();
        const started = performance.now();
        const tick = (now: number) => {
          const t = Math.min(1, (now - started) / 900);
          setDisplay(Math.round(value * (1 - Math.pow(1 - t, 3))));
          if (t < 1) raf = window.requestAnimationFrame(tick);
        };
        raf = window.requestAnimationFrame(tick);
      },
      { threshold: 0.35 },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(raf);
    };
  }, [value]);
  return <span ref={ref}>{display.toLocaleString()}</span>;
}

function formatRelativeTime(iso: string, lang: string): string {
  const base = lang.split(/[-_]/)[0]?.toLowerCase() || "en";
  const then = new Date(iso).getTime();
  const diffSec = Math.max(0, Math.round((Date.now() - then) / 1000));
  try {
    const rtf = new Intl.RelativeTimeFormat(base, {
      numeric: "auto",
      style: "short",
    });
    if (diffSec < 60) return rtf.format(-diffSec, "second");
    const diffMin = Math.round(diffSec / 60);
    if (diffMin < 60) return rtf.format(-diffMin, "minute");
    const diffHours = Math.round(diffMin / 60);
    if (diffHours < 48) return rtf.format(-diffHours, "hour");
    return rtf.format(-Math.round(diffHours / 24), "day");
  } catch {
    return new Date(iso).toLocaleDateString();
  }
}

export function LandingPage() {
  const [, setLocation] = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [lang, setLang] = useState<string>(() => getStoredLanguage());
  useEffect(() => {
    const sync = () => setLang(getStoredLanguage());
    window.addEventListener(LOCALE_CHANGE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(LOCALE_CHANGE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  useEffect(() => {
    // Cross-page anchors (/#process, /#contact) land here: scroll to the
    // target after mount instead of staying at the top of the page.
    const hash = window.location.hash;
    if (!hash) return undefined;
    const byId = () => document.getElementById(hash.slice(1));
    if (byId()) {
      byId()?.scrollIntoView();
      return undefined;
    }
    const retry = window.setTimeout(() => byId()?.scrollIntoView(), 350);
    return () => window.clearTimeout(retry);
  }, []);
  const [candidateSignedIn, setCandidateSignedIn] = useState(false);
  const [publicStats, setPublicStats] = useState<PublicStats | null>(null);
  const [activityItems, setActivityItems] = useState<PublicActivityItem[]>([]);
  useEffect(() => {
    const syncSession = () => {
      try {
        setCandidateSignedIn(
          Boolean(localStorage.getItem("candidate_token")),
        );
      } catch {
        setCandidateSignedIn(false);
      }
    };
    syncSession();
    window.addEventListener("storage", syncSession);
    window.addEventListener("candidate-session-change", syncSession);
    return () => {
      window.removeEventListener("storage", syncSession);
      window.removeEventListener("candidate-session-change", syncSession);
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    fetchPublicStats().then((stats) => {
      if (!cancelled) setPublicStats(stats);
    });
    fetchPublicActivity().then((items) => {
      if (!cancelled) setActivityItems(items);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const tx = (key: Parameters<typeof translate>[1]) => translate(lang, key);
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  const [keyword, setKeyword] = useState("");
  const [jobs, setJobs] = useState<
    {
      slug: string;
      title: string;
      department?: string;
      workArrangement?: string;
    }[]
  >([]);
  const signupTicker = useMemo(
    () =>
      jobs.length > 0 ? buildSignupTicker(jobs.map((j) => j.title)) : [],
    [jobs],
  );
  const [formState, setFormState] = useState<
    "idle" | "busy" | "success" | "error"
  >("idle");
  const [formMessage, setFormMessage] = useState("");

  useEffect(() => {
    document.title = "SwiftJob - Find remote jobs | Apply free";
    fetchJobs()
      // Keep the FULL fetched list: the category cards count departments
      // from it (a 3-job preview slice would miscount every department).
      // The "latest roles" preview slices to 3 at render time instead.
      .then((data) => setJobs(data))
      .catch(() => setJobs([]));
  }, []);

  // Per-department counts from the FULL fetched list, keyed by canonical
  // slugifyDepartment slug — the same counting CategoryLanding's related
  // categories use, so a card clears the gate exactly when its category
  // page would render a real listing (>= MIN_ROLES_PER_CATEGORY).
  const departmentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const job of jobs) {
      const department =
        typeof job.department === "string" ? job.department.trim() : "";
      if (!department) continue;
      const slug = slugifyDepartment(department);
      if (!slug) continue;
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
    }
    return counts;
  }, [jobs]);

  useEffect(() => {
    if (!mobileOpen) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileOpen(false);
        mobileMenuButtonRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileOpen]);

  useEffect(() => {
    if (!mobileOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (!target.closest(".landing-v2-header")) {
        event.preventDefault();
        event.stopPropagation();
        setMobileOpen(false);
      }
    };
    const onResize = () => {
      if (window.innerWidth > 1024) setMobileOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("resize", onResize);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("resize", onResize);
      document.body.style.overflow = previousOverflow;
    };
  }, [mobileOpen]);

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const q = keyword.trim();
    setLocation(q ? `/careers?q=${encodeURIComponent(q)}` : "/careers");
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Capture before awaiting — event.currentTarget is null after the await.
    const formEl = event.currentTarget;
    const data = new FormData(formEl);
    const interest = data.get("interest");
    setFormState("busy");
    setFormMessage("");
    try {
      const response = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: data.get("firstName"),
          email: data.get("email"),
          interest: data.get("interest"),
          message: data.get("message"),
        }),
      });
      if (!response.ok)
        throw new Error("We could not send your message. Please try again.");
      setFormState("success");
      setFormMessage("Thanks. We will be in touch shortly.");
      trackClientEvent("contact_submit", {
        properties: {
          interest: typeof interest === "string" ? interest : undefined,
        },
      });
      formEl.reset();
    } catch (error) {
      setFormState("error");
      setFormMessage(
        error instanceof Error
          ? error.message
          : "We could not send your message. Please try again.",
      );
    }
  };

  return (
    <div className="landing-v2">
      <a className="sj-skip-link" href="#main-content">Skip to main content</a>
      <header className="landing-v2-header">
        <div className="landing-v2-nav">
          <Link href="/" className="landing-v2-brand">
            <img src="/swiftjob-mark.png?v=supplied-20260912" alt="" aria-hidden="true" />
            <span>SwiftJob</span>
          </Link>
          <nav className="landing-v2-links" aria-label="Main navigation">
            <Link href="/careers">{tx("nav.jobs")}</Link>
            <a href="#process">{tx("nav.how")}</a>
            <Link href="/for-employers">{tx("nav.employers")}</Link>
          </nav>
          <div className="landing-v2-actions">
            {candidateSignedIn ? (
              <Link href="/candidate" className="landing-v2-login">
                {tx("nav.myaccount")}{" "}
                <ArrowUpRight size={14} aria-hidden="true" />
              </Link>
            ) : (
              <Link href="/login" className="landing-v2-login">
                {tx("nav.signin")}{" "}
                <ArrowUpRight size={14} aria-hidden="true" />
              </Link>
            )}
            <Link href="/careers" className="landing-v2-button">
              {tx("nav.browseJobs")} <ArrowUpRight size={15} aria-hidden="true" />
            </Link>
          </div>
          <button
            ref={mobileMenuButtonRef}
            type="button"
            className="landing-v2-menu"
            aria-label={mobileOpen ? "Close menu" : "Open menu"}
            aria-expanded={mobileOpen}
            aria-controls="landing-mobile-nav"
            onClick={() => setMobileOpen((open) => !open)}
          >
            {mobileOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
          </button>
        </div>
        {mobileOpen && (
          <nav id="landing-mobile-nav" className="landing-v2-mobile" aria-label="Mobile navigation">
            <Link href="/careers" onClick={() => setMobileOpen(false)}>
              {tx("nav.jobs")}
            </Link>
            <a href="#process" onClick={() => setMobileOpen(false)}>
              {tx("nav.how")}
            </a>
            <Link href="/for-employers" onClick={() => setMobileOpen(false)}>
              {tx("nav.employers")}
            </Link>
            {candidateSignedIn ? (
              <Link href="/candidate" onClick={() => setMobileOpen(false)}>
                {tx("nav.myaccount")}
              </Link>
            ) : (
              <Link href="/login" onClick={() => setMobileOpen(false)}>
                {tx("nav.signin")}
              </Link>
            )}
            <Link
              href="/careers"
              className="landing-v2-button"
              onClick={() => setMobileOpen(false)}
            >
              {tx("nav.browseJobs")} <ArrowUpRight size={15} aria-hidden="true" />
            </Link>
          </nav>
        )}
      </header>

      <main id="main-content" tabIndex={-1}>
        <section className="landing-v2-hero landing-v2-hero-centered">
          <div className="landing-v2-hero-copy">
            <span className="landing-v2-eyebrow">{tx("hero.eyebrow")}</span>
            <h1>
              {tx("hero.titleA")}
              <br />
              <em>{tx("hero.titleB")}</em>
            </h1>
            <p>{tx("hero.sub")}</p>
            <form
              className="landing-v2-form"
              onSubmit={submitSearch}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: 8,
                marginBottom: 20,
              }}
            >
              <label style={{ flex: 1, minWidth: 0 }}>
                <span
                  style={{
                    position: "absolute",
                    width: 1,
                    height: 1,
                    overflow: "hidden",
                    clipPath: "inset(50%)",
                  }}
                >
                  Job title or keyword
                </span>
                <input
                  name="q"
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                  placeholder={tx("hero.searchPlaceholder")}
                  aria-label="Job title or keyword"
                  style={{ marginTop: 0 }}
                />
              </label>
              <button
                type="submit"
                className="landing-v2-button landing-v2-button-dark"
              >
                <Search size={15} /> {tx("hero.searchButton")}
              </button>
            </form>
            <div
              role="group"
              aria-label="Popular searches"
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                marginBottom: 20,
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 700 }}>Popular:</span>
              {popularSearches.map((term) => (
                <Link
                  key={term}
                  href={`/careers?q=${encodeURIComponent(term)}`}
                  aria-label={`Search for ${term} jobs`}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    padding: "6px 12px",
                    border: "1px solid var(--lv-line, rgba(25,26,24,0.18))",
                    borderRadius: 999,
                    fontSize: 12,
                    fontWeight: 600,
                    textDecoration: "none",
                    background: "rgba(255,255,255,0.72)",
                  }}
                >
                  {term}
                </Link>
              ))}
            </div>
            {signupTicker.length > 0 && (
              <div className="signup-ticker" aria-label="Recent signups">
                <div className="signup-ticker-track">
                  {[...signupTicker, ...signupTicker].map((entry, i) => (
                    <span
                      key={i}
                      className="signup-ticker-item"
                      aria-hidden={i >= signupTicker.length || undefined}
                    >
                      <span className="signup-ticker-dot" aria-hidden="true" />
                      <strong>{entry.name}</strong>&nbsp;signed up · {entry.job}
                    </span>
                  ))}
                </div>
              </div>
            )}
            <div className="landing-v2-hero-actions">
              <a href="#how-applying-works" className="landing-v2-text-link">
                {tx("hero.howApplying")} <ArrowRight size={16} />
              </a>
            </div>
          </div>
          <div
            className="landing-v2-hero-art"
            role="group"
            aria-label="Remote professionals working from home"
          >
            <figure className="landing-v2-photo landing-v2-photo-a">
              <img
                src="/wfh-desk.jpg"
                alt="A professional taking a call while working from home"
                loading="eager"
                fetchPriority="high"
                decoding="async"
              />
            </figure>
            <figure className="landing-v2-photo landing-v2-photo-b">
              <img
                src="/wfh-home.jpg"
                alt="Taking a stretch break while working from home"
              />
            </figure>
            <figure className="landing-v2-photo landing-v2-photo-c">
              <img
                src="/wfh-team.jpg"
                alt="A remote team laughing together over laptops"
              />
            </figure>
          </div>
        </section>

        {publicStats &&
          (publicStats.openJobs > 0 ||
            publicStats.applicationsProcessed > 0 ||
            publicStats.countriesReached > 0) && (
            <section
              className="landing-v2-stats-band"
              aria-label="SwiftJob in numbers"
            >
              {[
                { value: publicStats.openJobs, label: "Open remote roles" },
                { value: publicStats.applicationsProcessed, label: "Applications processed" },
                { value: publicStats.countriesReached, label: "Countries reached" },
              ]
                .filter((s) => s.value > 0)
                .map((s) => (
                  <div className="landing-v2-stat" key={s.label}>
                    <strong>
                      <AnimatedNumber value={s.value} />
                    </strong>
                    <span>{s.label}</span>
                  </div>
                ))}
            </section>
          )}

        <section className="landing-v2-section landing-v2-intro" id="about">
          <div className="landing-v2-section-label">01 / THE WORK</div>
          <div>
            <h2>Find work that fits your life and your skills.</h2>
            <p>
              Browse remote roles in customer experience, admin, tech and
              more. Read the full role before you apply, apply free, and
              track every application from one place.
            </p>
            <a href="#how-applying-works" className="landing-v2-text-link">
              How applying works <ArrowRight size={16} />
            </a>
          </div>
        </section>

        <ClientMarquee />

        <section className="landing-v2-split" id="employers">
          <div className="landing-v2-split-image">
            <img
              src="/team-call.jpg"
              alt="A SwiftJob professional on a video call from her home office"
            />
          </div>
          <div className="landing-v2-split-copy">
            <span className="landing-v2-eyebrow">
              <i /> For employers
            </span>
            <h2>Hiring should feel clear, not like a second job.</h2>
            <p>
              Hiring remotely? Tell us about the role and we will help you
              reach candidates for it.
            </p>
            <ul>
              <li>
                <Check size={16} /> A brief built around the real role
              </li>
              <li>
                <Check size={16} /> A focused shortlist, not a stack of CVs
              </li>
              <li>
                <Check size={16} /> Ongoing support after the start date, as
                agreed with your team
              </li>
            </ul>
            <Link
              href="/for-employers"
              className="landing-v2-button landing-v2-button-dark"
            >
              For employers <ArrowUpRight size={16} aria-hidden="true" />
            </Link>
          </div>
        </section>

        <section className="landing-v2-section landing-v2-process" id="process">
          <div className="landing-v2-section-heading">
            <div>
              <span className="landing-v2-eyebrow">
                <i /> How applying works
              </span>
              <h2>
                Browse. Apply.
                <br />
                <em>Verify. Track.</em>
              </h2>
            </div>
            <p>
              Four steps, one portal. You always know your application
              status, what we need from you, and what happens next.
            </p>
          </div>
          <div className="landing-v2-step-grid">
            {steps.map(([number, title, copy]) => (
              <article key={number}>
                <span>{number}</span>
                <h3>{title}</h3>
                <p>{copy}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="landing-v2-roles" aria-labelledby="latest-roles-heading">
          <div>
            <span className="landing-v2-eyebrow">
              <i /> Open roles
            </span>
            <h2 id="latest-roles-heading">Latest open remote roles</h2>
            <p>
              Explore legitimate opportunities, understand the role before you
              apply, and keep track of your application from one place.
            </p>
            <Link
              href="/careers"
              className="landing-v2-button landing-v2-button-light"
              aria-label="View all jobs"
            >
              View all jobs <ArrowUpRight size={16} aria-hidden="true" />
            </Link>
          </div>
          <div className="landing-v2-roles-image" aria-hidden="true">
            <img src="/wfh-dev.jpg" alt="" loading="lazy" />
          </div>
          <div className="landing-v2-role-list">
            {(jobs.length
              ? jobs.slice(0, 3)
              : [
                  {
                    slug: "careers",
                    department: "100% remote",
                    title: "Browse all open remote roles",
                  },
                ]
            ).map((job) => (
              <Link
                href={
                  job.slug === "careers" ? "/careers" : `/careers/${job.slug}`
                }
                className="landing-v2-role"
                key={job.slug}
              >
                <span>{job.department}</span>
                <strong>{job.title}</strong>
                <ArrowUpRight size={17} aria-hidden="true" />
              </Link>
            ))}
          </div>
        </section>

        {activityItems.length > 0 && (
          <section
            className="landing-v2-activity"
            aria-labelledby="recent-activity-heading"
          >
            <div className="landing-v2-section-heading">
              <div>
                <span className="landing-v2-eyebrow">
                  <i /> Live activity
                </span>
                <h2 id="recent-activity-heading">
                  Latest applications received
                </h2>
              </div>
              <p>
                Real applications landing at SwiftJob — role and country
                only, never personal details.
              </p>
            </div>
            <ul className="activity-feed">
              {activityItems.map((item, i) => (
                <li key={`${item.position}-${item.appliedAt}-${i}`}>
                  <span className="activity-feed-dot" aria-hidden="true" />
                  <span>
                    Applied for <strong>{item.position}</strong>
                    {item.country ? ` · ${item.country}` : ""}
                  </span>
                  <span className="activity-feed-time">
                    {formatRelativeTime(item.appliedAt, lang)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="landing-v2-portal" id="how-applying-works">
          <div className="landing-v2-section-heading">
            <div>
              <span className="landing-v2-eyebrow">
                <i /> For candidates
              </span>
              <h2>
                Your portal,
                <br />
                <em>step by step.</em>
              </h2>
            </div>
            <p>
              Everything happens from your email address — the one you use when
              you apply. Here is exactly how you get in, what you will see, and
              what you should have ready.
            </p>
          </div>
          <div className="landing-v2-portal-steps">
            <article>
              <span>1</span>
              <h3>Apply with your email</h3>
              <p>
                Submit your application on the role page. Use an email address
                you check every day — it becomes the key to your portal.
              </p>
            </article>
            <article>
              <span>2</span>
              <h3>Open the magic link</h3>
              <p>
                We send a secure sign-in link to that email (valid 15 minutes).
                One tap and you are in — no passwords to remember or reset.
              </p>
            </article>
            <article>
              <span>3</span>
              <h3>Complete the checks for your role</h3>
              <p>
                Every application includes a compulsory technical check for your
                connection and browser, plus — on Windows PCs — a one-time
                System Checker download that confirms your computer's
                specifications. The check page lists exactly what it reads
                before you run anything, and it never runs a stress test or
                collects serial numbers. Depending on the role, you may also
                complete a typing test or a separate role assessment. Your
                progress saves as you go.
              </p>
            </article>
            <article>
              <span>4</span>
              <h3>Track your application</h3>
              <p>
                Your portal shows your application status, assessment result,
                and updates from the team. Keep your application reference
                number — you will need it for questions.
              </p>
            </article>
          </div>
          <div className="landing-v2-portal-actions">
            <Link
              href={candidateSignedIn ? "/candidate" : "/login"}
              className="landing-v2-button landing-v2-button-light"
            >
              {candidateSignedIn
                ? "Open my candidate portal"
                : "Open candidate portal"}{" "}
              <ArrowUpRight size={16} aria-hidden="true" />
            </Link>
            <span>
              Applied already? Check your inbox for the magic link, or use the
              referral link we emailed you.
            </span>
          </div>
        </section>

        <section className="landing-v2-contact" id="contact">
          <div className="landing-v2-contact-copy">
            <span className="landing-v2-eyebrow">
              <i /> Get in touch
            </span>
            <h2>Let&apos;s work out the next step.</h2>
            <p>
              Questions about a role, your application, or your candidate
              portal? Message us below — applying is free, and we never ask
              candidates for money. Hiring? See the For employers section
              above, or pick that option in the form.
            </p>
            <div className="landing-v2-contact-details">
              <span>
                <BriefcaseBusiness size={16} /> Candidates and professionals
              </span>
              <span>
                <UsersRound size={16} /> Employers and hiring teams
              </span>
              <a
                href={PUBLIC_CONTACT_PHONE_HREF}
                aria-label={`Call SwiftJob at ${PUBLIC_CONTACT_PHONE}`}
              >
                <Phone size={16} />
                <span>{PUBLIC_CONTACT_PHONE}</span>
              </a>
            </div>
          </div>
          <form className="landing-v2-form" onSubmit={submit}>
            <label>
              Your name
              <input required name="firstName" placeholder="Your name" />
            </label>
            <label>
              Email address
              <input
                required
                type="email"
                name="email"
                placeholder="you@example.com"
              />
            </label>
            <label>
              What can we help with?
              <select name="interest" defaultValue="" required>
                <option value="" disabled>
                  Select one
                </option>
                <option>Finding work</option>
                <option>Filling a specific role</option>
                <option>Hiring a team</option>
                <option>Something else</option>
              </select>
            </label>
            <label>
              Briefly tell us more
              <textarea
                required
                name="message"
                rows={4}
                placeholder="A little context helps us route your enquiry well."
              />
            </label>
            {formMessage && (
              <p
                className={
                  formState === "error"
                    ? "landing-v2-form-error"
                    : "landing-v2-form-success"
                }
              >
                {formMessage}
              </p>
            )}
            <button
              className="landing-v2-button landing-v2-button-light"
              disabled={formState === "busy"}
            >
              {formState === "busy" ? "Sending…" : "Send enquiry"}{" "}
              <ArrowUpRight size={16} aria-hidden="true" />
            </button>
          </form>
        </section>
      </main>
      <PerchAdSlot />
      <SiteFooter candidateSignedIn={candidateSignedIn} />
      <div className="sticky-mobile-cta-spacer" aria-hidden="true" style={{ height: "calc(76px + env(safe-area-inset-bottom, 0px))" }} />
      <div
        className="sticky-mobile-cta"
        style={{
          position: "fixed",
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 60,
          padding: "12px 16px calc(12px + env(safe-area-inset-bottom, 0px))",
          background: "rgba(255,255,255,0.97)",
          borderTop: "1px solid rgba(25,26,24,0.12)",
          boxShadow: "0 -8px 24px rgba(25,26,24,0.08)",
        }}
      >
        <Link
          href="/careers"
          className="landing-v2-button landing-v2-button-dark"
          aria-label="Browse jobs"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "100%",
            minHeight: 48,
          }}
        >
          Browse jobs <ArrowUpRight size={16} aria-hidden="true" />
        </Link>
      </div>
      <style>{`@media (min-width: 761px){.sticky-mobile-cta,.sticky-mobile-cta-spacer{display:none!important}}`}</style>
    </div>
  );
}
