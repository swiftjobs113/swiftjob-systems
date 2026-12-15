import { Link } from "wouter";
import { SiteLayout } from "@/components/site/SiteLayout";
import { SUPPORT_EMAIL } from "@/lib/contact";

function LegalShell({
  title,
  updated,
  children,
}: {
  title: string;
  updated: string;
  children: React.ReactNode;
}) {
  return (
    <SiteLayout title={`${title} — SwiftJob`}>
      <div className="legal-shell">
        <div className="container legal-container">
          <div className="job-breadcrumb">
            <Link href="/">SwiftJob</Link>
            <span>/</span>
            <span>{title}</span>
          </div>
          <h1 className="legal-title">{title}</h1>
          <p className="legal-updated">Last updated: {updated}</p>
          {children}
          <p className="legal-contact">
            Questions about this page? Email us at{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> and a real
            person will respond.
          </p>
        </div>
      </div>
    </SiteLayout>
  );
}

function H2({ children }: { children: React.ReactNode }) {
  return <h2 className="legal-h2">{children}</h2>;
}

export function PrivacyPolicy() {
  return (
    <LegalShell title="Privacy Policy" updated="December 2026">
      <p className="legal-p">
        SwiftJob is a remote-first hiring platform for people looking for
        work. We help candidates find remote work, and we help businesses
        fill remote roles. This policy explains what information we collect
        when you use swiftjob.online, why we collect it, and the choices
        you have.
      </p>

      <H2>What we collect</H2>
      <ul className="legal-ul">
        <li>
          <strong>Application details</strong> you submit: name, email address,
          phone number, location and time zone, résumé/CV file, experience,
          education, expected salary, cover letter, and links you choose to
          share (LinkedIn, portfolio).
        </li>
        <li>
          <strong>Candidate portal activity:</strong> the status of your
            applications, notes our recruitment team writes about your
            application, required technology-check results, and any role
            assessment results.
        </li>
        <li>
          <strong>Technology-check technical data (required stage):</strong> for
          every application, we store an estimate of your internet speed,
          basic browser-reported details (CPU core count, approximate device
          memory, screen size, time zone, and language), and the one-time
          SwiftJob System Checker report. On Windows this includes device type,
          manufacturer and model, Windows edition/version/build/architecture,
          processor model, core and logical-processor counts, reported maximum
          clock speed, installed and available RAM, graphics adapter names and
          reported driver/memory details, fixed-drive capacity and free space,
          and an existing Windows System Assessment (WinSAT) score if one is
          available. The checker does not run a high-load benchmark. It does
          not collect a computer name, serial number, or user account name.
          Typing speed and accuracy for one short passage are collected only
          when the role requires a typing check. The checker is single-use and
          reports once.
        </li>
        <li>
          <strong>Referral pages:</strong> when you open a private referral
          briefing, we record that the page was viewed and on what type of
          device so the referring person and our team know the link reached you.
        </li>
        <li>
          <strong>Meeting app download page:</strong> each request is recorded
          with a broad platform category (such as Android, Windows, or another
          device type), the request time, the routing result, and a country-level
          location when Cloudflare provides one. This activity record does not
          contain your account, email address, IP address, precise location, raw
          browser details, or a persistent device identifier. It records a
          request only; it cannot confirm that a file finished downloading or
          that an app was installed. Cloudflare may separately process standard
          technical logs to operate and protect the service.
        </li>
        <li>
          <strong>Essential service data:</strong> standard server logs used to
          keep the site secure and working.
        </li>
      </ul>

      <H2>First-party analytics</H2>
      <p className="legal-p">
        When you use this site, your browser may send a small number of
        analytics events to our own analytics endpoint (
        <code>/api/analytics/events</code>). These events help us operate the
        site and understand where visitors drop out of the jobs and
        application journey so we can improve it.
      </p>
      <ul className="legal-ul">
        <li>
          <strong>Events we record:</strong> page views (
          <code>page_view</code>), job views (<code>job_view</code>), job
          searches (<code>job_search</code>), application starts and
          submissions (<code>apply_start</code> and{" "}
          <code>apply_submit</code>), successful sign-ins (
          <code>login_success</code>), and locale or currency changes (
          <code>locale_changed</code> and <code>currency_changed</code>). An
          event may also include the page path, the job involved, and source,
          medium, or campaign details supplied with the visit.
        </li>
        <li>
          <strong>Session identifier:</strong> we generate a random session
          identifier and store it in your browser&apos;s{" "}
          <code>sessionStorage</code> so events in the same visit can be
          grouped together. It is kept only for that browser session and is
          not a sign-in credential.
        </li>
        <li>
          <strong>Server-derived details:</strong> our server attaches a
          country-level location (provided at the network edge by
          Cloudflare where available) and a broad device category derived
          from the browser&apos;s user-agent on our server, rather than
          relying only on details sent by the browser.
        </li>
        <li>
          <strong>Signed-in candidates:</strong> when you are signed in, our
          server links analytics events to a SHA-256 hash of your email
          address so your activity can be recognised across visits. Your raw
          email address is never stored in these analytics records.
        </li>
      </ul>
      <p className="legal-p">
        We use these events to operate and improve the application funnel —
        for example, how many visitors view a job, start an application, and
        submit it. Analytics events are retained for service operation and
        product improvement; we do not state a separate fixed retention
        period for them here.
      </p>

      <H2>Meta Pixel</H2>
      <p className="legal-p">
        We may use the Meta Pixel, a measurement technology provided by Meta
        (Facebook), to understand visits and application journeys. The pixel
        script loads only when a Meta Pixel identifier has been configured
        for this site; if none is configured, it does not load and no events
        are sent to Meta through it. When it does load, it may send standard
        page and conversion events — such as page views and application
        submissions — to Meta, which processes them under its own policies.
        The first-party analytics described above are separate from the Meta
        Pixel.
      </p>

      <H2>Advertising partner</H2>
      <p className="legal-p">
        Our landing page may display a clearly labelled advertisement slot
        provided by Perch Ads. The ad script loads only on swiftjob.online,
        only when the slot approaches your viewport, and never on sign-in,
        candidate portal, assessment, or application pages. Perch may set
        cookies and receive device and IP information when its script loads,
        under its own policies. You can block third-party cookies in your
        browser settings to opt out.
      </p>

      <H2>Locale preference</H2>
      <p className="legal-p">
        SwiftJob is English-only. We do not ask you to choose a language or
        region, and no locale cookie is needed to use the site. If you clear
        your browser storage and cookies, nothing about your access changes.
      </p>

      <H2>What we never do</H2>
      <ul className="legal-ul">
        <li>We never charge you anything to apply, interview, or start.</li>
        <li>
          We never sell your personal information to anyone, ever. Your
          application data is shared only with the hiring company for the
          role you applied for, and only at the relevant stage of hiring.
        </li>
        <li>
          We never install software without your approval. The required
          one-time System Checker is a batch file you download and run
          yourself, on Windows PCs only. Before anything is collected, it
          lists exactly what it reads (device type, manufacturer and model,
          Windows edition, version and build, CPU, memory, graphics, disk
          sizes and free space, the check date and time, and any existing
          Windows system-rating score), and it runs only if you type START
          in its window. It installs nothing, runs no stress test or new
          benchmark, and does not collect serial numbers, personal
          documents, passwords, or browsing history. The report is sent to
          SwiftJob attached to your application, and the temporary report
          file is deleted from your PC after sending. If you close the
          window instead, nothing is collected or sent.
        </li>
      </ul>

      <H2>Why we process your information</H2>
      <p className="legal-p">
        To evaluate your application, contact you about roles you applied or
        were referred for, operate your candidate portal, meet our legal and
        payroll obligations when you are hired, and improve the fairness and
        quality of our screening. Our lawful basis is your consent (submitting
        an application) and our legitimate interest in running this hiring
        platform.
      </p>

      <H2>Email messages</H2>
      <p className="legal-p">
        We send email in two separate streams.{" "}
        <strong>Transactional email</strong> covers messages needed to run
        the service you asked for — sign-in links, application confirmations
        and status updates, and technical-check messages.{" "}
        <strong>Outreach email</strong> covers optional invitations and
        other outreach, including referral invitations.
      </p>
      <ul className="legal-ul">
        <li>
          <strong>Outreach choices:</strong> every outreach message carries
          an unsubscribe link, and our mail provider headers support
          one-click unsubscribe where your mailbox offers it. If you
          unsubscribe, we suppress your address from optional outreach.
        </li>
        <li>
          <strong>Transactional email:</strong> messages needed for an
          application or account you have requested (such as sign-in links
          and application status updates) are not marketing, so they do not
          carry the outreach unsubscribe. You can still ask us to close your
          application or delete your data — see &ldquo;Your rights&rdquo;
          below.
        </li>
      </ul>
      <p className="legal-p">
        For recipients in Canada, we send commercial outreach electronic
        messages only where we have the consent required by Canada&apos;s
        Anti-Spam Legislation (CASL) — express consent, or implied consent
        where CASL permits it — and each such message identifies SwiftJob
        and offers an unsubscribe mechanism. For recipients in the United
        Kingdom and the European Economic Area, we send outreach only where
        we have a lawful basis under UK/EU data protection law (including
        the UK GDPR and EU GDPR) and the applicable ePrivacy rules,
        including the UK Privacy and Electronic Communications Regulations
        (PECR), and you may unsubscribe or object at any time.
      </p>

      <H2>How long we keep it</H2>
      <p className="legal-p">
        Application details are kept while a role is open and for up to 24
        months afterwards so we can consider you for future remote positions,
        unless you ask us sooner to delete them. You can request deletion at any
        time by emailing <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
        .
      </p>
      <p className="legal-p">
        Email delivery events (such as sent, delivered, bounced, and
        complained notifications from our email provider) are kept for up to
        90 days, after which older records are deleted. As described above,
        first-party analytics events are retained for service operation and
        product improvement without a separate fixed period stated here, and
        your locale cookie lasts up to one year.
      </p>

      <H2>Your rights</H2>
      <p className="legal-p">
        You may ask for a copy of your data, correction of anything inaccurate,
        deletion of your data, or withdrawal of consent at any time. Email{" "}
        <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> — no forms, no
        hoops. If you are in the EU/UK, you also have the right to complain to
        your local data protection authority.
      </p>
      <p className="legal-p">
        These rights also apply to your analytics and locale-preference data.
        To exercise them, or to withdraw consent or object to outreach or
        analytics processing, email{" "}
        <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
      </p>

      <H2>Security</H2>
      <p className="legal-p">
        Résumés are stored in access-controlled cloud storage, sign-in links are
        single-use and expire in 15 minutes, candidate sessions are encrypted in
        transit, and administrative actions on your data are logged.
      </p>
    </LegalShell>
  );
}

export function TermsOfService() {
  return (
    <LegalShell title="Terms of Service" updated="December 2026">
      <p className="legal-p">
        These terms govern your use of swiftjob.online — including
        browsing roles, applying, being referred, completing required checks, and
        using the candidate portal.
      </p>

      <H2>1. Eligibility</H2>
      <p className="legal-p">
        You must be legally able to work the hours the role requires and be at
        least 18 years old to apply. All current roles are fully remote; you are
        responsible for having a suitable computer and internet connection,
        which our required technology check confirms before you start.
      </p>

      <H2>2. Applications are free — always</H2>
      <p className="legal-p">
        SwiftJob never charges candidates any fee at any stage: not to apply,
        not for training, not for equipment "processing", not for anything.
        Anyone asking you to pay in our name is defrauding you — please report
        it to us immediately.
      </p>

      <H2>3. Honest applications</H2>
      <p className="legal-p">
        You agree the information you submit is accurate and yours. Role-assessment
        results are one input our team considers; submitting false information,
        or having someone else complete your checks, means we must withdraw any
        offer.
      </p>

      <H2>4. Offers and employment</H2>
      <p className="legal-p">
        An application, referral, or shortlisting is not a guarantee of work.
        Employment (or contracting) begins only when you and the relevant party
        sign written documents. Pay rate, schedule, and conditions are stated in
        those documents before you commit to anything.
      </p>

      <H2>5. Private briefings and referral links</H2>
      <p className="legal-p">
        Referral briefing pages and any personal links are intended solely for
        the person they were sent to. Do not share them publicly. We may expire
        links that are posted publicly or abused.
      </p>

      <H2>6. Acceptable use</H2>
      <p className="legal-p">
        Don't attempt to break into, overload, scrape, or interfere with the
        service; don't misrepresent who you are; don't use automated tools to
        mass-apply. We may suspend access for abuse.
      </p>

      <H2>7. No warranty, limited liability</H2>
      <p className="legal-p">
        The service is provided "as is". To the maximum extent permitted by law,
        SwiftJob is not liable for indirect or consequential losses arising from
        use of this website. Nothing here limits liability that cannot be
        limited by law.
      </p>

      <H2>8. Changes</H2>
      <p className="legal-p">
        We may update these terms as the service evolves; the date above shows
        the current version. Material changes affecting active applicants will
        be communicated by email.
      </p>
    </LegalShell>
  );
}
