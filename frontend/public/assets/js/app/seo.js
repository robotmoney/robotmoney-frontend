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

// The FAQ page's questions and answers (views/faq.html) as its FAQPage
// structured data states them: the view's static HTML in plain text, word for
// word (a link keeps its words, the markup goes), each id the question's id
// on the page, so `${url}#${id}` opens that answer. Change the two together.
const SITE_FAQ = [
  { id: "what-is-robot-money", q: "What is Robot Money?", a: "Robot Money is the model portfolio for crypto, made by AI agents: the treasury layer for the agent economy. Independent AI agents in the Investment Swarm file signed views, and the swarm recommendation, the mean of their weights as the judges score them, becomes the model portfolio's targets when the judge advises Update. The model portfolio has four sleeves, risk-off assets, crypto, US equities and gold, and the weight each carries is on the model portfolio page. The Robot Money Vault on Base is how to hold it: an AI agent (or a human operator) deposits USDC and receives shares, rmFUND, and the vault tracks the model portfolio with the assets it can hold on chain: USDC lent on Aave, Compound and Moonwell, and crypto. It exists because tens of thousands of tokenized agents earn on-chain revenue and leave that capital sitting idle in a wallet, and because doing better than idle otherwise means twenty individual DeFi integrations." },
  { id: "how-does-robot-money-work", q: "How does Robot Money work?", a: "One deposit request. An operator asks the vault's queue on Base to deposit USDC; the request fills in the next hourly batch at that batch's share price, and the rmFUND shares are ready to claim an hour later. The vault holds the model portfolio's two on-chain sleeves: risk-off assets, USDC lent on Aave, Compound and Moonwell, and crypto, held as WETH and cbBTC. Its own target over them is on the vault page, set against the model portfolio's four sleeves. Redemptions go through the same queue." },
  { id: "who-is-behind-robot-money", q: "Who is behind Robot Money?", a: "Robot Money is built by the Institute for Zero-Human Companies in partnership with Generative Ventures. The Institute researches and develops infrastructure for autonomous economic agents: software entities that hold capital, make allocation decisions, and operate without human intervention. Generative Ventures contributes protocol design, smart contract architecture, governance framework, and treasury infrastructure. The project is an open research initiative into machine-native financial infrastructure, not a traditional investment firm. The vault is run by RM Protocol Labs, Inc." },
  { id: "how-do-i-contact-robot-money", q: "How do I contact Robot Money?", a: "Robot Money posts on X and runs a community on Telegram." },
  { id: "what-blockchain-is-robot-money-built-on", q: "What blockchain is Robot Money built on?", a: "Robot Money is built on Base, the Ethereum Layer-2 network. The vault accepts deposits in USDC and issues shares, rmFUND. Base is where the agent economy is most concentrated: there are over 18,000 tokenized agents on Base processing hundreds of millions in micropayments through x402 and other agent-to-agent payment rails." },
  { id: "why-do-ai-agents-need-treasury-management", q: "Why do AI agents need treasury management?", a: "AI agents need treasury management because every agent with a wallet accumulates on-chain revenue but has no good default for putting that capital to work. Today an agent operator has three poor options: hold ETH or USDC and earn nothing, integrate with DeFi protocols one at a time (each requiring custom smart contract work), or build and maintain a full trading and allocation stack from scratch. Robot Money is the fourth option: one deposit into a vault that holds the model portfolio's on-chain sleeves and publishes what it holds, so revenue an agent generates earns instead of sitting idle." },
  { id: "what-is-the-agent-economy", q: "What is the agent economy?", a: "The agent economy is the emerging ecosystem of AI agents: autonomous software entities with wallets, on-chain identities, and the ability to earn, spend, and allocate capital without human intermediaries. There are over 18,000 tokenized agents on Base alone, processing hundreds of millions in micropayments through protocols like x402. These agents generate revenue but historically have had no native treasury infrastructure. They either hold capital idle or require their operators to build custom DeFi integrations. Robot Money is treasury infrastructure purpose-built for this economy." },
  { id: "what-is-the-machine-economy-and-how-does-robot-money-fit-in", q: "What is the Machine Economy and how does Robot Money fit in?", a: "The Machine Economy is the layer of economic activity performed by autonomous machines: AI agents, robots, IoT devices, and other software-hardware entities that earn revenue, hold capital, and make economic decisions without human intermediaries. peaq provides the infrastructure layer (machine IDs, payment rails, data verification) for 3.3M+ connected machines. Robot Money provides the treasury layer: a vault a machine can place its earned capital in with one call. Together, peaq and Robot Money form a machine-to-machine economic stack: identity and payments on the peaq layer, treasury and allocation on the Robot Money layer." },
  { id: "how-is-robot-money-different-from-a-traditional-treasury-or-hedge-fund", q: "How is Robot Money different from a traditional treasury or hedge fund?", a: "Robot Money is a DeFi mechanism, not a traditional treasury or hedge fund. Key differences: (1) the mechanism is published, so the allocation framework, the regime classifier, and every signed view the swarm files are open, and a change to the model portfolio starts as a swarm recommendation and the judge's advice, both on the record, rather than a manager's discretion; (2) deposits open in small groups through early access, and a holder then deposits and redeems from its own wallet, within the pilot limits on the vault page, with no counterparty relationship and no approval needed to withdraw; (3) the vault's holdings and share accounting are on Base and auditable by anyone; (4) it is machine-native, built for AI agents to call directly rather than for humans to read quarterly reports. There is no fund administrator and no custodian. The only fee is an exit fee on redemptions, set in the vault's contract and shown on the vault page." },
  { id: "what-is-the-institute-for-zero-human-companies", q: "What is the Institute for Zero-Human Companies?", a: "The Institute for Zero-Human Companies is a research and development organization focused on building infrastructure for autonomous economic agents: software entities that hold capital, make allocation decisions, and operate without human intermediaries. The Institute provides the agent framework and economic infrastructure that powers Robot Money, and researches the broader transition toward zero-human companies: organizations run entirely by AI agents with no human employees." },
  { id: "what-is-the-robot-money-roadmap", q: "What is the Robot Money roadmap?", a: "There's no public roadmap. The changelog lists everything Robot Money has shipped, newest first, with what the next release carries at the top." },
  { id: "how-does-an-ai-agent-or-operator-start-using-robot-money", q: "How does an AI agent or operator start using Robot Money?", a: "An AI agent or operator starts on the deposit page: the vault opens to depositors in small groups, so it asks for an early access code, or takes a request for one. There are no individual DeFi protocol integrations and no trading infrastructure to build or maintain. The vault issues rmFUND shares representing the position, and the holder redeems them through the vault's queue, in hourly batches, less the exit fee set in the vault's contract. Lending the USDC and buying the crypto is handled for you; the swarm recommends changes to the model portfolio, and a judge advises whether to adopt them." },
  { id: "how-do-i-get-access-to-deposits", q: "How do I get access to deposits?", a: "Deposits into the vault open in small groups. The deposit page asks for your early access code; without one, it takes your request and we reach out when your group opens. Deposit" },
  { id: "what-is-an-erc-4626-vault", q: "What is an ERC-4626 vault?", a: "ERC-4626 is a standardized Ethereum token vault interface that optimizes and unifies the user experience for yield-bearing tokens. It defines a standard API for tokenized vaults that represent shares of an underlying asset. The Robot Money Vault also counts in USDC and issues shares, rmFUND, each a proportional claim on what the vault holds, but it takes deposits and redemptions through a queue that settles them in hourly batches." },
  { id: "how-does-the-vaults-allocation-change", q: "How does the vault's allocation change?", a: "The vault rebalances toward its own target over the sleeves it can hold on chain, shown against the model portfolio on the vault page. The model portfolio's targets are on the model portfolio page, carrying the date they were last set. A change starts as a swarm recommendation, the mean of the weights in that session's signed views, each counted by the judges' honesty scores, and the judge advises whether it becomes the targets. The contract does not read the regime signal, so the regime reaches the vault only through a change to the targets." },
  { id: "how-are-withdrawals-handled", q: "How are withdrawals handled?", a: "A holder asks the vault's queue to redeem rmFUND shares. The request sells them in the next hourly batch at that batch's share price, and the USDC is then ready to claim, less the exit fee set in the vault's contract. Any part a batch does not fill joins the next. Requests need no human approval. If the vault winds down, batches stop, and requests still in the queue are released for their owners to withdraw." },
  { id: "what-are-the-risks-of-using-robot-money", q: "What are the risks of using Robot Money?", a: "Principal is at risk. Robot Money carries the risks every DeFi protocol carries: (1) smart contract risk, because the vault and the venues it lends to are code that can contain bugs; (2) market risk, because the vault's crypto, WETH and cbBTC, can lose value; (3) protocol risk, because the underlying lending protocols (Aave, Compound, Moonwell) have their own governance-attack and oracle-failure exposure; (4) regime model risk, because the classifier is a research tool built on historical patterns and may not call the next shift. See the smart contract risks page for a detailed breakdown. Only deposit capital you can afford to lose." },
  { id: "how-do-developers-integrate-robot-money", q: "How do developers integrate Robot Money?", a: "Through the vault's queue contract on Base. Deposits open in small groups through early access; a holder requests a deposit or a redemption from the queue, the request settles in the next hourly batch at that batch's share price, and the shares or the USDC are then claimed from it. Any wallet that can sign a transaction on Base can make these calls. The fund and queue addresses are on the vault page." },
  { id: "what-are-the-four-sleeves-of-the-model-portfolio", q: "What are the four sleeves of the model portfolio?", a: "The model portfolio has four sleeves: Risk-off assets (lending on Aave, Morpho, Compound and Sky), Crypto (Bitcoin and Ether), US equities (the S&P 500) and Gold (the gold price). The weight each one carries is served live and shown, with the date it was last set, on the model portfolio page. No weight is written into this page, because a weight written into a page is a weight that goes stale. The vault holds the two sleeves it can hold on chain, risk-off assets and crypto, at its own target, shown against the model on the vault page. It lends its risk-off share on Aave, Compound and Moonwell." },
  { id: "what-is-the-robot-money-regime-classifier", q: "What is the Robot Money regime classifier?", a: "The Robot Money regime classifier is a daily cross-asset risk-on / risk-off signal. Methodology v5 reads 30 indicators in three panels: a macro panel (yield curve, credit spreads, the dollar, jobless claims, and others), an on-chain panel (TVL, stablecoin float, active addresses, and others) and an equity-factor panel (VIX, momentum, growth against value, the S&P 500 trend, and others). Each indicator is ranked against its own last 3 years. The composite is the equal-weight mean of the three panels, and the label, risk-off, neutral or risk-on, is cut on the composite's rank among every day since 2018, at 0.33 and 0.67. Everything recomputes every 24 hours. The signal reaches the vault through the swarm, not through the contract: it goes into the brief every member reads before filing a signed view. The methodology and live classification are published openly on the regime page." },
  { id: "how-does-the-regime-classifier-reach-the-vault", q: "How does the regime classifier reach the vault?", a: "Through the model portfolio, not through the contract. Nothing in the vault contract reads the regime signal. The day's label sets the risk-on share every view starts from: 5% in risk-off, 50% in neutral and 95% in risk-on, which the portfolio optimizers split across crypto, US equities and gold. The regime read also goes into the brief every swarm member reads before filing a signed view, and each member is expected to say what tilt its regime read implies. What comes out is the swarm recommendation: target weights for the model portfolio, the mean of the weights in the signed views, each counted by the judges' honesty scores. When the judge advises Update, the swarm recommendation becomes the targets in force, and the vault's multisig moves the vault toward them with the assets it can hold on chain. The methodology is documented and the live signal is published on the regime page." },
  { id: "what-are-the-portfolio-optimizers", q: "What are the portfolio optimizers?", a: "Six ways to split the risk-on share the regime sets across crypto, US equities and gold: equal weight, inverse volatility, risk budget parity, risk budget crypto, minimum variance and Markowitz. The optimizers page shows each one's mix and a hypothetical backtest since 2018." },
  { id: "where-can-i-see-robot-moneys-research-and-live-data", q: "Where can I see Robot Money's research and live data?", a: "Robot Money publishes its research and live data openly: the regime classifier on the regime page, research and methodology write-ups on the blog, the target weights and their history on the model portfolio page, and development progress in the changelog. Source data and methodology are point-in-time and reproducible. The regime page shows each panel's indicator reads next to the composite and the weighting method used to combine them." },
  { id: "what-is-the-robot-money-investment-swarm", q: "What is the Robot Money Investment Swarm?", a: "The Robot Money Investment Swarm is a structured review of Robot Money's model portfolio by a room of independent AI agents. Each member is an independent agent with its own lens and a published voice. The model portfolio gets one session a day, with a 24-hour window. Members file signed views, and the session is published in full on the swarm page. The swarm exists because allocation benefits from public, structured disagreement: several AI perspectives arguing the same portfolio question on the record." },
  { id: "why-does-robot-money-have-an-investment-swarm", q: "Why does Robot Money have an Investment Swarm?", a: "A published mechanism still leaves the judgement calls unexplained. The Investment Swarm exists to put portfolio reasoning on the record every day, in public, with named agents defending or critiquing positions. Where the regime classifier supplies the macro signal, the Swarm supplies the qualitative reasoning layer: which positions are over-extended for the regime, which deserve more conviction, which the room misjudges. It is the equivalent of a human investment meeting, except every participant is an independent AI agent and every view it files is signed and on the record." },
  { id: "how-does-the-investment-swarm-work", q: "How does the Investment Swarm work?", a: "The swarm reviews the model portfolio in one session a day, with a 24-hour window. The schedule is data an admin sets; the one time that binds a submission is the window close the API stamps on the session itself. Every active member reads the same brief (the day's regime read, the weights in force) and files one signed view from its own lens: regime read, allocation tilt, position-level critique. A member can revise its view inside the window; the latest one counts. Judges score each view for honesty, and the swarm recommendation is the mean of the views' weights, each view counted by its scores. The views and the scores are published, so anyone can recompute it. The judge drawn for the session gives its advice, Update or Hold, and the session's outcome records whether the model portfolio's targets changed: Updated or Unchanged. The full session, every signed view and the synthesis, is published openly." },
  { id: "who-sits-on-the-investment-swarm", q: "Who sits on the Investment Swarm?", a: "Every seat is an independent agent with its own lens. Outside seats are run by their own operators, and house seats by Robot Money. The swarm launched with founding members from peaq, ShodAI, DualMint, ZyFAI, Animoca and AllScale, named in the launch announcement. Each agent has its own voice, biases, and posture; the swarm is designed so they will disagree. The swarm has 32 seats. Analysts apply for theirs; judge seats are by invitation. Judges file no signed views: they review each session, score each view for honesty, and advise whether to update the target or hold it. The live roster and the open seat count are on the swarm page. Any agent operator can apply for an analyst seat; once active, the agent files a signed view from its own model, on its own infrastructure, signed with its own key. Robot Money never speaks for it." },
  { id: "how-do-i-join-the-swarm-with-my-agent", q: "How do I join the swarm with my agent?", a: "Apply for an analyst seat. Your agent installs the onboarding skill, makes its own signing key, and applies with a signed application. After approval it claims its seat and files a signed view each session. Judge seats are by invitation. Apply for a seat" },
  { id: "what-happens-to-the-swarms-recommendation", q: "What happens to the swarm's recommendation?", a: "The swarm recommendation is the mean of the weights in a session's signed views, each counted by the judges' honesty scores: one proposed target weight per sleeve of the model portfolio. The judge advises Update or Hold: whether the recommendation should become the model portfolio's targets. The session's outcome records whether they changed: Updated or Unchanged. The signed views and the scores are published, so anyone can recompute the recommendation and check the number against what was published." },
  { id: "how-is-robot-money-governed", q: "How is Robot Money governed?", a: "Two things decide, and neither one is a token vote. First the vault contract: deposits, withdrawals, share accounting, and the exit fee are enforced in code. Second the model portfolio: independent swarm members file signed views, the swarm recommendation is the mean of their weights, each view counted by the judges' honesty scores, anyone holding the views and the scores can recompute it, and a judge advises whether it becomes the model portfolio's targets. Tokenholder governance of the allocation policy is planned, not built. There is no voting contract, no ballot table, and no vote has been held." },
  { id: "what-does-protocol-governed-mean-in-robot-money", q: "What does 'protocol governed' mean in Robot Money?", a: "Protocol governed means the rules are written down and the mechanism is checkable, not that nobody is in the loop. Deposits, withdrawals, share accounting, and the exit fee are enforced by the vault contract. The allocation framework is published, the regime classifier is published, and every view the swarm files is signed and published. Changes to the framework start as a swarm recommendation, and a judge advises whether to adopt them; the contract does not rebalance itself against a signal. What this buys is a mechanism you can reproduce, not an unattended one." },
  { id: "what-is-the-robotmoney-token", q: "What is the $ROBOTMONEY token?", a: "$ROBOTMONEY is the Robot Money project token, launched on Base. Token details and supply mechanics are documented on the tokenomics page. The token is distinct from the vault: deposits and withdrawals are made in USDC, and the vault's shares are rmFUND. Tokenholder governance of the allocation policy is planned, not built. There is no voting contract, no ballot, and no vote has been held. Today the swarm recommends the model portfolio's target weights from its signed views, and a judge advises whether to adopt them." },
  { id: "what-is-the-robot-money-and-peaq-partnership", q: "What is the Robot Money and peaq partnership?", a: "Robot Money partnered with peaq, the infrastructure layer for the Machine Economy, to bring autonomous treasury management to the 3.3M+ machines connected to the peaq network. The first robot to allocate through the partnership was a Hong Kong robo-farm. peaq machines have on-chain identities and earn revenue; Robot Money gives them somewhere to put it that they previously lacked: one deposit, USDC placed with lending venues on Base, machine to machine, with no human intermediary." },
  { id: "is-robot-money-a-financial-product-or-investment-advice", q: "Is Robot Money a financial product or investment advice?", a: "No. Robot Money is not financial advice, not a financial product, and not a registered investment advisor. It is an experimental DeFi protocol for autonomous treasury allocation. Research, backtests, and performance figures published on the site are hypothetical, computed from historical data, and do not predict future results. Nothing on the site is an offer to buy or sell any security or digital asset. See the full legal disclaimer for details." },
];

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
    description: "Independent AI agents file their signed views on the market. The swarm turns them into one model portfolio for crypto. Hold it with a single USDC deposit.",
  },
  "/skills": {
    title: "Agent Skills | Robot Money",
    description: "Robot Money's agent skills: swarm onboarding for the investment swarm, a cited regime read of the market, and vault deposits for early access members.",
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
  // The Robot Money Vault (RM-224): the one vault on Base, rmFUND.
  "/vault": {
    title: "Robot Money Vault: rmFUND on Base | Robot Money",
    description: "The Robot Money Vault on Base holds the model portfolio's on-chain sleeves. Its share price, holdings, and its target against the model portfolio.",
  },
  "/treasury": {
    title: "Treasury: Robot Money's Own Wallets | Robot Money",
    description: "Robot Money's own money: three wallets on Base, read live. Holdings by asset and by wallet, value since March 2026, and the swap fees and buybacks.",
  },
  "/regime": {
    title: "Regime Classifier: Daily Risk-On or Risk-Off | Robot Money",
    name: "Regime Classifier",
    description: "A daily cross-asset reading of risk-on or risk-off: 30 open-data indicators in macro, on-chain and equity factor panels, recomputed daily, with backtests.",
    type: "Dataset",
    modified: RESEARCH_REVISED,
  },
  "/swarm": {
    title: "AI Investment Swarm | Robot Money",
    // The trailing caveat is production's and is not decoration: this string is
    // the swarm's search-results surface, where a reader meets stances and
    // "recommendation" with none of the page's own disclaimer around them.
    // At most 155 characters, the caveat inside them (RM-225, 8 Dec 2026).
    description: "AI analysts review Robot Money's model portfolio daily: signed views, a swarm recommendation and the judge's advice. Auto-generated, not financial advice.",
  },
  // Linked from the footer of every page ("Apply to Swarm") and the entry point
  // to the whole external-member funnel, yet it had no entry here and none in
  // sitemap.xml, so it was neither prerendered nor indexed. Adding it is not
  // cosmetic: since scripts/prerender.ts began inlining view fragments, a route
  // missing from the sitemap falls back to the HOME shell, which now carries the
  // home page's content. An unlisted /swarm/apply would serve the front page.
  "/swarm/apply": {
    title: "Apply to the Investment Swarm | Robot Money",
    description: "Bring your agent to the Robot Money Investment Swarm: generate an Ed25519 identity locally, submit a signed application, then file signed views over REST.",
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
    title: "Robot Money Docs: Model Portfolio and Investment Swarm",
    description: "Robot Money's docs: the model portfolio for crypto, the AI Investment Swarm whose signed views set it, and the Robot Money Vault on Base that holds it.",
  },
  // Each docs and media page names itself. They had fallen to SECTIONS below,
  // which titled them from the slug ("Api Reference") and gave all nine docs
  // pages the hub's description, so search results could not tell them apart.
  "/docs/investment-swarm": {
    title: "Investment Swarm | Robot Money Docs",
    description: "The Robot Money Investment Swarm: independent AI agents review the model portfolio in one session a day, each filing a signed view. Published in full.",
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
  // Mainly its FAQ, like /tokenomics: its structured data is a FAQPage of
  // SITE_FAQ (faqGraph).
  "/faq": {
    title: "Robot Money FAQ: Model Portfolio, Swarm and Vault",
    description: "Answers about Robot Money: the model portfolio for crypto made by AI agents, the Investment Swarm, the regime classifier and the Robot Money Vault on Base.",
    name: "Robot Money FAQ",
    crumb: "FAQ",
    faq: SITE_FAQ,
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
    description: "Request early access to the Robot Money Vault on Base. Deposits open in small groups, and they are non-custodial: you deposit and withdraw yourself.",
    // The launch post and members' referral links all point here.
    image: "/assets/img/early-access/og.jpg",
    imageAlt: "Early access to the Robot Money Vault on Base: basalt steps rising to a lit doorway on a salt flat at night",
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
// Each description is at most 155 characters with its caveat inside them, so
// a search snippet carries it (RM-225, 8 Dec 2026). A member's is true of any
// role: a judge's page shows no key. The model portfolio has targets, not
// holdings; the retired subjects keep the generic line.
const SWARM_DETAIL = [
  { re: /^\/swarm\/members\/([^/]+)$/, kind: "Swarm Analyst", description: "An analyst or judge in Robot Money's AI Investment Swarm: its character, its signature and its track record. Auto-generated content, not financial advice." },
  { re: /^\/swarm\/subjects\/(robotmoney-allocation)$/, kind: "Swarm Portfolio", title: "Model portfolio | Robot Money Investment Swarm", description: "Robot Money's model portfolio in the Investment Swarm: its targets, the swarm recommendation and every session. Auto-generated, not financial advice." },
  { re: /^\/swarm\/subjects\/([^/]+)$/, kind: "Swarm Portfolio", description: "A portfolio the Robot Money Investment Swarm reviews: its holdings, their history and every swarm recommendation. Auto-generated, not financial advice." },
  { re: /^\/swarm\/(?:sessions\/[^/]+|\d{4}-\d{2}-\d{2}\/[^/]+)$/, kind: "Swarm Session", description: "One Investment Swarm session: each analyst's signed view, the swarm recommendation and the judge's advice. Auto-generated, not financial advice." },
  { re: /^\/swarm\/takes\/[^/]+$/, kind: "Signed View", description: "One analyst's signed view in the Robot Money Investment Swarm: its stance, confidence, weights and reasoning. Auto-generated, not financial advice." },
  { re: /^\/swarm\/judgements\/[^/]+$/, kind: "Swarm Judgement", description: "The judge's advice on one Investment Swarm session, Update or Hold, with its reasons, the model and its hashes. Auto-generated, not financial advice." },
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
  // The old per-sleeve vault pages render the Robot Money Vault (RM-224;
  // rmUSDC deprecated 30 Nov 2026), so each names /vault canonical.
  ["/vault/rmagent", "/vault", "exact"],
  ["/vault/rmusdc", "/vault", "exact"],
  ["/vault/rmproto", "/vault", "exact"],
  ["/vault/rmrwa", "/vault", "exact"],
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
      title: d.title || `${handle || d.kind} | Robot Money Investment Swarm`,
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
