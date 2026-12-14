import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Component, lazy, Suspense, useEffect, useRef, type ReactNode } from "react";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  Redirect,
  Route,
  Switch,
  Router as WouterRouter,
  useLocation,
} from "wouter";
import { getStoredLanguage, LOCALE_CHANGE_EVENT } from "@/lib/locale";
import { trackClientEvent, trackLocaleChange } from "@/lib/tracking";
import { initAnalyticsBridge } from "@/lib/analyticsBridge";
// AdminLayout is lazy (see const below) so the admin shell CSS/JS stays
// out of the public entry bundle.
// Public funnel routes are bundled eagerly so first paint and the most common
// navigations never hit a loading state. Admin/candidate surfaces stay lazy.
import { LandingPage } from "@/pages/LandingPage";
import { CareersPage } from "@/pages/CareersPage";
import { JobPage } from "@/pages/JobPage";
const ApplicationSuccess = lazy(() =>
  import("@/pages/ApplicationSuccess").then((m) => ({
    default: m.ApplicationSuccess,
  })),
);
const AssessmentPage = lazy(() =>
  import("@/pages/AssessmentPage").then((m) => ({ default: m.AssessmentPage })),
);
const CandidateLogin = lazy(() =>
  import("@/pages/CandidateLogin").then((m) => ({ default: m.CandidateLogin })),
);
const CandidateVerify = lazy(() =>
  import("@/pages/CandidateVerify").then((m) => ({
    default: m.CandidateVerify,
  })),
);
const CandidateGoogleCallback = lazy(() =>
  import("@/pages/CandidateGoogleCallback").then((m) => ({
    default: m.CandidateGoogleCallback,
  })),
);
const CandidateOverviewPage = lazy(() =>
  import("@/pages/CandidateOverview").then((m) => ({
    default: m.CandidateOverviewPage,
  })),
);
const CandidateApplications = lazy(() =>
  import("@/pages/CandidateApplications").then((m) => ({
    default: m.CandidateApplications,
  })),
);
const CandidateReferrals = lazy(() =>
  import("@/pages/CandidateReferrals").then((m) => ({ default: m.CandidateReferrals })),
);
const CandidateProfile = lazy(() =>
  import("@/pages/CandidateProfile").then((m) => ({ default: m.CandidateProfile })),
);
const CandidateReferralLanding = lazy(() =>
  import("@/pages/CandidateReferralLanding").then((m) => ({ default: m.CandidateReferralLanding })),
);
const ReferralPage = lazy(() =>
  import("@/pages/ReferralPage").then((m) => ({ default: m.ReferralPage })),
);
const CampaignLanding = lazy(() =>
  import("@/pages/CampaignLanding").then((m) => ({
    default: m.CampaignLanding,
  })),
);
const PrivacyPolicy = lazy(() =>
  import("@/pages/Legal").then((m) => ({ default: m.PrivacyPolicy })),
);
const TermsOfService = lazy(() =>
  import("@/pages/Legal").then((m) => ({ default: m.TermsOfService })),
);
const ForEmployers = lazy(() =>
  import("@/pages/ForEmployers").then((m) => ({ default: m.ForEmployersPage })),
);
const CategoryLandingPage = lazy(() =>
  import("@/pages/CategoryLanding").then((m) => ({
    default: m.CategoryLandingPage,
  })),
);
const NotFound = lazy(() => import("@/pages/not-found"));
const AdminLogin = lazy(() =>
  import("@/pages/Admin/AdminLogin").then((m) => ({ default: m.AdminLogin })),
);
const AdminLayout = lazy(() =>
  import("@/pages/Admin/AdminLayout").then((m) => ({ default: m.AdminLayout })),
);
const Applications = lazy(() =>
  import("@/pages/Admin/Applications").then((m) => ({
    default: m.Applications,
  })),
);
const Overview = lazy(() =>
  import("@/pages/Admin/Overview").then((m) => ({ default: m.Overview })),
);
const Settings = lazy(() =>
  import("@/pages/Admin/Settings").then((m) => ({ default: m.Settings })),
);
const JobsAdmin = lazy(() =>
  import("@/pages/Admin/JobsAdmin").then((m) => ({ default: m.JobsAdmin })),
);
const ReferralsAdmin = lazy(() =>
  import("@/pages/Admin/ReferralsAdmin").then((m) => ({
    default: m.ReferralsAdmin,
  })),
);
const CandidateReferralRewardsAdmin = lazy(() =>
  import("@/pages/Admin/CandidateReferralRewardsAdmin").then((m) => ({
    default: m.CandidateReferralRewardsAdmin,
  })),
);
const ContactsAdmin = lazy(() =>
  import("@/pages/Admin/ContactsAdmin").then((m) => ({
    default: m.ContactsAdmin,
  })),
);
const MailAdmin = lazy(() =>
  import("@/pages/Admin/MailAdmin").then((m) => ({ default: m.MailAdmin })),
);
const CampaignsAdmin = lazy(() =>
  import("@/pages/Admin/CampaignsAdmin").then((m) => ({
    default: m.CampaignsAdmin,
  })),
);
const ActivityAdmin = lazy(() =>
  import("@/pages/Admin/ActivityAdmin").then((m) => ({
    default: m.ActivityAdmin,
  })),
);

const queryClient = new QueryClient();

// Skeleton shown only while a lazy route chunk loads. Styled in index.css
// (.page-loading) so navigation keeps a page-like shape instead of blanking.
function RouteFallback() {
  return (
    <div className="page-loading" role="status" aria-label="Loading page">
      <span className="route-progress" aria-hidden="true" />
      <div className="page-loading-inner" aria-hidden="true">
        <span className="skeleton skeleton-bar skeleton-bar-header" />
        <span className="skeleton skeleton-block skeleton-block-hero" />
        <span className="skeleton skeleton-bar skeleton-bar-title" />
        <span className="skeleton skeleton-bar" />
        <span className="skeleton skeleton-bar skeleton-bar-short" />
      </div>
      <span className="page-loading-text">Loading page</span>
    </div>
  );
}

// A rejected lazy chunk (network error, stale hashed asset after a deploy)
// would otherwise blank the root. Offer a reload instead.
class RouteErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="page-loading" role="alert">
        <p>Sorry - this page failed to load.</p>
        <button
          className="button button-blue"
          onClick={() => window.location.reload()}
        >
          Reload
        </button>
      </div>
    );
  }
}

// Fires one first-party page_view per route, sending the pathname only
// (query string and hash stripped) so credential-bearing params (e.g. the
// one-use magic-link token on /login/confirm) and emails are never persisted
// in analytics. The ref guard collapses duplicate renders for the same path.
function PageViewTracker() {
  const [location] = useLocation();
  const lastKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const pathname = location.split(/[?#]/)[0] || location;
    if (lastKeyRef.current === pathname) return;
    lastKeyRef.current = pathname;
    // Admin surfaces are not public traffic: skip both the first-party
    // page_view and the routed Meta PageView (via trackClientEvent).
    if (pathname === "/admin" || pathname.startsWith("/admin/")) return;
    trackClientEvent("page_view", { path: pathname });
  }, [location]);

  return null;
}

function App() {
  // Bridge window events (e.g. sj-job-saved) into first-party analytics.
  useEffect(() => initAnalyticsBridge(), []);

  // Central modal accessibility: every hand-rolled `.modal-overlay` dialog
  // gets dialog semantics, initial focus, Escape-to-close (via its own
  // overlay click handler), a Tab focus trap, and focus restoration to the
  // element that opened it — without touching each modal's internals.
  useEffect(() => {
    let overlay: HTMLElement | null = null;
    let previouslyFocused: HTMLElement | null = null;
    const focusableItems = (root: HTMLElement): HTMLElement[] =>
      Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.getClientRects().length > 0);
    const onKeyDown = (event: KeyboardEvent) => {
      const current = document.querySelector<HTMLElement>(".modal-overlay");
      if (!current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        current.click();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusableItems(current);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    const observer = new MutationObserver(() => {
      const current = document.querySelector<HTMLElement>(".modal-overlay");
      if (current && current !== overlay) {
        previouslyFocused =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        overlay = current;
        if (!overlay.hasAttribute("role")) {
          overlay.setAttribute("role", "dialog");
        }
        if (!overlay.hasAttribute("aria-modal")) {
          overlay.setAttribute("aria-modal", "true");
        }
        if (!overlay.hasAttribute("tabindex")) {
          overlay.setAttribute("tabindex", "-1");
        }
        const items = focusableItems(overlay);
        (items[0] ?? overlay).focus({ preventScroll: true });
      } else if (!current && overlay) {
        overlay = null;
        previouslyFocused?.focus?.({ preventScroll: true });
        previouslyFocused = null;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
  // Keep <html lang/dir> in sync on every route (some pages bypass
  // SiteLayout entirely: landing, candidate portal, admin).
  useEffect(() => {
    const rtl = ["ar", "he", "fa", "ur", "ps", "ug", "ku", "dv", "yi"];
    const syncDocumentLanguage = () => {
      const base =
        getStoredLanguage().split(/[-_]/)[0]?.toLowerCase() ?? "en";
      document.documentElement.lang = base;
      document.documentElement.dir = rtl.includes(base) ? "rtl" : "ltr";
    };
    syncDocumentLanguage();
    window.addEventListener(LOCALE_CHANGE_EVENT, syncDocumentLanguage);
    window.addEventListener("storage", syncDocumentLanguage);
    return () => {
      window.removeEventListener(LOCALE_CHANGE_EVENT, syncDocumentLanguage);
      window.removeEventListener("storage", syncDocumentLanguage);
    };
  }, []);
  // Bridge locale changes into first-party analytics. currency_changed is
  // also fired (with the currency derived from the new locale) so the
  // recorded event matches the Legal analytics disclosure.
  useEffect(() => {
    const onLocaleChange = (event: Event) => {
      const detail = (event as CustomEvent<{ locale?: string }>).detail;
      trackLocaleChange(detail?.locale);
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, onLocaleChange);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, onLocaleChange);
  }, []);
  // Warm the most likely next chunks after first paint so candidate sign-in
  // and the portal open without a visible wait. Idle-time only, failure-safe.
  useEffect(() => {
    const prefetch = () => {
      void import("@/pages/CandidateLogin").catch(() => undefined);
      void import("@/pages/CandidateApplications").catch(() => undefined);
    };
    const idle = window.requestIdleCallback as
      | ((cb: () => void, opts?: { timeout: number }) => number)
      | undefined;
    if (idle) {
      const id = idle(prefetch, { timeout: 4000 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(prefetch, 2500);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
          <PageViewTracker />
          <RouteErrorBoundary>
          <Suspense fallback={<RouteFallback />}>
            <Switch>
              <Route path="/" component={LandingPage} />
              <Route path="/login" component={CandidateLogin} />
              <Route path="/login/confirm" component={CandidateVerify} />
              <Route
                path="/login/google/callback"
                component={CandidateGoogleCallback}
              />
              <Route path="/candidate" component={CandidateOverviewPage} />
              <Route
                path="/candidate/applications"
                component={CandidateApplications}
              />
              <Route path="/candidate/profile" component={CandidateProfile} />
              <Route path="/candidate/referrals" component={CandidateReferrals} />
              <Route
                path="/careers/apply/success"
                component={ApplicationSuccess}
              />
              <Route path="/assessment" component={AssessmentPage} />
              <Route path="/privacy" component={PrivacyPolicy} />
              <Route path="/terms" component={TermsOfService} />
              <Route path="/for-employers" component={ForEmployers} />
              <Route
                path="/careers/category/:department"
                component={CategoryLandingPage}
              />
              <Route path="/careers/category">
                <Redirect to="/careers" replace />
              </Route>
              <Route path="/careers/apply">
                <Redirect to="/careers" replace />
              </Route>
              <Route path="/careers/:slug" component={JobPage} />
              <Route path="/careers" component={CareersPage} />
              <Route path="/referral/:code" component={ReferralPage} />
              <Route path="/r/:code" component={CandidateReferralLanding} />
              <Route path="/campaign/:slug" component={CampaignLanding} />
              <Route path="/admin/login" component={AdminLogin} />
              <Route path="/admin">
                <AdminLayout view="overview">
                  <Overview />
                </AdminLayout>
              </Route>
              <Route path="/admin/applications">
                <AdminLayout view="applications">
                  {(token) => <Applications token={token} />}
                </AdminLayout>
              </Route>
              <Route path="/admin/referrals">
                <AdminLayout view="referrals">
                  {(token) => <ReferralsAdmin token={token} />}
                </AdminLayout>
              </Route>
              <Route path="/admin/candidate-referrals">
                <AdminLayout view="candidate-referrals">
                  {(token) => <CandidateReferralRewardsAdmin token={token} />}
                </AdminLayout>
              </Route>
              <Route path="/admin/contacts">
                <AdminLayout view="contacts">
                  {(token) => <ContactsAdmin token={token} />}
                </AdminLayout>
              </Route>
              <Route path="/admin/jobs">
                <AdminLayout view="jobs">
                  {(token) => <JobsAdmin token={token} />}
                </AdminLayout>
              </Route>
              <Route path="/admin/mail">
                <AdminLayout view="mail">
                  {(token) => <MailAdmin token={token} />}
                </AdminLayout>
              </Route>
              <Route path="/admin/campaigns">
                <AdminLayout view="campaigns">
                  <CampaignsAdmin />
                </AdminLayout>
              </Route>
              <Route path="/admin/activity">
                <AdminLayout view="activity">
                  {(token) => <ActivityAdmin token={token} />}
                </AdminLayout>
              </Route>
              <Route path="/admin/settings">
                <AdminLayout view="settings">
                  <Settings />
                </AdminLayout>
              </Route>
              <Route component={NotFound} />
            </Switch>
          </Suspense>
          </RouteErrorBoundary>
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
