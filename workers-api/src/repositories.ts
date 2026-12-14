import { getDb } from "./db";
import {
  applications,
  magicTokens,
  candidateSessions,
  jobs,
  referrals,
  referralClicks,
  referralContent,
  referralSettings,
  contacts,
  footprints,
  activities,
  campaigns,
  campaignVisits,
  candidateProfiles,
  candidateReferralLinks,
  candidateReferrals,
  emailUnsubscriptions,
  savedJobs,
} from "./schema";
import {
  eq,
  and,
  or,
  ne,
  gt,
  gte,
  lt,
  desc,
  asc,
  ilike,
  sql,
  inArray,
  isNotNull,
  isNull,
  exists,
  count as drizzleCount,
} from "drizzle-orm";
import type {
  Application,
  CreateApplicationInput,
  ApplicationStatus,
  MagicToken,
  CreateMagicTokenInput,
  CandidateSession,
  CreateCandidateSessionInput,
  Job,
  CreateJobInput,
  CreateReferralInput,
  Referral,
  ReferralSettingsRow,
  Contact,
  CreateContactInput,
  Footprint,
  Activity,
  CreateActivityInput,
  Campaign,
  CreateCampaignInput,
  CandidateProfile,
  CandidateReferralLink,
  CandidateReferral,
} from "./schema";
import type { SQL } from "drizzle-orm";

const CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// Cryptographically secure random character from CHARSET. These codes guard
// private briefing pages, so Math.random() (predictable, state-recoverable)
// must never be used.
function randomCharsetChar(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return CHARSET[bytes[0] % CHARSET.length];
}

function generateReferenceCode(): string {
  const parts = [];
  for (let i = 0; i < 3; i++) {
    let segment = "";
    for (let j = 0; j < 4; j++) {
      segment += randomCharsetChar();
    }
    parts.push(segment);
  }
  return parts.join("-");
}

export const applicationRepository = {
  async create(input: CreateApplicationInput): Promise<Application> {
    const db = getDb();
    let referenceCode: string;
    let attempts = 0;
    do {
      referenceCode = generateReferenceCode();
      const exists = await db
        .select({ id: applications.id })
        .from(applications)
        .where(eq(applications.referenceCode, referenceCode))
        .limit(1);
      if (exists.length === 0) break;
      attempts++;
    } while (attempts < 5);

    const [result] = await db
      .insert(applications)
      .values({ ...input, referenceCode })
      .returning();
    return result;
  },

  async findByEmail(email: string): Promise<Application[]> {
    const db = getDb();
    // Case-insensitive: apply-form input is stored verbatim, magic-link login
    // lowercases. Without this, John@Example.com signs in to an empty portal.
    return db
      .select()
      .from(applications)
      .where(sql`lower(${applications.email}) = ${email.toLowerCase().trim()}`)
      .orderBy(desc(applications.createdAt));
  },

  async findByEmailAndJobSlug(
    email: string,
    jobSlug: string,
  ): Promise<Application | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(applications)
      .where(
        and(
          sql`lower(${applications.email}) = ${email.toLowerCase().trim()}`,
          eq(applications.jobSlug, jobSlug),
        ),
      )
      .limit(1);
    return result;
  },

  /** Admin list page with SQL status/search/footprint filtering + paging. */
  async listAdminApplicationsPage(opts: {
    status?: string;
    search?: string;
    footprint?: string;
    page: number;
    limit: number;
  }): Promise<{ rows: Application[]; total: number }> {
    const db = getDb();
    const conditions = [];
    if (opts.status) {
      conditions.push(eq(applications.status, opts.status as ApplicationStatus));
    }
    if (opts.search) {
      const s = opts.search.trim().toLowerCase();
      const like = `%${s}%`;
      const refLike = `%${s.replace(/-/g, "")}%`;
      conditions.push(
        sql`(${applications.id}::text = ${s} OR lower(${applications.fullName}) LIKE ${like} OR lower(${applications.email}) LIKE ${like} OR lower(${applications.position}) LIKE ${like} OR replace(lower(${applications.referenceCode}), '-', '') LIKE ${refLike})`,
      );
    }
    if (opts.footprint) {
      const existsEvent = (event: string) =>
        sql`EXISTS (SELECT 1 FROM footprints WHERE subject_type = 'candidate' AND subject_id = ${applications.id} AND event = ${event})`;
      switch (opts.footprint) {
        case "visited":
          conditions.push(existsEvent("visit"));
          break;
        case "not_visited":
          conditions.push(sql`NOT ${existsEvent("visit")}`);
          break;
        case "clicked":
        case "proceeded":
          conditions.push(existsEvent("proceed"));
          break;
        case "not_clicked":
          conditions.push(sql`NOT ${existsEvent("proceed")}`);
          break;
        case "not_proceeded":
        case "hesitant":
          conditions.push(existsEvent("visit"));
          conditions.push(sql`NOT ${existsEvent("proceed")}`);
          break;
        case "blocked":
          conditions.push(existsEvent("blocked"));
          break;
        default:
          break;
      }
    }
    const whereClause = conditions.length ? and(...conditions) : undefined;
    const [countRow] = await db
      .select({ n: drizzleCount() })
      .from(applications)
      .where(whereClause);
    const rows = await db
      .select()
      .from(applications)
      .where(whereClause)
      .orderBy(desc(applications.createdAt))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit);
    return { rows, total: countRow?.n ?? 0 };
  },

  async findBySubmissionKey(submissionKey: string): Promise<Application | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(applications)
      .where(eq(applications.submissionKey, submissionKey))
      .limit(1);
    return result;
  },

  /** Public landing activity: newest applications, position/country only. */
  async recentPublicActivity(limit = 8) {
    const db = getDb();
    return db
      .select({
        position: applications.position,
        country: applications.country,
        createdAt: applications.createdAt,
      })
      .from(applications)
      .orderBy(desc(applications.createdAt))
      .limit(limit);
  },

  async findByReferenceCode(
    referenceCode: string,
  ): Promise<Application | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(applications)
      .where(eq(applications.referenceCode, referenceCode))
      .limit(1);
    return result;
  },

  async findById(id: string): Promise<Application | undefined> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      return undefined;
    }
    const db = getDb();
    const [result] = await db
      .select()
      .from(applications)
      .where(eq(applications.id, id))
      .limit(1);
    return result;
  },

  async findAll(): Promise<Application[]> {
    const db = getDb();
    return db.select().from(applications).orderBy(desc(applications.createdAt));
  },

  async updateStatus(
    id: string,
    status: ApplicationStatus,
    meetLink?: string | null,
    interviewInstructions?: string | null,
    meetingKey?: string | null,
    nextStep?: {
      backgroundUrl?: string | null;
      roomLink?: string | null;
      nextStepDelay?: number | null;
    },
    expectedStatus?: ApplicationStatus,
  ): Promise<boolean> {
    const db = getDb();
    const result = await db
      .update(applications)
      .set({
        status,
        ...(meetLink !== undefined ? { meetLink } : {}),
        ...(interviewInstructions !== undefined
          ? { interviewInstructions }
          : {}),
        ...(meetingKey !== undefined ? { meetingKey } : {}),
        ...(nextStep?.backgroundUrl !== undefined
          ? { backgroundUrl: nextStep.backgroundUrl || null }
          : {}),
        ...(nextStep?.roomLink !== undefined
          ? { roomLink: nextStep.roomLink || null }
          : {}),
        ...(nextStep?.nextStepDelay !== undefined
          ? { nextStepDelay: nextStep.nextStepDelay || null }
          : {}),
      })
      .where(
        expectedStatus
          ? and(
              eq(applications.id, id),
              eq(applications.status, expectedStatus),
            )
          : eq(applications.id, id),
      )
      .returning({ id: applications.id });
    return result.length > 0;
  },

  async delete(id: string): Promise<boolean> {
    const db = getDb();
    const result = await db
      .delete(applications)
      .where(eq(applications.id, id))
      .returning({ id: applications.id });
    return result.length > 0;
  },
};

export const jobRepository = {
  async create(input: CreateJobInput): Promise<Job> {
    const db = getDb();
    const [result] = await db.insert(jobs).values(input).returning();
    return result;
  },

  async findById(id: string): Promise<Job | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.id, id))
      .limit(1);
    return result;
  },

  async findBySlug(
    slug: string,
    includeInactive = false,
  ): Promise<Job | undefined> {
    const db = getDb();
    const conditions = [eq(jobs.slug, slug)];
    if (!includeInactive) {
      conditions.push(eq(jobs.isActive, true));
      // Public reads hide expired roles; admin reads (includeInactive)
      // keep them visible so ops can renew or retire. No expiry = live.
      conditions.push(
        sql`${jobs.expiresAt} IS NULL OR ${jobs.expiresAt} > ${new Date()}`,
      );
    }
    const [result] = await db
      .select()
      .from(jobs)
      .where(and(...conditions))
      .limit(1);
    return result;
  },

  async findAll(includeInactive = false): Promise<Job[]> {
    const db = getDb();
    if (includeInactive) {
      return db.select().from(jobs).orderBy(desc(jobs.postedDate));
    }
    return db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.isActive, true),
          sql`${jobs.expiresAt} IS NULL OR ${jobs.expiresAt} > ${new Date()}`,
        ),
      )
      .orderBy(desc(jobs.postedDate));
  },

  async update(
    id: string,
    input: Partial<CreateJobInput>,
  ): Promise<Job | undefined> {
    const db = getDb();
    const [result] = await db
      .update(jobs)
      .set({ ...input, updatedAt: new Date() })
      .where(eq(jobs.id, id))
      .returning();
    return result;
  },

  async delete(id: string): Promise<boolean> {
    const db = getDb();
    const result = await db
      .delete(jobs)
      .where(eq(jobs.id, id))
      .returning({ id: jobs.id });
    return result.length > 0;
  },
};

export const authRepository = {
  async createMagicToken(
    input: CreateMagicTokenInput,
  ): Promise<typeof magicTokens.$inferSelect> {
    const db = getDb();
    const [result] = await db.insert(magicTokens).values(input).returning();
    return result;
  },

  async findMagicToken(
    token: string,
  ): Promise<typeof magicTokens.$inferSelect | undefined> {
    const db = getDb();
    const now = new Date();
    const [result] = await db
      .select()
      .from(magicTokens)
      .where(and(eq(magicTokens.token, token), gt(magicTokens.expiresAt, now)))
      .limit(1);
    return result;
  },

  async consumeMagicToken(
    token: string,
  ): Promise<typeof magicTokens.$inferSelect | undefined> {
    const db = getDb();
    const now = new Date();
    // Atomic single-use claim: only an unconsumed, unexpired token converts.
    // Parallel replays of the same link lose this race safely.
    const [result] = await db
      .update(magicTokens)
      .set({ consumedAt: new Date() })
      .where(
        and(
          eq(magicTokens.token, token),
          gt(magicTokens.expiresAt, now),
          isNull(magicTokens.consumedAt),
        ),
      )
      .returning();
    return result;
  },

  async cleanupExpiredTokens(): Promise<void> {
    const db = getDb();
    const now = new Date();
    await db.delete(magicTokens).where(lt(magicTokens.expiresAt, now));
  },

  async createCandidateSession(
    input: CreateCandidateSessionInput,
  ): Promise<typeof candidateSessions.$inferSelect> {
    const db = getDb();
    const [result] = await db
      .insert(candidateSessions)
      .values(input)
      .returning();
    return result;
  },

  async findCandidateSessionByTokenHash(
    tokenHash: string,
  ): Promise<typeof candidateSessions.$inferSelect | undefined> {
    const db = getDb();
    const now = new Date();
    const [result] = await db
      .select()
      .from(candidateSessions)
      .where(
        and(
          eq(candidateSessions.tokenHash, tokenHash),
          gt(candidateSessions.expiresAt, now),
          eq(candidateSessions.revoked, false),
        ),
      )
      .limit(1);
    return result;
  },

  async updateSessionLastUsed(id: string): Promise<void> {
    const db = getDb();
    await db
      .update(candidateSessions)
      .set({ lastUsedAt: new Date() })
      .where(eq(candidateSessions.id, id));
  },

  async revokeSession(tokenHash: string): Promise<void> {
    const db = getDb();
    await db
      .update(candidateSessions)
      .set({ revoked: true })
      .where(eq(candidateSessions.tokenHash, tokenHash));
  },

  async revokeAllSessionsForEmail(email: string): Promise<void> {
    const db = getDb();
    await db
      .update(candidateSessions)
      .set({ revoked: true })
      .where(eq(candidateSessions.email, email));
  },

  async cleanupExpiredSessions(): Promise<void> {
    const db = getDb();
    const now = new Date();
    await db
      .delete(candidateSessions)
      .where(lt(candidateSessions.expiresAt, now));
  },
};

function generateCandidateReferralCode(): string {
  let value = "";
  for (let i = 0; i < 8; i++) value += randomCharsetChar();
  return `SJREF-${value}`;
}

export const candidateRepository = {
  async getProfile(email: string): Promise<CandidateProfile | undefined> {
    const db = getDb();
    const [profile] = await db.select().from(candidateProfiles)
      .where(eq(candidateProfiles.email, email.toLowerCase().trim())).limit(1);
    return profile;
  },

  async upsertProfile(email: string, input: Partial<Omit<CandidateProfile, "email" | "createdAt" | "updatedAt">>): Promise<CandidateProfile> {
    const db = getDb();
    const normalized = email.toLowerCase().trim();
    const [profile] = await db.insert(candidateProfiles).values({
      email: normalized,
      fullName: input.fullName ?? "",
      phone: input.phone ?? null,
      country: input.country ?? null,
      city: input.city ?? null,
      timezone: input.timezone ?? null,
      address: input.address ?? null,
      linkedinUrl: input.linkedinUrl ?? null,
      portfolioUrl: input.portfolioUrl ?? null,
      headline: input.headline ?? null,
      skills: input.skills ?? null,
      experienceSummary: input.experienceSummary ?? null,
      education: input.education ?? null,
      resumePath: input.resumePath ?? null,
      resumeFilename: input.resumeFilename ?? null,
    }).onConflictDoUpdate({
      target: candidateProfiles.email,
      set: {
        ...(input.fullName !== undefined ? { fullName: input.fullName } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.country !== undefined ? { country: input.country } : {}),
        ...(input.city !== undefined ? { city: input.city } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        ...(input.address !== undefined ? { address: input.address } : {}),
        ...(input.linkedinUrl !== undefined ? { linkedinUrl: input.linkedinUrl } : {}),
        ...(input.portfolioUrl !== undefined ? { portfolioUrl: input.portfolioUrl } : {}),
        ...(input.headline !== undefined ? { headline: input.headline } : {}),
        ...(input.skills !== undefined ? { skills: input.skills } : {}),
        ...(input.experienceSummary !== undefined ? { experienceSummary: input.experienceSummary } : {}),
        ...(input.education !== undefined ? { education: input.education } : {}),
        ...(input.resumePath !== undefined ? { resumePath: input.resumePath } : {}),
        ...(input.resumeFilename !== undefined ? { resumeFilename: input.resumeFilename } : {}),
        updatedAt: new Date(),
      },
    }).returning();
    return profile;
  },

  async createReferralLink(ownerEmail: string, jobSlug?: string | null): Promise<CandidateReferralLink> {
    const db = getDb();
    const normalized = ownerEmail.toLowerCase().trim();
    // Idempotent per (owner, role): re-creating returns the existing
    // active link instead of minting duplicates for the same role.
    const cleanSlug = jobSlug?.trim() || null;
    const [existing] = await db.select().from(candidateReferralLinks)
      .where(and(
        eq(candidateReferralLinks.ownerEmail, normalized),
        cleanSlug
          ? eq(candidateReferralLinks.jobSlug, cleanSlug)
          : isNull(candidateReferralLinks.jobSlug),
        eq(candidateReferralLinks.active, true),
      ))
      .orderBy(asc(candidateReferralLinks.createdAt)).limit(1);
    if (existing) return existing;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const [link] = await db.insert(candidateReferralLinks).values({
          ownerEmail: normalized,
          code: generateCandidateReferralCode(),
          jobSlug: jobSlug?.trim() || null,
        }).returning();
        return link;
      } catch (error) {
        if ((error as { code?: string })?.code !== "23505" || attempt === 4) throw error;
      }
    }
    throw new Error("Unable to create referral link");
  },

  async ensureDefaultReferralLink(ownerEmail: string): Promise<CandidateReferralLink> {
    const db = getDb();
    const normalized = ownerEmail.toLowerCase().trim();
    const [existing] = await db.select().from(candidateReferralLinks)
      .where(and(eq(candidateReferralLinks.ownerEmail, normalized), isNull(candidateReferralLinks.jobSlug), eq(candidateReferralLinks.active, true)))
      .orderBy(asc(candidateReferralLinks.createdAt)).limit(1);
    if (existing) return existing;
    // A revoked default must stay revoked: only mint the first-ever
    // default link, never resurrect one the owner turned off.
    const [everHadDefault] = await db.select().from(candidateReferralLinks)
      .where(and(eq(candidateReferralLinks.ownerEmail, normalized), isNull(candidateReferralLinks.jobSlug)))
      .orderBy(desc(candidateReferralLinks.createdAt)).limit(1);
    return everHadDefault ?? this.createReferralLink(normalized, null);
  },

  async listReferralLinks(ownerEmail: string): Promise<CandidateReferralLink[]> {
    const db = getDb();
    return db.select().from(candidateReferralLinks)
      .where(and(eq(candidateReferralLinks.ownerEmail, ownerEmail.toLowerCase().trim()), eq(candidateReferralLinks.active, true)))
      .orderBy(desc(candidateReferralLinks.createdAt));
  },

  async deactivateReferralLink(ownerEmail: string, code: string): Promise<boolean> {
    const db = getDb();
    const result = await db.update(candidateReferralLinks)
      .set({ active: false })
      .where(and(
        eq(candidateReferralLinks.ownerEmail, ownerEmail.toLowerCase().trim()),
        eq(candidateReferralLinks.code, code.trim().toUpperCase()),
        eq(candidateReferralLinks.active, true),
      ))
      .returning({ id: candidateReferralLinks.id });
    return result.length > 0;
  },

  async findReferralLink(code: string): Promise<CandidateReferralLink | undefined> {
    const db = getDb();
    const [link] = await db.select().from(candidateReferralLinks)
      .where(and(eq(candidateReferralLinks.code, code.trim().toUpperCase()), eq(candidateReferralLinks.active, true))).limit(1);
    return link;
  },

  async listReferrals(ownerEmail: string): Promise<CandidateReferral[]> {
    const db = getDb();
    return db.select().from(candidateReferrals)
      .where(eq(candidateReferrals.ownerEmail, ownerEmail.toLowerCase().trim()))
      .orderBy(desc(candidateReferrals.createdAt));
  },

  async listAllReferrals(): Promise<CandidateReferral[]> {
    const db = getDb();
    return db.select().from(candidateReferrals)
      .orderBy(desc(candidateReferrals.createdAt));
  },

  async getReferral(id: string): Promise<CandidateReferral | undefined> {
    const db = getDb();
    const [referral] = await db.select().from(candidateReferrals)
      .where(eq(candidateReferrals.id, id)).limit(1);
    return referral;
  },

  async updateReferral(id: string, input: { status?: string; payoutStatus?: string }): Promise<CandidateReferral | undefined> {
    const current = await this.getReferral(id);
    if (!current) return undefined;
    const status = input.status ?? current.status;
    const payoutStatus = input.payoutStatus ?? current.payoutStatus;
    if (payoutStatus === "paid" && status !== "hired") {
      throw new Error("A referral must be marked hired before it can be paid.");
    }
    const db = getDb();
    const [updated] = await db.update(candidateReferrals).set({
      ...(input.status !== undefined ? { status } : {}),
      ...(input.payoutStatus !== undefined ? { payoutStatus } : {}),
      updatedAt: new Date(),
    }).where(eq(candidateReferrals.id, id)).returning();
    return updated;
  },

  async attachApplication(input: {
    code: string;
    referredEmail: string;
    applicationId: string;
    jobSlug: string;
    rewardCents: number;
  }): Promise<CandidateReferral | undefined> {
    const link = await this.findReferralLink(input.code);
    const referredEmail = input.referredEmail.toLowerCase().trim();
    if (!link || link.ownerEmail === referredEmail) return undefined;
    const db = getDb();
    const [existing] = await db.select().from(candidateReferrals).where(and(
      eq(candidateReferrals.linkCode, link.code),
      eq(candidateReferrals.referredEmail, referredEmail),
      eq(candidateReferrals.jobSlug, input.jobSlug),
    )).limit(1);
    if (existing) return existing;
    const [referral] = await db.insert(candidateReferrals).values({
      ownerEmail: link.ownerEmail,
      linkCode: link.code,
      referredEmail,
      applicationId: input.applicationId,
      jobSlug: input.jobSlug,
      status: "applied",
      rewardCents: Math.max(4000, Math.min(10000, Math.round(input.rewardCents))),
      payoutStatus: "pending",
    }).returning();
    return referral;
  },
};

function generateReferralCode(): string {
  const parts: string[] = [];
  for (let i = 0; i < 2; i++) {
    let segment = "";
    for (let j = 0; j < 4; j++) {
      segment += randomCharsetChar();
    }
    parts.push(segment);
  }
  return `SJ-${parts.join("-")}`;
}

export const referralRepository = {
  async create(input: CreateReferralInput): Promise<Referral> {
    const db = getDb();
    let referralCode: string;
    let attempts = 0;
    do {
      referralCode = generateReferralCode();
      const exists = await db
        .select({ id: referrals.id })
        .from(referrals)
        .where(eq(referrals.referralCode, referralCode))
        .limit(1);
      if (exists.length === 0) break;
      attempts++;
    } while (attempts < 5);

    const [result] = await db
      .insert(referrals)
      .values({ ...input, referralCode })
      .returning();
    return result;
  },

  async createMany(inputs: CreateReferralInput[]): Promise<Referral[]> {
    const results: Referral[] = [];
    for (const input of inputs) {
      results.push(await this.create(input));
    }
    return results;
  },

  async findByCode(code: string): Promise<Referral | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(referrals)
      .where(eq(referrals.referralCode, code))
      .limit(1);
    return result;
  },

  async findById(id: string): Promise<Referral | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(referrals)
      .where(eq(referrals.id, id))
      .limit(1);
    return result;
  },

  async findByEmail(email: string): Promise<Referral | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(referrals)
      .where(eq(referrals.email, email.toLowerCase().trim()))
      .limit(1);
    return result;
  },

  // Dedup helper for contacts without an email address: a same-named referral
  // with no email is treated as the same person, so repeated conversions of an
  // inbox-less contact do not multiply rows.
  async findByNameWithoutEmail(
    fullName: string,
  ): Promise<Referral | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(referrals)
      .where(
        and(eq(referrals.fullName, fullName), sql`${referrals.email} IS NULL`),
      )
      .limit(1);
    return result;
  },

  async list(
    opts: {
      status?: string;
      search?: string;
      from?: number;
      limit?: number;
    } = {},
  ): Promise<Referral[]> {
    const db = getDb();
    const conditions = [];
    if (opts.status) conditions.push(eq(referrals.status, opts.status));
    if (opts.search) {
      const term = `%${opts.search.toLowerCase()}%`;
      conditions.push(
        or(
          ilike(referrals.fullName, term),
          ilike(referrals.email, term),
          ilike(referrals.referredBy, term),
          ilike(referrals.jobTitle, term),
        ),
      );
    }
    const whereClause = conditions.length ? and(...conditions) : undefined;
    return db
      .select()
      .from(referrals)
      .where(whereClause)
      .orderBy(desc(referrals.createdAt))
      .limit(opts.limit ?? 5000);
  },

  async countAll(
    opts: { status?: string; search?: string } = {},
  ): Promise<number> {
    const db = getDb();
    const conditions = [];
    if (opts.status) conditions.push(eq(referrals.status, opts.status));
    if (opts.search) {
      const term = `%${opts.search.toLowerCase()}%`;
      conditions.push(
        or(
          ilike(referrals.fullName, term),
          ilike(referrals.email, term),
          ilike(referrals.referredBy, term),
          ilike(referrals.jobTitle, term),
        ),
      );
    }
    const whereClause = conditions.length ? and(...conditions) : undefined;
    const rows = await db
      .select({ n: drizzleCount() })
      .from(referrals)
      .where(whereClause);
    return rows[0]?.n ?? 0;
  },

  async listWithFootprint(
    footprint: string,
    opts: { status?: string; search?: string } = {},
  ): Promise<Referral[]> {
    const db = getDb();
    const conditions = [];
    if (opts.status) conditions.push(eq(referrals.status, opts.status));
    if (opts.search) {
      const term = `%${opts.search.toLowerCase()}%`;
      conditions.push(
        or(
          ilike(referrals.fullName, term),
          ilike(referrals.email, term),
          ilike(referrals.referredBy, term),
          ilike(referrals.jobTitle, term),
        ),
      );
    }
    const visited = exists(
      db
        .select({ one: sql`1` })
        .from(footprints)
        .where(
          and(
            eq(footprints.subjectType, "referral"),
            eq(footprints.subjectId, referrals.id),
            eq(footprints.event, "visit"),
          ),
        ),
    );
    const clicked = gt(referrals.clickCount, 0);
    const blocked = exists(
      db
        .select({ one: sql`1` })
        .from(footprints)
        .where(
          and(
            eq(footprints.subjectType, "referral"),
            eq(footprints.subjectId, referrals.id),
            eq(footprints.event, "blocked"),
          ),
        ),
    );
    switch (footprint) {
      case "visited":
        conditions.push(visited);
        break;
      case "not_visited":
        conditions.push(sql`NOT (${visited})`);
        break;
      case "clicked":
        conditions.push(clicked);
        break;
      case "not_clicked":
        conditions.push(sql`NOT (${clicked})`);
        break;
      case "hesitant":
        conditions.push(and(visited, sql`NOT (${clicked})`));
        break;
      case "blocked":
        conditions.push(blocked);
        break;
    }
    const whereClause = conditions.length ? and(...conditions) : undefined;
    return db
      .select()
      .from(referrals)
      .where(whereClause)
      .orderBy(desc(referrals.createdAt))
      .limit(5000);
  },

  async countSentToday(): Promise<number> {
    const db = getDb();
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    const rows = await db
      .select({ n: drizzleCount() })
      .from(referrals)
      .where(
        and(eq(referrals.status, "Sent"), gte(referrals.emailSentAt, start)),
      );
    return rows[0]?.n ?? 0;
  },

  async update(
    id: string,
    input: Partial<CreateReferralInput>,
  ): Promise<Referral | undefined> {
    const db = getDb();
    const [result] = await db
      .update(referrals)
      .set({ ...input, updatedAt: new Date() })
      .where(eq(referrals.id, id))
      .returning();
    return result;
  },

  async enrich(
    id: string,
    detail: Record<string, string | null | undefined>,
  ): Promise<Referral | undefined> {
    const db = getDb();
    const [existing] = await db
      .select()
      .from(referrals)
      .where(eq(referrals.id, id))
      .limit(1);
    if (!existing) return undefined;
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    for (const [k, v] of Object.entries(detail)) {
      if (v) {
        const cur = (existing as Record<string, unknown>)[k];
        if (cur === null || cur === undefined || cur === "") patch[k] = v;
      }
    }
    if (Object.keys(patch).length === 1) return existing;
    const [result] = await db
      .update(referrals)
      .set(patch)
      .where(eq(referrals.id, id))
      .returning();
    return result;
  },

  async markSent(id: string, sentAt: Date): Promise<boolean> {
    const db = getDb();
    const [result] = await db
      .update(referrals)
      .set({ status: "Sent", emailSentAt: sentAt, updatedAt: new Date() })
      .where(and(eq(referrals.id, id), ne(referrals.status, "Sent")))
      .returning({ id: referrals.id });
    return !!result;
  },

  async recordClick(
    referralId: string,
    deviceType: string,
    at: Date,
  ): Promise<void> {
    const db = getDb();
    await db.insert(referralClicks).values({
      referralId,
      deviceType,
      clickedAt: at,
    });
    await db
      .update(referrals)
      .set({
        clickCount: sql`${referrals.clickCount} + 1`,
        lastClickedAt: at,
        lastDevice: deviceType,
        updatedAt: new Date(),
      })
      .where(eq(referrals.id, referralId));
  },

  async delete(id: string): Promise<boolean> {
    const db = getDb();
    const result = await db
      .delete(referrals)
      .where(eq(referrals.id, id))
      .returning({ id: referrals.id });
    return result.length > 0;
  },

  async deleteMany(ids: string[]): Promise<number> {
    const db = getDb();
    if (ids.length === 0) return 0;
    const result = await db
      .delete(referrals)
      .where(inArray(referrals.id, ids))
      .returning({ id: referrals.id });
    return result.length;
  },

  async clearAll(): Promise<number> {
    const db = getDb();
    const result = await db.delete(referrals).returning({ id: referrals.id });
    return result.length;
  },

  async getContent(): Promise<Record<string, string>> {
    const db = getDb();
    const rows = await db.select().from(referralContent);
    const map: Record<string, string> = {};
    for (const row of rows) map[row.key] = row.body;
    return map;
  },

  async setContent(entries: Record<string, string>): Promise<void> {
    const db = getDb();
    for (const [key, body] of Object.entries(entries)) {
      await db
        .insert(referralContent)
        .values({ key, body })
        .onConflictDoUpdate({
          target: referralContent.key,
          set: { body, updatedAt: new Date() },
        });
    }
  },

  async seedContentIfAbsent(entries: Record<string, string>): Promise<void> {
    const db = getDb();
    const values = Object.entries(entries).map(([key, body]) => ({
      key,
      body,
    }));
    if (values.length === 0) return;
    await db.insert(referralContent).values(values).onConflictDoNothing();
  },

  async upgradeContentAll(
    map: Record<string, { old: string[]; next: string }>,
  ): Promise<void> {
    const db = getDb();
    for (const [key, { old, next }] of Object.entries(map)) {
      // A key may list several known old defaults (e.g. copy repositioning);
      // each is upgraded to `next` only when the stored value matches exactly.
      for (const oldVariant of old) {
        await db
          .update(referralContent)
          .set({ body: next, updatedAt: new Date() })
          .where(
            and(
              eq(referralContent.key, key),
              eq(referralContent.body, oldVariant),
            ),
          );
      }
    }
  },

  async getContentOverrides(id: string): Promise<Record<string, string>> {
    const db = getDb();
    const [row] = await db
      .select({ contentOverrides: referrals.contentOverrides })
      .from(referrals)
      .where(eq(referrals.id, id))
      .limit(1);
    return row?.contentOverrides ?? {};
  },

  async setContentOverrides(
    ids: string[],
    entries: Record<string, string>,
  ): Promise<void> {
    const db = getDb();
    if (ids.length === 0) return;
    await db
      .update(referrals)
      .set({
        contentOverrides: sql`coalesce(${referrals.contentOverrides}, '{}'::jsonb) || ${JSON.stringify(
          entries,
        )}::jsonb`,
        updatedAt: new Date(),
      })
      .where(inArray(referrals.id, ids));
  },

  async setContentOverridesAll(entries: Record<string, string>): Promise<void> {
    const db = getDb();
    // Single UPDATE that layers the overrides onto existing rows via JSONB
    // merge, avoiding one DB round-trip per row.
    await db.update(referrals).set({
      contentOverrides: sql`coalesce(${referrals.contentOverrides}, '{}'::jsonb) || ${JSON.stringify(
        entries,
      )}::jsonb`,
      updatedAt: new Date(),
    });
  },

  async clearContentOverrides(ids: string[], keys?: string[]): Promise<void> {
    const db = getDb();
    if (ids.length === 0) return;
    if (!keys) {
      await db
        .update(referrals)
        .set({ contentOverrides: sql`'{}'::jsonb`, updatedAt: new Date() })
        .where(inArray(referrals.id, ids));
      return;
    }
    // Remove only the specified keys using JSONB deletion for each key.
    const jsonKeys = keys.map((k) => `'${k.replace(/'/g, "''")}'`).join(", ");
    await db
      .update(referrals)
      .set({
        contentOverrides: sql`${referrals.contentOverrides} - ARRAY[${sql.raw(
          jsonKeys,
        )}]::text[]`,
        updatedAt: new Date(),
      })
      .where(inArray(referrals.id, ids));
  },

  async getSettings(): Promise<ReferralSettingsRow> {
    const db = getDb();
    const [row] = await db
      .select()
      .from(referralSettings)
      .where(eq(referralSettings.id, 1))
      .limit(1);
    if (row) return row;
    await db
      .insert(referralSettings)
      .values({ id: 1, dailySendLimit: 100 })
      .onConflictDoNothing();
    return { id: 1, dailySendLimit: 100, updatedAt: new Date() };
  },

  async setDailySendLimit(limit: number): Promise<void> {
    const db = getDb();
    await db
      .insert(referralSettings)
      .values({ id: 1, dailySendLimit: limit })
      .onConflictDoUpdate({
        target: referralSettings.id,
        set: { dailySendLimit: limit, updatedAt: new Date() },
      });
  },
};

function contactFootprintCondition(footprint?: string): SQL | undefined {
  if (!footprint) return undefined;
  const db = getDb();
  const visited = exists(
    db
      .select({ one: sql`1` })
      .from(referrals)
      .where(
        and(
          eq(referrals.email, contacts.email),
          exists(
            db
              .select({ one: sql`1` })
              .from(footprints)
              .where(
                and(
                  eq(footprints.subjectType, "referral"),
                  eq(footprints.subjectId, referrals.id),
                  eq(footprints.event, "visit"),
                ),
              ),
          ),
        ),
      ),
  );
  const clicked = exists(
    db
      .select({ one: sql`1` })
      .from(referrals)
      .where(
        and(eq(referrals.email, contacts.email), gt(referrals.clickCount, 0)),
      ),
  );
  const blocked = exists(
    db
      .select({ one: sql`1` })
      .from(referrals)
      .where(
        and(
          eq(referrals.email, contacts.email),
          exists(
            db
              .select({ one: sql`1` })
              .from(footprints)
              .where(
                and(
                  eq(footprints.subjectType, "referral"),
                  eq(footprints.subjectId, referrals.id),
                  eq(footprints.event, "blocked"),
                ),
              ),
          ),
        ),
      ),
  );
  switch (footprint) {
    case "visited":
      return visited;
    case "not_visited":
      return sql`NOT (${visited})`;
    case "clicked":
      return clicked;
    case "not_clicked":
      return sql`NOT (${clicked})`;
    case "hesitant":
      return and(visited, sql`NOT (${clicked})`);
    case "blocked":
      return blocked;
    default:
      return undefined;
  }
}

export const contactRepository = {
  async createMany(inputs: CreateContactInput[]): Promise<number> {
    const db = getDb();
    if (inputs.length === 0) return 0;
    const results = await db.insert(contacts).values(inputs).returning();
    return results.length;
  },

  async list(
    opts: {
      search?: string;
      from?: number;
      limit?: number;
      footprint?: string;
    } = {},
  ): Promise<Contact[]> {
    const db = getDb();
    const conditions = [];
    if (opts.search) {
      const term = `%${opts.search.toLowerCase()}%`;
      conditions.push(
        or(
          ilike(contacts.fullName, term),
          ilike(contacts.firstName, term),
          ilike(contacts.lastName, term),
          ilike(contacts.email, term),
          ilike(contacts.phone, term),
          ilike(contacts.address, term),
          ilike(contacts.postalCode, term),
        ),
      );
    }
    const footprintCond = contactFootprintCondition(opts.footprint);
    if (footprintCond) conditions.push(footprintCond);
    const whereClause = conditions.length ? and(...conditions) : undefined;
    return db
      .select()
      .from(contacts)
      .where(whereClause)
      .orderBy(desc(contacts.createdAt))
      .limit(opts.limit ?? 100)
      .offset(opts.from ?? 0);
  },

  async countAll(
    opts: { search?: string; footprint?: string } = {},
  ): Promise<number> {
    const db = getDb();
    const conditions = [];
    if (opts.search) {
      const term = `%${opts.search.toLowerCase()}%`;
      conditions.push(
        or(
          ilike(contacts.fullName, term),
          ilike(contacts.firstName, term),
          ilike(contacts.lastName, term),
          ilike(contacts.email, term),
          ilike(contacts.phone, term),
          ilike(contacts.address, term),
          ilike(contacts.postalCode, term),
        ),
      );
    }
    const footprintCond = contactFootprintCondition(opts.footprint);
    if (footprintCond) conditions.push(footprintCond);
    const whereClause = conditions.length ? and(...conditions) : undefined;
    const rows = await db
      .select({ n: drizzleCount() })
      .from(contacts)
      .where(whereClause);
    return rows[0]?.n ?? 0;
  },

  async findByEmail(email: string): Promise<Contact | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(contacts)
      .where(eq(contacts.email, email.toLowerCase().trim()))
      .limit(1);
    return result;
  },

  async listAll(): Promise<Contact[]> {
    const db = getDb();
    return db.select().from(contacts).orderBy(desc(contacts.createdAt));
  },

  async listByIds(ids: string[]): Promise<Contact[]> {
    const db = getDb();
    if (ids.length === 0) return [];
    return db
      .select()
      .from(contacts)
      .where(inArray(contacts.id, ids))
      .orderBy(desc(contacts.createdAt));
  },

  async importMany(
    rows: Array<{
      fullName?: string;
      email?: string;
      phone?: string;
      address?: string;
      zipCode?: string;
      city?: string;
      country?: string;
      source?: string;
      notes?: string;
      referredBy?: string;
      jobTitle?: string;
      meetingUrl?: string;
    }>,
  ): Promise<{ created: Contact[]; updated: Contact[]; skipped: string[] }> {
    const db = getDb();
    const created: Contact[] = [];
    const updated: Contact[] = [];
    const skipped: string[] = [];
    for (const row of rows) {
      const fullName = (row.fullName ?? "").trim();
      if (!fullName) {
        skipped.push("unnamed row");
        continue;
      }
      const email = (row.email ?? "").trim().toLowerCase() || null;
      const nameParts = fullName.split(/\s+/);
      const firstName = nameParts[0] ?? null;
      const lastName =
        nameParts.length > 1 ? nameParts.slice(1).join(" ") : null;
      const phone = (row.phone ?? "").trim() || null;
      const address = (row.address ?? "").trim() || null;
      const postalCode = (row.zipCode ?? "").trim() || null;
      const city = (row.city ?? "").trim() || null;
      const country = (row.country ?? "").trim() || null;
      const source = (row.source ?? "").trim() || null;
      const notes = (row.notes ?? "").trim() || null;
      const referredBy = (row.referredBy ?? "").trim() || null;
      const jobTitle = (row.jobTitle ?? "").trim() || null;
      const meetingUrl = (row.meetingUrl ?? "").trim() || null;
      try {
        if (email) {
          const existing = await this.findByEmail(email);
          if (existing) {
            const patch: Partial<CreateContactInput> = {
              updatedAt: new Date(),
            };
            if (!existing.firstName && firstName) patch.firstName = firstName;
            if (!existing.lastName && lastName) patch.lastName = lastName;
            if (!existing.fullName && fullName) patch.fullName = fullName;
            if (!existing.phone && phone) patch.phone = phone;
            if (!existing.address && address) patch.address = address;
            if (!existing.postalCode && postalCode) {
              patch.postalCode = postalCode;
            }
            if (!existing.city && city) patch.city = city;
            if (!existing.country && country) patch.country = country;
            if (!existing.source && source) patch.source = source;
            if (!existing.notes && notes) patch.notes = notes;
            if (!existing.referredBy && referredBy) patch.referredBy = referredBy;
            if (!existing.jobTitle && jobTitle) patch.jobTitle = jobTitle;
            if (!existing.meetingUrl && meetingUrl) patch.meetingUrl = meetingUrl;
            if (Object.keys(patch).length > 1) {
              const [result] = await db
                .update(contacts)
                .set(patch)
                .where(eq(contacts.id, existing.id))
                .returning();
              if (result) updated.push(result);
            } else {
              updated.push(existing);
            }
            continue;
          }
        }
        const [result] = await db
          .insert(contacts)
          .values({
            firstName,
            lastName,
            fullName,
            email,
            phone,
            address,
            postalCode,
            city,
            country,
            source,
            notes,
            referredBy,
            jobTitle,
            meetingUrl,
          })
          .returning();
        created.push(result);
      } catch (err) {
        skipped.push(`${fullName} - ${(err as Error).message}`);
      }
    }
    return { created, updated, skipped };
  },

  async deleteMany(ids: string[]): Promise<number> {
    const db = getDb();
    if (ids.length === 0) return 0;
    const result = await db
      .delete(contacts)
      .where(inArray(contacts.id, ids))
      .returning({ id: contacts.id });
    return result.length;
  },

  async clearAll(): Promise<number> {
    const db = getDb();
    const result = await db.delete(contacts).returning({ id: contacts.id });
    return result.length;
  },

  async delete(id: string): Promise<boolean> {
    const db = getDb();
    const result = await db
      .delete(contacts)
      .where(eq(contacts.id, id))
      .returning({ id: contacts.id });
    return result.length > 0;
  },
};

export type FootprintSummary = {
  visits: number;
  clicks: number;
  downloads: number;
  blocked: number;
  firstVisitAt: Date | null;
  lastVisitAt: Date | null;
  lastVisitDevice: string | null;
  lastClickAt: Date | null;
  lastClickDevice: string | null;
  hesitant: boolean;
};

function emptyFootprintSummary(): FootprintSummary {
  return {
    visits: 0,
    clicks: 0,
    downloads: 0,
    blocked: 0,
    firstVisitAt: null,
    lastVisitAt: null,
    lastVisitDevice: null,
    lastClickAt: null,
    lastClickDevice: null,
    hesitant: false,
  };
}

export const footprintRepository = {
  async record(input: {
    subjectType: "referral" | "candidate";
    subjectId: string;
    event:
      | "visit"
      | "click"
      | "proceed"
      | "download"
      | "blocked"
      | "background"
      | "roomRevealed"
      | "techCheckCompleted"
      | "statusChanged"
      | "applicationSubmitted"
      | "assessmentStarted"
      | "assessmentCompleted";
    device: string;
    userAgent?: string;
    meta?: Record<string, unknown> | null;
  }): Promise<void> {
    const db = getDb();
    await db.insert(footprints).values({
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      event: input.event,
      device: input.device,
      userAgent: input.userAgent ?? null,
      meta: input.meta ?? null,
    });
  },

  async listBySubject(
    subjectType: "referral" | "candidate",
    subjectId: string,
    limit = 50,
  ): Promise<Footprint[]> {
    const db = getDb();
    return db
      .select()
      .from(footprints)
      .where(
        and(
          eq(footprints.subjectType, subjectType),
          eq(footprints.subjectId, subjectId),
        ),
      )
      .orderBy(desc(footprints.createdAt))
      .limit(limit);
  },

  async summaryForReferrals(
    referralIds: string[],
  ): Promise<Map<string, FootprintSummary>> {
    const db = getDb();
    const map = new Map<string, FootprintSummary>();
    if (referralIds.length === 0) return map;
    for (const id of referralIds) {
      map.set(id, emptyFootprintSummary());
    }
    const rows = await db
      .select({
        subjectId: footprints.subjectId,
        event: footprints.event,
        device: footprints.device,
        createdAt: footprints.createdAt,
      })
      .from(footprints)
      .where(
        and(
          eq(footprints.subjectType, "referral"),
          inArray(footprints.subjectId, referralIds),
        ),
      )
      .orderBy(asc(footprints.createdAt));
    for (const row of rows) {
      const s = map.get(row.subjectId);
      if (!s) continue;
      if (row.event === "visit") {
        s.visits++;
        if (!s.firstVisitAt || row.createdAt < s.firstVisitAt) {
          s.firstVisitAt = row.createdAt;
        }
        if (!s.lastVisitAt || row.createdAt >= s.lastVisitAt) {
          s.lastVisitAt = row.createdAt;
          s.lastVisitDevice = row.device;
        }
      } else if (row.event === "click") {
        s.clicks++;
        if (!s.lastClickAt || row.createdAt >= s.lastClickAt) {
          s.lastClickAt = row.createdAt;
          s.lastClickDevice = row.device;
        }
      } else if (row.event === "download") {
        s.downloads++;
      } else if (row.event === "blocked") {
        s.blocked++;
      }
    }
    for (const s of map.values()) {
      s.hesitant = s.visits > 0 && s.clicks === 0;
    }
    return map;
  },

  async summaryForApplications(
    applicationIds: string[],
  ): Promise<Map<string, FootprintSummary>> {
    const db = getDb();
    const map = new Map<string, FootprintSummary>();
    if (applicationIds.length === 0) return map;
    for (const id of applicationIds) {
      map.set(id, emptyFootprintSummary());
    }
    const rows = await db
      .select({
        subjectId: footprints.subjectId,
        event: footprints.event,
        device: footprints.device,
        createdAt: footprints.createdAt,
      })
      .from(footprints)
      .where(
        and(
          eq(footprints.subjectType, "candidate"),
          inArray(footprints.subjectId, applicationIds),
        ),
      )
      .orderBy(asc(footprints.createdAt));
    for (const row of rows) {
      const s = map.get(row.subjectId);
      if (!s) continue;
      if (row.event === "visit") {
        s.visits++;
        if (!s.firstVisitAt || row.createdAt < s.firstVisitAt) {
          s.firstVisitAt = row.createdAt;
        }
        if (!s.lastVisitAt || row.createdAt >= s.lastVisitAt) {
          s.lastVisitAt = row.createdAt;
          s.lastVisitDevice = row.device;
        }
      } else if (row.event === "proceed") {
        s.clicks++;
        if (!s.lastClickAt || row.createdAt >= s.lastClickAt) {
          s.lastClickAt = row.createdAt;
          s.lastClickDevice = row.device;
        }
      } else if (row.event === "download") {
        s.downloads++;
      } else if (row.event === "blocked") {
        s.blocked++;
      }
    }
    for (const s of map.values()) {
      s.hesitant = s.visits > 0 && s.clicks === 0;
    }
    return map;
  },

  async findByEmailsForReferrals(
    emails: string[],
  ): Promise<Map<string, { id: string }>> {
    const db = getDb();
    const map = new Map<string, { id: string }>();
    if (emails.length === 0) return map;
    const rows = await db
      .select({ email: referrals.email, id: referrals.id })
      .from(referrals)
      .where(
        and(
          isNotNull(referrals.email),
          inArray(
            referrals.email,
            emails.map((e) => e.toLowerCase()),
          ),
        ),
      );
    for (const row of rows) {
      if (row.email) map.set(row.email.toLowerCase(), { id: row.id });
    }
    return map;
  },
};

export const activityRepository = {
  async record(input: CreateActivityInput): Promise<Activity | undefined> {
    const db = getDb();
    const [result] = await db
      .insert(activities)
      .values({
        actor: input.actor,
        action: input.action,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        targetEmail: input.targetEmail ?? null,
        detail: input.detail ?? null,
        status: input.status ?? "ok",
        error: input.error ?? null,
      })
      .returning();
    return result;
  },

  async list(
    opts: {
      limit?: number;
      action?: string;
      email?: string;
    } = {},
  ): Promise<Activity[]> {
    const db = getDb();
    const conditions = [];
    if (opts.action) conditions.push(eq(activities.action, opts.action));
    if (opts.email) conditions.push(eq(activities.targetEmail, opts.email));
    const whereClause = conditions.length ? and(...conditions) : undefined;
    return db
      .select()
      .from(activities)
      .where(whereClause)
      .orderBy(desc(activities.createdAt))
      .limit(opts.limit ?? 100);
  },

  async count(opts: { action?: string; email?: string } = {}): Promise<number> {
    const db = getDb();
    const conditions = [];
    if (opts.action) conditions.push(eq(activities.action, opts.action));
    if (opts.email) conditions.push(eq(activities.targetEmail, opts.email));
    const whereClause = conditions.length ? and(...conditions) : undefined;
    const rows = await db
      .select({ n: drizzleCount() })
      .from(activities)
      .where(whereClause);
    return rows[0]?.n ?? 0;
  },
};

export const emailUnsubscriptionRepository = {
  async isUnsubscribed(email: string): Promise<boolean> {
    const db = getDb();
    const normalized = email.trim().toLowerCase();
    const [row] = await db
      .select({ email: emailUnsubscriptions.email })
      .from(emailUnsubscriptions)
      .where(eq(emailUnsubscriptions.email, normalized))
      .limit(1);
    return Boolean(row);
  },

  async unsubscribe(
    email: string,
    source: "outreach_link" | "one_click",
  ): Promise<void> {
    const db = getDb();
    await db
      .insert(emailUnsubscriptions)
      .values({ email: email.trim().toLowerCase(), source })
      .onConflictDoNothing();
  },
};

export type CampaignWithStats = Campaign & {
  visits: number;
  ctaClicks: number;
  applications: number;
  lastVisitAt: Date | null;
};

export const campaignRepository = {
  async listWithStats(): Promise<CampaignWithStats[]> {
    const db = getDb();
    const rows = await db
      .select()
      .from(campaigns)
      .orderBy(desc(campaigns.createdAt));

    const visitRows = await db
      .select({
        campaignId: campaignVisits.campaignId,
        visits: sql<number>`count(*)::int`,
        ctaClicks: sql<number>`COALESCE(sum(clicked_cta::int), 0)::int`,
        lastVisitAt: sql<Date | null>`max(visited_at)`,
      })
      .from(campaignVisits)
      .groupBy(campaignVisits.campaignId);

    const appRows = await db
      .select({
        campaignSlug: applications.campaignSlug,
        n: sql<number>`count(*)::int`,
      })
      .from(applications)
      .where(isNotNull(applications.campaignSlug))
      .groupBy(applications.campaignSlug);

    const visitsByCampaign = new Map(visitRows.map((r) => [r.campaignId, r]));
    const appsBySlug = new Map(appRows.map((r) => [r.campaignSlug, r.n]));

    return rows.map((campaign) => {
      const v = visitsByCampaign.get(campaign.id);
      return {
        ...campaign,
        visits: v?.visits ?? 0,
        ctaClicks: v?.ctaClicks ?? 0,
        applications: appsBySlug.get(campaign.slug) ?? 0,
        lastVisitAt: v?.lastVisitAt ?? null,
      };
    });
  },

  async findPublicBySlug(slug: string): Promise<Campaign | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.slug, slug), eq(campaigns.isEnabled, true)))
      .limit(1);
    return result;
  },

  async findBySlug(slug: string): Promise<Campaign | undefined> {
    const db = getDb();
    const [result] = await db
      .select()
      .from(campaigns)
      .where(eq(campaigns.slug, slug))
      .limit(1);
    return result;
  },

  async create(input: CreateCampaignInput): Promise<Campaign> {
    const db = getDb();
    const [result] = await db.insert(campaigns).values(input).returning();
    return result;
  },

  async update(
    id: string,
    patch: Partial<CreateCampaignInput>,
  ): Promise<Campaign | undefined> {
    const db = getDb();
    const [result] = await db
      .update(campaigns)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(campaigns.id, id))
      .returning();
    return result;
  },

  async remove(id: string): Promise<boolean> {
    const db = getDb();
    const result = await db
      .delete(campaigns)
      .where(eq(campaigns.id, id))
      .returning({ id: campaigns.id });
    return result.length > 0;
  },

  async recordVisit(input: {
    campaignId: string;
    device: string;
    clickedCta: boolean;
    userAgent?: string;
  }): Promise<void> {
    const db = getDb();
    await db.insert(campaignVisits).values({
      campaignId: input.campaignId,
      device: input.device,
      clickedCta: input.clickedCta,
      userAgent: input.userAgent ?? null,
    });
  },

  async publicStats(): Promise<{
    openJobs: number;
    applicationsProcessed: number;
    countriesReached: number;
  }> {
    const db = getDb();
    const [jobsRow] = await db
      .select({ n: drizzleCount() })
      .from(jobs)
      // Match the public job reads: expired roles are not open jobs.
      .where(
        and(
          eq(jobs.isActive, true),
          sql`${jobs.expiresAt} IS NULL OR ${jobs.expiresAt} > ${new Date()}`,
        ),
      );
    const [appsRow] = await db.select({ n: drizzleCount() }).from(applications);
    const [refsRow] = await db
      .select({
        n: drizzleCount(),
      })
      .from(referrals)
      .where(isNotNull(referrals.country));

    const countryRows = await db
      .select({ country: applications.country })
      .from(applications)
      .where(isNotNull(applications.country))
      .groupBy(applications.country);
    const refCountryRows = await db
      .select({ country: referrals.country })
      .from(referrals)
      .where(isNotNull(referrals.country))
      .groupBy(referrals.country);

    const countries = new Set<string>();
    for (const r of countryRows) {
      const country = (r.country ?? "").trim().toLowerCase();
      if (country) countries.add(country);
    }
    for (const r of refCountryRows) {
      const country = (r.country ?? "").trim().toLowerCase();
      if (country) countries.add(country);
    }

    return {
      openJobs: jobsRow?.n ?? 0,
      applicationsProcessed: (appsRow?.n ?? 0) + (refsRow?.n ?? 0),
      countriesReached: countries.size,
    };
  },
};

export const savedJobsRepository = {
  async listForCandidate(email: string) {
    const normalized = email.trim().toLowerCase();
    return getDb()
      .select()
      .from(savedJobs)
      .where(eq(savedJobs.candidateEmail, normalized))
      .orderBy(desc(savedJobs.createdAt));
  },
  async add(email: string, jobSlug: string, title: string) {
    const normalized = email.trim().toLowerCase();
    const [row] = await getDb()
      .insert(savedJobs)
      .values({
        candidateEmail: normalized,
        jobSlug,
        title: title.trim().slice(0, 300),
      })
      .onConflictDoUpdate({
        target: [savedJobs.candidateEmail, savedJobs.jobSlug],
        set: { title: title.trim().slice(0, 300), updatedAt: new Date() },
      })
      .returning();
    return row;
  },
  async remove(email: string, jobSlug: string) {
    const normalized = email.trim().toLowerCase();
    await getDb()
      .delete(savedJobs)
      .where(
        and(
          eq(savedJobs.candidateEmail, normalized),
          eq(savedJobs.jobSlug, jobSlug),
        ),
      );
  },
};
