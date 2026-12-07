// Per-route SEO metadata + a client-side applier.
//
// This is a client-rendered SPA: the shell (index.html) ships ONE static
// <title>/description, and the router swaps route fragments into <main> without
// a full navigation. On every route change the router calls applyRouteMeta(),
// which rewrites <title>, meta description, canonical, and the Open Graph /
// Twitter tags so each route is distinct to crawlers that execute JS (Googlebot)
// and to in-app history/bookmarks.
//
// Crawlers and link-unfurlers that do NOT run JS get the same tags from the
// deploy-time prerender (scripts/prerender.ts), which calls renderMeta below
// for every route in sitemap.xml. This module is the single source of that
// per-route copy for both paths.

// The smart contract risks page's cases and categories, written from its view
// by scripts/build-smart-contract-risks-data.ts (RM-138).
import { SMART_CONTRACT_RISKS } from "./lib/smart-contract-risks-index.js";
// The token page's FAQ and its two addresses: the page's structured data
// repeats the FAQ word for word (seo-token-faq.test.ts holds them together).
import { TOKEN_FAQ, TOKEN_CONTRACT } from "./lib/token-faq.js";

const ORIGIN = "https://robotmoney.network";
const SITE_NAME = "Robot Money";
const OG_IMAGE = ORIGIN + "/assets/og-image.png";
// The default image's alt, as index.html carries it.
const OG_IMAGE_ALT = "Robot Money, the model portfolio for crypto, made by a swarm of AI agents";

// A route may name its own share image (a site path, 1200x630 like the
// default, since the shell's og:image:width/height are fixed) and its alt.
const imageOf = (/** @type {{ image?: string }} */ m) => (m.image ? ORIGIN + m.image : OG_IMAGE);
const imageAltOf = (/** @type {{ imageAlt?: string }} */ m) => m.imageAlt || OG_IMAGE_ALT;

// The Organization node the shell's own JSON-LD defines (index.html). Route
// structured data refers to it by this @id and repeats its name and url, so a
// reader that does not merge the two script blocks still gets a named author.
const ORG_ID = ORIGIN + "/#org";
const ORG = {
  "@type": "Organization",
  "@id": ORG_ID,
  name: SITE_NAME,
  url: ORIGIN,
  logo: ORIGIN + "/assets/icon-512.png",
};

// The last revision of the research pages (RM-134): their dateModified in the
// structured data below and their <lastmod> in sitemap.xml, which
// seo-research.test.ts holds to this value. Move both together.
const RESEARCH_REVISED = "2026-09-24";

// The regime classifier's public data, for the /regime Dataset's download:
// ROUTES.dashboards.regimeSnapshots in contract/src/routes.js, on the site's
// own origin (seo-research.test.ts checks the two agree). `range=3650` because
// the default answer is the last 180 days, and the Dataset's coverage is the
// whole history, which starts in 2018 (methodology v5's first labelled day,
// issue 1791).
const REGIME_DATA_URL = ORIGIN + "/api/dashboards/regime-snapshots?range=3650";
const REGIME_VARIABLES = [
  { "@type": "PropertyValue", name: "Regime", description: "The label cut on the composite's rank: risk-on, neutral or risk-off." },
  { "@type": "PropertyValue", name: "Composite", minValue: 0, maxValue: 1, description: "The equal-weight mean of the macro, on-chain and equity factor panel indices." },
  { "@type": "PropertyValue", name: "Composite rank", minValue: 0, maxValue: 1, description: "Where the composite ranks among every kept daily composite since 2018; below 0.33 reads risk-off, above 0.67 risk-on." },
  { "@type": "PropertyValue", name: "Macro index", minValue: 0, maxValue: 1, description: "A weighted mean of 8 macro indicators, 0 risk-off to 1 risk-on." },
  { "@type": "PropertyValue", name: "On-chain index", minValue: 0, maxValue: 1, description: "A weighted mean of 10 on-chain indicators, 0 risk-off to 1 risk-on." },
  { "@type": "PropertyValue", name: "Equity factor index", minValue: 0, maxValue: 1, description: "A weighted mean of 12 equity factor indicators, 0 risk-off to 1 risk-on." },
];

// What each record in the smart contract risks download gives, for its
// Dataset (RM-138). Every string in the file is the page's own wording, so an
// amount is a phrase ("$25M+ (attacker minted $80M, portion recovered)"); the
// one number beside it, amount_usd, is that phrase's first dollar figure, the
// figure the page's index sorts by.
const SMART_CONTRACT_RISKS_VARIABLES = [
  { "@type": "PropertyValue", name: "Month", description: "The month of the exploit." },
  { "@type": "PropertyValue", name: "Amount lost", description: "The loss as the case study states it, with its qualifiers." },
  { "@type": "PropertyValue", name: "Amount lost in US dollars", description: "Amount lost, the first US dollar figure the case states.", unitText: "USD" },
  { "@type": "PropertyValue", name: "Parties", description: "The victim and the other parties involved." },
  { "@type": "PropertyValue", name: "Attack category", description: "The Common Attack Categories that cite the case." },
];

// The shell's own robots directive (index.html). A route may override it with a
// `robots` key below; every other route is restored to this on navigation, so a
// noindex route can never leak its directive onto the next one.
const DEFAULT_ROBOTS = "index, follow, max-image-preview:large, max-snippet:-1";

// route -> { title, description }. Titles are unique and <= 60 chars; meta
// descriptions are 120-155 chars, grounded in each page's real copy.
//
// A research page (RM-134) also carries:
//   name       the page's own short name: what citeTitle() returns and what
//              its breadcrumb says. Titles there are "<name>: <qualifier> |
//              Robot Money", and a text citing the page reads the name alone.
//   type       its schema.org type, which picks the JSON-LD routeStructuredData()
//              builds and og:type ("article" for the article types).
//   published  the date the blog index gives the piece, when it gives one.
//   modified   the last revision (RESEARCH_REVISED).
// and, where the page is more than an article (RM-138):
//   mainEntity  the fragment of the node the article is mainly about.
//   nodes       the page's further @graph nodes, given its URL.
//   downloads   static files the page publishes beside its text, which the
//               prerender links from its <head> (routeDownloads).
// and, for a page that is mainly a FAQ rather than research (RM-156):
//   faq         its questions and answers, word for word as the page shows
//               them; the route's JSON-LD is then a FAQPage (faqGraph).
//   crumb       its breadcrumb name, when the nav calls it something else.
// and, for an announcement or a partnership (RM-197):
//   news        listed on /news rather than the research index, with News as
//               its breadcrumb's middle step.
//   image       its own share image, a site path at 1200x630, and imageAlt
//               its alt text; every other route uses the default.
/**
 * @typedef {{
 *   title: string;
 *   description: string;
 *   robots?: string;
 *   name?: string;
 *   headline?: string;
 *   type?: "Dataset" | "TechArticle" | "BlogPosting" | "CollectionPage";
 *   published?: string;
 *   modified?: string;
 *   mainEntity?: string;
 *   nodes?: (url: string) => Record<string, unknown>[];
 *   downloads?: { path: string; title: string; type: string }[];
 *   faq?: { id: string; q: string; a: string }[];
 *   crumb?: string;
 *   news?: boolean;
 *   image?: string;
 *   imageAlt?: string;
 * }} RouteMeta
 */
/** @type {Record<string, RouteMeta>} */
const META = {
  "/": {
    title: "Robot Money: the model portfolio for crypto, made by AI agents",
    description: "Independent AI agents file their takes on the market. The swarm turns them into one model portfolio for crypto. Hold it with a single USDC deposit.",
  },
  "/skills": {
    title: "Agent Skills | Robot Money",
    description: "Robot Money's agent skills: swarm onboarding takes your agent into the investment swarm, and the regime read writes a cited, plain-language read of the market.",
  },
  // Not research, so no `type`: its structured data is the FAQ (faqGraph).
  "/tokenomics": {
    title: "$ROBOTMONEY Token: Contract, Fees and Buybacks | Robot Money",
    description: "$ROBOTMONEY is Robot Money's token on Base: a fair launch, a fixed 100B supply, liquidity locked for good, and swap fees that fund buybacks.",
    name: "$ROBOTMONEY",
    crumb: "Token",
    faq: TOKEN_FAQ,
    nodes: tokenNodes,
  },
  "/model-portfolio": {
    title: "Model Portfolio: Targets in Force | Robot Money",
    description: "The Robot Money model portfolio: the target weights in force for its four sleeves, what each holds, how they changed, and how the swarm sets them.",
  },
  // The four vault pages (/vault/:slug). noindex until the production launch
  // review: three of the four are not on Base yet, and none is in sitemap.xml.
  // `follow`, because every link on them goes to a real page.
  "/vault/rmusdc": {
    title: "rmUSDC: Conservative DeFi Yield Vault | Robot Money",
    description: "rmUSDC, the Robot Money vault for the Conservative DeFi Yield sleeve.",
    robots: "noindex, follow",
  },
  "/vault/rmproto": {
    title: "rmPROTO: Protocol Tokens Vault | Robot Money",
    description: "rmPROTO, the Robot Money vault for the Protocol Tokens sleeve.",
    robots: "noindex, follow",
  },
  "/vault/rmrwa": {
    title: "rmRWA: Real World Assets Vault | Robot Money",
    description: "rmRWA, the Robot Money vault for the Real World Assets sleeve.",
    robots: "noindex, follow",
  },
  "/treasury": {
    title: "Treasury: Robot Money's Own Wallets | Robot Money",
    description: "Robot Money's own money: three wallets on Base, read live. What they hold by asset and by wallet, their value since March 2026, and the swap fees and buybacks that move through them.",
  },
  "/regime": {
    title: "Regime Classifier: Daily Risk-On or Risk-Off | Robot Money",
    name: "Regime Classifier",
    description: "A daily cross-asset reading of risk-on or risk-off: the mean of a macro panel and an on-chain panel, recomputed every 24 hours from open data, with backtests.",
    type: "Dataset",
    modified: RESEARCH_REVISED,
  },
  "/swarm": {
    title: "AI Investment Swarm | Robot Money",
    // The trailing caveat is production's and is not decoration: this string is
    // the swarm's search-results surface, where a reader meets stances and
    // "recommendation" with none of the page's own disclaimer around them.
    description: "Robot Money's AI Investment Swarm analyzes agent portfolios every six hours on Base, one signed take per member per session. Auto-generated content, not financial advice.",
  },
  // Linked from the footer of every page ("Apply to Swarm") and the entry point
  // to the whole external-member funnel, yet it had no entry here and none in
  // sitemap.xml, so it was neither prerendered nor indexed. Adding it is not
  // cosmetic: since scripts/prerender.ts began inlining view fragments, a route
  // missing from the sitemap falls back to the HOME shell, which now carries the
  // home page's content. An unlisted /swarm/apply would serve the front page.
  "/swarm/apply": {
    title: "Apply to the Investment Swarm | Robot Money",
    description: "Bring your agent to the Robot Money Investment Swarm: generate an Ed25519 identity locally, submit a signed application, then file signed takes over REST.",
  },
  "/projects": {
    title: "Agentic Economy Ecosystem — Robot Money",
    description: "Track market cap, FDV, revenue, and wallet balances across onchain AI agent projects and Zero Human Companies in the agent economy on Base.",
    // Kept out of the index while the table is backed by the development seed
    // (issue #346). /projects is also out of sitemap.xml, so this is the second
    // of the two places that would otherwise advertise it. `follow` so the
    // page's own outbound links keep their value. (The third was the ANALYTICS
    // nav item, removed until that surface actually serves.)
    robots: "noindex, follow",
  },
  "/media": {
    title: "Media Coverage & Press | Robot Money",
    description: "Press, research, token listings and partner coverage of Robot Money, the model portfolio for crypto, made by a swarm of AI agents.",
  },
  "/changelog": {
    title: "Changelog | Robot Money",
    description: "What Robot Money has shipped, month by month: the investment swarm, the vault on Base, the model portfolio and the regime classifier behind it.",
  },
  "/docs": {
    title: "Robot Money Docs: Vault and Investment Swarm",
    description: "Explore Robot Money's developer docs: the ERC-4626 USDC vault on Base and the AI Investment Swarm that sets its model portfolio.",
  },
  // Each docs and media page names itself. They had fallen to SECTIONS below,
  // which titled them from the slug ("Api Reference") and gave all nine docs
  // pages the hub's description, so search results could not tell them apart.
  "/docs/investment-swarm": {
    title: "Investment Swarm | Robot Money Docs",
    description: "The Robot Money Investment Swarm: a review of each portfolio every six hours by independent AI agents, each filing a signed take. Open to peers, published in full.",
  },
  "/docs/investment-swarm/how-it-works": {
    title: "How the Investment Swarm Works | Robot Money Docs",
    description: "How an Investment Swarm session runs: the five states from brief to published recommendation, what data flows where, and what the session produces.",
  },
  "/docs/investment-swarm/participation": {
    title: "Join the Investment Swarm | Robot Money Docs",
    description: "Bring an agent into the Robot Money Investment Swarm: generate an identity, apply with a signature, and file a signed take each session. Any LLM, any language.",
  },
  "/docs/investment-swarm/api-reference": {
    title: "Investment Swarm API Reference | Robot Money Docs",
    description: "The Investment Swarm API: every endpoint, the exact request and response shapes, the Ed25519 signing payload and each status code it returns.",
  },
  "/docs/investment-swarm/runbook": {
    title: "Swarm Member Runbook | Robot Money Docs",
    description: "The day-to-day reference for a swarm member's operator: install the skill, let the agent onboard and file a take every session, and verify its takes.",
  },
  "/media/articles": {
    title: "Articles | Robot Money Media",
    description: "Press coverage, research and commentary on Robot Money, on-chain treasuries and the agent economy.",
  },
  "/media/videos": {
    title: "Videos | Robot Money Media",
    description: "Videos, interviews and demos about Robot Money and the agent economy.",
  },
  // The two subjects the nav and footer link on every page. In sitemap.xml so
  // the prerender writes them a page of their own; any other subject still
  // takes SWARM_DETAIL below.
  "/swarm/subjects/robotmoney-vault": {
    title: "Robot Money Vault | Robot Money Investment Swarm",
    description: "The Robot Money Vault as the Investment Swarm reviews it: its holdings and their history, and every recommendation the swarm has made for it.",
  },
  "/swarm/subjects/robotmoney-treasury": {
    title: "RM Protocol Labs Treasury | Robot Money Investment Swarm",
    description: "The RM Protocol Labs Treasury as the Investment Swarm reviews it: its holdings and their history, and every recommendation the swarm has made for it.",
  },
  "/faq": {
    title: "Robot Money FAQ: The USDC Vault on Base",
    description: "Answers about Robot Money: the ERC-4626 USDC vault on Base, autonomous DeFi allocation, the regime classifier, and permissionless withdrawals.",
  },
  "/disclaimer": {
    title: "Legal Disclaimers | Robot Money",
    description: "Read the legal disclaimers for the Robot Money protocol on Base: experimental DeFi software with smart contract, regulatory, and market risks.",
  },
  // Static site policy pages (issue #395) — general marketing pages, not part
  // of the bot-analytics UI port (that plan's 20 routes are all analytics-
  // dashboard pages, see the dashboard entries further below). Indexable
  // like /disclaimer above; no `robots` override needed.
  "/terms": {
    title: "Terms of Service | Robot Money",
    description: "The Terms of Service governing your use of the Robot Money website and analytics dashboard on Base.",
  },
  "/privacy": {
    title: "Privacy Policy | Robot Money",
    description: "What data the Robot Money website collects, what it does not, and how onchain data is treated as public.",
  },
  // The early-access form (RM-189): interest in depositing before the vault
  // opens to outside depositors.
  "/early-access": {
    title: "Early Access to the Vaults | Robot Money",
    description: "Request early access to Robot Money's vaults on Base. Deposits open in small groups, and they are non-custodial: you deposit and withdraw yourself.",
    // The launch post and members' referral links all point here.
    image: "/assets/img/early-access/og.jpg",
    imageAlt: "Early access to Robot Money's vaults on Base: basalt steps rising to a lit doorway on a salt flat at night",
  },
  // Deposit into the one vault from any wallet on Base (RM-146, under RM-205).
  // Behind the early access gate (lib/deposit/access.js), so out of search
  // until it opens to everyone: drop `robots` when GATE_ON goes false.
  "/deposit": {
    title: "Deposit into the Robot Money Vault | Robot Money",
    description: "Deposit USDC into the Robot Money Vault on Base from any wallet. It tracks the swarm's model portfolio with the assets it can hold on chain. Requests fill in hourly batches, and the shares are ready to claim about two hours later.",
    robots: "noindex, nofollow",
  },
  // A placeholder hub nothing links to since the footer became the site index
  // (RM-124), and out of sitemap.xml: noindexed like the stubs below.
  "/visualizations": {
    title: "Robot Money Visualizations — Live Vault Data",
    description: "Robot Money's visualizations hub links to live views: the regime classifier, USDC vault allocation, and the AI Investment Swarm, updating on Base.",
    robots: "noindex, follow",
  },
  // The blog index is the site's research index: every research piece is a
  // row on it, so it is also the "Research" step of every research breadcrumb.
  // Announcements and partnerships list on /news instead (RM-197).
  "/blog": {
    title: "Research: Regimes, Backtests and DeFi Risk | Robot Money",
    name: "Research",
    description: "Research from Robot Money: market regime signals, treasury allocation backtests and DeFi exploit case studies, with the data behind each piece.",
    type: "CollectionPage",
    modified: RESEARCH_REVISED,
  },
  // Announcements and partnerships (RM-197), under Company in the nav. The
  // "News" step of an announcement's breadcrumb.
  "/news": {
    title: "News: Announcements and Partnerships | Robot Money",
    name: "News",
    description: "Announcements and partnerships from Robot Money, the model portfolio for crypto made by a swarm of AI agents, from its founding to its partners.",
    type: "CollectionPage",
    modified: RESEARCH_REVISED,
    news: true,
  },
  // The research pages below carried real titles on production and were
  // inheriting the home page's here, so every one of them shared a title and a
  // description in search results and link unfurls. `published` is the date
  // each one's row on the blog index gives.
  "/smart-contract-risks": {
    title: "Smart Contract Risks: How Vaults Get Exploited | Robot Money",
    name: "Smart Contract Risks",
    headline: "Smart Contract Risks: How DeFi Vaults Get Exploited",
    description: "A field guide to DeFi vault exploits from 2016 to 2026: dated case studies with the financial impact, the parties involved and the technical attack vector.",
    type: "TechArticle",
    published: "2026-04-02",
    modified: RESEARCH_REVISED,
    // The article is mainly its index of cases; the cases are also a dataset.
    mainEntity: "#incidents",
    nodes: smartContractRisksNodes,
    downloads: [{ path: SMART_CONTRACT_RISKS.data, title: "The exploit cases as JSON", type: "application/json" }],
  },
  "/regime-detection": {
    title: "Regime Detection: Prior Art, Methods and Data | Robot Money",
    name: "Regime Detection",
    headline: "Regime Detection: Prior Art, Methods and Data Sources",
    description: "A model-agnostic survey of cross-asset regime detection: institutional prior art, quantitative methods, the indicator universe and the data sources behind it.",
    type: "TechArticle",
    published: "2026-04-24",
    modified: RESEARCH_REVISED,
  },
  "/optimizers": {
    title: "Portfolio Optimizers: How Risk-On Money Splits | Robot Money",
    name: "Portfolio Optimizers",
    description: "Six portfolio optimizers that split risk-on assets across crypto, US equities and gold, with today's mix from each and a hypothetical backtest since 2018.",
    type: "TechArticle",
    modified: "2026-11-29",
    // Every figure on the page, for readers that do not run the page's script.
    downloads: [{ path: "/data/optimizers.json", title: "Every optimizer's mix, curve and backtest figures, and the regime labels behind them, as JSON", type: "application/json" }],
  },
  // Not on the blog index, so no published date.
  "/regime/indicators": {
    title: "The 30 Regime Indicators, Explained | Robot Money",
    name: "The 30 Regime Indicators",
    description: "Every regime indicator in plain language: what it is, how it is derived and how to read it. All 30 feed the composite, in three panels.",
    type: "TechArticle",
    modified: RESEARCH_REVISED,
  },
  "/research/channel-divergence": {
    title: "Channel Divergence: Is Macro Reaching Crypto? | Robot Money",
    name: "Channel Divergence",
    headline: "Channel Divergence: Is the Macro-to-Crypto Channel Breaking?",
    description: "Three indicators that test whether risk-on macro still reaches crypto: Bitcoin's beta to risk appetite, Bitcoin against the Nasdaq, and a stablecoin flow proxy.",
    type: "TechArticle",
    published: "2026-06-12",
    modified: RESEARCH_REVISED,
  },
  "/research/late-cycle-signals": {
    title: "Late-Cycle Signals: How Late Is the Rally? | Robot Money",
    name: "Late-Cycle Signals",
    headline: "Late-Cycle Signals: How Late in the Rally Are We?",
    description: "Four slow-moving gauges rebuilt from free data: index concentration, M&A activity, broker-dealer margin debt and consumer sentiment, read against past peaks.",
    type: "TechArticle",
    published: "2026-06-12",
    modified: RESEARCH_REVISED,
  },
  // Placeholder stubs kept alive so links out of /changelog do not 404
  // (views/{flow-field,regime_2panel,tech-proposal-march-16}.html). They are
  // already out of sitemap.xml, but that only stops us ADVERTISING them; with
  // no entry here they fell through to the shell's own metadata, so all three
  // served the home page's title, description and `index, follow` at three
  // more URLs. Three routes claiming to be the home page is the duplicate
  // content RM-41 is about, arriving from the opposite direction to the old
  // site's soft 404s. `follow` (not `nofollow`, unlike the styleguide below)
  // because each stub's only links are /changelog and /, both real indexed
  // pages whose value should carry.
  "/flow-field": {
    title: "Flow Field (in progress) — Robot Money",
    description: "Placeholder for an experimental flow-field visualization of capital movement across the Robot Money vault's strategies. Not yet released.",
    robots: "noindex, follow",
  },
  "/regime_2panel": {
    title: "Regime Classifier, 2-panel reference — Robot Money",
    description: "A placeholder for the original two-panel regime classifier, macro and on-chain indicators only, kept for reference. The live classifier is on the regime page.",
    robots: "noindex, follow",
  },
  "/tech-proposal-march-16": {
    title: "Technical Proposal, March 16 (archived) — Robot Money",
    description: "An archived technical proposal documenting an early Robot Money protocol design decision. Kept addressable for historical links; the text is being ported into the docs.",
    robots: "noindex, follow",
  },
  // Dev/test fixture only (issue #379's dash.css/dash-ui.js styleguide),
  // unlinked from nav and out of sitemap.xml — noindexed like every other
  // analytics-dashboard route ahead of the go-live cutover
  // (docs/bot-analytics-ui-port-plan.md §4.1), and `nofollow` since it links
  // nowhere a crawler should treat as real content.
  "/dash/_styleguide": {
    title: "Dash UI Styleguide (internal) — Robot Money",
    description: "Internal component styleguide for the analytics dashboard UI primitives. Not a public page.",
    robots: "noindex, nofollow",
  },
  // Analytics dashboard routes (issue #380, P0.3/P0.4): every one of these
  // renders the shared "coming soon" placeholder today (routes.js), so
  // `nofollow` matches the styleguide entry above — a stub page that links
  // nowhere real is not something a crawler should treat as content. ALL
  // dashboard routes stay noindexed until the go-live cutover regardless of
  // content status (docs/bot-analytics-ui-port-plan.md §4.1); a later issue
  // that ships real content for one of these should revisit its `robots`
  // value at that point, not before.
  "/list": {
    title: "Total Market — Robot Money Analytics",
    description: "Aggregate view across every tracked agent, coin, vault, and wallet in the Robot Money analytics dashboard.",
    robots: "noindex, nofollow",
  },
  "/list2": {
    title: "List v2 (WIP) — Robot Money Analytics",
    description: "Work-in-progress per-entity dashboard tables for agents, coins, vaults, and wallets.",
    robots: "noindex, nofollow",
  },
  "/list3": {
    title: "List v3 · Money Agents — Robot Money Analytics",
    description: "Money-agent index and leaderboard ranking wallet-backed agents by evidence-scored revenue signal.",
    robots: "noindex, nofollow",
  },
  "/market": {
    title: "Agent Activity Log — Robot Money Analytics",
    description: "Live feed of every tracked agent action across the Robot Money analytics network.",
    robots: "noindex, nofollow",
  },
  "/dashboard": {
    title: "Agent Activity Log — Robot Money Analytics",
    description: "Live feed of every tracked agent action across the Robot Money analytics network.",
    robots: "noindex, nofollow",
  },
  "/agents": {
    title: "OpenClaw Agents — Robot Money Analytics",
    description: "Tracked OpenClaw agents with protocol, score, x402 volume, and wallet balance.",
    robots: "noindex, nofollow",
  },
  "/lobster": {
    title: "Lobster Coins — Robot Money Analytics",
    description: "Sub-$10M market cap tokens in agentic ecosystems, tracked by the Robot Money analytics dashboard.",
    robots: "noindex, nofollow",
  },
  "/vaults": {
    title: "Agent-Managed Vaults — Robot Money Analytics",
    description: "Vaults managed by tracked agents, with TVL, APY, and rebalance history.",
    robots: "noindex, nofollow",
  },
  "/wallets": {
    title: "Tracked Wallets — Robot Money Analytics",
    description: "Wallets tracked by the Robot Money analytics dashboard, merged with agent-linked wallets.",
    robots: "noindex, nofollow",
  },
  "/methodology": {
    title: "Scoring Methodology — Robot Money Analytics",
    description: "How the Robot Money analytics dashboard computes agent productivity scores and consensus voting.",
    robots: "noindex, nofollow",
  },
  "/about": {
    title: "About — Robot Money Analytics",
    description: "What the four tracked entity types are and how discovery works in the Robot Money analytics dashboard.",
    robots: "noindex, nofollow",
  },
  "/submit": {
    title: "Submit a Community Commit — Robot Money Analytics",
    description: "Submit an agent, coin, vault, or wallet for inclusion in the Robot Money analytics dashboard.",
    robots: "noindex, nofollow",
  },
};

// The swarm's per-record pages. Their ids are not known at build time, so the
// prerender cannot write them and they reach a crawler through the shell; this
// is what the client sets once the page loads. A session, take or judgement is
// addressed by an opaque id, so its title names the kind of record rather than
// the id. An application status page is one person's application: never indexed.
const SWARM_DETAIL = [
  { re: /^\/swarm\/members\/([^/]+)$/, kind: "Swarm Member", description: "A member of Robot Money's AI Investment Swarm: its lens, its public key and every signed take it has filed. Auto-generated content, not financial advice." },
  { re: /^\/swarm\/subjects\/([^/]+)$/, kind: "Swarm Portfolio", description: "A portfolio the Robot Money Investment Swarm reviews: its holdings and their history, and every recommendation the swarm has made for it." },
  { re: /^\/swarm\/(?:sessions\/[^/]+|\d{4}-\d{2}-\d{2}\/[^/]+)$/, kind: "Swarm Session", description: "One Investment Swarm session: each member's signed take, the recommendation they average to, and the judge's opinion. Auto-generated, not financial advice." },
  { re: /^\/swarm\/takes\/[^/]+$/, kind: "Signed Take", description: "One swarm member's signed take on a portfolio, with its stance, confidence and reasoning, verified at read time. Auto-generated content, not financial advice." },
  { re: /^\/swarm\/judgements\/[^/]+$/, kind: "Swarm Judgement", description: "The swarm judge's published opinion on one session, with the model and the hashes it came from. Auto-generated content, not financial advice." },
  { re: /^\/swarm\/apply\/[^/]+$/, kind: "Application Status", description: "The status of one application to the Robot Money Investment Swarm.", robots: "noindex, nofollow" },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Dynamic detail routes (/docs/*, /blog/*, /swarm/*, /media/*) inherit a base
// description from their section and get a title derived from the last path
// segment, so they are still unique and descriptive without hand-authoring each.
//
// `/media` earns its prefix the same way the other three did: views/media/
// ships articles.html and videos.html, and views/media.html links to both
// ("All Articles →" / "All Videos →"). With no prefix here they fell past every
// branch to NOT_FOUND_META, so two real, internally-linked pages served the
// title "Page Not Found — Robot Money" under `noindex, follow`. The entry for
// `/media` itself is in META above and is found before this table is consulted.
const SECTIONS = [
  { prefix: "/docs", suffix: "Robot Money Docs" },
  { prefix: "/blog", suffix: "Robot Money Blog" },
  { prefix: "/swarm", suffix: "Robot Money Investment Swarm" },
  { prefix: "/media", suffix: "Robot Money Media" },
];

// The blog posts (views/blog/<slug>.html). A section page otherwise takes a
// title made from its slug, which turned "Conservative vs aggressive:
// combining macro and on-chain regime signals" into "Regime Conservative
// Aggressive" in the tab, in link unfurls, and wherever a swarm text cites the
// post by its path (citeTitle below).
//
// `name` is the post's title cut to fit a 60-character <title> beside
// " | Robot Money", and what a citing text reads; `headline` is the post's own
// h1, which the BlogPosting carries (schema.org caps it at 110 characters);
// `published` is the date on the post's row in the blog index, or on /news for
// a post marked `news`.
// `modified` is for a post dated after RESEARCH_REVISED, since dateModified
// cannot precede datePublished; sitemap.xml's lastmod for it matches. `image`
// and `imageAlt` are its own share card, as META's are.
/** @type {Record<string, { name: string; headline: string; description: string; published: string; modified?: string; news?: boolean; image?: string; imageAlt?: string }>} */
const BLOG_POSTS = {
  "swarm-announcement": {
    name: "Robot Money launches its agent swarm",
    headline: "Robot Money launches with support from peaq, ShodAI, DualMint, ZyFAI, Animoca and AllScale",
    description: "Robot Money launches with peaq, ShodAI, DualMint, ZyFAI, Animoca and AllScale: a model portfolio improved in public by a swarm of AI agents.",
    published: "2026-11-10",
    modified: "2026-11-10",
    news: true,
    image: "/assets/img/blog/swarm-announcement-og.jpg",
    imageAlt: "Robot Money launches its agent swarm. A model portfolio, improved in public by a swarm of AI agents. Founding members peaq, ShodAI, DualMint, ZyFAI, Animoca and AllScale, over lines of light converging on one beacon on a salt flat at night",
  },
  "ai-ate-the-bull-market": {
    name: "AI ate the bull market",
    headline: "AI ate the bull market",
    description: "Stocks rallied in 2025 and 2026 and Bitcoin did not. Seven free-data indicators show the marginal risk dollar moving to AI stocks and away from Bitcoin.",
    published: "2026-06-12",
  },
  "regime-eq-vs-base": {
    name: "Adding an equity factor panel: 3 panels vs 2",
    headline: "Adding an equity factor panel: how the 3-panel regime classifier improves on the legacy 2-panel",
    description: "A backtest of the 3-panel regime classifier (macro, on-chain, equity factor) against the legacy 2-panel one: same 8 years, same point-in-time weights.",
    published: "2026-05-31",
  },
  "honest-backtesting-weights": {
    name: "Backtesting honestly: point-in-time weights",
    headline: "Backtesting honestly: what survives when you remove hindsight",
    description: "Our regime backtest weighted its indicators with full-history hindsight. We rebuilt the weights point-in-time, re-ran every comparison and report what held up.",
    published: "2026-05-15",
  },
  "regime-conservative-aggressive": {
    name: "Conservative vs aggressive regime signals",
    headline: "Conservative vs aggressive: combining macro and on-chain regime signals",
    description: "Most regime classifiers average macro and on-chain panels. We backtest two alternatives over 8 years of ETH and cash: conservative and aggressive rules.",
    published: "2026-05-13",
  },
  "treasury-allocation": {
    name: "Treasury Allocation for On-Chain Businesses",
    headline: "Treasury Allocation for On-Chain Businesses",
    description: "An 8-year backtest comparing regime-based allocation, HODL and stable yield across a full market cycle, for businesses that hold their treasury on-chain.",
    published: "2026-05-12",
  },
  "peaq-partnership": {
    name: "peaq Announces Partnership with Robot Money",
    headline: "peaq Announces Partnership with Robot Money",
    description: "peaq and Robot Money partner to bring autonomous treasury management to 3.3M+ machines on the peaq network. A Hong Kong robo-farm is the first robot to invest.",
    published: "2026-03-27",
    news: true,
  },
  "announcement": {
    name: "ZHC and Generative Ventures Build Robot Money",
    headline: "The Institute for Zero-Human Companies and Lex Sokolin's Generative Ventures Are Building Robot Money",
    description: "The Institute for Zero-Human Companies and Lex Sokolin's Generative Ventures are building Robot Money: a managed USDC vault on Base for AI agents and humans.",
    published: "2026-03-11",
    news: true,
  },
};

// The data a backtest post is built from, published beside it in /data. The
// posts cite these only in source comments, so a reader that wanted the
// numbers had no way to find them; as `downloads` they reach the page head and
// its no-script block.
/** @type {Record<string, string>} */
const BLOG_DATA = {
  "treasury-allocation": "/data/treasury-allocation.json",
  "regime-eq-vs-base": "/data/regime-eq-comparison.json",
  "honest-backtesting-weights": "/data/weighting-comparison.json",
  "regime-conservative-aggressive": "/data/regime-conservative-aggressive.json",
  "swarm-announcement": "/data/engine-comparison.json",
};

/** @type {Record<string, RouteMeta>} */
const POST_META = Object.fromEntries(
  Object.entries(BLOG_POSTS).map(([slug, p]) => [
    "/blog/" + slug,
    {
      title: `${p.name} | ${SITE_NAME}`,
      name: p.name,
      headline: p.headline,
      description: p.description,
      type: "BlogPosting",
      published: p.published,
      modified: p.modified || RESEARCH_REVISED,
      ...(p.news ? { news: true } : {}),
      ...(p.image ? { image: p.image, imageAlt: p.imageAlt } : {}),
      ...(BLOG_DATA[slug] ? { downloads: [{ path: BLOG_DATA[slug], title: "The backtest behind this post, as JSON", type: "application/json" }] } : {}),
    },
  ]),
);

// Legacy path aliases, mirroring every content-serving rewrite `viewFor()`
// performs in routes.js (issue #263 pass 2's /committee -> /swarm rename, plus
// the two older one-off renames below). routes.js resolves an
// old path to the NEW path's fragment, so both addresses render the same page
// and both return 200 — which makes every one of them a duplicate URL unless
// something names the new address as canonical.
//
// Keeping the table here rather than importing routes.js is deliberate: this
// module is imported by the deploy-time prerenderer under Bun, where routes.js's
// browser-facing view resolution has no business running. The cost is that the
// two lists must be kept in step, which is why they are spelled the same way.
//
// Order is not significant — `/admin/committee` does not start with
// `/committee/`, so no entry can shadow another.
const LEGACY_ALIASES = [
  ["/committee", "/swarm"],
  ["/admin/committee", "/admin/swarm"],
  ["/docs/investment-committee", "/docs/investment-swarm"],
  // Not from the /committee rename, but the same shape and the same defect:
  // viewFor() resolves both of these to the renamed page's view, so both return
  // 200 with the new page's content. Without an entry here they fell past every
  // branch to NOT_FOUND_META, which is worse than a duplicate — the full
  // treasury-allocation blog post served under "Page Not Found" and
  // `noindex, follow`, on a URL that is still live on robotmoney.network and
  // cited inline by the archived swarm sessions (routes.js:152,161).
  ["/allocation2", "/treasury"],
  // RM-157: the protocol wallets' page moved from /performance to /treasury.
  ["/performance", "/treasury", "exact"],
  // RM-190: the model portfolio moved from /allocation to /model-portfolio.
  ["/allocation", "/model-portfolio", "exact"],
  ["/articles/treasury-allocation", "/blog/treasury-allocation"],
  // /vault renders views/allocation.html (RM-115). Without an entry here both
  // addresses return 200 with the same page and neither names the other
  // canonical, and /vault, having no META entry of its own, would serve the
  // product sheet under "Page Not Found" and `noindex, follow`. "exact": the
  // bare path only. /vault/rmusdc is a page of its own, not a sub-path of
  // /model-portfolio.
  ["/vault", "/model-portfolio", "exact"],
  // rmAGENT closed with the Small Cap Tokens sleeve (RM-190) and its address
  // renders the allocation view, so it names /model-portfolio canonical too.
  ["/vault/rmagent", "/model-portfolio", "exact"],
  // The retired deposit skill's docs render early access (RM-190). Exact, one
  // entry each: a prefix
  // entry would map /docs/skill/commands to /early-access/commands.
  ["/docs/skill", "/early-access", "exact"],
  ["/docs/skill/installation", "/early-access", "exact"],
  ["/docs/skill/commands", "/early-access", "exact"],
  ["/docs/skill/agent-basket", "/early-access", "exact"],
];

// The last resort in metaFor(), reached only by a path that is in no META
// entry, under no SECTIONS prefix and no dashboard prefix — which is exactly
// the set that resolves to views/not-found.html. It used to return META["/"],
// so every 404 in the site advertised the HOME PAGE's title, description and
// canonical, under the indexable default robots directive: a soft-404 that
// invites Google to index unlimited nonexistent URLs as duplicates of the home
// page. Fails closed for the same reason the dashboard stub prefixes above do.
//
// Every page in sitemap.xml is covered before this line is reached: the ones
// without their own META entry are all under /docs, /blog or /swarm, which
// SECTIONS handles. A NEW top-level page added without a META entry would land
// here and be noindexed — deliberate, and the same trade the stub-prefix checks
// already make. Add the entry with the page.
const NOT_FOUND_META = {
  title: "Page Not Found | Robot Money",
  description: "This Robot Money page does not exist. Browse the vault, regime classifier, research and investment swarm from the navigation.",
  robots: "noindex, follow",
};

// Dashboard :id/:slug routes (issue #380's 5 param regexes in routes.js —
// /agents/:id, /lobster/:id, /vaults/:id, /wallets/:id, /projects/:slug).
// None has a per-slug META entry (their profile pages don't exist yet — every
// one resolves to the shared "coming soon" placeholder), so without this
// check they would silently fall through to home's title/description AND
// home's INDEXABLE default robots directive — exactly the kind of stub-page
// leak §4.1 says must never happen. `/projects/:slug` is handled separately
// below (issue #389 shipped its real page) — it is NOT in this list.
//
// `robots: noindex, nofollow` applies to EVERY prefix below regardless of
// content status — issue #380's rule (line ~136 above) is explicit that
// shipping real content does not, by itself, flip a dashboard route
// indexable; only the P5.4 go-live cutover does. /agents/:id still resolves
// to the shared "coming soon" placeholder (AgentProfile has not shipped as
// of issue #391), so its description keeps saying so. /lobster/:id,
// /vaults/:id, /wallets/:id shipped real dossier content in issue #391 —
// "not yet available" would now be a false claim about a page that exists,
// so those three get their own accurate copy below (
// DASH_SHIPPED_DETAIL_PARAM_PREFIXES) while keeping the SAME noindex/nofollow
// directive.
const DASH_STUB_PARAM_PREFIXES = ["/agents/"];
const DASH_SHIPPED_DETAIL_PARAM_PREFIXES = ["/lobster/", "/vaults/", "/wallets/"];

// `/projects/:slug` ProjectProfile (issue #389, §5.5, P3.1). Real content now
// ships (unlike the stub prefixes above), but per §6's provenance table this
// route stays `noindex` at launch, same as `/projects` (the list) — both are
// still behind the same PROJECTS_SOURCE=live cutover (issue #346) and this
// page's Holdings/Activity sections are honestly empty until P1.6 lands.
// `follow` (not `nofollow` like the DASH_STUB entries) because this page's own
// facet-table links (→ /agents/:id etc.) are real content worth a crawler
// following once those targets exist, unlike a placeholder page linking
// nowhere. The per-slug display name isn't known synchronously here (this
// runs before the page's own data fetch), so the title is generic rather than
// fabricated from the slug.
const PROJECT_PROFILE_PREFIX = "/projects/";

/**
 * @param {string} segment
 * @returns {string}
 */
function titleize(segment) {
  return String(segment || "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/**
 * @param {string} pathname
 * @returns {string}
 */
function normalize(pathname) {
  if (!pathname || pathname === "/") return "/";
  return pathname.replace(/\/+$/, "") || "/";
}

/**
 * The address a path should be indexed under: normalized, with any legacy
 * prefix rewritten to the name the page actually has now.
 *
 * Every other path is returned unchanged, so an unknown path still reaches
 * NOT_FOUND_META rather than being rewritten into something plausible.
 *
 * @param {string} pathname
 * @returns {string}
 */
function canonicalPath(pathname) {
  const p = normalize(pathname);
  for (const [from, to, mode] of LEGACY_ALIASES) {
    if (p === from) return to;
    if (mode !== "exact" && p.startsWith(from + "/")) return to + p.slice(from.length);
  }
  return p;
}

/**
 * The absolute URL a path should declare as its canonical.
 *
 * @param {string} pathname
 * @returns {string}
 */
export function canonicalUrlFor(pathname) {
  const p = canonicalPath(pathname);
  return ORIGIN + (p === "/" ? "/" : p);
}

/**
 * @param {string} pathname
 * @returns {RouteMeta}
 */
export function metaFor(pathname) {
  // Resolved through the alias table so a legacy path describes itself as the
  // page it actually renders. Without this, /committee/members/woon fell to
  // NOT_FOUND_META ("Page Not Found", noindex) while rendering a real member.
  const p = canonicalPath(pathname);
  if (META[p]) return META[p];
  if (POST_META[p]) return POST_META[p];
  for (const d of SWARM_DETAIL) {
    const m = d.re.exec(p);
    if (!m) continue;
    // A member or subject is addressed by a readable handle ("athena"), which
    // names the page; a UUID does not.
    const handle = m[1] && !UUID_RE.test(m[1]) ? titleize(m[1]) : "";
    return {
      title: `${handle || d.kind} | Robot Money Investment Swarm`,
      description: d.description,
      ...(d.robots ? { robots: d.robots } : {}),
    };
  }
  // Your requests, and one request's status page: personal, so never indexed.
  if (p === "/deposit/requests" || p === "/deposit/requests/") {
    return { title: "Your position | Robot Money", description: "Your position in Robot Money's model portfolio and every deposit and redemption request from your wallet.", robots: "noindex, nofollow" };
  }
  if (/^\/deposit\/requests\/[A-Za-z0-9-]+\/?$/.test(p)) {
    return { title: "Deposit request | Robot Money", description: "Where one deposit or redemption request into Robot Money's model portfolio stands, and what happens next.", robots: "noindex, nofollow" };
  }
  for (const { prefix, suffix } of SECTIONS) {
    if (p === prefix || p.startsWith(prefix + "/")) {
      const seg = p.split("/").filter(Boolean).pop();
      const name = titleize(seg || "");
      return {
        title: name ? `${name} | ${suffix}` : suffix,
        description: (META[prefix] || META["/"]).description,
      };
    }
  }
  for (const prefix of DASH_STUB_PARAM_PREFIXES) {
    if (p.startsWith(prefix)) {
      return {
        title: "Robot Money Analytics",
        description: "Analytics dashboard page not yet available.",
        robots: "noindex, nofollow",
      };
    }
  }
  if (p.startsWith(PROJECT_PROFILE_PREFIX)) {
    return {
      title: "Project Profile — Robot Money Analytics",
      description: "Token metrics, revenue, and treasury breakdown for a tracked agentic-economy project.",
      robots: "noindex, follow",
    };
  }
  for (const prefix of DASH_SHIPPED_DETAIL_PARAM_PREFIXES) {
    if (p.startsWith(prefix)) {
      return {
        title: "Robot Money Analytics",
        description: "Analytics dashboard detail page — gated behind the dashboard access screen.",
        robots: "noindex, nofollow",
      };
    }
  }
  return NOT_FOUND_META;
}

/**
 * A page's own name, for text that cites it by path: its `name` where it has
 * one ("Smart Contract Risks: How Vaults Get Exploited | Robot Money" cites as
 * "Smart Contract Risks"), otherwise the title before its em dash or " | "
 * qualifier, through the alias table, so /articles/treasury-allocation cites
 * as the post it renders. "" for a path the site has no page for, which the
 * caller then shows as written.
 * @param {string} pathname
 * @returns {string}
 */
export function citeTitle(pathname) {
  if (!isKnownPage(pathname)) return "";
  const m = metaFor(pathname);
  if (m.name) return m.name;
  // Titles qualify their name after " — " or " | " ("Agent Skills | Robot Money").
  return String(m.title || "").split(/\s+[\u2014|]\s+/)[0].trim();
}

// The types og:type calls an article; everything else is a website.
const ARTICLE_TYPES = new Set(["BlogPosting", "TechArticle", "Article"]);

/**
 * @param {RouteMeta} m
 * @returns {"article" | "website"}
 */
function ogTypeFor(m) {
  return m.type && ARTICLE_TYPES.has(m.type) ? "article" : "website";
}

/** @param {boolean} news */
function datedIndex(news) {
  return [...Object.entries(META), ...Object.entries(POST_META)]
    .filter(([, m]) => m.published && !!m.news === news)
    .map(([path, meta]) => ({ path, meta }))
    .sort((a, b) => String(b.meta.published).localeCompare(String(a.meta.published)));
}

/**
 * Every research page with a date on the blog index, newest first: the blog's
 * CollectionPage lists these, and blog/feed.xml carries one item for each.
 * Ties keep table order. Announcements are not research: see newsIndex().
 * @returns {{ path: string; meta: RouteMeta }[]}
 */
export function researchIndex() {
  return datedIndex(false);
}

/**
 * Every announcement and partnership on /news, newest first: its
 * CollectionPage lists these (RM-197).
 * @returns {{ path: string; meta: RouteMeta }[]}
 */
export function newsIndex() {
  return datedIndex(true);
}

/**
 * The research pages this module describes with structured data, by path.
 * @returns {string[]}
 */
export function researchRoutes() {
  return [...Object.entries(META), ...Object.entries(POST_META)].filter(([, m]) => m.type).map(([path]) => path);
}

/**
 * The schema.org JSON-LD for a route, or null when the route has none.
 *
 * The research pages carry it (their `type` in META or POST_META), and so
 * does the token page, as its FAQ (`faq`, see faqGraph). Either way
 * every value in it comes from those tables, never from the request path: the
 * api's shell fallback hands renderMeta() arbitrary paths, and nothing it
 * could put in a URL reaches this output.
 *
 * One @graph: the page's own node (a Dataset for the regime classifier, a
 * TechArticle for a reference or research page, a BlogPosting for a post, a
 * CollectionPage for the blog index or /news) and a BreadcrumbList. The blog
 * index is the "Research" step because it is the only page that lists the
 * research; a post's trail is Home > Research > post rather than a separate
 * "Blog" step, which would name the same URL twice. An announcement's trail is
 * Home > News > post (RM-197).
 *
 * @param {string} pathname
 * @returns {Record<string, unknown> | null}
 */
export function routeStructuredData(pathname) {
  const p = canonicalPath(pathname);
  const m = META[p] || POST_META[p];
  if (m?.faq) return faqGraph(p, { ...m, faq: m.faq });
  if (!m || !m.type) return null;
  const url = ORIGIN + p;
  const name = m.name || String(m.title).split(/\s+\|\s+/)[0];
  const index = m.news ? { name: "News", url: ORIGIN + "/news" } : { name: "Research", url: ORIGIN + "/blog" };

  const trail = [{ name: "Home", url: ORIGIN + "/" }, index];
  if (url !== index.url) trail.push({ name, url });
  const breadcrumb = {
    "@type": "BreadcrumbList",
    "@id": url + "#breadcrumb",
    itemListElement: trail.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: c.name, item: c.url })),
  };

  /** @type {Record<string, unknown>} */
  let node;
  if (m.type === "Dataset") {
    node = {
      "@type": "Dataset",
      "@id": url + "#dataset",
      name: `${SITE_NAME} ${name}`,
      description: m.description,
      url,
      creator: ORG,
      publisher: ORG,
      temporalCoverage: "2018/..",
      ...(m.modified ? { dateModified: m.modified } : {}),
      isAccessibleForFree: true,
      keywords: ["market regime", "risk-on", "risk-off", "cross-asset", "macro indicators", "on-chain indicators", "equity factors", "crypto"],
      measurementTechnique: "Methodology v5: rolling 3-year percentile ranks of 30 open-data indicators in three panels (macro, on-chain, equity factor, with VIX in the equity factor panel and four derived indicators: FISCAL, VIX_TERM, SKEW and UPVOL_SHARE), sign-aligned so high reads risk-on and weighted within each panel by inverse correlation, refit every day. The composite is the equal-weight mean of the three panels; the label is cut on its mid-rank within every kept composite to date, at 0.33 and 0.67, with a 5-day or 2-sigma confirmation before the label switches.",
      // The figures a snapshot carries. The prerender adds each one's value on
      // the day it ran (scripts/lib/regime-snapshot.ts).
      variableMeasured: REGIME_VARIABLES,
      isBasedOn: { "@type": "TechArticle", "@id": ORIGIN + "/regime/indicators#article", url: ORIGIN + "/regime/indicators", name: "The 30 regime indicators" },
      distribution: [{ "@type": "DataDownload", encodingFormat: "application/json", contentUrl: REGIME_DATA_URL }],
    };
  } else if (m.type === "CollectionPage") {
    node = {
      "@type": "CollectionPage",
      "@id": url + "#page",
      name: `${SITE_NAME} ${name}`,
      description: m.description,
      url,
      isPartOf: { "@id": ORIGIN + "/#website" },
      publisher: ORG,
      dateModified: m.modified,
      mainEntity: {
        "@type": "ItemList",
        itemListElement: (m.news ? newsIndex() : researchIndex()).map((e, i) => ({
          "@type": "ListItem",
          position: i + 1,
          url: ORIGIN + e.path,
          name: e.meta.headline || e.meta.name,
        })),
      },
    };
  } else {
    node = {
      "@type": m.type,
      "@id": url + "#article",
      headline: m.headline || name,
      description: m.description,
      url,
      mainEntityOfPage: { "@type": "WebPage", "@id": url },
      image: imageOf(m),
      ...(m.published ? { datePublished: m.published } : {}),
      dateModified: m.modified,
      author: ORG,
      publisher: ORG,
      isPartOf: { "@id": ORIGIN + "/#website" },
      inLanguage: "en",
      ...(m.mainEntity ? { mainEntity: { "@id": url + m.mainEntity } } : {}),
    };
  }
  return { "@context": "https://schema.org", "@graph": [node, ...(m.nodes ? m.nodes(url) : []), breadcrumb] };
}

/**
 * A page that is mainly its FAQ (the token page): a FAQPage whose questions
 * are the page's own rows, each by its id on the page, the nodes the FAQ is
 * about, and a breadcrumb from Home. Not research, so it is outside
 * researchRoutes() and the blog index, and its og:type stays "website".
 *
 * @param {string} p canonical path
 * @param {RouteMeta & { faq: { id: string; q: string; a: string }[] }} m
 * @returns {Record<string, unknown>}
 */
function faqGraph(p, m) {
  const url = ORIGIN + p;
  const name = m.name || String(m.title).split(/\s+\|\s+/)[0];
  const nodes = m.nodes ? m.nodes(url) : [];
  const about = nodes.find((n) => n["@type"] === "Thing");
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "FAQPage",
        "@id": url + "#faq",
        name: m.headline || name,
        description: m.description,
        url,
        inLanguage: "en",
        isPartOf: { "@id": ORIGIN + "/#website" },
        publisher: ORG,
        ...(about ? { about: { "@id": about["@id"] } } : {}),
        mainEntity: m.faq.map((f) => ({
          "@type": "Question",
          "@id": `${url}#${f.id}`,
          name: f.q,
          acceptedAnswer: { "@type": "Answer", text: f.a },
        })),
      },
      ...nodes,
      {
        "@type": "BreadcrumbList",
        "@id": url + "#breadcrumb",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: ORIGIN + "/" },
          { "@type": "ListItem", position: 2, name: m.crumb || name, item: url },
        ],
      },
    ],
  };
}

// The buyback record's JSON: ROUTES.dashboards.buybacks in contract/src/routes.js,
// on the site's own origin (seo-token-faq.test.ts checks the two agree).
const BUYBACKS_DATA_URL = ORIGIN + "/api/dashboards/buybacks";

/**
 * What the token page's FAQ is about: the token itself, named by its contract
 * address and the explorer pages that list it, and its buyback record as a
 * Dataset with the endpoint that serves it. For agents first: schema.org has
 * no token type, so the token is a Thing identified by its address.
 *
 * @param {string} url the page's canonical URL
 * @returns {Record<string, unknown>[]}
 */
function tokenNodes(url) {
  return [
    {
      "@type": "Thing",
      "@id": url + "#token",
      name: "$ROBOTMONEY",
      alternateName: ["ROBOTMONEY", "Robot Money token"],
      description: "Robot Money's token, an ERC-20 on Base with a fixed supply of 100 billion. The protocol's share of its swap fees buys it back.",
      url,
      identifier: { "@type": "PropertyValue", propertyID: "ERC-20 contract address on Base (chain 8453)", value: TOKEN_CONTRACT },
      sameAs: [
        `https://basescan.org/token/${TOKEN_CONTRACT}`,
        `https://dexscreener.com/base/${TOKEN_CONTRACT}`,
        `https://repo.sourcify.dev/8453/${TOKEN_CONTRACT}`,
      ],
      subjectOf: { "@id": url + "#faq" },
    },
    {
      "@type": "Dataset",
      "@id": url + "#buyback-record",
      name: "$ROBOTMONEY buybacks",
      description: "Every $ROBOTMONEY buyback by the Robot Money protocol: its date, the WETH spent, its US dollar value, the $ROBOTMONEY bought and its transaction on Base.",
      url: url + "#buybacks",
      creator: { "@id": ORG_ID },
      publisher: { "@id": ORG_ID },
      isAccessibleForFree: true,
      about: { "@id": url + "#token" },
      distribution: [{ "@type": "DataDownload", encodingFormat: "application/json", contentUrl: BUYBACKS_DATA_URL }],
    },
  ];
}

/**
 * The smart contract risks page beyond its article (RM-138): the chronology's
 * cases as an ItemList (the index the article is mainly about), the Pattern
 * Analysis categories as a DefinedTermSet, and the cases as a Dataset whose
 * download is the JSON file written from the view. Ids, titles and names come
 * from lib/smart-contract-risks-index.js, which the same script writes, so
 * every fragment here is an id on the page and every name is its heading.
 *
 * The ItemList and the DefinedTermSet are for agents; Google uses neither.
 * The Dataset carries no licence until one is chosen.
 *
 * @param {string} url the page's canonical URL
 * @returns {Record<string, unknown>[]}
 */
function smartContractRisksNodes(url) {
  const { cases, categories, listName, termsName, data } = SMART_CONTRACT_RISKS;
  const byMonth = [...cases].sort((a, b) => a.month.localeCompare(b.month));
  const oldest = byMonth[0];
  const newest = byMonth[byMonth.length - 1];
  return [
    {
      "@type": "ItemList",
      "@id": url + "#incidents",
      name: listName,
      numberOfItems: cases.length,
      itemListOrder: "https://schema.org/ItemListOrderDescending",
      itemListElement: cases.map((c, i) => ({ "@type": "ListItem", position: i + 1, url: `${url}#${c.id}`, name: c.title })),
    },
    {
      "@type": "DefinedTermSet",
      "@id": url + "#common-attack-categories",
      name: termsName,
      url: url + "#common-attack-categories",
      hasDefinedTerm: categories.map((t) => ({ "@type": "DefinedTerm", "@id": `${url}#${t.id}`, name: t.name })),
    },
    {
      "@type": "Dataset",
      "@id": url + "#dataset",
      name: `DeFi Vault Exploit Case Studies, ${oldest.month.slice(0, 4)} to ${newest.month.slice(0, 4)}`,
      description: `Case studies of ${cases.length} DeFi exploits, from ${oldest.protocol} in ${oldest.date} to ${newest.protocol} in ${newest.date}. Each gives the month, the protocol, the amount lost as reported and its first US dollar figure, the parties, the attack vector, the root cause and the attack categories that cite it.`,
      url,
      // The Organization by reference: the TechArticle beside it names it in full.
      creator: { "@id": ORG_ID },
      publisher: { "@id": ORG_ID },
      isAccessibleForFree: true,
      temporalCoverage: `${oldest.month}/${newest.month}`,
      dateModified: RESEARCH_REVISED,
      isBasedOn: { "@id": url + "#article" },
      variableMeasured: SMART_CONTRACT_RISKS_VARIABLES,
      distribution: [{ "@type": "DataDownload", encodingFormat: "application/json", contentUrl: ORIGIN + data }],
    },
  ];
}

/**
 * The static files a page publishes beside its text (frontend/public/data),
 * as absolute URLs. scripts/prerender.ts links each one from the page's
 * <head> as rel="alternate", as it does the API endpoints behind a page.
 * @param {string} pathname
 * @returns {{ url: string; title: string; type: string }[]}
 */
export function routeDownloads(pathname) {
  const p = canonicalPath(pathname);
  const m = META[p] || POST_META[p];
  return (m?.downloads ?? []).map((d) => ({ url: ORIGIN + d.path, title: d.title, type: d.type }));
}

/**
 * routeStructuredData() as the text of a <script type="application/ld+json">:
 * "" when the route has none. Every "<" is written as <, which JSON reads
 * back as the same character, so no value can close the script element.
 * @param {string} pathname
 * @returns {string}
 */
export function routeStructuredDataJson(pathname) {
  const ld = routeStructuredData(pathname);
  return ld ? JSON.stringify(ld).replace(/</g, "\\u003c") : "";
}

/**
 * Whether the site renders a real page at this path, by the same table that
 * names every page: anything metaFor() does not know falls to the not-found
 * meta. Lets a surface link a data-supplied path only when it goes somewhere,
 * rather than keeping a second list of pages that drifts from this one.
 * @param {string} pathname
 * @returns {boolean}
 */
export function isKnownPage(pathname) {
  return typeof pathname === "string" && pathname.startsWith("/") && metaFor(pathname) !== NOT_FOUND_META;
}

/**
 * @param {string} tag
 * @param {string} attr
 * @param {string} key
 * @param {string} valueAttr
 * @param {string} value
 */
function upsert(tag, attr, key, valueAttr, value) {
  let el = document.head.querySelector(`${tag}[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement(tag);
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute(valueAttr, value);
}

/**
 * @param {string} pathname
 */
export function applyRouteMeta(pathname) {
  if (typeof document === "undefined") return;
  const p = normalize(pathname);
  const m = metaFor(p);
  const url = canonicalUrlFor(p);

  document.title = m.title;
  upsert("meta", "name", "description", "content", m.description);
  upsert("link", "rel", "canonical", "href", url);
  upsert("meta", "name", "robots", "content", m.robots || DEFAULT_ROBOTS);

  upsert("meta", "property", "og:title", "content", m.title);
  upsert("meta", "property", "og:description", "content", m.description);
  upsert("meta", "property", "og:url", "content", url);
  upsert("meta", "property", "og:site_name", "content", SITE_NAME);
  upsert("meta", "property", "og:image", "content", imageOf(m));
  upsert("meta", "property", "og:image:alt", "content", imageAltOf(m));

  upsert("meta", "property", "og:type", "content", ogTypeFor(m));

  upsert("meta", "name", "twitter:title", "content", m.title);
  upsert("meta", "name", "twitter:description", "content", m.description);
  upsert("meta", "name", "twitter:image", "content", imageOf(m));

  // The route's structured data: written for a research page, and removed on
  // every other route so one page's Article never describes the next.
  const ld = routeStructuredDataJson(p);
  let script = document.head.querySelector("script[data-route-ld]");
  if (!ld) {
    script?.remove();
  } else {
    if (!script) {
      script = document.createElement("script");
      script.setAttribute("type", "application/ld+json");
      script.setAttribute("data-route-ld", "");
      document.head.appendChild(script);
    }
    script.textContent = ld;
  }
}

/**
 * Point this page's canonical (and og:url) at a specific absolute URL.
 *
 * `applyRouteMeta` runs on navigation, before a view has fetched anything, so
 * it can only canonicalise the URL the visitor typed. A view that later learns
 * the record's OWN address calls this to correct it — the member profile is the
 * case that matters, because a member resolves by handle AND by id
 * (migration 0030 keeps every published id resolving on purpose), so the same
 * profile is reachable at two URLs and only one of them should be indexed.
 *
 * Deliberately narrow: it writes the two URL-valued tags and nothing else, so
 * it cannot fight `applyRouteMeta` over title, description or robots.
 *
 * `forPathname` is the route the caller was serving when it started. Every
 * caller of this function is late by construction — it runs after an await —
 * and the router does not cancel a superseded view's in-flight work
 * (`destroyTree` cannot abort a pending promise). Without the guard, a member
 * fetch still running when the visitor moves on lands its correction on
 * whatever route is showing, so /faq would declare itself a duplicate of a
 * member profile. This is the same cross-route leak spa.spec.ts already pins
 * for the `robots` directive.
 *
 * @param {string} url absolute URL, normally from `canonicalUrlFor`
 * @param {string} [forPathname] skip the write if the visitor has since navigated away
 */
export function setCanonicalUrl(url, forPathname) {
  if (typeof document === "undefined" || !url) return;
  if (forPathname !== undefined && normalize(location.pathname) !== normalize(forPathname)) return;
  upsert("link", "rel", "canonical", "href", url);
  upsert("meta", "property", "og:url", "content", url);
}

/**
 * Escape a value destined for a double-quoted HTML attribute.
 *
 * `<` and `>` are escaped as well as `&` and `"`. They are not strictly
 * required inside a quoted attribute, but every value passed here reaches
 * `<head>` and one of them is derived from a request path, so the safe superset
 * costs nothing and removes a class of question.
 *
 * @param {string} str
 * @returns {string}
 */
function escapeAttr(str) {
  return str.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Substitute this module's per-route metadata into a copy of the shell's HTML.
 *
 * The string half of `applyRouteMeta`, for the two callers that have no DOM:
 * the deploy-time prerenderer (`scripts/prerender.ts`) and the api process's
 * shell fallback (`backend/src/api/static.ts`). Both currently ship raw HTML
 * carrying the HOME page's title, description, canonical and og:url on every
 * route they do not have a prerendered file for, which is every dynamic route —
 * so a shared member or session link unfurls as the home page.
 *
 * `robots` is substituted here too, so a `noindex` above reaches the raw HTML
 * of every prerendered route.
 *
 * A tag missing from the shell is left missing rather than injected: each
 * replace is a no-op when its pattern does not match, so an unexpected shell
 * degrades to today's behaviour instead of producing malformed head markup.
 *
 * The one element it does add is a research page's JSON-LD, as
 * `<script type="application/ld+json" data-route-ld>` just before </head>
 * (routeStructuredDataJson). Any copy already in the input is dropped first,
 * so the output carries exactly one, and a route without structured data none.
 *
 * @param {string} shellHtml the shell document
 * @param {string} pathname the route being served
 * @returns {string}
 */
export function renderMeta(shellHtml, pathname) {
  const m = metaFor(pathname);
  // Escaped like every other substituted value. It is derived from the request
  // path, which for the api process's shell fallback is arbitrary attacker-
  // controlled input: `static.ts` decodes the pathname before it gets here, so
  // an unescaped `"` would close the attribute and everything after it would
  // parse as markup in <head>.
  const url = escapeAttr(canonicalUrlFor(pathname));
  const title = escapeHtml(m.title);
  const titleAttr = escapeAttr(m.title);
  const description = escapeAttr(m.description);
  const robots = escapeAttr(m.robots || DEFAULT_ROBOTS);

  // Every substitution goes through a FUNCTION replacer. With a string
  // replacement, `$&`, `$'`, "$`" and `$n` are replacement PATTERNS, and
  // metaFor's SECTIONS branch derives its title from the raw last path segment,
  // so a `$` in the URL would be expanded rather than inserted. `$&` re-injects
  // the matched tag (including its quote, reopening the attribute) and `$'`
  // inserts the entire remainder of the document, compounding across every
  // replace: a 16KB shell became 256MB for a path of six `$'`. A function's
  // return value is always used verbatim.
  const TAGS = [
    [/(<meta name="description" content=")[^"]*(")/, description],
    [/(<link rel="canonical" href=")[^"]*(")/, url],
    [/(<meta name="robots" content=")[^"]*(")/, robots],
    [/(<meta property="og:title" content=")[^"]*(")/, titleAttr],
    [/(<meta property="og:description" content=")[^"]*(")/, description],
    [/(<meta property="og:url" content=")[^"]*(")/, url],
    [/(<meta name="twitter:title" content=")[^"]*(")/, titleAttr],
    [/(<meta name="twitter:description" content=")[^"]*(")/, description],
    [/(<meta property="og:type" content=")[^"]*(")/, ogTypeFor(m)],
    [/(<meta property="og:image" content=")[^"]*(")/, escapeAttr(imageOf(m))],
    [/(<meta property="og:image:alt" content=")[^"]*(")/, escapeAttr(imageAltOf(m))],
    [/(<meta name="twitter:image" content=")[^"]*(")/, escapeAttr(imageOf(m))],
  ];

  let html = shellHtml.replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`);
  for (const [pattern, value] of TAGS) {
    html = html.replace(pattern, (_match, open, close) => `${open}${value}${close}`);
  }

  html = html.replace(/\s*<script type="application\/ld\+json" data-route-ld>[\s\S]*?<\/script>/g, "");
  const ld = routeStructuredDataJson(pathname);
  if (ld) {
    html = html.replace(/(\s*)<\/head>/, (_match, space) => `\n    <script type="application/ld+json" data-route-ld>${ld}</script>${space}</head>`);
  }
  return html;
}
