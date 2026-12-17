export function path(template: string, params?: Record<string, string | number>): string;

export const ROUTES: {
  health: string;
  version: string;
  apiVersion: string;
  status: { maintenance: string };
  comments: { list: string; create: string };
  dashboards: {
    regimeSnapshots: string;
    optimizers: string;
    researchSignal: string;
    vaultEconomics: string;
    walletBalances: string;
    buybacks: string;
    tokenMetrics: string;
    walletSleeves: string;
    allocation: string;
    entities: string;
    overview: string;
    list2: string;
    leaderboard: string;
    submissions: string;
    activity: string;
    agents: string;
    agentDetail: string;
    coins: string;
    vaults: string;
    wallets: string;
    coinDetail: string;
    vaultDetail: string;
    walletDetail: string;
  };
  projects: {
    list: string;
    detail: string;
    adminUpdate: string;
  };
  swarm: {
    members: string;
    waitlist: string;
    member: string;
    memberTakes: string;
    memberJudgements: string;
    memberProfile: string;
    memberAvatar: string;
    subject: string;
    subjectSnapshots: string;
    subjectTrackRecord: string;
    sessions: string;
    session: string;
    sessionById: string;
    sessionConsensusReceipt: string;
    sessionConsensusReceiptCanonical: string;
    sessionJudgements: string;
    take: string;
    takePermalink: string;
    judgement: string;
    openSession: string;
    openSessions: string;
    brief: string;
    signingPayload: string;
    memos: string;
    memo: string;
    verifyToken: string;
    apply: string;
    applyStatus: string;
    applicationStatus: string;
    claimChallenge: string;
    claimToken: string;
    register: string;
    regime: string;
    submit: string;
    submitDryRun: string;
    scheduler: {
      fullRead: string;
      /** A WebSocket upgrade (D55 (11)): `?cursor=N` only; the token only in the `Authorization` header. */
      subscribe: string;
    };
    participants: {
      pending: string;
      judgeSubscribe: string;
      judgement: string;
      judgeRefusal: string;
      health: string;
    };
    admin: {
      action: string;
      activate: string;
      /** `reset` removed — it wiped published session history (see routes.js). */
      regime: string;
      subject: string;
      subjectFixtures: string;
      subjects: string;
      subjectUpdate: string;
      subjectDeactivate: string;
      subjectActivate: string;
      epochOpen: string;
      epochTurnover: string;
      epochAggregate: string;
      epochRequestJudging: string;
      epochFinalize: string;
      members: string;
      applications: string;
      memberReview: string;
      memberUpdate: string;
      memberDeactivate: string;
      memberReactivate: string;
      memberRotateKey: string;
      memberRole: string;
      memberAvatar: string;
      sessionRoster: string;
      sessionJudgements: string;
      judgement: string;
      rosterAdd: string;
      rosterExcuse: string;
      rosterRestore: string;
      judgeConfig: string;
      sessionConsensusReceipt: string;
      audit: string;
    };
  };
  publicAnalytics: {
    rawHistory: string;
    assetPrices: string;
    vintages: string;
    overwriteEvents: string;
    sourceVersions: string;
    reports: string;
    archiveFiles: string;
  };
  flow: {
    prefix: string;
    health: string;
    vault: string;
    vaultRebalances: string;
    vaultHistory: string;
    prices: string;
    events: string;
    transactions: string;
    request: string;
    requestHistory: string;
    owner: string;
    ownerClaims: string;
    ownerPosition: string;
  };
  pipeline: {
    claim: string;
    renew: string;
    settle: string;
    release: string;
    reap: string;
    sweep: string;
    enqueue: string;
    tick: string;
    whoami: string;
    read: string;
    ingest: string;
  };
  referrals: {
    code: string;
  };
  analytics: {
    readiness: string;
    rawHistory: string;
    sourceAcquisitions: string;
    rawHistorySeed: string;
    researchSignalDates: string;
    rawHistoryGaps: string;
    researchEligibility: string;
    telemetry: string;
    runs: string;
    runEvents: string;
    vintages: string;
    vintage: string;
    committedInputs: string;
    keptRegimeDays: string;
    runPackage: string;
    reportSnapshot: string;
    paritySweep: string;
  };
  admin: {
    auth: string;
    isClaimed: string;
    claim: string;
    overview: string;
    gaps: string;
    jobs: string;
    job: string;
    jobRetry: string;
    runs: string;
    schedule: string;
    maintenanceSchedule: string;
    maintenanceStart: string;
    maintenanceEnd: string;
    maintenanceCancel: string;
    audit: string;
    researchRuns: string;
    researchRun: string;
    researchRawSeries: string;
    researchSignal: string;
    researchRerun: string;
    referralCorrections: string;
  };
};

/** One item of `GET ROUTES.swarm.participants.pending` (smoke-production-spec.md §6.2). */
export interface ParticipantPendingWork {
  sessionId: string;
  subjectId: string;
  date: string;
  windowClosesAt: string | null;
}

/** The pending route's body: a list, empty when there is no work — never null. */
export interface ParticipantPendingResponse {
  pending: ParticipantPendingWork[];
}

/**
 * The spend of the model call behind a judgement, as the participant measured
 * it (D55 decision 3, R19). Every field optional; an absent field is stored as
 * NULL, never 0. Token counts are whole and non-negative; costUsd is
 * non-negative. Not covered by the judgement's signature.
 */
export interface ParticipantJudgementUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  /** Issue 1913: the run's wall time in ms, tool calls made, the persona
   * version it judged under (>= 1) and the http(s) URLs it fetched (at most 500). */
  wallMs?: number | null;
  toolCalls?: number | null;
  personaVersion?: number | null;
  fetchLog?: string[] | null;
}

/** `usageToday` on `GET ROUTES.swarm.participants.health` (issue 1913): the
 * tokens this seat's takes and judgements recorded on the current UTC day,
 * which seeds its daily token cap after a restart. */
export interface ParticipantUsageToday {
  /** The UTC day, YYYY-MM-DD. */
  day: string;
  totalTokens: number;
}

/** `POST ROUTES.swarm.participants.judgement` body, signed over `canonicalizeJudgement`. */
export interface ParticipantJudgementBody {
  sessionId: string;
  /** The model's raw answer text; the API parses it. */
  opinion: string;
  model: string;
  promptHash: string;
  inputsDigest: string;
  nonce: string;
  signature: string;
  usage?: ParticipantJudgementUsage;
}
