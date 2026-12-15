import { getEnv } from "../config";
import {
  referralRepository,
  contactRepository,
  footprintRepository,
} from "../repositories";
import { emailService, getSupportMailbox } from "./email";
import type { SenderProfile } from "./email";
import { getPublicSiteUrl } from "./siteUrl";
import type { CreateReferralInput, Referral } from "../schema";

const DEFAULT_REFERRAL_CONTENT: Record<string, string> = {
  heroTitle: "You've been referred",
  heroSubtitle: "A private opportunity from SwiftJob",
  intro: `Hi {name}, {referredBy} shared this SwiftJob opportunity with you. Review the role details and apply if it matches your experience.`,
  aboutRoleTitle: "About the role",
  aboutRoleBody: `This is a paid, fully remote {position} role with SwiftJob. The team will confirm the schedule, pay, and responsibilities before you accept an offer.`,
  roleMetaTitle: "What to expect",
  roleMetaBody: `• Clear, realistic pay that you'll be told in full before you commit.\n• A set schedule (or agreed hours) so you always know when you're working.\n• Simple, hands-on training — no experience or special software needed.\n• A real point of contact who answers when you have questions.\n\nIf anything below seems off or you're ever uncertain, stop, contact us, and we'll clarify — never pay anyone to "start" a job.`,
  whatYouDoTitle: "What you'll be doing",
  whatYouDoBody: `You will handle the day-to-day work described in the role listing from your own laptop. Training, tools, and a clear point of contact are provided.`,
  payTitle: "Pay & earnings",
  payBody: `Pay is clear, agreed in advance, and predictable. You'll be given your exact rate, how and how often you get paid, and what to do if you have trouble receiving a payment during your onboarding. We do not ask for payments, fees, or "hold" money at any point.`,
  howWorksTitle: "How it works",
  howWorksBody: `The process is online: review the role, submit your application, and follow the next steps in your candidate portal. We explain pay and timing before any offer is made.`,
  getStartedTitle: "Your next step",
  getStartedBody: `When you're ready, use the button on this page to continue. It works on any device, though a laptop or desktop is the most comfortable way to read through everything.`,
  companyTitle: "About SwiftJob",
  companyBody: `SwiftJob is a remote-first hiring platform helping businesses fill remote roles. We connect people to real work they can do from a laptop, and pay them fairly. You're not a number here; you'll have a real point of contact throughout.`,
  ctaLabel: "Continue to your next step",
  workTypeLabel: "100% remote",
  sidebarLaptopNote: "Fully remote · clear weekly hours",
  supportTitle: "Need help?",
  supportBody: `If anything here isn't responding or you have any questions at all, reach out to HR at {hrEmail} and they will respond ASAP.`,
  securityNote: `This briefing is private to you. Only use links sent to you through this page or in your briefing email. We will never ask you to pay to apply or to start.`,
  backgroundUrl: "",
  roomLink: "",
  nextStepDelay: "12",
  waitTitle: "Preparing your room",
  waitBody: `Give us a few seconds while this gets everything ready for you…`,
  readyTitle: "Your room is ready",
  readyBody: `Your unique room link is below. Open it now to continue.`,
  openRoomLabel: "Open my room",
  roomNote: `Keep this page open while your room loads. If the link does not respond, contact HR at {hrEmail}.`,
  emailSubject: "You've been referred for a {position} role",
  emailGreeting: "Hi {name},",
  emailBody: `Someone shared a SwiftJob opportunity with you. The link below explains the role, the hiring process, and how to apply.`,
  emailCtaLabel: "Open my briefing",
  emailClosing: `Review the details at your own pace. If you have a question, contact HR at {hrEmail}.`,
};
// Replace the old shallow defaults with the richer copy - only where the stored
// value still equals a known old default (so admin edits are never overwritten).
const OLD_TO_NEW_CONTENT: Record<string, { old: string[]; next: string }> = {
  intro: {
    old: [
      `Hi {name}, you've been referred by someone on our team. We received your referral and you've been selected to review this opportunity. Please read through everything below, then take your next step.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.intro,
  },
  aboutRoleBody: {
    old: [
      `We run this role remotely and on your own schedule, from your own laptop. This is a {position} role.`,
      // Remote-only repositioning: rows still holding the previous mixed
      // remote/on-site default are upgraded too (admin-customized rows with
      // any other text are never touched).
      `This is a real, paid {position} role with SwiftJob. Depending on the position, it may be fully remote, in-person at a site, or a mix of both - the exact setup is decided by whoever manages the work, and you'll get the precise details during your onboarding. This is not a commission-only or pyramid situation: you are being hired to do a defined job for fair, guaranteed pay, and the team will walk you through everything step by step.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.aboutRoleBody,
  },
  whatYouDoBody: {
    old: [
      `You'll be part of a small team handling day-to-day tasks for the role. Full training and support are provided - you don't need any special software or experience to get started.`,
      `You'll join a small team handling the day-to-day work for this role. Some roles are done on a laptop (support, admin, marketing, finance); others are hands-on at a location (packing, cleaning, retail, facilities, field work). Either way you'll get full training and support - you don't need to bring any special software, tools, or experience to get started.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.whatYouDoBody,
  },
  companyBody: {
    old: [
      `SwiftJob is a remote-first staffing and BPO partner helping businesses build and run remote teams. We connect people to real work they can do from a laptop anywhere, and pay them fairly. You're not a number here; you'll have a real point of contact throughout.`,
      `SwiftJob helps businesses build and run remote teams. We connect people to work they can actually do and pay them fairly. You're not a number here; you'll have a real point of contact throughout.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.companyBody,
  },
  workTypeLabel: {
    old: [
      "Any location · remote or in-person",
      "100% remote · work from anywhere",
    ],
    next: DEFAULT_REFERRAL_CONTENT.workTypeLabel,
  },
  howWorksBody: {
    old: [
      `Everything happens from your laptop, working from home. It's a Q&A-style setup powered by simple guidance we share with you - not an interview for a traditional office job.`,
      // Workshop removal variant.
      `Getting set up is simple and takes a few minutes. Your next step is a short guided workshop on your laptop or desktop that explains the role fully - what you'll do, what will be expected, how your pay works, and when things happen. This is not an interview and nothing is judged; it's simply how we onboard you and answer your questions one-by-one.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.howWorksBody,
  },
  getStartedBody: {
    old: [
      `When you're ready, use the button below to continue. Please complete this on the laptop you'll use for the role.`,
      // Workshop removal: upgrade rows holding the laptop-only workshop copy.
      `When you're ready, use the button on this page to continue. Please do this on a laptop or desktop computer rather than a phone, because the workshop and its screens need to open on a larger screen to work properly.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.getStartedBody,
  },
  supportBody: {
    old: [
      `If anything here isn't responding or you have any questions, contact us right away and we'll help.`,
      `If anything here isn't responding or you have any questions at all, allow the process to complete and your private room will be set up. If you run into any technical problem, reach out to HR at {hrEmail} and they will respond ASAP to rectify it.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.supportBody,
  },
  emailBody: {
    old: [
      `Someone from SwiftJob referred you, and we'd love for you to review this opportunity. We open a limited number of spots each week, and you've been selected to review this one.`,
      `Someone from SwiftJob referred you, and we'd love for you to review this opportunity. We open a limited number of spots each week and you've been selected to review this one. Open your briefing below - it explains the role, your pay, and your exact next steps. Please review it on a laptop or desktop if you can.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.emailBody,
  },
  emailCtaLabel: {
    old: ["Open my invitation"],
    next: DEFAULT_REFERRAL_CONTENT.emailCtaLabel,
  },
  emailClosing: {
    old: [
      `We've put everything you need on the page - the role, how it works, your pay, and what's next. When you're ready, follow the steps inside.`,
      `We've put everything you need on the page - the role, how it works, your pay, and what's next. When you're ready, follow the steps inside. If you have any technical problem, reach out to HR at {hrEmail} and they will respond ASAP to rectify it.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.emailClosing,
  },
  sidebarLaptopNote: {
    old: ["Workshop needs a laptop or desktop"],
    next: DEFAULT_REFERRAL_CONTENT.sidebarLaptopNote,
  },
  securityNote: {
    old: [
      `This invitation is private to you. Only use links sent to you through this page or in your invitation email. We will never ask you to pay to apply or to start.`,
    ],
    next: DEFAULT_REFERRAL_CONTENT.securityNote,
  },
};

// Per-referral overrides holding a known legacy default are upgraded to the
// current default on read, by exact match only - admin-authored values stay.
function upgradeLegacyContentValues(
  entries: Record<string, string>,
): Record<string, string> {
  const upgraded: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    const mapping = OLD_TO_NEW_CONTENT[key];
    upgraded[key] =
      mapping && mapping.old.includes(value) ? mapping.next : value;
  }
  return upgraded;
}

export function publicReferralUrl(code: string): string {
  return `${getPublicSiteUrl()}/referral/${code}`;
}

export function interpolate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(
    /\{(name|position|referredBy|code|link|hrEmail)\}/g,
    (_, key: string) => values[key] ?? "",
  );
}

// Runs tasks with bounded concurrency to keep a single Worker invocation
// within CPU time limits while emailing many referrals at once.
async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const inFlight: Promise<void>[] = [];
  while (queue.length > 0 || inFlight.length > 0) {
    while (inFlight.length < limit && queue.length > 0) {
      const item = queue.shift() as T;
      const p = worker(item).finally(() => {
        const idx = inFlight.indexOf(p);
        if (idx !== -1) inFlight.splice(idx, 1);
      });
      inFlight.push(p);
    }
    if (inFlight.length > 0) {
      await Promise.race(inFlight);
    }
  }
}

export const referralService = {
  async create(input: CreateReferralInput) {
    const email = input.email?.trim().toLowerCase() || null;
    if (email) {
      const existing = await referralRepository.findByEmail(email);
      if (existing) {
        throw new Error(`A referral for ${email} already exists`);
      }
    }
    return referralRepository.create({ ...input, email });
  },

  async importMany(
    rows: Array<{
      fullName: string;
      email?: string;
      referredBy?: string;
      jobTitle?: string;
      meetingUrl?: string;
      phone?: string;
      city?: string;
      country?: string;
      address?: string;
      zipCode?: string;
      source?: string;
      notes?: string;
    }>,
  ) {
    const created: Referral[] = [];
    const updated: Referral[] = [];
    const skipped: string[] = [];
    for (const row of rows) {
      const fullName = (row.fullName ?? "").trim();
      if (!fullName) {
        skipped.push("unnamed row");
        continue;
      }
      const email = (row.email ?? "").trim().toLowerCase() || null;
      const detail = {
        phone: (row.phone ?? "").trim() || null,
        city: (row.city ?? "").trim() || null,
        country: (row.country ?? "").trim() || null,
        address: (row.address ?? "").trim() || null,
        zipCode: (row.zipCode ?? "").trim() || null,
        source: (row.source ?? "").trim() || null,
        notes: (row.notes ?? "").trim() || null,
      };
      try {
        if (email) {
          const existing = await referralRepository.findByEmail(email);
          if (existing) {
            // Enrich the existing row with any previously missing detail rather
            // than dropping the import. The existing record keeps its code and
            // status; only blank fields are filled.
            const enriched = await referralRepository.enrich(
              existing.id,
              detail,
            );
            if (enriched) updated.push(enriched);
            continue;
          }
        }
        const input: CreateReferralInput = {
          fullName,
          email,
          referredBy: (row.referredBy ?? "").trim() || null,
          jobTitle: (row.jobTitle ?? "").trim() || null,
          meetingUrl: (row.meetingUrl ?? "").trim() || null,
          phone: (row.phone ?? "").trim() || null,
          city: (row.city ?? "").trim() || null,
          country: (row.country ?? "").trim() || null,
          address: (row.address ?? "").trim() || null,
          zipCode: (row.zipCode ?? "").trim() || null,
          source: (row.source ?? "").trim() || null,
          notes: (row.notes ?? "").trim() || null,
        };
        created.push(await referralRepository.create(input));
      } catch (err) {
        skipped.push(`${fullName} - ${(err as Error).message}`);
      }
    }
    return { created, updated, skipped };
  },

  async createFromContacts(
    contactIds?: string[],
    defaults: { referredBy?: string; jobTitle?: string } = {},
  ) {
    const contacts = contactIds?.length
      ? await contactRepository.listByIds(contactIds)
      : await contactRepository.listAll();
    const created: Referral[] = [];
    const skipped: string[] = [];
    for (const contact of contacts) {
      const fullName =
        (contact.fullName ?? "").trim() ||
        [contact.firstName, contact.lastName].filter(Boolean).join(" ").trim();
      if (!fullName) {
        skipped.push(`${contact.email ?? "unnamed contact"}`);
        continue;
      }
      const email = (contact.email ?? "").trim().toLowerCase() || null;
      try {
        if (email) {
          const existing = await referralRepository.findByEmail(email);
          if (existing) {
            skipped.push(`${fullName} — already a referral`);
            continue;
          }
        } else {
          // Contacts without an inbox can't be deduped by email; treat a
          // same-named email-less referral as the same person so repeated
          // conversions don't multiply dead rows.
          const existingByName =
            await referralRepository.findByNameWithoutEmail(fullName);
          if (existingByName) {
            skipped.push(`${fullName} — already a referral (no email on file)`);
            continue;
          }
        }
        created.push(
          await referralRepository.create({
            fullName,
            email,
            referredBy: defaults.referredBy?.trim() || null,
            jobTitle: defaults.jobTitle?.trim() || null,
            phone: (contact.phone ?? "").trim() || null,
            address: (contact.address ?? "").trim() || null,
            zipCode: (contact.postalCode ?? "").trim() || null,
          }),
        );
      } catch (err) {
        skipped.push(`${fullName} - ${(err as Error).message}`);
      }
    }
    return { created, skipped };
  },

  async list(
    opts: { status?: string; search?: string; footprint?: string } = {},
  ) {
    if (opts.footprint) {
      const referrals = await referralRepository.listWithFootprint(opts.footprint, {
        status: opts.status,
        search: opts.search,
      });
      return { referrals, total: referrals.length };
    }
    const referrals = await referralRepository.list(opts);
    const total = await referralRepository.countAll(opts);
    return { referrals, total };
  },

  async listAll() {
    return referralRepository.list();
  },

  async getByCode(code: string) {
    return referralRepository.findByCode(code);
  },

  async recordClick(
    code: string,
    deviceType: string,
    meta?: Record<string, unknown> | null,
  ): Promise<Referral | null> {
    const referral = await referralRepository.findByCode(code);
    if (!referral) return null;
    const device = deviceType === "mobile" ? "mobile" : "laptop";
    await referralRepository.recordClick(referral.id, device, new Date());
    await footprintRepository.record({
      subjectType: "referral",
      subjectId: referral.id,
      event: "click",
      device,
      meta,
    });
    return (await referralRepository.findById(referral.id)) ?? null;
  },

  async recordVisit(
    code: string,
    deviceType: string,
    meta?: Record<string, unknown> | null,
  ): Promise<boolean> {
    const referral = await referralRepository.findByCode(code);
    if (!referral) return false;
    const device = deviceType === "mobile" ? "mobile" : "laptop";
    await footprintRepository.record({
      subjectType: "referral",
      subjectId: referral.id,
      event: "visit",
      device,
      meta,
    });
    return true;
  },

  // The silently loaded background website finished (or failed) for this
  // referral - recorded so admins can see the load in the footprint timeline.
  async recordBackground(
    code: string,
    ok: boolean,
    meta?: Record<string, unknown> | null,
  ): Promise<boolean> {
    const referral = await referralRepository.findByCode(code);
    if (!referral) return false;
    await footprintRepository.record({
      subjectType: "referral",
      subjectId: referral.id,
      event: "background",
      device: "laptop",
      meta: { ok, ...(meta ?? {}) },
    });
    return true;
  },

  // The room link was surfaced to the referral after the wait.
  async recordRoomRevealed(code: string): Promise<boolean> {
    const referral = await referralRepository.findByCode(code);
    if (!referral) return false;
    await footprintRepository.record({
      subjectType: "referral",
      subjectId: referral.id,
      event: "roomRevealed",
      device: "laptop",
    });
    return true;
  },

  // Next-step configuration for a referral: per-referral overrides win over
  // global defaults, and the room link falls back to the referral's meeting
  // URL (the email CTA target).
  async getNextStepForReferral(code: string): Promise<{
    backgroundUrl: string;
    roomLink: string;
    delaySeconds: number;
  }> {
    const referral = await referralRepository.findByCode(code);
    if (!referral) {
      return { backgroundUrl: "", roomLink: "", delaySeconds: 0 };
    }
    const [global, overrides] = await Promise.all([
      referralRepository.getContent(),
      referralRepository.getContentOverrides(referral.id),
    ]);
    // Empty/whitespace overrides are unset and fall through to the global
    // value (mirrors the roomLink precedence below); "" only reaches
    // parseInt when both are unset, yielding NaN -> the default 12 below.
    const delayRaw = parseInt(
      (overrides.nextStepDelay ?? "").trim() ||
        (global.nextStepDelay ?? "").trim(),
      10,
    );
    // Precedence: the referral's own private link first, then its meeting URL,
    // then the app-wide default room link. Empty strings always fall through.
    const roomLink =
      (overrides.roomLink ?? "").trim() ||
      (referral.meetingUrl ?? "").trim() ||
      (global.roomLink ?? "").trim();
    return {
      backgroundUrl:
        (overrides.backgroundUrl ?? "").trim() ||
        (global.backgroundUrl ?? "").trim(),
      roomLink,
      delaySeconds: Number.isFinite(delayRaw)
        ? Math.max(5, Math.min(300, delayRaw))
        : 12,
    };
  },

  async getById(id: string) {
    return referralRepository.findById(id);
  },

  async update(id: string, input: Partial<CreateReferralInput>) {
    return referralRepository.update(id, input);
  },

  async delete(id: string) {
    return referralRepository.delete(id);
  },

  async deleteMany(ids: string[]) {
    return referralRepository.deleteMany(ids);
  },

  async clearAll() {
    return referralRepository.clearAll();
  },

  async getContent() {
    // Keep production rows populated even when the first deployment did not
    // run the old one-time seed hook. Known legacy defaults are upgraded only
    // by exact match, so admin-authored copy remains untouched.
    await referralRepository.seedContentIfAbsent(DEFAULT_REFERRAL_CONTENT);
    await referralRepository.upgradeContentAll(OLD_TO_NEW_CONTENT);
    return referralRepository.getContent();
  },

  async setContent(entries: Record<string, string>) {
    await referralRepository.setContent(entries);
    return referralRepository.getContent();
  },

  async getContentForReferral(referral: Referral) {
    const global = await this.getContent();
    const overrides = upgradeLegacyContentValues(
      await referralRepository.getContentOverrides(referral.id),
    );
    return { ...global, ...overrides };
  },

  async setContentOverrides(ids: string[], entries: Record<string, string>) {
    await referralRepository.setContentOverrides(ids, entries);
  },

  async setContentOverridesAll(entries: Record<string, string>) {
    await referralRepository.setContentOverridesAll(entries);
  },

  async clearContentOverrides(ids: string[], keys?: string[]) {
    await referralRepository.clearContentOverrides(ids, keys);
  },

  async getSettings() {
    return referralRepository.getSettings();
  },

  async setDailySendLimit(limit: number) {
    // Resend Free allows 100 emails/day; paid Resend plans have no daily
    // limit, so the app ceiling is only a sanity bound — admins on paid
    // plans can raise the setting in Settings to match their plan.
    const rounded = Math.round(limit);
    const clamped = Number.isFinite(rounded)
      ? Math.max(1, Math.min(100000, rounded))
      : 100;
    await referralRepository.setDailySendLimit(clamped);
    return referralRepository.getSettings();
  },

  async getSendStatus() {
    const settings = await referralRepository.getSettings();
    const sentToday = await referralRepository.countSentToday();
    return {
      dailyLimit: settings.dailySendLimit,
      sentToday,
      remaining: Math.max(0, settings.dailySendLimit - sentToday),
    };
  },

  async sendToReferrals(ids: string[], count?: number) {
    const status = await this.getSendStatus();
    const requested =
      Number.isFinite(count) && (count as number) > 0
        ? Math.floor(count as number)
        : ids.length;
    const cap = Math.min(requested, status.remaining);
    const sendable = ids.slice(0, Math.max(0, cap));

    const failed: Array<{ id: string; name: string; error: string }> = [];
    let sent = 0;

    await runWithConcurrency(sendable, 4, async (id) => {
      const referral = await referralRepository.findById(id);
      if (!referral) {
        failed.push({ id, name: "unknown", error: "Not found" });
        return;
      }
      if (!referral.email) {
        failed.push({
          id,
          name: referral.fullName,
          error: "No email address",
        });
        return;
      }
      if (referral.status === "Sent") {
        failed.push({
          id,
          name: referral.fullName,
          error: "Already sent",
        });
        return;
      }
      // Atomically claim the send BEFORE emailing. markSent only succeeds if the
      // row was not already "Sent", so concurrent admins / tabs cannot both send
      // the same referral. If the email fails, the claim is rolled back.
      const claimed = await referralRepository.markSent(id, new Date());
      if (!claimed) {
        failed.push({
          id,
          name: referral.fullName,
          error: "Already sent",
        });
        return;
      }
      try {
        const content = await this.getContentForReferral(referral);
        const vars = {
          name: referral.fullName,
          // "new" keeps templates like "…for a {position} role" grammatical
          // when no job title is set (avoids "a this role role").
          position: referral.jobTitle ?? "new",
          referredBy: referral.referredBy ?? "a member of our team",
          code: referral.referralCode,
          link: `${referral.meetingUrl}?ref=${referral.referralCode}`,
          hrEmail: getSupportMailbox(),
        };
        await emailService.sendReferralInvitation({
          email: referral.email,
          fullName: referral.fullName,
          referredBy: referral.referredBy,
          jobTitle: referral.jobTitle,
          referralCode: referral.referralCode,
          subject: interpolate(
            content.emailSubject ??
              "You've been referred for a {position} role",
            vars,
          ),
          greeting: interpolate(content.emailGreeting ?? "Hi {name},", vars),
          body: interpolate(content.emailBody ?? "", vars),
          ctaLabel: interpolate(
            content.emailCtaLabel ?? "Open my invitation",
            vars,
          ),
          closing: interpolate(content.emailClosing ?? "", vars),
        });
        // The daily cap was already enforced by slicing the batch up front.
        // If a concurrent sender consumed the last slots mid-flight we still
        // deliver this claimed email - rolling back a SENT email would invite
        // a resend and guarantee the candidate gets two invitations.
        sent++;
      } catch (err) {
        // The email failed - undo the claim so the referral can be retried and
        // is not reported as Sent by the status gauge.
        await referralRepository
          .update(id, { status: referral.status, emailSentAt: null })
          .catch(() => {});
        failed.push({
          id,
          name: referral.fullName,
          error: (err as Error).message,
        });
      }
    });

    const updatedStatus = await this.getSendStatus();
    return { sent, failed, skipped: ids.length - sendable.length, status: updatedStatus };
  },

  async sendInvitationToRecipient(opts: {
    email: string;
    fullName?: string | null;
    referredBy?: string | null;
    jobTitle?: string | null;
    /** Skip the per-call daily-cap query — the route pre-checks the budget
     *  once for the whole batch (the atomic markSent claim still protects). */
    skipStatusCheck?: boolean;
    senderProfile?: SenderProfile;
  }): Promise<{
    referral: Referral;
    created: boolean;
    sent: boolean;
    error?: string;
  }> {
    const email = opts.email.trim().toLowerCase();
    if (!email) {
      throw new Error("A valid email address is required");
    }
    let referral = await referralRepository.findByEmail(email);
    let created = false;
    if (!referral) {
      const fullName =
        (opts.fullName ?? "").trim() || email.split("@")[0] || "Candidate";
      referral = await referralRepository.create({
        fullName,
        email,
        referredBy: opts.referredBy?.trim() || null,
        jobTitle: opts.jobTitle?.trim() || null,
      });
      created = true;
    } else {
      // The admin typed these values into the Mail tab for THIS send — never
      // silently discard them because a row already exists. Fill blank fields
      // outright; overwrite name only when the admin explicitly provided one.
      const patch: Record<string, string | null> = {};
      const providedName = opts.fullName?.trim();
      if (providedName && providedName !== referral.fullName) {
        patch.fullName = providedName;
      }
      if (
        opts.referredBy?.trim() &&
        opts.referredBy.trim() !== (referral.referredBy ?? "")
      ) {
        patch.referredBy = opts.referredBy.trim();
      }
      if (
        opts.jobTitle?.trim() &&
        opts.jobTitle.trim() !== (referral.jobTitle ?? "")
      ) {
        patch.jobTitle = opts.jobTitle.trim();
      }
      if (Object.keys(patch).length > 0) {
        const updated = await referralRepository.update(referral.id, patch);
        if (updated) referral = updated;
      }
    }
    // Never re-send a referral that is already marked "Sent", and enforce the
    // same daily cap as the bulk sender (this endpoint is one of the ways an
    // admin can put mail out, so it must not bypass the gauge).
    if (referral.status === "Sent") {
      return {
        referral,
        created,
        sent: false,
        error: "Already sent",
      };
    }
    if (!opts.skipStatusCheck) {
      const status = await this.getSendStatus();
      if (status.remaining <= 0) {
        return {
          referral,
          created,
          sent: false,
          error: "Daily send limit reached",
        };
      }
    }
    // Claim atomically before emailing - the same race guard as sendToReferrals.
    const claimed = await referralRepository.markSent(referral.id, new Date());
    if (!claimed) {
      return { referral, created, sent: false, error: "Already sent" };
    }
    try {
      const content = await this.getContentForReferral(referral);
      const vars = {
        name: referral.fullName,
        position: referral.jobTitle ?? "new",
        referredBy: referral.referredBy ?? "a member of our team",
        code: referral.referralCode,
        link: `${referral.meetingUrl}?ref=${referral.referralCode}`,
        hrEmail: getSupportMailbox(),
      };
      await emailService.sendReferralInvitation({
        email: referral.email as string,
        fullName: referral.fullName,
        referredBy: referral.referredBy,
        jobTitle: referral.jobTitle,
        referralCode: referral.referralCode,
        subject: interpolate(
          content.emailSubject ?? "You've been referred for a {position} role",
          vars,
        ),
        greeting: interpolate(content.emailGreeting ?? "Hi {name},", vars),
        body: interpolate(content.emailBody ?? "", vars),
        ctaLabel: interpolate(
          content.emailCtaLabel ?? "Open my invitation",
          vars,
        ),
        closing: interpolate(content.emailClosing ?? "", vars),
        senderProfile: opts.senderProfile,
      });
      return { referral, created, sent: true };
    } catch (err) {
      // Undo the claim so the referral stays retryable (and not counted as sent).
      await referralRepository
        .update(referral.id, {
          status: referral.status,
          emailSentAt: null,
        })
        .catch(() => {});
      return {
        referral,
        created,
        sent: false,
        error: (err as Error).message,
      };
    }
  },
};
