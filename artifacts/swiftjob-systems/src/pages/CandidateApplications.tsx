import { useState, useEffect } from "react";
import { Link } from "wouter";
import {
  Clock,
  Linkedin,
  Globe,
  FileText,
  Download,
  Loader2,
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ClipboardCheck,
  Lock,
  Video,
  CheckCircle2,
  Laptop,
  Smartphone,
  X,
} from "lucide-react";
import { CandidateLayout } from "@/components/CandidateLayout";
import { candidateEmailFromToken, revokeCandidateSession } from "@/lib/candidateAuth";
import { format } from "date-fns";
import { parseDateOnly } from "@/lib/utils";
import { analyzeDevice, deviceMeta } from "@/lib/deviceGuard";
import { NextStepFlow } from "@/components/NextStepFlow";
import { CandidatePasswordForm } from "@/components/CandidatePasswordForm";

const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? "";

function recordCandidateFootprint(
  token: string | null,
  applicationId: string,
  event: "visit" | "proceed" | "download" | "blocked" | "roomRevealed",
  attemptsLeft = 2,
) {
  if (!token) return;
  const device = analyzeDevice().verdict === "mobile" ? "mobile" : "laptop";
  fetch(`${API_BASE}/api/candidate/footprint`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      applicationId,
      event,
      device,
      meta: deviceMeta(),
    }),
  }).catch(() => {
    if (attemptsLeft > 1) {
      setTimeout(
        () =>
          recordCandidateFootprint(
            token,
            applicationId,
            event,
            attemptsLeft - 1,
          ),
        1500,
      );
    }
  });
}

const STATUS_COLORS: Record<string, string> = {
  New: "bg-blue-100 text-blue-800",
  Reviewing: "bg-yellow-100 text-yellow-800",
  Shortlisted: "bg-purple-100 text-purple-800",
  Rejected: "bg-red-100 text-red-800",
  Hired: "bg-green-100 text-green-800",
};

function StatusBadge({
  status,
  className = "",
  assessmentUnlocked = false,
}: {
  status: string;
  className?: string;
  assessmentUnlocked?: boolean;
}) {
  // Display labels only: API status values (New, Reviewing, Shortlisted,
  // Rejected, Hired) are unchanged.
  const label =
    status === "Shortlisted"
      ? assessmentUnlocked
        ? "Shortlisted - assessment unlocked"
        : "Shortlisted"
      : status === "New"
        ? "Received"
        : status === "Reviewing"
          ? "In review"
          : status;
  return (
    <span
      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
        STATUS_COLORS[status] || "bg-gray-100 text-gray-800"
      } ${className}`}
    >
      {label}
    </span>
  );
}

interface Application {
  id: string;
  createdAt: string;
  position: string;
  fullName: string;
  email: string;
  phone: string;
  country: string;
  city: string;
  timezone: string;
  linkedinUrl: string | null;
  portfolioUrl: string | null;
  yearsExperience: string;
  education: string;
  englishProficiency: string;
  noticePeriod: string;
  expectedSalary: string;
  earliestStartDate: string;
  skills: string;
  relevantExperience: string;
  coverLetter: string;
  roleAnswers?: { id: string; prompt: string; answer: string }[] | null;
  resumePath: string | null;
  resumeFilename: string | null;
  status: string;
  referenceCode: string;
  jobSlug?: string | null;
  techCheck?: {
    required: boolean;
    status: "not_started" | "in_progress" | "completed";
    checkedAt?: string | null;
    typingRequired?: boolean;
  };
  assessment?: {
    required: boolean;
    available: boolean;
    track: string;
    title: string | null;
    status: "locked" | "not_started" | "in_progress" | "completed";
    answered: number;
    total: number;
    score: number | null;
    maxScore: number | null;
    completedAt?: string | null;
    updatedAt?: string | null;
    blurb?: string;
    completedChecks?: number;
    totalChecks?: number;
  };
  meetLink: string | null;
  interviewInstructions: string | null;
  meetingKey: string | null;
  nextStep?: {
    backgroundUrl: string;
    roomLink: string;
    delaySeconds: number;
  };
}

interface CandidateResponse {
  applications: Application[];
}

/**
 * Derived workflow flags shared by the primary next-step panel and the
 * timeline. Presentation only: every field comes from the existing
 * application payload (status, techCheck, assessment, meetLink/nextStep).
 */
function getWorkflowState(application: Application) {
  const techCompleted = application.techCheck?.status === "completed";
  const assessmentCompleted = application.assessment?.status === "completed";
  const assessmentUnlocked = Boolean(application.assessment?.available);
  const hasMeeting =
    application.status === "Shortlisted" &&
    Boolean(application.meetLink || application.nextStep?.roomLink);
  return {
    techCompleted,
    assessmentCompleted,
    assessmentUnlocked,
    assessmentRequired: Boolean(application.assessment?.required),
    hasMeeting,
    isRejected: application.status === "Rejected",
    isHired: application.status === "Hired",
    isDecision:
      application.status === "Rejected" || application.status === "Hired",
    checksComplete:
      techCompleted &&
      (!application.assessment?.required || assessmentCompleted),
    reachedShortlisted:
      application.status === "Shortlisted" ||
      application.status === "Hired" ||
      assessmentUnlocked ||
      assessmentCompleted ||
      application.assessment?.status === "in_progress",
  };
}

export function CandidateApplications() {
  const [token, setToken] = useState<string | null>(() =>
    localStorage.getItem("candidate_token"),
  );
  const [applications, setApplications] = useState<Application[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedApp, setSelectedApp] = useState<Application | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    if (!token) {
      window.location.href = "/login";
      return;
    }

    let cancelled = false;

    const fetchApplications = async () => {
      setLoading(true);
      setError("");

      try {
        const res = await fetch(`${API_BASE}/api/candidate/applications`, {
          headers: { Authorization: `Bearer ${token}` },
        });

        if (res.status === 401) {
          localStorage.removeItem("candidate_token");
          window.location.href = "/login";
          return;
        }

        if (!res.ok) throw new Error("Failed to fetch applications");

        const data: CandidateResponse = await res.json();
        if (!cancelled) {
          setApplications(data.applications);
        }
      } catch (err) {
        if (!cancelled)
          setError(
            err instanceof Error ? err.message : "Failed to load applications",
          );
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchApplications();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleLogout = async () => {
    if (signingOut) return;
    setSigningOut(true);
    const ok = await revokeCandidateSession(token);
    if (!ok) {
      setError("Could not sign out. Please check your connection and try again.");
      setSigningOut(false);
      return;
    }
    window.location.href = "/login";
  };

  const handleDownloadResume = async (application: Application) => {
    if (!application.resumePath) return;
    try {
      const res = await fetch(
        `${API_BASE}/api/candidate/applications/${application.id}/resume`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (!res.ok) throw new Error("Failed to download");
      recordCandidateFootprint(token, application.id, "download");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = application.resumeFilename || "resume.pdf";
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      alert("Failed to download resume");
    }
  };

  if (!token) {
    return null; // Will redirect via useEffect
  }

  const countLabel = `${applications.length} application${
    applications.length !== 1 ? "s" : ""
  }`;

  return (
    <CandidateLayout
      active="applications"
      candidateName={applications[0]?.fullName}
      email={applications[0]?.email ?? candidateEmailFromToken(token) ?? undefined}
      onSignOut={handleLogout}
    >
      <div className="container">
            <div className="candidate-header-bar">
              <div>
                <h1 className="candidate-title">My Applications</h1>
                <p className="candidate-subtitle">
                Welcome
                {applications[0]?.fullName
                  ? `, ${applications[0].fullName.split(/\s+/)[0]}`
                  : ""}
                {!loading && !error
                  ? applications.length === 0
                    ? `. You have ${countLabel}. Browse open roles to get started.`
                    : `. You have ${countLabel}. Tap an application to see its full details and your next steps.`
                  : "."}
                </p>
              </div>
            </div>

            <CandidatePasswordForm token={token} onSessionChanged={setToken} />

            {error && (
              <div className="candidate-alert" role="alert">
                <AlertCircle size={18} />
                <span>{error}</span>
              </div>
            )}

            {loading ? (
              <div className="candidate-loading">
                <Loader2 size={32} className="animate-spin" />
                <p>Loading your applications...</p>
              </div>
            ) : applications.length === 0 && !error ? (
              <div className="candidate-empty">
                <FileText size={48} />
                <h3>No applications yet</h3>
                <p>You haven&apos;t applied to any positions yet.</p>
                <Link href="/careers" className="button button-blue">
                  Browse jobs <ArrowUpRight size={16} />
                </Link>
              </div>
            ) : selectedApp ? (
              <ApplicationDetail
                application={selectedApp}
                token={token}
                onBack={() => setSelectedApp(null)}
                onDownloadResume={() => handleDownloadResume(selectedApp)}
              />
            ) : (
              <div className="candidate-app-list">
                {applications.map((app) => (
                  <button
                    key={app.id}
                    type="button"
                    aria-expanded={false}
                    className="candidate-app-card"
                    onClick={() => setSelectedApp(app)}
                  >
                    <div className="candidate-app-card-main">
                      <div className="position-title">{app.position}</div>
                      <div className="candidate-app-card-meta">
                        <span>Ref: {app.referenceCode}</span>
                        <span className="candidate-app-card-dot" />
                        <span>
                          Applied{" "}
                          {format(new Date(app.createdAt), "MMM d, yyyy")}
                        </span>
                        {app.city && app.country ? (
                          <>
                            <span className="candidate-app-card-dot" />
                            <span>
                              {app.city}, {app.country}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <StatusBadge
                      status={app.status}
                      assessmentUnlocked={Boolean(app.assessment?.available)}
                    />
                    <ChevronRight
                      size={18}
                      className="candidate-app-card-chevron"
                    />
                  </button>
                ))}
              </div>
            )}
      </div>
    </CandidateLayout>
  );
}

function NextStepPanel({
  application,
  token,
}: {
  application: Application;
  token: string | null;
}) {
  const [flowOpen, setFlowOpen] = useState(false);
  const workflow = getWorkflowState(application);
  const assessment = application.assessment;
  const assessmentUrl = `/assessment?id=${encodeURIComponent(application.id)}&email=${encodeURIComponent(application.email)}&ref=${encodeURIComponent(application.referenceCode)}&job=${encodeURIComponent(application.jobSlug ?? "")}`;
  // When a room-level link is configured, reveal it after the configured
  // wait. The flow never performs a silent third-party request.
  const nextStep = application.nextStep;
  const hasFlow = Boolean(nextStep?.roomLink);

  const handleOpenBriefing = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (hasFlow) {
      recordCandidateFootprint(token, application.id, "proceed");
      setFlowOpen(true);
      return;
    }
    recordCandidateFootprint(token, application.id, "proceed");
    window.open(application.meetLink as string, "_blank", "noreferrer");
  };

  const meetingLink = workflow.hasMeeting ? (
    <a
      href={application.meetLink ?? (hasFlow ? "#" : undefined)}
      onClick={handleOpenBriefing}
      target={application.meetLink ? "_blank" : undefined}
      rel="noreferrer"
      className="next-step-link w-full justify-center sm:w-auto sm:justify-start"
    >
      {hasFlow ? (
        <>
          Start your next step <ArrowUpRight size={16} />
        </>
      ) : (
        <>
          Open your SwiftJob briefing <ArrowUpRight size={16} />
        </>
      )}
    </a>
  ) : null;

  const meetingFlow =
    workflow.hasMeeting && hasFlow && nextStep ? (
      <NextStepFlow
        open={flowOpen}
        onClose={() => setFlowOpen(false)}
        config={{
          backgroundUrl: nextStep.backgroundUrl,
          roomLink: nextStep.roomLink,
          delaySeconds: nextStep.delaySeconds,
        }}
        onRevealed={() =>
          recordCandidateFootprint(token, application.id, "roomRevealed")
        }
      />
    ) : null;

  // ONE primary panel per application, in workflow order: decision ->
  // complete technical check -> assessment locked -> continue assessment ->
  // meeting / next step -> awaiting review. The technical check and the
  // role assessment stay clearly separate steps.
  if (workflow.isRejected) {
    return (
      <div className="next-step-panel next-step-panel--gray">
        <div className="next-step-icon">
          <FileText size={22} />
        </div>
        <div className="next-step-body">
          <span className="candidate-checks-eyebrow">DECISION</span>
          <h3>Decision: thank you for your interest</h3>
          <p className="next-step-copy">
            {
              "After careful consideration, we have decided to move forward with other candidates whose profiles more closely match this role. Thank you for applying. We post new roles regularly and would welcome your application again in the future."
            }
          </p>
          <Link href="/careers" className="button button-blue w-full sm:w-auto">
            Browse jobs <ArrowUpRight size={16} />
          </Link>
        </div>
      </div>
    );
  }

  if (workflow.isHired) {
    return (
      <div className="next-step-panel next-step-panel--green">
        <div className="next-step-icon">
          <CheckCircle2 size={22} />
        </div>
        <div className="next-step-body">
          <span className="candidate-checks-eyebrow">DECISION</span>
          <h3>Decision: Welcome to the team!</h3>
          <p className="next-step-copy">
            {
              "We're delighted to have you onboard. Our team will reach out shortly with your offer details, start date, and onboarding steps. Please watch your inbox."
            }
          </p>
        </div>
      </div>
    );
  }

  if (!workflow.techCompleted) {
    return (
      <>
      <div className="next-step-panel">
        <div className="next-step-icon">
          <Laptop size={22} />
        </div>
        <div className="next-step-body">
          <span className="candidate-checks-eyebrow">YOUR NEXT STEP</span>
          <h3>Complete your technical check</h3>
          <p className="next-step-copy">
            {
              "On your Windows PC, download the one-time SwiftJob System Checker, review exactly what it reads, and let it confirm your computer's specifications for this application. The check also covers your connection and browser. This technical check is separate from a role assessment: if the recruitment team advances you to Shortlisted, any role assessment will appear here as a separate next step."
            }
          </p>
          <Link href={assessmentUrl} className="button button-blue w-full sm:w-auto">
            {application.techCheck?.status === "in_progress"
              ? "Continue your check"
              : "Complete your check"}{" "}
            <ArrowRight size={15} />
          </Link>
          {meetingLink && (
            <p className="next-step-instructions">
              <strong>Also ready:</strong> your meeting / next step is
              available. {meetingLink}
            </p>
          )}
        </div>
      </div>
      {meetingFlow}
      </>
    );
  }

  if (
    assessment?.required &&
    !workflow.assessmentUnlocked &&
    !workflow.assessmentCompleted
  ) {
    return (
      <>
      <div className="next-step-panel next-step-panel--gray">
        <div className="next-step-icon">
          <Lock size={22} />
        </div>
        <div className="next-step-body">
          <span className="candidate-checks-eyebrow">YOUR NEXT STEP</span>
          <h3>Role assessment is locked for now</h3>
          <p className="next-step-copy">
            {
              "Your technical check is saved. The role assessment stays locked until the recruitment team advances your application to Shortlisted. We will email you when there is an update."
            }
          </p>
          <span className="candidate-checks-progress">
            Technical check recorded
          </span>
          {meetingLink && (
            <p className="next-step-instructions">
              <strong>Also ready:</strong> your meeting / next step is
              available. {meetingLink}
            </p>
          )}
        </div>
      </div>
      {meetingFlow}
      </>
    );
  }

  if (workflow.assessmentRequired && workflow.assessmentUnlocked && !workflow.assessmentCompleted) {
    return (
      <>
      <div className="next-step-panel">
        <div className="next-step-icon">
          <ClipboardCheck size={22} />
        </div>
        <div className="next-step-body">
          <span className="candidate-checks-eyebrow">YOUR NEXT STEP</span>
          <h3>Continue assessment</h3>
          <p className="next-step-copy">
            {assessment?.title ?? "Your role assessment"}.{" "}
            {assessment?.status === "in_progress"
              ? `Your saved progress is ${assessment.answered} of ${assessment.total} questions.`
              : "This assessment is matched to the work in this role."}
          </p>
          <span className="candidate-checks-progress">
            {assessment?.completedChecks ?? 1} of{" "}
            {assessment?.totalChecks ?? 2} checks complete
          </span>
          <Link href={assessmentUrl} className="button button-blue w-full sm:w-auto">
            Continue assessment <ArrowRight size={15} />
          </Link>
          {meetingLink && (
            <p className="next-step-instructions">
              <strong>Also ready:</strong> your meeting / next step is
              available. {meetingLink}
            </p>
          )}
        </div>
      </div>
      {meetingFlow}
      </>
    );
  }

  if (workflow.hasMeeting) {
    const nextStep = application.nextStep;
    const hasFlow = Boolean(nextStep?.roomLink);

    return (
      <>
        <div className="next-step-panel next-step-panel--shortlist">
          <div className="next-step-icon">
            <Video size={22} />
          </div>
          <div className="next-step-body">
            <span className="candidate-checks-eyebrow">YOUR NEXT STEP</span>
            <h3>
              {hasFlow
                ? "Your next step: your private room"
                : "Your next step: your meeting"}
            </h3>
            <p className="next-step-copy">
              Congratulations on being shortlisted!{" "}
              {hasFlow
                ? "Click the button below and your private room will be set up for you."
                : "Your official SwiftJob briefing is ready. Open it below and follow the instructions."}
            </p>
            {meetingLink}
          </div>
        </div>

        {meetingFlow}

      </>
    );
  }

  // Completed assessment outranks the generic New/Reviewing panels below:
  // if the status regressed off Shortlisted after completion, still show
  // the completed state rather than "awaiting review" / "in review".
  if (workflow.assessmentCompleted) {
    return (
      <div className="next-step-panel next-step-panel--green">
        <div className="next-step-icon">
          <CheckCircle2 size={22} />
        </div>
        <div className="next-step-body">
          <span className="candidate-checks-eyebrow">YOUR NEXT STEP</span>
          <h3>
            {assessment?.title ?? "Role assessment"} completed - awaiting review
          </h3>
          <p className="next-step-copy">
            Your technical check and role assessment are attached to this
            application. Our team will review them with your application and
            email you when there is an update.
          </p>
          <span className="candidate-checks-progress">
            {assessment?.completedChecks != null &&
            assessment?.totalChecks != null
              ? `${assessment.completedChecks} of ${assessment.totalChecks} checks complete`
              : "2 of 2 checks complete"}
          </span>
        </div>
      </div>
    );
  }

  // Awaiting review: required checks are done and no meeting is ready yet.
  if (application.status === "New") {
    return (
      <div className="next-step-panel">
        <div className="next-step-icon">
          <Clock size={22} />
        </div>
        <div className="next-step-body">
          <span className="candidate-checks-eyebrow">YOUR NEXT STEP</span>
          <h3>Application received - awaiting review</h3>
          <p className="next-step-copy">
            {
              "Our team has received your application and will review it shortly. If your profile matches the role, we will reach out to arrange the next steps. We will email you when your status changes."
            }
          </p>
        </div>
      </div>
    );
  }

  if (application.status === "Reviewing") {
    return (
      <div className="next-step-panel">
        <div className="next-step-icon">
          <Clock size={22} />
        </div>
        <div className="next-step-body">
          <span className="candidate-checks-eyebrow">YOUR NEXT STEP</span>
          <h3>Your application is in review</h3>
          <p className="next-step-copy">
            {
              "Our recruitment team is taking a closer look at your experience and skills against the role, and aims to review applications within 2-3 business days. We will email you when your status changes."
            }
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`next-step-panel${
        workflow.checksComplete ? " next-step-panel--green" : ""
      }`}
    >
      <div className="next-step-icon">
        {workflow.checksComplete ? (
          <CheckCircle2 size={22} />
        ) : (
          <Clock size={22} />
        )}
      </div>
      <div className="next-step-body">
        <span className="candidate-checks-eyebrow">YOUR NEXT STEP</span>
        <h3>
          {application.status === "Shortlisted"
            ? workflow.assessmentCompleted
              ? `${assessment?.title ?? "Role assessment"} completed - awaiting review`
              : "Checks complete - awaiting review"
            : "Your application is with our team"}
        </h3>
        <p className="next-step-copy">
          {application.status === "Shortlisted"
            ? workflow.assessmentCompleted
              ? "Your technical check and role assessment are attached to this application. Our team will review them with your application and email you when there is an update."
              : "Your technical check is attached to this application. Our team can now review it and will email you when there is an update."
            : "We will email you as soon as your status changes. Please keep an eye on your inbox (including spam/junk)."}
        </p>
        {workflow.checksComplete && (
          <span className="candidate-checks-progress">
            {assessment?.completedChecks != null &&
            assessment?.totalChecks != null
              ? `${assessment.completedChecks} of ${assessment.totalChecks} checks complete`
              : workflow.assessmentCompleted
                ? "2 of 2 checks complete"
                : "1 of 1 check complete"}
          </span>
        )}
      </div>
    </div>
  );
}

function ApplicationTimeline({ application }: { application: Application }) {
  const workflow = getWorkflowState(application);
  type TimelineStep = {
    label: string;
    note: string;
    state: "complete" | "current" | "upcoming";
    stateLabel: string;
  };

  const shortlistedNote = !workflow.reachedShortlisted
    ? "Only if your application advances"
    : workflow.assessmentCompleted
      ? "Assessment completed"
      : workflow.assessmentUnlocked
        ? "Assessment unlocked"
        : !workflow.techCompleted
          ? workflow.assessmentRequired
            ? "Complete the technical check to unlock the assessment"
            : "Shortlisted for this role"
          : workflow.assessmentRequired
            ? "Shortlisted - assessment unlocked"
            : "Shortlisted - no role assessment required for this role";

  const shortlistedCurrent =
    application.status === "Shortlisted" &&
    !workflow.checksComplete &&
    !workflow.hasMeeting;

  const steps: TimelineStep[] = [
    {
      label: "Received",
      note: `Applied ${format(new Date(application.createdAt), "MMM d, yyyy")}`,
      state: "complete",
      stateLabel: "Completed",
    },
    {
      label: "In review",
      note:
        application.status === "New"
          ? "Waiting for the team to pick this up"
          : application.status === "Reviewing"
            ? "Team is reviewing your application"
            : "Review complete",
      state:
        application.status === "New" || application.status === "Reviewing"
          ? "current"
          : "complete",
      stateLabel:
        application.status === "New" || application.status === "Reviewing"
          ? "Current step"
          : "Completed",
    },
    {
      label: "Shortlisted",
      note: shortlistedNote,
      state: !workflow.reachedShortlisted
        ? "upcoming"
        : shortlistedCurrent
          ? "current"
          : "complete",
      stateLabel: !workflow.reachedShortlisted
        ? workflow.isDecision
          ? "Not reached"
          : "Upcoming"
        : shortlistedCurrent
          ? "Current step"
          : "Completed",
    },
    {
      label: "Next step",
      note: !workflow.reachedShortlisted
        ? "Only if your application advances"
        : workflow.hasMeeting
          ? "Meeting / next step is ready"
          : workflow.checksComplete
            ? "With the team for review after your checks"
            : "After your technical check and any role assessment",
      state: !workflow.reachedShortlisted
        ? "upcoming"
        : workflow.isHired
          ? "complete"
          : workflow.hasMeeting || workflow.checksComplete
            ? "current"
            : "upcoming",
      stateLabel: !workflow.reachedShortlisted
        ? workflow.isDecision
          ? "Not reached"
          : "Upcoming"
        : workflow.isHired
          ? "Completed"
          : workflow.hasMeeting || workflow.checksComplete
            ? "Current step"
            : "Upcoming",
    },
    {
      label: "Decision",
      note: workflow.isHired
        ? "Hired for this role"
        : workflow.isRejected
          ? "Not selected for this role"
          : "We will email you when a decision is made",
      state: workflow.isDecision ? "complete" : "upcoming",
      stateLabel: workflow.isDecision ? "Completed" : "Upcoming",
    },
  ];

  return (
    <section className="candidate-detail-section">
      <h3>Application timeline</h3>
      <ol className="info-grid">
        {steps.map((step) => (
          <li
            className="info-item"
            key={step.label}
            aria-current={step.state === "current" ? "step" : undefined}
          >
            <label>{step.label}</label>
            <span className="candidate-app-card-meta">
              <span>{step.note}</span>
              <span className="candidate-app-card-dot" />
              <span
                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                  step.state === "complete"
                    ? "bg-green-100 text-green-800"
                    : step.state === "current"
                      ? "bg-blue-100 text-blue-800"
                      : "bg-gray-100 text-gray-800"
                }`}
              >
                {step.state === "complete" ? (
                  <CheckCircle2 size={12} />
                ) : step.state === "current" ? (
                  <Clock size={12} />
                ) : (
                  <Lock size={12} />
                )}{" "}
                {step.stateLabel}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function ApplicationDetail({
  application,
  token,
  onBack,
  onDownloadResume,
}: {
  application: Application;
  token: string | null;
  onBack: () => void;
  onDownloadResume: () => void;
}) {
  useEffect(() => {
    recordCandidateFootprint(token, application.id, "visit");
  }, [application.id, token]);

  return (
    <div className="candidate-app-detail">
      <button onClick={onBack} className="candidate-back-btn">
        <ChevronLeft size={16} /> Back to my applications
      </button>

      <div className="candidate-detail-head">
        <div>
          <h2>{application.position}</h2>
          <p className="candidate-detail-sub">
            <span>Ref: {application.referenceCode}</span>
            <span className="candidate-app-card-dot" />
            <span>
              Applied {format(new Date(application.createdAt), "MMMM d, yyyy")}
            </span>
          </p>
        </div>
        <StatusBadge
          status={application.status}
          className="status-badge-lg"
          assessmentUnlocked={Boolean(application.assessment?.available)}
        />
      </div>

      <NextStepPanel application={application} token={token} />

      <ApplicationTimeline application={application} />

      <section className="candidate-detail-section">
        <h3>Contact &amp; background</h3>
        <div className="info-grid">
          <div className="info-item">
            <label>Email</label>
            <a href={`mailto:${application.email}`}>{application.email}</a>
          </div>
          <div className="info-item">
            <label>Phone</label>
            <a href={`tel:${application.phone}`}>{application.phone}</a>
          </div>
          <div className="info-item">
            <label>Location</label>
            <span>
              {application.city}, {application.country}
            </span>
          </div>
          <div className="info-item">
            <label>Timezone</label>
            <span>{application.timezone}</span>
          </div>
          <div className="info-item">
            <label>Experience</label>
            <span>{application.yearsExperience}</span>
          </div>
          <div className="info-item">
            <label>Education</label>
            <span>{application.education}</span>
          </div>
          <div className="info-item">
            <label>English</label>
            <span>{application.englishProficiency}</span>
          </div>
          <div className="info-item">
            <label>Notice Period</label>
            <span>{application.noticePeriod}</span>
          </div>
          <div className="info-item">
            <label>Expected Salary</label>
            <span>{application.expectedSalary}</span>
          </div>
          <div className="info-item">
            <label>Earliest Start</label>
            <span>
              {format(
                parseDateOnly(application.earliestStartDate),
                "MMM d, yyyy",
              )}
            </span>
          </div>
          {application.linkedinUrl && (
            <div className="info-item">
              <label>LinkedIn</label>
              <a
                href={application.linkedinUrl}
                target="_blank"
                rel="noreferrer"
              >
                <Linkedin size={14} /> View Profile
              </a>
            </div>
          )}
          {application.portfolioUrl && (
            <div className="info-item">
              <label>Portfolio</label>
              <a
                href={application.portfolioUrl}
                target="_blank"
                rel="noreferrer"
              >
                <Globe size={14} /> View Portfolio
              </a>
            </div>
          )}
        </div>
      </section>

      <section className="candidate-detail-section">
        <h3>Skills &amp; experience</h3>
        {application.roleAnswers?.length ? (
          <div className="detail-group">
            <h4>Your answers for this role</h4>
            {application.roleAnswers.map((item) => (
              <div className="application-role-answer" key={item.id}>
                <strong>{item.prompt}</strong>
                <p className="detail-text">{item.answer}</p>
              </div>
            ))}
          </div>
        ) : null}
        <div className="detail-group">
          <h4>Skills</h4>
          <p className="detail-text">{application.skills}</p>
        </div>
        {application.relevantExperience?.trim() && (
          <div className="detail-group">
            <h4>Relevant Experience</h4>
            <p className="detail-text">{application.relevantExperience}</p>
          </div>
        )}
        {application.coverLetter?.trim() && (
          <div className="detail-group">
            <h4>Cover Letter</h4>
            <p className="detail-text">{application.coverLetter}</p>
          </div>
        )}
      </section>

      <section className="candidate-detail-section">
        <h3>Resume &amp; files</h3>
        {application.resumeFilename ? (
          <div className="resume-info">
            <FileText size={32} className="resume-icon" />
            <div>
              <h4>{application.resumeFilename}</h4>
              <p className="text-slate-500">Uploaded with application</p>
            </div>
            <button onClick={onDownloadResume} className="button button-blue">
              <Download size={16} /> Open Resume
            </button>
          </div>
        ) : (
          <div className="no-resume">
            <FileText size={48} className="text-slate-300" />
            <h4>No resume uploaded</h4>
            <p className="text-slate-500">
              You did not attach a resume file to this application.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
