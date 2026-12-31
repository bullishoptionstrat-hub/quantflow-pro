/**
 * QuantFlow Pro — data rights registry
 *
 * Every external dataset the backend reads is classified here, per business
 * mode, with the restriction quoted from the publisher's own terms and a link
 * to the page it was read from. The classification is enforced in code rather
 * than described in a document, because a memo does not stop a fetch.
 *
 * Two capabilities are distinguished, and the distinction is the point:
 *
 *   DISPLAY  — read it, show it to the operator, discard it
 *   PERSIST  — write it into the durable signal history
 *
 * They are separate because the risk is separate. Reading a delayed quote page
 * once is a different act from accumulating a database out of it, and a source
 * whose terms we have *not* verified is a much worse basis for a permanent
 * record than for an ephemeral panel. Anything not affirmatively PERMITTED is
 * refused for PERSIST.
 *
 * Fail-closed rules:
 *   - UNVERIFIED is never treated as permitted. Uncertainty resolves to
 *     refusal, not to "probably fine".
 *   - An unknown dataset id is refused, not defaulted.
 *   - `resolveBusinessMode()` rejects a malformed BUSINESS_MODE rather than
 *     degrading to the permissive branch.
 */

// ─── Modes ──────────────────────────────────────────────────────────────────

export type BusinessMode = 'PRIVATE_RESEARCH' | 'PUBLIC_COMMERCIAL';

export const BUSINESS_MODES: readonly BusinessMode[] = [
  'PRIVATE_RESEARCH',
  'PUBLIC_COMMERCIAL',
] as const;

/** The mode used when BUSINESS_MODE is unset. The restrictive one. */
export const DEFAULT_BUSINESS_MODE: BusinessMode = 'PRIVATE_RESEARCH';

export class BusinessModeError extends Error {
  constructor(raw: string) {
    super(
      `BUSINESS_MODE="${raw}" is not a valid mode. ` +
      `Expected one of: ${BUSINESS_MODES.join(', ')}. ` +
      `Refusing to guess — an unrecognised mode is not silently treated as ${DEFAULT_BUSINESS_MODE}.`,
    );
    this.name = 'BusinessModeError';
  }
}

/**
 * Read the mode from the environment.
 *
 * Unset → PRIVATE_RESEARCH. Set but unrecognised → throws. The second half
 * matters: a typo like "PUBLIC" or "public_commercial" must not quietly land
 * on the permissive branch, and it must not quietly land on the restrictive
 * one either, because then the operator believes a setting took effect that
 * did not.
 */
export function resolveBusinessMode(env: NodeJS.ProcessEnv = process.env): BusinessMode {
  const raw = env.BUSINESS_MODE;
  if (raw === undefined || raw.trim() === '') return DEFAULT_BUSINESS_MODE;
  const candidate = raw.trim();
  if ((BUSINESS_MODES as readonly string[]).includes(candidate)) {
    return candidate as BusinessMode;
  }
  throw new BusinessModeError(raw);
}

// ─── Classification ─────────────────────────────────────────────────────────

export type RightsClass =
  /** Terms reviewed and they permit this use. */
  | 'PERMITTED'
  /** Terms reviewed and they forbid this use, or the access method it needs. */
  | 'PROHIBITED'
  /**
   * Terms not established for *this* endpoint. Distinct from PROHIBITED: we
   * are not asserting a restriction, we are recording that we do not know.
   * Treated as refused everywhere a decision is required.
   */
  | 'UNVERIFIED';

export type Capability = 'DISPLAY' | 'PERSIST';

export interface DatasetRights {
  /** Stable id used at every call site. */
  id: string;
  /** Human label for logs and the /api/health surface. */
  label: string;
  /** The host actually contacted by the connector. */
  host: string;
  /** Class per mode, per capability. */
  display: Record<BusinessMode, RightsClass>;
  persist: Record<BusinessMode, RightsClass>;
  /**
   * The publisher's own words, verbatim, where a restriction is asserted.
   * Empty when the class is PERMITTED or when the basis is an absence of
   * terms rather than a quote.
   */
  quotedRestriction?: string;
  /** Where the quote or the permission was read from. */
  termsUrl: string;
  /**
   * When that page was last read. Stale dates are a finding, not a detail.
   *
   * This said "when a **human** last read that page" until 2026-09-21, when
   * the Twelve Data entry was advanced by an agent rather than a person. The
   * docstring is corrected rather than the date quietly moved, because a field
   * whose contract says "human" and whose value came from somewhere else is a
   * false provenance claim in the file whose entire job is provenance.
   *
   * What the date now asserts is narrower and checkable: the page at
   * `termsUrl` was fetched and read on this date, and every fragment in
   * `quotedRestriction` was confirmed present in it by literal string match —
   * not summarised, because a summariser's paraphrase in a field documented as
   * verbatim is a fabricated quote.
   */
  termsReadAt: string;
  /** Why this classification, in one sentence. Always present. */
  basis: string;
}

/**
 * The registry.
 *
 * A note on the two Cboe entries. The Tier-4 review quoted this, from
 * `cboe.com/delayed_quotes/`:
 *
 *   "IT IS STRICTLY PROHIBITED TO DOWNLOAD DELAYED QUOTE TABLE DATA FROM THIS
 *    WEB SITE BY USING AUTO-EXTRACTION PROGRAMS/QUERIES AND/OR SOFTWARE."
 *
 * The connector does not hit that page. It hits
 * `cdn.cboe.com/api/global/delayed_quotes/options/*.json`, a different host.
 * Whether the quoted prohibition reaches the CDN endpoint is an open question
 * that cannot be closed by reading the page we have. So it is UNVERIFIED, not
 * PROHIBITED — we do not assert a restriction we have not established. It is
 * refused for PERSIST in both modes anyway, because UNVERIFIED is not a basis
 * for a permanent record.
 */
export const DATASETS: readonly DatasetRights[] = [
  {
    id: 'TRADIER_STREAM',
    label: 'Tradier market data stream',
    host: 'api.tradier.com',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    termsUrl: 'https://documentation.tradier.com/',
    termsReadAt: '2026-08-29',
    basis:
      'Entitled broker feed consumed under the account holder\'s own agreement. ' +
      'Private research use is covered; external retransmission of OPRA-derived ' +
      'data is a separate agreement we have not established, so commercial is UNVERIFIED.',
  },
  {
    id: 'POLYGON_OPTIONS',
    label: 'Polygon options trades/quotes',
    host: 'api.polygon.io',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    termsUrl: 'https://polygon.io/terms',
    termsReadAt: '2026-08-29',
    basis:
      'Licensed API consumed under a paid plan. Redistribution rights depend on ' +
      'the specific plan and are not established here, so commercial is UNVERIFIED.',
  },
  {
    id: 'FINNHUB_QUOTES',
    label: 'Finnhub real-time stock quotes',
    host: 'finnhub.io',
    // DISPLAY is fine for our own research; showing the board to a third party
    // is redistribution, which the quote below forbids without written
    // approval. The connector gate refuses PROHIBITED before `start()` runs,
    // so in PUBLIC_COMMERCIAL this connector never opens a socket at all.
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PROHIBITED' },
    // PERSIST is refused in both modes, and the clause is the reason this
    // source is NOT wired into the grader. `/api/track-record` publishes
    // exactly "derived results from the data", to anyone who can reach it.
    persist: { PRIVATE_RESEARCH: 'PROHIBITED', PUBLIC_COMMERCIAL: 'PROHIBITED' },
    quotedRestriction:
      'You hereby agree to not redistribute or share access to data or derived ' +
      'results from the data obtained from Finnhub with anyone or any 3rd party ' +
      'without written approval from Finnhub.',
    termsUrl: 'https://finnhub.io/terms-of-service',
    termsReadAt: '2026-09-03',
    basis:
      'Redistribution Rights and Personal Use forbids sharing data OR DERIVED ' +
      'RESULTS with any third party without written approval, which is what a ' +
      'published track record is. Intellectual Property adds "All data must be ' +
      'deleted should your subscription to that data ends" — an obligation this ' +
      'service has no mechanism to honour, so a permanent record cannot be kept ' +
      'under it either. The same section limits the personal plan to non-business ' +
      'use absent written approval, which no code here can verify.',
  },
  {
    id: 'TREASURY_FISCALDATA',
    label: 'U.S. Treasury FiscalData — Debt to the Penny',
    host: 'api.fiscaldata.treasury.gov',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PERMITTED' },
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PERMITTED' },
    // A grant, not a restriction, quoted so the PERMITTED verdict cites the
    // publisher's words rather than an assumption about government data.
    quotedRestriction:
      'The data on this site is available to copy, adapt, redistribute, or ' +
      'otherwise use for non-commercial and commercial purposes.',
    termsUrl: 'https://fiscaldata.treasury.gov/about-us/',
    termsReadAt: '2026-12-03',
    basis:
      'The Licensing section of the About Us page grants copying, adaptation, ' +
      'redistribution and use for non-commercial and commercial purposes. Read ' +
      'through Firecrawl; the host is refused by this container\'s network policy.',
  },
  {
    id: 'EIA_OPEN_DATA',
    label: 'U.S. Energy Information Administration — API v2 (petroleum, natural gas)',
    host: 'api.eia.gov',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PERMITTED' },
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PERMITTED' },
    // A grant, quoted as recorded in docs/FREE_DATA_SOURCES.md. That record
    // ends the sentence with an ellipsis, so only the part read is quoted.
    quotedRestriction:
      'You may use and/or distribute any of our data, files, databases, ' +
      'reports, graphs, charts, and other information products that are on ' +
      'our website',
    termsUrl: 'https://www.eia.gov/about/copyrights_reuse.php',
    termsReadAt: '2026-12-03',
    basis:
      'The copyright and reuse page grants use and distribution of EIA data. ' +
      'Read through Firecrawl on 2026-12-03 (docs/FREE_DATA_SOURCES.md); the ' +
      'host is refused by this container\'s network policy. The connector ' +
      'needs a free EIA_API_KEY.',
  },
  {
    id: 'CFTC_COT',
    label: 'CFTC Commitments of Traders (Traders in Financial Futures)',
    host: 'publicreporting.cftc.gov',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PERMITTED' },
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PERMITTED' },
    quotedRestriction:
      'Government information at the CFTC website is in the public domain. ' +
      'Public domain information may be freely distributed and copied, but it ' +
      'is requested that in any subsequent use the CFTC be given appropriate ' +
      'acknowledgement.',
    termsUrl: 'https://www.cftc.gov/WebPolicy/index.htm',
    termsReadAt: '2026-12-03',
    basis:
      'The Copyright section of the CFTC Web Policy places government information ' +
      'in the public domain and asks for acknowledgement, which the macro page ' +
      'gives. The data is served from the CFTC\'s own Public Reporting ' +
      'Environment. Read through Firecrawl; the host is refused here.',
  },
  {
    id: 'ALPACA_BARS',
    label: 'Alpaca historical stock bars (1-minute, IEX or SIP feed)',
    host: 'data.alpaca.markets',
    // The CLI (tools/research/alpacaBars.ts) writes a local CSV for the
    // trader's own replay; nothing from it reaches the database. Results
    // derived from it reach a page only when the trader uploads the files to
    // their own /setups session; `research/playbookRun.ts` classifies a
    // supplied manifest there and refuses PROHIBITED (PUBLIC_COMMERCIAL).
    display: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'PROHIBITED' },
    persist: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'PROHIBITED' },
    quotedRestriction:
      '(i) if you are an individual, you may use Market Data solely for your personal, ' +
      'non-commercial purposes; (ii) if you are an entity, you may use Market Data solely ' +
      'for your internal business purposes through your Authorized Users; and (iii) you ' +
      'may not Redistribute Market Data. … receive and use Market Data solely for the uses ' +
      'set out in your Use Declaration … within 5 business days delete all affected ' +
      'Market Data in your possession or control (including stored and historical copies) ' +
      '… make Market Data available through any Machine Context Interface or to any AI ' +
      'Tool that may retain, train on or use Market Data for its own purposes',
    termsUrl:
      'https://files.alpaca.markets/disclosures/library/Alpaca+-+Market+Data+-+Master+Services+Agreement.pdf',
    termsReadAt: '2026-12-27',
    basis:
      'Master Market Data Services User Agreement (last updated Oct 19, 2026), Section 6(b), ' +
      '9(a), 9(i) and 20(d). The licence runs to the uses in the account holder\'s own Use ' +
      'Declaration and to Product T&Cs for the Basic plan, neither of which code can read, so ' +
      'private use is UNVERIFIED rather than PERMITTED. Redistribution is forbidden outright, ' +
      'so anything shown or kept for third parties is PROHIBITED. Stored copies must be ' +
      'deleted on termination, which a database here could not honour; the CLI writes a ' +
      'local file only. Read through Firecrawl; the host is refused by this container\'s ' +
      'network policy.',
  },
  {
    id: 'TWELVEDATA_QUOTES',
    label: 'Twelve Data spot quotes (REST + WebSocket)',
    host: 'api.twelvedata.com',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    // UNVERIFIED, and re-read on 2026-09-21 rather than left as an unchecked
    // box. The verdict did not move. The reason did, and the difference is
    // worth the words:
    //
    //   before — "retention is capped at what the subscription permits, and
    //             what this subscription permits is not established"
    //             (i.e. we have not looked)
    //   after  — we looked. The cap in 16.1 is "duration permitted by
    //             subscription"; 2.3(g) bars storing "beyond permitted
    //             timeframes specified in the Documentation"; and the
    //             Documentation — a *defined term*, "the online user guide
    //             and technical documentation available at
    //             https://twelvedata.com/docs" — states no retention
    //             timeframe at all. Measured on the served page: zero
    //             occurrences of "retention", and the single piece of
    //             caching guidance is a performance recommendation with no
    //             duration attached — "Cache responses for frequently
    //             accessed data to reduce API calls and improve
    //             performance". The document 2.3(g) defers to for a bound
    //             recommends the activity and bounds nothing.
    //
    // The first version of this entry cited twelvedata.com/pricing as "the
    // Documentation". That was wrong — Documentation is defined in Section 1
    // and points at /docs — and it is recorded rather than silently corrected
    // because the mistake is the one this registry exists to prevent: citing
    // a document by description instead of by its definition.
    //
    // So the clause that would bound retention points at a document that
    // defines no bound. That is not a permission and it is not a prohibition;
    // it is a term that resolves to nothing, which is precisely UNVERIFIED.
    // Reading it again will not change this. Only the operator establishing
    // their plan's permitted duration with the vendor will, and that is a
    // determination no code here can infer.
    //
    // The grant is quoted alongside the restrictions on purpose. 2.2(a)
    // affirmatively licenses storage for Internal Use, and an entry that
    // listed only the prohibitions would read as more restrictive than the
    // terms are — which is the same failure as reading more permissive.
    //
    // This is load-bearing and currently unenforced: `getSpotPrice` is the
    // grader's only mark source, so every persisted outcome is derived from
    // Twelve Data. `tools/collection/doctor.ts` reports it; nothing refuses
    // it, because the connector gate deliberately refuses PROHIBITED only.
    //
    // If a retention policy is ever needed, 2.2(c) is the clause that makes it
    // tractable, and the shape is recorded here rather than built for zero
    // rows: expire the raw `entry_mark` / `exit_mark` — which are the vendor's
    // Data — and keep `label` and `directional_return_at_horizon`, which are
    // Derived Data. Note
    // the two definitions differ in wording and the Section 1 one is the
    // operative definition: 2.2(c) licenses creating Derived Data "that cannot
    // be reverse-engineered to recreate the original Data", while Section 1
    // defines Derived Data as created from the Data "provided such data cannot
    // be reverse-engineered to arrive at the underlying Data". Both point the
    // same way here. The test is met only once the raw marks are gone: the
    // directional return is a ratio and recovers no absolute price on its own,
    // but that ratio beside a retained `entry_mark` recovers the exit exactly. Note also that this
    // collides with `enforce_outcome_immutability`, which refuses every UPDATE
    // and DELETE on `signal_outcomes` bar one — so a retention sweep cannot be
    // added without deciding which guarantee yields. See
    // docs/SYSTEM_INVARIANTS.md.
    persist: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    quotedRestriction:
      '16.1 (Retention limits) — "Customer may retain Data only: (a) For duration ' +
      'permitted by subscription (b) As required for regulatory compliance ' +
      '(c) Subject to any Third-Party Provider restrictions" | ' +
      '2.3 (Restrictions) — "Store or cache Data beyond permitted timeframes ' +
      'specified in the Documentation" and "Use Free Tier data for commercial ' +
      'purposes" | ' +
      '16.2 (Data Deletion), upon termination or expiration — "All Data must be ' +
      'deleted within 30 days" | ' +
      '2.2 (Data license), the grant — "Access, receive, process, and store Data ' +
      'solely for Internal Use (or as otherwise permitted by your Subscription Tier ' +
      'or add-ons)" and "Create Derived Data that cannot be reverse-engineered to ' +
      'recreate the original Data"',
    termsUrl: 'https://twelvedata.com/terms',
    termsReadAt: '2026-09-21',
    basis:
      'Read 2026-09-21 — the terms and the Documentation fetched directly and ' +
      'matched as literal strings, not summarised, so every fragment in ' +
      'quotedRestriction is the page\'s own bytes; the verdict is unchanged and ' +
      'the reason is now measured rather than assumed. 2.2(a) affirmatively licenses storing Data for ' +
      'Internal Use, so storage is granted, not merely untested. What is not ' +
      'established is its duration: 16.1 caps retention at the subscription\'s ' +
      'permitted duration and 2.3 bars storing beyond the timeframes "specified ' +
      'in the Documentation" — and the Documentation, which Section 1 defines as ' +
      'the guide at https://twelvedata.com/docs, specifies no retention ' +
      'timeframe at all: zero occurrences of "retention" on the served page, and ' +
      'its only caching guidance recommends caching without naming a duration. ' +
      'A cap that points at a silent document is neither a ' +
      'permission nor a prohibition, so PERSIST stays UNVERIFIED; resolving it ' +
      'to PERMITTED would be a legal determination the operator makes with the ' +
      'vendor, not one this registry can infer. 16.2 is the one retention rule ' +
      'here that is defined — all Data deleted within 30 days of termination — ' +
      'and the code has no mechanism for it. 2.3 separately bars commercial use ' +
      'of Free Tier data, and the default configuration here is the free tier, ' +
      'which is why PUBLIC_COMMERCIAL is UNVERIFIED for display as well.',
  },
  {
    id: 'EVENT_REGISTRY_NEWS',
    label: 'Event Registry (newsapi.ai) news articles',
    host: 'eventregistry.org',
    // Showing these headlines to a third party is publishing content received
    // via the API, which §6 forbids without the appropriate rights — so the
    // connector gate refuses it before `start()` runs in a commercial
    // deployment. Private research is UNVERIFIED rather than PERMITTED
    // because §3 restricts free access to "evaluation and testing" and
    // excludes projects producing "commercial or institutional value", and
    // whether a given deployment qualifies is not something code can see.
    display: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'PROHIBITED' },
    persist: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'PROHIBITED' },
    quotedRestriction:
      'Share, sell, sublicense, or redistribute the data provided by our Service. ' +
      'Redistribute content received via the API, including publishing or embedding, ' +
      'without the appropriate rights.',
    termsUrl: 'https://newsapi.ai/terms',
    termsReadAt: '2026-09-03',
    basis:
      'Section 6 (Data Restrictions) prohibits redistributing the data or publishing ' +
      'content received via the API, which is what rendering these headlines to a ' +
      'third party is — hence PROHIBITED for display in PUBLIC_COMMERCIAL. Section 3 ' +
      '(Free Access) limits free use to "evaluation and testing" and excludes any ' +
      'project, research or application producing "commercial or institutional value", ' +
      'so even private research is UNVERIFIED: it turns on the plan tier and on what ' +
      'the operator does with the output, neither of which this service can establish. ' +
      'The page states no retention terms at all, so persistence is unestablished too.',
  },
  {
    id: 'CBOE_CDN_DELAYED_CHAIN',
    label: 'Cboe delayed options chain (CDN JSON)',
    host: 'cdn.cboe.com',
    display: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    persist: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    quotedRestriction:
      'IT IS STRICTLY PROHIBITED TO DOWNLOAD DELAYED QUOTE TABLE DATA FROM THIS ' +
      'WEB SITE BY USING AUTO-EXTRACTION PROGRAMS/QUERIES AND/OR SOFTWARE. CBOE ' +
      'WILL BLOCK IP ADDRESSES OF ALL PARTIES WHO ATTEMPT TO DO SO.',
    termsUrl: 'https://www.cboe.com/delayed_quotes/',
    termsReadAt: '2026-08-29',
    basis:
      'The quoted prohibition is published on cboe.com/delayed_quotes/. The connector ' +
      'reads cdn.cboe.com, a different host, and whether the prohibition reaches it ' +
      'has not been established. Recorded as unknown rather than asserted either way. ' +
      'Open question: ask Cboe whether the CDN JSON endpoints fall under the ' +
      'delayed-quotes terms, and whether a licensed chain product exists at a ' +
      'self-hosted price point.',
  },
  {
    id: 'OCC_VOLUME_TOTALS',
    label: 'OCC daily volume totals',
    host: 'marketdata.theocc.com',
    display: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    persist: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    quotedRestriction:
      'use or launch any automated system, including "robots", "spiders", or ' +
      '"offline readers"',
    termsUrl: 'https://www.theocc.com/terms-of-use',
    termsReadAt: '2026-08-29',
    basis:
      'OCC terms restrict automated systems. Whether that reaches an internal, ' +
      'non-commercial fetch of a published aggregate is not established. ' +
      'Open question: ask OCC whether internal non-commercial retrieval is permitted.',
  },
  {
    id: 'YAHOO_QUOTES',
    label: 'Yahoo Finance quotes / option chains',
    host: 'query1.finance.yahoo.com',
    display: { PRIVATE_RESEARCH: 'PROHIBITED', PUBLIC_COMMERCIAL: 'PROHIBITED' },
    persist: { PRIVATE_RESEARCH: 'PROHIBITED', PUBLIC_COMMERCIAL: 'PROHIBITED' },
    quotedRestriction:
      'automated access to the service is prohibited, including for private use',
    termsUrl: 'https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html',
    termsReadAt: '2026-08-29',
    basis:
      'The prohibition is written against the access method for any purpose, so ' +
      'private research does not escape it. Refused in both modes and both capabilities.',
  },
  {
    id: 'FINRA_SHORT_VOLUME',
    label: 'FINRA short sale volume files',
    host: 'cdn.finra.org',
    display: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    persist: { PRIVATE_RESEARCH: 'UNVERIFIED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    quotedRestriction:
      'data mining, scraping or harvesting tools (including robots)',
    termsUrl: 'https://www.finra.org/terms-and-conditions-use',
    termsReadAt: '2026-08-29',
    basis:
      'FINRA Terms of Use restriction (e) forbids scraping tools; restriction (m) ' +
      'separately forbids use in conjunction with machine learning or predictive ' +
      'analytics. Whether the terms published on finra.org reach the cdn.finra.org ' +
      'file host is not established. Open questions: does (m) prohibit training, ' +
      'inference, or both — and do the terms reach the CDN?',
  },
  {
    id: 'MARKETDATA_APP',
    label: 'MarketData.app options chains',
    host: 'api.marketdata.app',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    termsUrl: 'https://www.marketdata.app/terms/',
    termsReadAt: '2026-08-29',
    basis:
      'Licensed API consumed under an account the operator registered for. ' +
      'Redistribution rights are plan-dependent and not established, so commercial ' +
      'is UNVERIFIED.',
  },
  {
    id: 'SCHWAB_API',
    label: 'Schwab Developer market data',
    host: 'api.schwabapi.com',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    termsUrl: 'https://developer.schwab.com/termsandconditions',
    termsReadAt: '2026-08-29',
    basis:
      'Broker API consumed under the account holder\'s own agreement. Personal, ' +
      'non-display research use is covered; redistribution is a separate agreement.',
  },
  {
    id: 'TASTYTRADE_API',
    label: 'Tastytrade market data',
    host: 'api.tastytrade.com',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'UNVERIFIED' },
    termsUrl: 'https://developer.tastytrade.com/',
    termsReadAt: '2026-08-29',
    basis:
      'Broker API consumed under the account holder\'s own agreement. Same shape as ' +
      'Schwab: personal research covered, redistribution not established.',
  },
  {
    id: 'SIMULATION',
    label: 'Synthetic print generator',
    host: '(local)',
    display: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PERMITTED' },
    // Deliberately PERMITTED, not PROHIBITED. Synthetic data raises no rights
    // question at all — it is our own output. It is kept out of the research
    // record by the synthetic policy in `persistence/`, which is a *research
    // validity* control, not a rights one. Conflating the two would make the
    // rights layer mean two different things.
    persist: { PRIVATE_RESEARCH: 'PERMITTED', PUBLIC_COMMERCIAL: 'PERMITTED' },
    termsUrl: '(none — locally generated)',
    termsReadAt: '2026-08-29',
    basis:
      'Locally generated data. No third-party rights attach. Excluded from the ' +
      'track record by the synthetic policy, which is a separate control.',
  },
] as const;

const BY_ID = new Map<string, DatasetRights>(DATASETS.map((d) => [d.id, d]));

/**
 * Connector `source` strings, as they appear on a RawPrint, mapped to dataset
 * ids. A source with no mapping is unknown to the registry and is refused for
 * PERSIST by `classify`.
 */
const SOURCE_TO_DATASET: Readonly<Record<string, string>> = {
  tradier: 'TRADIER_STREAM',
  polygon: 'POLYGON_OPTIONS',
  cboe: 'CBOE_CDN_DELAYED_CHAIN',
  cboe_options: 'CBOE_CDN_DELAYED_CHAIN',
  cboeOptions: 'CBOE_CDN_DELAYED_CHAIN',
  occ: 'OCC_VOLUME_TOTALS',
  yahoo: 'YAHOO_QUOTES',
  finra: 'FINRA_SHORT_VOLUME',
  marketdata: 'MARKETDATA_APP',
  schwab: 'SCHWAB_API',
  tastytrade: 'TASTYTRADE_API',
  simulation: 'SIMULATION',
  // `seed` is the same generator as `simulation`, backdated to populate the
  // ring buffer at boot — the simulator, not a vendor dataset, and classifying
  // it anywhere else would misattribute output we generated to a third party.
  //
  // `finnhub` was mapped here too, for the same reason: its connector streamed
  // EQUITY trades and `generateFlowFromSpot` turned each one into a
  // manufactured OPTION print. That connector is gone, so no source string
  // needs the mapping. If Finnhub is ever used for what it actually publishes,
  // it needs a dataset entry of its own with the terms read — not this one.
  seed: 'SIMULATION',
  finnhub: 'FINNHUB_QUOTES',
  eventregistry: 'EVENT_REGISTRY_NEWS',
  twelvedata: 'TWELVEDATA_QUOTES',
  treasury: 'TREASURY_FISCALDATA',
  cftc: 'CFTC_COT',
  eia: 'EIA_OPEN_DATA',
  // Not an ingestion source: the bar-import CLI asks the connector gate under
  // this name, so the same rule that stops a connector stops the fetch.
  alpaca: 'ALPACA_BARS',
};

export function datasetIdForSource(source: string): string | undefined {
  return SOURCE_TO_DATASET[source];
}

/**
 * Whether a source is generated here rather than observed.
 *
 * `synthetic` on a print is the producer's own statement, and a producer that
 * forgets to make it would otherwise put a simulated print in the record as a
 * real one: SIMULATION is PERMITTED for PERSIST (it raises no rights question),
 * so the rights gate does not stop it. The dataset decides, not the flag alone.
 */
export function isSimulatedSource(source: string): boolean {
  return SOURCE_TO_DATASET[source] === 'SIMULATION';
}

export function getDataset(id: string): DatasetRights | undefined {
  return BY_ID.get(id);
}

export function listDatasets(): readonly DatasetRights[] {
  return DATASETS;
}

// ─── Decisions ──────────────────────────────────────────────────────────────

export interface RightsDecision {
  allowed: boolean;
  datasetId: string;
  capability: Capability;
  mode: BusinessMode;
  rightsClass: RightsClass | 'UNKNOWN_DATASET';
  /** Operator-facing explanation. Quotes the terms when there are terms. */
  reason: string;
}

/**
 * Classify one (dataset, capability, mode) triple without throwing.
 *
 * Use this where a refusal is a normal outcome to be labelled and reported —
 * the health endpoint, the persistence path's skip counter. Use `assertRights`
 * where a refusal should stop the call.
 */
export function classify(
  datasetId: string,
  capability: Capability,
  mode: BusinessMode = resolveBusinessMode(),
): RightsDecision {
  const ds = BY_ID.get(datasetId);
  if (!ds) {
    return {
      allowed: false,
      datasetId,
      capability,
      mode,
      rightsClass: 'UNKNOWN_DATASET',
      reason:
        `Dataset "${datasetId}" is not in the rights registry. An unregistered ` +
        `source is refused rather than defaulted — add it to DATASETS with its ` +
        `terms before using it.`,
    };
  }

  const cls = capability === 'DISPLAY' ? ds.display[mode] : ds.persist[mode];
  if (cls === 'PERMITTED') {
    return {
      allowed: true, datasetId, capability, mode, rightsClass: cls,
      reason: `${ds.label}: permitted for ${capability} in ${mode}. ${ds.basis}`,
    };
  }

  const quote = ds.quotedRestriction
    ? ` Publisher's terms state: "${ds.quotedRestriction}"`
    : '';

  return {
    allowed: false,
    datasetId,
    capability,
    mode,
    rightsClass: cls,
    reason:
      cls === 'PROHIBITED'
        ? `${ds.label}: ${capability} is prohibited in ${mode}.${quote} ` +
          `Terms: ${ds.termsUrl} (read ${ds.termsReadAt}). ${ds.basis}`
        : `${ds.label}: rights for ${capability} in ${mode} are UNVERIFIED, which ` +
          `is refused — uncertainty resolves to refusal, not to permission.${quote} ` +
          `Terms: ${ds.termsUrl} (read ${ds.termsReadAt}). ${ds.basis}`,
  };
}

export class RightsViolationError extends Error {
  readonly decision: RightsDecision;
  constructor(decision: RightsDecision) {
    super(decision.reason);
    this.name = 'RightsViolationError';
    this.decision = decision;
  }
}

/** Throwing form of `classify`. The message carries the quoted restriction. */
export function assertRights(
  datasetId: string,
  capability: Capability,
  mode: BusinessMode = resolveBusinessMode(),
): void {
  const d = classify(datasetId, capability, mode);
  if (!d.allowed) throw new RightsViolationError(d);
}

/** Convenience for the ingestion path, which knows a connector name. */
export function classifySource(
  source: string,
  capability: Capability,
  mode: BusinessMode = resolveBusinessMode(),
): RightsDecision {
  const id = datasetIdForSource(source);
  if (!id) {
    return {
      allowed: false,
      datasetId: `source:${source}`,
      capability,
      mode,
      rightsClass: 'UNKNOWN_DATASET',
      reason:
        `Connector source "${source}" has no entry in SOURCE_TO_DATASET, so its ` +
        `rights are unknown and ${capability} is refused. Map it to a dataset in ` +
        `provenance/rights.ts before using it.`,
    };
  }
  return classify(id, capability, mode);
}

/**
 * Snapshot for /api/health. Reports what the running process will actually do,
 * so the operator can see the mode in force and every refusal it implies
 * without reading the code.
 */
export function rightsSnapshot(mode: BusinessMode = resolveBusinessMode()) {
  return {
    mode,
    default: DEFAULT_BUSINESS_MODE,
    datasets: DATASETS.map((d) => ({
      id: d.id,
      label: d.label,
      host: d.host,
      display: d.display[mode],
      persist: d.persist[mode],
      termsUrl: d.termsUrl,
      termsReadAt: d.termsReadAt,
      ...(d.quotedRestriction ? { quotedRestriction: d.quotedRestriction } : {}),
    })),
  };
}

// ─── The connector gate ─────────────────────────────────────────────────────

/**
 * Whether a connector may run at all.
 *
 * This is the DISPLAY axis finally being enforced somewhere. Until now the
 * registry classified every dataset for DISPLAY and nothing ever asked: the
 * only call sites were `recorder.ts` (PERSIST) and the /api/health snapshot.
 * So `YAHOO_QUOTES` could be marked PROHIBITED for DISPLAY in both modes, and
 * `startIngestion` would start the Yahoo connector anyway and publish its
 * prints to every connected client — while a comment eleven hundred lines
 * later in the same file explained that Yahoo is "refused in the rights
 * registry, and reaching for it here would route around that refusal."
 *
 * **The rule here is deliberately narrower than `classify(id, 'DISPLAY')`.**
 * A connector is refused only when its DISPLAY class is PROHIBITED — an
 * established restriction, quoted from the publisher's own terms. UNVERIFIED
 * does NOT stop a connector, and that asymmetry is the registry's own
 * position, not a softening of it:
 *
 *   - The header states the fail-closed rule against the *persist* capability:
 *     "Anything not affirmatively PERMITTED is refused for PERSIST."
 *   - It gives the reason: "a source whose terms we have *not* verified is a
 *     much worse basis for a permanent record than for an ephemeral panel."
 *   - The Cboe entry says it is refused for PERSIST "anyway, because UNVERIFIED
 *     is not a basis for a permanent record" — conceding that DISPLAY is not
 *     refused on the same footing.
 *
 * If this gate refused UNVERIFIED too, DISPLAY and PERSIST would resolve
 * identically for every dataset in the registry and the two-axis design would
 * buy nothing. The distinction the header calls "the point" would be dead
 * code. UNVERIFIED sources therefore keep running and keep being reported with
 * their class and the quoted restriction, so the open question stays visible
 * rather than being silently resolved in either direction.
 *
 * An unregistered source is NOT refused here either, for a different reason:
 * this gate is scoped to sources the registry actually covers. The macro,
 * news and sentiment connectors (FRED, CoinGecko, Reddit, NewsAPI, Stooq,
 * TwelveData, FMP, FlashAlpha) emit no prints and have no dataset entry;
 * refusing them here would take down half the app on a coverage gap rather
 * than on a rights finding. `classify` still refuses them for PERSIST, which
 * is where an unregistered source actually does damage.
 *
 * There is no override. A bypass flag over an established, quoted prohibition
 * would be worse than having no gate, because it would let the refusal be
 * turned off by whoever is least likely to have read the terms.
 */
export interface ConnectorGateDecision {
  /** The connector `source` string as ingestion knows it. */
  source: string;
  allowed: boolean;
  /** Absent when the source has no registry entry. */
  datasetId?: string;
  /** The DISPLAY class that produced this decision. */
  rightsClass: RightsClass | 'UNREGISTERED';
  mode: BusinessMode;
  /** Operator-facing, and public: this string reaches /api/health. */
  reason: string;
}

export function mayOperateConnector(
  source: string,
  mode: BusinessMode = resolveBusinessMode(),
): ConnectorGateDecision {
  const id = datasetIdForSource(source);
  if (!id) {
    return {
      source,
      allowed: true,
      rightsClass: 'UNREGISTERED',
      mode,
      reason:
        `Connector "${source}" has no entry in SOURCE_TO_DATASET, so no DISPLAY ` +
        `restriction is established for it and it is not stopped here. It is still ` +
        `refused for PERSIST as an unregistered source. Map it in ` +
        `provenance/rights.ts if it can reach the tape.`,
    };
  }

  const ds = BY_ID.get(id)!;
  const cls = ds.display[mode];

  if (cls === 'PROHIBITED') {
    return {
      source,
      allowed: false,
      datasetId: id,
      rightsClass: cls,
      mode,
      reason:
        `Refused on data rights, not a fault: ${ds.label} prohibits DISPLAY in ` +
        `${mode}, so the connector is never started. Publisher's terms state: ` +
        `"${ds.quotedRestriction ?? '(no quote recorded)'}" — ${ds.termsUrl} ` +
        `(read ${ds.termsReadAt}). ${ds.basis}`,
    };
  }

  if (cls === 'UNVERIFIED') {
    return {
      source,
      allowed: true,
      datasetId: id,
      rightsClass: cls,
      mode,
      reason:
        `${ds.label}: DISPLAY rights in ${mode} are UNVERIFIED. The connector runs — ` +
        `an unresolved question is not an established prohibition — but nothing it ` +
        `produces is persisted, and the open question stands. ` +
        `Terms: ${ds.termsUrl} (read ${ds.termsReadAt}). ${ds.basis}`,
    };
  }

  return {
    source,
    allowed: true,
    datasetId: id,
    rightsClass: cls,
    mode,
    reason: `${ds.label}: DISPLAY permitted in ${mode}. ${ds.basis}`,
  };
}

/**
 * Every connector the gate refuses in the given mode. Rendered into
 * /api/health so a source that is off for a rights reason is distinguishable
 * from one that is off for a missing key or a vendor outage.
 */
export function refusedConnectors(
  mode: BusinessMode = resolveBusinessMode(),
): ConnectorGateDecision[] {
  return Object.keys(SOURCE_TO_DATASET)
    .map((s) => mayOperateConnector(s, mode))
    .filter((d) => !d.allowed);
}
