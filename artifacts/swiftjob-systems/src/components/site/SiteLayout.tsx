import { useEffect, useRef, useState } from "react";
import { useLocation, Link } from "wouter";
import { ArrowUp, ArrowUpRight, ChevronRight, Menu, UserRound, X } from "lucide-react";
import { SiteFooter } from "@/components/site/SiteFooter";
import { translate, type TranslationKey } from "@/lib/i18n";
import { getStoredLanguage, LOCALE_CHANGE_EVENT } from "@/lib/locale";

const NAV_ITEMS = [
  ["Jobs", "/careers"],
  ["How it works", "/#process"],
  ["For employers", "/for-employers"],
] as const;

interface SiteLayoutProps {
  children: React.ReactNode;
  title?: string;
  description?: string;
  // When true, force `noindex, nofollow` regardless of path (e.g. the
  // catch-all 404). Wins over the private-route path check below.
  noindex?: boolean;
}

export function SiteLayout({ children, title, description, noindex }: SiteLayoutProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [showTop, setShowTop] = useState(false);
  const [candidateSignedIn, setCandidateSignedIn] = useState(false);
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
    const base = lang.split(/[-_]/)[0]?.toLowerCase() ?? "en";
    const rtl = ["ar", "he", "fa", "ur", "ps", "ug", "ku", "dv", "yi"];
    document.documentElement.lang = base;
    document.documentElement.dir = rtl.includes(base) ? "rtl" : "ltr";
  }, [lang]);
  const tx = (key: TranslationKey) => translate(lang, key);
  const navLabel = (href: string, fallback: string) =>
    href === "/careers"
      ? tx("nav.jobs")
      : href === "/#process"
        ? tx("nav.how")
        : href === "/for-employers"
          ? tx("nav.employers")
          : fallback;
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  const [location] = useLocation();

  useEffect(() => {
    const resolvedTitle =
      title ?? "SwiftJob - Find remote jobs | Apply free";
    const desc =
      description ??
      "Find remote jobs in support, admin, tech and more. Free for candidates: SwiftJob never asks candidates for money at any stage. Browse open roles and track your application in one place.";
    document.title = resolvedTitle;
    let meta = document.querySelector('meta[name="description"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "description");
      document.head.appendChild(meta);
    }
    meta.setAttribute("content", desc);
  }, [title, description]);

  useEffect(() => {
    const canonicalUrl = new URL(window.location.pathname || "/", "https://swiftjob.online").toString();
    let canonical = document.querySelector('link[rel="canonical"]');
    if (!canonical) {
      canonical = document.createElement("link");
      canonical.setAttribute("rel", "canonical");
      document.head.appendChild(canonical);
    }
    canonical.setAttribute("href", canonicalUrl);

    let ogUrl = document.querySelector('meta[property="og:url"]');
    if (!ogUrl) {
      ogUrl = document.createElement("meta");
      ogUrl.setAttribute("property", "og:url");
      document.head.appendChild(ogUrl);
    }
    ogUrl.setAttribute("content", canonicalUrl);

    let robots = document.querySelector('meta[name="robots"]');
    if (!robots) {
      robots = document.createElement("meta");
      robots.setAttribute("name", "robots");
      document.head.appendChild(robots);
    }
    const privateRoute = /^\/(admin|candidate|login|assessment|referral|r(?:\/|$)|careers\/apply(?:\/|$))/.test(window.location.pathname);
    // Keep in sync with public/_worker.js's robots regex on the next edit;
    // the `noindex` prop overrides the path check for this mount.
    robots.setAttribute("content", noindex || privateRoute ? "noindex, nofollow" : "index, follow");
  }, [location, noindex]);

  useEffect(() => {
    const onScroll = () => setShowTop(window.scrollY > 480);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const reveal = new IntersectionObserver(
      (entries) =>
        entries.forEach(
          (e) => e.isIntersecting && e.target.classList.add("is-visible"),
        ),
      { threshold: 0.1 },
    );
    document.querySelectorAll(".reveal").forEach((el) => reveal.observe(el));
    return () => reveal.disconnect();
  }, [location]);

  useEffect(() => {
    setMobileOpen(false);
    const hash = window.location.hash;
    if (hash) {
      // Cross-page anchors (/#process, /#contact, deep links): scroll to
      // the target after this mount renders instead of resetting to top.
      // JobPage's #apply target appears only after its async load and is
      // handled there as well.
      const byId = () => document.getElementById(hash.slice(1));
      if (byId()) {
        byId()?.scrollIntoView();
      } else {
        const retry = window.setTimeout(() => {
          byId()?.scrollIntoView();
        }, 350);
        return () => window.clearTimeout(retry);
      }
      return undefined;
    }
    window.scrollTo(0, 0);
    return undefined;
  }, [location]);

  useEffect(() => {
    const syncCandidateSession = () => {
      setCandidateSignedIn(Boolean(localStorage.getItem("candidate_token")));
    };
    syncCandidateSession();
    window.addEventListener("storage", syncCandidateSession);
    window.addEventListener("candidate-session-change", syncCandidateSession);
    return () => {
      window.removeEventListener("storage", syncCandidateSession);
      window.removeEventListener("candidate-session-change", syncCandidateSession);
    };
  }, [location]);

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

  const isNavActive = (href: string) =>
    location === href || (href === "/careers" && location.startsWith("/careers"));

  return (
    <div className="site-shell">
      <a className="sj-skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="nav-wrap">
        <nav className="container nav-bar" aria-label="Main navigation">
          <Link href="/" className="brand" data-testid="button-brand">
            <img
              src="/swiftjob-mark.png?v=supplied-20260912"
              alt=""
              className="brand-logo"
              aria-hidden="true"
            />
            <span className="site-brand-name">SwiftJob</span>
          </Link>

          <div className="desktop-nav">
            {NAV_ITEMS.map(([label, href]) => (
              <a
                key={href}
                href={href}
                className={isNavActive(href) ? "nav-active" : ""}
                aria-current={isNavActive(href) ? "page" : undefined}
                onClick={() => setMobileOpen(false)}
              >
                {navLabel(href, label)}
              </a>
            ))}
          </div>

          <div className="nav-actions">
            <a
              className="nav-login"
              href={candidateSignedIn ? "/candidate" : "/login"}
              data-testid="link-professionals"
              aria-label={candidateSignedIn ? "Open candidate portal" : "Sign in"}
            >
              {candidateSignedIn ? <span className="candidate-nav-avatar" aria-hidden="true"><UserRound size={15} aria-hidden="true" /></span> : null}
              {candidateSignedIn ? tx("nav.myaccount") : tx("nav.signin")}
              <ArrowUpRight size={14} aria-hidden="true" />
            </a>
            <a
              className="button button-dark button-small"
              href="/careers"
              data-testid="link-browse-jobs"
            >
              {tx("nav.browseJobs")} <ArrowUpRight size={15} aria-hidden="true" />
            </a>
          </div>

          <button
            ref={mobileMenuButtonRef}
            type="button"
            className="mobile-menu"
            onClick={() => setMobileOpen(!mobileOpen)}
            aria-label={mobileOpen ? "Close navigation" : "Open navigation"}
            aria-expanded={mobileOpen}
            aria-controls="site-mobile-nav"
          >
            {mobileOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
          </button>
        </nav>

        {mobileOpen && (
          <nav id="site-mobile-nav" className="mobile-nav container" aria-label="Mobile navigation">
            {NAV_ITEMS.map(([label, href]) => (
              <a
                key={href}
                href={href}
                aria-current={isNavActive(href) ? "page" : undefined}
                onClick={() => setMobileOpen(false)}
              >
                {navLabel(href, label)}
                <ChevronRight size={17} aria-hidden="true" />
              </a>
            ))}
            <a
              href={candidateSignedIn ? "/candidate" : "/login"}
              onClick={() => setMobileOpen(false)}
            >
              {candidateSignedIn ? tx("nav.myaccount") : tx("nav.signin")} <ChevronRight size={17} aria-hidden="true" />
            </a>
            <a
              href="/careers"
              className="button button-blue"
              onClick={() => setMobileOpen(false)}
            >
              {tx("nav.browseJobs")} <ArrowUpRight size={16} aria-hidden="true" />
            </a>
          </nav>
        )}
      </header>

      <main id="main-content" tabIndex={-1} style={{ paddingTop: "64px" }}>{children}</main>

      <SiteFooter candidateSignedIn={candidateSignedIn} />

      {showTop && (
        <button
          type="button"
          className="back-top"
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          aria-label="Back to top"
        >
          <ArrowUp size={18} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
