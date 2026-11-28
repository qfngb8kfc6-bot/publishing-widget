import { acceptTitleCorrection, displayCompanyName, calibrateRelevanceScore, combineHybridScore, buildProfessionalProfile, createEvent, createProfessionalScorer, roleSubjectLabel, roleSubjectTerms, subjectMatcher, mapInSlices, displayRelevanceScore, passesRelevanceThreshold, RANKING_VERSION, RELEVANCE_THRESHOLDS, scoreProfessionalArticle, type Intent, type NormalizedArticle, type PublisherRegistry, type RelevanceResult, type RelevanceScoreComponents } from '../core';
import { aiResponseDiagnostics, AIProviderError, type AIResponseDiagnostics } from '../ai/provider';
import { AI_OPERATION_TIMEOUT_CAP_MS } from '../ai/config';
import { mergeProfessionalProfileEnhancement, validateProfessionalProfileEnhancement, withCompanyPeers, validateReportContent, validateSubjectVocabulary, validateSemanticResults, type ExplanationRejection, type ExplanationShapeIssue } from '../ai/validation';
import type { AIRecommendationLayer, EnrichedIntent, ProfessionalAIProvider, ReportContentRequest, SemanticCandidate } from '../ai/types';
import { BoundedCompanyInputResolver, classifyCompanyInput, type CompanyContextProvider, type CompanyInputResolver, type ResolvedCompanyInput } from '../server/company';
import { WIDGET_VERSION } from '../version';
import type { ReportRecord, ReportRecommendation, GenerateReportInput, ReportPerformanceTiming } from './types';
import type { ReportStore } from './types';
import type { StoredAnalyticsEvent } from '../analytics/types';
import type { AnalyticsStore } from '../analytics/types';
import { ImageProbe } from './image-probe';
import type { PublisherManifest } from '../publishers/manifest';
import { buildCompanyNameIndex, suggestCompany, type CompanyNameIndex } from './company-suggestion';
import { articleSupportsTheme, MAX_SHOWN_THEME_ARTICLE_IDS, consolidateThemes, dropDeniedThemes, profileForTheme, selectReportThemes, themeSupport } from './themes';
import type { ServerLogFields, StructuredLogger } from '../server/logging';
import { safeLogText } from '../server/logging';
import { allocateEditorialSections, articleIdentityKeys } from './sections';
import { orderByRecency, preferRecentLead } from './recency';
import { isPastEventPreview } from './past-events';
import { articleRelationship, limitOwnCompanyShare, MIN_MARKET_CONTEXT_STORIES, namesOwnCompany, orderMarketContext, OWN_COMPANY_MAX_SHARE, restoreHeldBack, THIN_REPORT_STORIES } from './relationship';
import { collapseNearDuplicates } from './near-duplicates';
import { explanationQualityWarnings, explanationRestatement, ownCompanyMisframed, whyRestatesStory, summaryQualityWarnings, type ContentQualityCode, type RestatedRule } from '../ai/content-quality';
import { angleForArticle, normalizeAngle } from '../ai/angles';
import { articleTiming } from '../ai/providers/openai-compatible';
import { PublisherCatalogueCache, type CatalogueArticleIndex, type CatalogueCacheDiagnostics } from './catalogue-cache';
import { MAX_GENERATION_THEMES, type GenerationProgress } from './generation-jobs';
import { storyCodeFromUrl } from '../publishers/content/wvc';
import { publisherDomain } from '../publishers/manifest';
import type { ArticleLead } from './article-texts';

/**
 * Server-side full-text lookup (enriched publishers, only while enrichment is enabled). Leads feed the AI content
 * call; only the derived subscriberOnly flag ever reaches a report.
 */
export interface FullTextLookup {
  covers(publisherId: string): boolean;
  leads(publisherId: string, storyCodes: readonly string[], maxChars: number): Promise<ArticleLead[]>;
}

/** Characters of each selected article's full text sent to the AI content call. */
export const AI_LEAD_CHARS = 800;
/** The lookup is on the request path: past this, the report is written without leads, as before enrichment. */
const FULL_TEXT_LOOKUP_TIMEOUT_MS = 1500;

/** The only full-text-derived field a public recommendation carries; absent when no text is stored. */
function withSubscriberOnly(recommendations: ReportRecommendation[], texts: ReadonlyMap<string, { isPrivate: boolean }>): ReportRecommendation[] {
  return texts.size ? recommendations.map((recommendation) => {
    const text = texts.get(recommendation.articleId);
    return text ? { ...recommendation, subscriberOnly: text.isPrivate } : recommendation;
  }) : recommendations;
}

export const GENERATION_VERSION = '1.2';

function clockMs(): number { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }

/** Any single generation span above this is logged individually so untimed stalls are visible in production. */
const SLOW_SPAN_MS = 1_000;
/** Near-duplicate check covers the head of the ranked list: everything that can reach a rerank or a report. */
const DUPLICATE_SCAN_LIMIT = 100;

/**
 * Content calls are split so no single call writes more than ~350 output tokens: S writes the summary, cited IDs
 * and theme lines; E1..En write explanations for at most four articles each. All run in parallel, so the report
 * waits for the slowest call, not the sum. At most four E batches keep a report at five content calls.
 */
const EXPLANATION_BATCH_SIZE = 4;
/** Part W (why retry) is skipped when less than this is left of the content budget. */
const MIN_WHY_RETRY_MS = 1_000;
const MAX_EXPLANATION_BATCHES = 4;

/** Contiguous, evenly sized batches of at most EXPLANATION_BATCH_SIZE (8 → 4+4, 7 → 4+3, 5 → 3+2). */
export function explanationBatches<T>(items: T[]): T[][] {
  const explained = items.slice(0, EXPLANATION_BATCH_SIZE * MAX_EXPLANATION_BATCHES);
  const count = Math.ceil(explained.length / EXPLANATION_BATCH_SIZE);
  const batches: T[][] = [];
  for (let index = 0, start = 0; index < count; index += 1) {
    const size = Math.ceil((explained.length - start) / (count - index));
    batches.push(explained.slice(start, start + size));
    start += size;
  }
  return batches;
}

/** "acme-sports.co.uk" → "Acme Sports": a display name when neither the resolver nor the site gave one. */
function companyLabelFromDomain(domain: string): string {
  return (domain.split('.')[0] ?? domain).replace(/[-_]+/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase());
}

/** Role themes shown while a report is generated: the report's own theme choice first, then direct interests. */
function loadingThemes(profile: ReturnType<typeof buildProfessionalProfile>): string[] {
  const seen = new Set<string>();
  return [...selectReportThemes(profile), ...profile.directInterests, ...profile.professionalInterests].filter((theme) => {
    const key = theme.toLowerCase().trim();
    if (!key || key.length > 48 || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_GENERATION_THEMES);
}
const ENRICHED_PROFILE_TTL_MS = 24 * 60 * 60 * 1000;
/** Companies whose peers and sub-brands are kept in memory; the oldest entry leaves first. */
const COMPANY_PEERS_CACHE_LIMIT = 2_000;

interface EnrichmentParts { main?: unknown; vocabulary?: string[] }
interface EnrichmentResult { profile?: ReturnType<typeof buildProfessionalProfile>; complete: boolean; needsVocabulary: boolean; parts: EnrichmentParts }

/** Bound on queued background analytics writes so an unavailable store cannot grow memory without limit. */
const MAX_PENDING_ANALYTICS_WRITES = 500;

function cacheSafeSource(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cacheSafeSource);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => key !== 'headers').sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, cacheSafeSource(item)]));
}

function catalogueCacheKey(definition: NonNullable<ReturnType<PublisherRegistry['get']>>, runtimeDiagnostics?: Partial<ServerLogFields>): string | undefined {
  const source = definition.manifest?.contentSource;
  if (!source) return undefined;
  return JSON.stringify({ runtimeVersion: runtimeDiagnostics?.runtimeVersion ?? 0, configVersion: definition.manifest?.publisherConfigVersion ?? 'legacy', source: cacheSafeSource(source) });
}

function createPerformanceTiming(publisherId: string, requestId?: string): ReportPerformanceTiming {
  return { requestId, publisherId, cacheHit: false, cacheAgeMs: 0, catalogueItemCount: 0, runtimeMs: 0, companyResolutionMs: 0, profileMs: 0, aiProfileMs: 0, catalogueCacheLookupMs: 0, catalogueSnapshotLookupMs: 0, catalogueRefreshMs: 0, sourceFetchMs: 0, sourceReadMs: 0, sourceParseMs: 0, normalizationMs: 0, preselectionMs: 0, deterministicRankingMs: 0, aiRerankingMs: 0, aiExplanationsMs: 0, briefingSummaryMs: 0, sectionAllocationMs: 0, persistenceMs: 0, totalMs: 0 };
}

function reportId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `report_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function sessionId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `session_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timeoutId = setTimeout(() => reject(new AIProviderError('timeout')), timeoutMs); }),
  ]).finally(() => { if (timeoutId) clearTimeout(timeoutId); });
}

function isProfessionalAIProvider(provider: AIRecommendationLayer['provider']): provider is ProfessionalAIProvider {
  return typeof (provider as Partial<ProfessionalAIProvider>).enhanceProfessionalProfile === 'function'
    && typeof (provider as Partial<ProfessionalAIProvider>).generateReportContent === 'function';
}

function createIntent(profile: ReturnType<typeof buildProfessionalProfile>, publisherId: string): Intent {
  const answers = { companyUrl: profile.companyUrl, companyDomain: profile.companyDomain, companyName: profile.companyName ?? profile.company.name ?? '', jobTitle: profile.jobTitle };
  const subjectTerms = roleSubjectTerms(profile.role);
  const onSubject = subjectMatcher(profile.role);
  if (subjectTerms && onSubject) {
    // A generic titled role preselects on its subject: subject concepts at full weight, everything else
    // (leadership themes, company activities, generic AI search terms) at adjacent weight only.
    const subjectInterests = [...new Set([...subjectTerms, ...profile.directInterests.filter(onSubject)])];
    return {
      publisherId,
      answers,
      queryText: profile.semanticQueries.join(' '),
      keywords: profile.searchTerms.filter(onSubject),
      interests: subjectInterests,
      personas: [roleSubjectLabel(profile.role)!],
      directInterests: subjectInterests,
      adjacentInterests: [...new Set([...profile.adjacentInterests, ...profile.professionalInterests.filter((value) => !onSubject(value))])],
      excludedConcepts: profile.excludedConcepts,
    };
  }
  return {
    publisherId,
    answers,
    queryText: profile.semanticQueries.join(' '),
    keywords: profile.searchTerms,
    interests: profile.professionalInterests,
    personas: [profile.role.function, ...profile.role.professionalThemes],
    directInterests: profile.directInterests,
    adjacentInterests: profile.adjacentInterests,
    excludedConcepts: profile.excludedConcepts,
  };
}

function createEnrichedIntent(profile: ReturnType<typeof buildProfessionalProfile>, publisherId: string): EnrichedIntent {
  const baseIntent = createIntent(profile, publisherId);
  const subjectTerms = roleSubjectTerms(profile.role);
  return {
    ...baseIntent,
    baseIntent,
    primaryThemes: (subjectTerms ? baseIntent.directInterests ?? [] : profile.professionalInterests).slice(0, 24),
    relatedThemes: (subjectTerms ? baseIntent.adjacentInterests ?? [] : profile.retrieval.topicConcepts).slice(0, 32),
    searchTerms: baseIntent.keywords.slice(0, 48),
    entities: profile.entities.slice(0, 24),
    excludedConcepts: profile.excludedConcepts.slice(0, 24),
    persona: roleSubjectLabel(profile.role) ?? profile.role.function,
    industry: profile.company.industry,
    ...(subjectTerms ? { subject: roleSubjectLabel(profile.role), subjectTerms: subjectTerms.slice(0, 24) } : {}),
    ...(profile.role.executive ? { executive: true } : {}),
  };
}

/**
 * A neutral, factual line for a theme result: the first sentence of the article's own description, without
 * restating the reader's role. Used until theme results get AI explanations.
 */
export function factualLine(article: Pick<NormalizedArticle, 'title' | 'description' | 'summary' | 'contentSnippet'>): string {
  const text = (article.description ?? article.summary ?? article.contentSnippet ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return article.title;
  const sentence = text.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? text;
  if (sentence.length <= 220) return sentence;
  const clipped = sentence.slice(0, 220);
  return `${clipped.slice(0, Math.max(clipped.lastIndexOf(' '), 160)).trim()}…`;
}

function reportSummary(profile: ReturnType<typeof buildProfessionalProfile>, selectedCount: number): string {
  const focus = profile.directInterests.slice(0, 4).join(', ') || profile.professionalInterests.slice(0, 4).join(', ');
  return `Based on your role in ${profile.role.rawTitle} at ${profile.companyName ?? profile.companyDomain}, this briefing focuses on ${focus} and includes ${selectedCount} selected ${selectedCount === 1 ? 'story' : 'stories'} with a clear connection to your work.`;
}

/** A main-report match at or above this display score is a strong fit (featured stories start at 55). */
export const STRONG_FIT_SCORE = 45;
const MIN_DIRECT_FOR_FULL_COVERAGE = 3;

/** True when the best match is below a strong fit or fewer than three direct matches exist. */
function hasLimitedCoverage(items: ReadonlyArray<Pick<RankedCandidate, 'finalScore' | 'relevanceType'>>): boolean {
  if (!items.length) return true;
  const best = Math.max(...items.map((item) => displayRelevanceScore(item.finalScore)));
  return best < STRONG_FIT_SCORE || items.filter((item) => item.relevanceType === 'direct').length < MIN_DIRECT_FOR_FULL_COVERAGE;
}

/** The reader's field in plain words: "software engineering", "sustainability", or the role title. */
function readerField(profile: ReturnType<typeof buildProfessionalProfile>): string {
  return roleSubjectLabel(profile.role) ?? profile.role.subjectLabel ?? (profile.role.roleSource === 'dedicated' ? profile.role.function.toLowerCase() : profile.jobTitle);
}

/** "SGI Europe's coverage for software engineering is limited. These are the closest stories on wearables and AI." */
export function limitedCoverageNote(publisherName: string, profile: ReturnType<typeof buildProfessionalProfile>, themes: readonly string[]): string {
  const closest = themes.slice(0, 2);
  return `${publisherName}’s coverage for ${readerField(profile)} is limited. These are the closest stories${closest.length ? ` on ${closest.join(' and ')}` : ''}.`;
}

/** Lowest main-report display score, between the relevance threshold and a strong fit. */
export function themeResultFloor(report: Pick<ReportRecord, 'recommendations'>): number {
  const scores = report.recommendations.map((recommendation) => recommendation.displayScore).filter((score) => Number.isFinite(score));
  const weakest = scores.length ? Math.min(...scores) : RELEVANCE_THRESHOLDS.candidate;
  return Math.min(STRONG_FIT_SCORE, Math.max(RELEVANCE_THRESHOLDS.candidate, weakest));
}

function limitedCoverageSummary(profile: ReturnType<typeof buildProfessionalProfile>): string {
  return `These are the closest stories in the current coverage; read them as context rather than a direct briefing on ${readerField(profile)}.`;
}

type GenerationFailure = Error & { generationStage?: string };

function annotateGenerationFailure(error: unknown, stage: string): void {
  if (error instanceof Error && !(error as GenerationFailure).generationStage) (error as GenerationFailure).generationStage = stage;
}

interface RankedCandidate {
  article: NormalizedArticle;
  relevanceSignals: string[];
  deterministicScore: number;
  semanticScore?: number;
  semanticSignals: string[];
  finalScore: number;
  rankingMode: 'deterministic' | 'hybrid';
  relevanceType: 'direct' | 'adjacent';
  confidence?: number;
  directMatches: string[];
  adjacentMatches: string[];
  scoreComponents?: RelevanceScoreComponents;
  /** The AI reranker flagged this article as not genuinely helping the reader. */
  weakFit?: boolean;
}

/** Fewest recommendations a report keeps; below this, weak-fit articles stay but are marked lower confidence. */
const MIN_REPORT_RECOMMENDATIONS = 3;

/**
 * Why the AI rerank took an article out: not in its response, marked keep:false, blended score under the
 * threshold, or flagged weak and removed before the content call (weak_removed).
 */
type RerankDropReason = 'not_returned' | 'keep_false' | 'below_threshold' | 'weak_removed';

/**
 * Removes weak-fit articles (quality over quantity). If that would leave fewer than the minimum, the strongest
 * weak articles stay in rank order and are returned as lower confidence.
 */
function removeWeakFits(ranked: RankedCandidate[], weakIds: ReadonlySet<string>): { kept: RankedCandidate[]; removed: RankedCandidate[]; lowerConfidenceIds: Set<string> } {
  const strong = ranked.filter((item) => !weakIds.has(item.article.id));
  const weak = ranked.filter((item) => weakIds.has(item.article.id));
  const retainedWeak = weak.slice(0, Math.max(0, MIN_REPORT_RECOMMENDATIONS - strong.length));
  const retained = new Set([...strong, ...retainedWeak]);
  return { kept: ranked.filter((item) => retained.has(item)), removed: weak.filter((item) => !retained.has(item)), lowerConfidenceIds: new Set(retainedWeak.map((item) => item.article.id)) };
}

/**
 * Executive readers (CEO, MD, CFO...): weak-fit removal never leaves the report with fewer than `minimum` stories
 * not about the reader's company, nor with own-company stories over 60%, while removed ones exist. The best removed
 * ones (rank order) stay as lower confidence. `minimum` defaults to the market-context floor; the restore step asks
 * for more only to fill a thin report before any own-company story is restored.
 */
export function keepMarketWeakFits(result: ReturnType<typeof removeWeakFits>, ranked: readonly RankedCandidate[], isMarket: (item: RankedCandidate) => boolean, minimum = MIN_MARKET_CONTEXT_STORIES): ReturnType<typeof removeWeakFits> & { keptMarket: RankedCandidate[] } {
  const market = result.kept.filter(isMarket).length;
  const own = result.kept.length - market;
  // Smallest market count with own <= 60% of the report.
  const forShare = Math.ceil((own * (1 - OWN_COMPANY_MAX_SHARE)) / OWN_COMPANY_MAX_SHARE - 1e-9);
  const needed = Math.max(minimum, forShare) - market;
  const back = needed > 0 ? result.removed.filter(isMarket).slice(0, needed) : [];
  if (!back.length) return { ...result, keptMarket: [] };
  const keep = new Set([...result.kept, ...back]);
  return { kept: ranked.filter((item) => keep.has(item)), removed: result.removed.filter((item) => !keep.has(item)), lowerConfidenceIds: new Set([...result.lowerConfidenceIds, ...back.map((item) => item.article.id)]), keptMarket: back };
}

/** Where a story left (or stayed in) the report, for selection_trace: IDs and codes only, never text. */
export type SelectionOutcome = 'selected' | 'weak' | 'duplicate' | 'capped' | 'restored' | 'relaxed' | 'dropped';
export interface SelectionDrop { articleId: string; outcome: SelectionOutcome; reason?: string }
type SelectionStage = 'ranking' | 'rerank' | 'cap' | 'content' | 'restore' | 'balance' | 'final';

/** Most characters of one selection_trace line; entries for shown stories come first, so they are never cut. */
const SELECTION_TRACE_MAX_CHARS = 4_000;

/** Records each article's latest stage and outcome in a report's selection; one log line at the end. */
class SelectionTrace {
  private readonly entries = new Map<string, { stage: SelectionStage; outcome: SelectionOutcome; reason?: string }>();
  note(stage: SelectionStage, articleId: string, outcome: SelectionOutcome, reason?: string): void {
    this.entries.delete(articleId);
    this.entries.set(articleId, { stage, outcome, ...(reason ? { reason } : {}) });
  }
  outcome(articleId: string): SelectionOutcome | undefined { return this.entries.get(articleId)?.outcome; }
  /** "articleId|stage|outcome|reason" entries joined by ";", shown stories first, at most SELECTION_TRACE_MAX_CHARS. */
  line(shownIds: readonly string[]): { selectionTrace: string; traceEntries: number } {
    const shown = new Set(shownIds);
    const ordered = [...shownIds.filter((id) => this.entries.has(id)), ...[...this.entries.keys()].filter((id) => !shown.has(id))];
    const parts: string[] = [];
    let length = 0;
    for (const id of ordered) {
      const entry = this.entries.get(id)!;
      const part = [safeLogText(id, 200), entry.stage, entry.outcome, entry.reason].filter(Boolean).join('|');
      if (length + part.length + 1 > SELECTION_TRACE_MAX_CHARS) break;
      parts.push(part);
      length += part.length + 1;
    }
    return { selectionTrace: parts.join(';'), traceEntries: this.entries.size };
  }
}

/**
 * Lowest score a market-context story may have: the report threshold minus 15 points. (There is no separate
 * score-based weak-fit floor: weak fits are kept by count, MIN_REPORT_RECOMMENDATIONS, not by score.) Used only
 * to guarantee a report some stories beyond the reader's own company; the report threshold itself is unchanged.
 */
/** How long the report waits, after its AI calls, for logo probes still running (they started before those calls). */
export const LOGO_PROBE_FINAL_WAIT_MS = 300;

/**
 * Hosts story images may be probed on: the manifest's imageHostnames, else the content source's own hosts plus its
 * imageHostnames (set in the admin Content source JSON, e.g. SGI's "d1f00kj7ad54bu.cloudfront.net").
 */
export function imageHostsFor(manifest: PublisherManifest | undefined): string[] {
  if (manifest?.imageHostnames?.length) return [...manifest.imageHostnames];
  const source = manifest?.contentSource as { allowedHostnames?: string[]; imageHostnames?: string[]; rss?: { allowedHostnames?: string[] } } | undefined;
  return [...new Set([...(source?.allowedHostnames ?? []), ...(source?.imageHostnames ?? []), ...(source?.rss?.allowedHostnames ?? [])].map((host) => host.toLowerCase()))];
}

export const RELAXED_MARKET_FLOOR = RELEVANCE_THRESHOLDS.candidate - 15;

/** Candidates kept for the market-context guarantee: enough for the needed stories and their spares. */
const RELAXED_POOL_LIMIT = 40;

/**
 * Candidates outside the ranked report pool scoring at least RELAXED_MARKET_FLOOR, best first: deterministic
 * candidates the rerank dropped (with their blended score; never keep:false) or that were past its limit, then
 * below-threshold candidates with some direct or adjacent evidence. Near-duplicates of ranked stories leave.
 */
function relaxedMarketPool<T extends RankedCandidate & { result: RelevanceResult }>(allScored: readonly T[], deterministicRanked: readonly RankedCandidate[], ranked: readonly RankedCandidate[], keepFalseIds: ReadonlySet<string>, blendedScores: ReadonlyMap<string, number>): RankedCandidate[] {
  const rankedIds = new Set(ranked.map((item) => item.article.id));
  const dropped = deterministicRanked
    .filter((item) => !rankedIds.has(item.article.id) && !keepFalseIds.has(item.article.id))
    .map((item) => { const blended = blendedScores.get(item.article.id); return blended === undefined ? item : { ...item, finalScore: blended }; });
  const below = allScored
    .filter((item) => !passesRelevanceThreshold(item.result) && (item.result.relevanceType === 'direct' || item.result.relevanceType === 'adjacent' || item.result.relevanceType === 'weak'))
    .map(({ result, ...item }): RankedCandidate => ({ ...item, relevanceType: result.relevanceType === 'direct' ? 'direct' : 'adjacent' }));
  const candidates = [...dropped, ...below]
    .filter((item) => item.finalScore >= RELAXED_MARKET_FLOOR)
    .sort((left, right) => right.finalScore - left.finalScore)
    .slice(0, RELAXED_POOL_LIMIT * 2);
  // Ranked stories first, so a candidate that repeats one of them (either way round) is the one that leaves.
  const { collapsed } = collapseNearDuplicates([...ranked, ...candidates], ranked.length + candidates.length);
  const duplicateIds = new Set(collapsed.flatMap((pair) => (rankedIds.has(pair.keptId) ? [pair.removedId] : rankedIds.has(pair.removedId) ? [pair.keptId] : [pair.removedId])));
  return candidates.filter((item) => !duplicateIds.has(item.article.id)).slice(0, RELAXED_POOL_LIMIT);
}

/** Outcome of an optional AI stage: a validated value, or the reason it fell back. */
interface AIOutcome<T> {
  value?: T;
  errorCode?: string;
}

type ObserveAIResponse = <R>(raw: R) => R;

function aiDiagnosticFields(diagnostics: AIResponseDiagnostics | undefined): Partial<ServerLogFields> {
  if (!diagnostics) return {};
  return { aiHttpStatus: diagnostics.httpStatus, aiFinishReason: diagnostics.finishReason, aiPromptTokens: diagnostics.promptTokens, aiCompletionTokens: diagnostics.completionTokens, aiReasoningTokens: diagnostics.reasoningTokens };
}

interface CachedEnrichedProfile {
  expiresAt: number;
  profile: ReturnType<typeof buildProfessionalProfile>;
}

export class ReportGenerationService {
  private readonly companyResolver: CompanyInputResolver;
  private readonly enrichedProfileCache = new Map<string, CachedEnrichedProfile>();
  private analyticsQueue: Promise<void> = Promise.resolve();
  private pendingAnalyticsWrites = 0;
  private readonly enrichedProfileInFlight = new Map<string, Promise<ReturnType<typeof buildProfessionalProfile> | undefined>>();
  private readonly enrichmentRetries = new Map<string, Promise<ReturnType<typeof buildProfessionalProfile> | undefined>>();
  /** Peers and sub-brands per publisher and company domain (any role), from the last enrichment that returned them. */
  private readonly companyPeers = new Map<string, { peers: string[]; subBrands: string[]; expiresAt: number }>();

  /**
   * Caches an enrichment's peers and sub-brands for the company, or, when this profile has none (enrichment off,
   * failed, or silent on them), applies the company's cached ones. With neither, the profile is unchanged.
   */
  private applyCompanyPeers(publisherId: string, domain: string, profile: ReturnType<typeof buildProfessionalProfile>): ReturnType<typeof buildProfessionalProfile> {
    const key = `${publisherId}:${domain.toLowerCase()}`;
    if (profile.peers?.length || profile.subBrands?.length) {
      this.companyPeers.delete(key);
      this.companyPeers.set(key, { peers: profile.peers ?? [], subBrands: profile.subBrands ?? [], expiresAt: Date.now() + ENRICHED_PROFILE_TTL_MS });
      if (this.companyPeers.size > COMPANY_PEERS_CACHE_LIMIT) this.companyPeers.delete(this.companyPeers.keys().next().value!);
      return profile;
    }
    const cached = this.companyPeers.get(key);
    if (!cached) return profile;
    if (cached.expiresAt <= Date.now()) { this.companyPeers.delete(key); return profile; }
    return withCompanyPeers(profile, cached.peers, cached.subBrands);
  }

  constructor(private readonly registry: PublisherRegistry, private readonly companyProvider: CompanyContextProvider, private readonly reports: ReportStore, private readonly analytics?: AnalyticsStore, private readonly ai?: AIRecommendationLayer, private readonly logger?: StructuredLogger, private readonly runtimeDiagnostics?: (publisherId: string) => Partial<ServerLogFields>, companyResolver?: CompanyInputResolver, private readonly catalogueCache = new PublisherCatalogueCache(), private readonly fullText?: FullTextLookup, private readonly imageProbe?: ImageProbe) {
    this.companyResolver = companyResolver ?? new BoundedCompanyInputResolver();
  }

  private logIbi(input: Pick<GenerateReportInput, 'publisherId' | 'requestId'>, message: string, fields: Parameters<StructuredLogger['info']>[1] = {}): void {
    if (input.publisherId !== 'ibi' || !this.logger) return;
    this.logger.info(message, { requestId: input.requestId, publisherId: input.publisherId, ...fields });
  }

  private logIbiError(input: Pick<GenerateReportInput, 'publisherId' | 'requestId'>, stage: string, error: unknown, diagnostics: Partial<ServerLogFields> = {}): void {
    if (!this.logger) return;
    const fields: ServerLogFields = {
      ...this.runtimeDiagnostics?.(input.publisherId),
      ...diagnostics,
      requestId: input.requestId,
      publisherId: input.publisherId,
      stage,
      failureStage: stage,
      errorCode: safeLogText(error instanceof Error ? error.message : undefined, 160),
      errorName: error instanceof Error ? error.name : 'unknown',
      errorMessage: safeLogText(error instanceof Error ? error.message : 'Unknown generation failure'),
    };
    this.logger.error('generation_failed', fields);
    if (input.publisherId === 'ibi') this.logger.error('ibi_generation_failed', fields);
  }

  private markStage(input: Pick<GenerateReportInput, 'publisherId' | 'requestId'>, stage: string): void {
    this.logger?.info('generation_stage', { requestId: input.requestId, publisherId: input.publisherId, stage });
  }

  /** Reports progress to an asynchronous generation's status; a failing listener never affects the report. */
  private progress(input: Pick<GenerateReportInput, 'onProgress'>, update: GenerationProgress): void {
    try { input.onProgress?.(update); } catch { /* status is best effort */ }
  }

  /**
   * Resolves the company input (name or URL) with the same failure annotation and logging as generate. Asynchronous
   * generation calls it before creating the job, so an unknown company is reported to the widget, not the loader.
   */
  /**
   * Starts header-only logo probes for the stories' images (allowlisted image hosts only, cached per URL) and
   * returns a function that waits at most `ms` more for them. Stories whose probe has not finished, failed or
   * is not allowed keep the browser-side behaviour; the report is never held up for longer than that.
   */
  private startLogoProbes(definition: NonNullable<ReturnType<PublisherRegistry['get']>>, articles: readonly NormalizedArticle[]): (ms: number) => Promise<Set<string>> {
    const logos = new Set<string>();
    const hosts = imageHostsFor(definition.manifest);
    const withImages = articles.filter((article) => article.imageUrl);
    if (!this.imageProbe || !hosts.length || !withImages.length) return async () => logos;
    const all = Promise.all(withImages.map((article) => this.imageProbe!.isLogo(article.imageUrl!, hosts).then((logo) => { if (logo) logos.add(article.id); }, () => undefined)));
    return async (ms) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([all, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
      if (timer) clearTimeout(timer);
      return new Set(logos);
    };
  }

  /** Company-name indexes per cached catalogue (dropped with it when the catalogue is refreshed). */
  private readonly companyNameIndexes = new WeakMap<readonly NormalizedArticle[], CompanyNameIndex>();

  /**
   * "Did you mean Nike?": a frequent catalogue company one edit from a typed company name the catalogue rarely
   * names. Uses the cached catalogue only (never loads one) and never blocks generation. Names only, not URLs.
   */
  companySuggestion(publisherId: string, typed: string): string | undefined {
    const value = typed.replace(/\s+/g, ' ').trim();
    if (!value || classifyCompanyInput(value) !== 'company_name') return undefined;
    const articles = this.catalogueCache.peek(publisherId);
    if (!articles?.length) return undefined;
    let index = this.companyNameIndexes.get(articles);
    if (!index) {
      index = buildCompanyNameIndex(articles);
      this.companyNameIndexes.set(articles, index);
    }
    return suggestCompany(index, value);
  }

  async resolveCompanyInput(input: Pick<GenerateReportInput, 'publisherId' | 'requestId' | 'companyUrl'>): Promise<ResolvedCompanyInput> {
    const inputType = classifyCompanyInput(input.companyUrl);
    try {
      return await this.companyResolver.resolve(input.companyUrl);
    } catch (error) {
      annotateGenerationFailure(error, inputType === 'company_name' ? 'company_resolution' : 'company_normalization');
      this.logIbiError(input, inputType === 'company_name' ? 'company_resolution' : 'company_normalization', error, {
        companyInputType: inputType,
        companyResolutionAttempted: inputType === 'company_name',
        companyResolutionSucceeded: false,
        resolvedHostnamePresent: false,
        resolutionMethod: inputType === 'domain' ? 'submitted_domain' : 'bounded_public_site',
      });
      throw error;
    }
  }

  /**
   * Queues an analytics write without blocking generation. Writes run one at a time in event
   * order on a single connection; failures are logged and never reach the request.
   */
  private track(name: Parameters<typeof createEvent>[0], publisherId: string, sessionId: string, metadata?: Record<string, string | number | boolean>, requestId?: string): void {
    const analytics = this.analytics;
    if (!analytics) return;
    if (this.pendingAnalyticsWrites >= MAX_PENDING_ANALYTICS_WRITES) {
      this.logger?.error('analytics_write_dropped', { requestId, publisherId, operation: name });
      return;
    }
    const event = createEvent(name, publisherId, sessionId, metadata);
    const stored = { ...event, eventId: event.eventId!, schemaVersion: event.schemaVersion!, receivedAt: new Date().toISOString() } as StoredAnalyticsEvent;
    this.pendingAnalyticsWrites += 1;
    this.analyticsQueue = this.analyticsQueue
      .then(async () => {
        const startedAt = clockMs();
        await analytics.append([stored]);
        this.noteSpan({ requestId, publisherId }, `analytics-write:${name}`, clockMs() - startedAt);
      })
      .catch((error: unknown) => {
        this.logger?.error('analytics_write_failed', { requestId, publisherId, operation: name, errorName: error instanceof Error ? error.name : 'unknown', errorMessage: safeLogText(error instanceof Error ? error.message : 'Analytics write failed.', 240) });
      })
      .finally(() => { this.pendingAnalyticsWrites -= 1; });
  }

  /** Resolves once every queued analytics write has settled (used by tests and shutdown). */
  async flushAnalytics(): Promise<void> {
    await this.analyticsQueue;
  }

  private noteSpan(context: Pick<ServerLogFields, 'requestId' | 'publisherId'>, span: string, durationMs: number): void {
    if (durationMs > SLOW_SPAN_MS) this.logger?.info('slow_span', { ...context, stage: span, durationMs: Math.round(durationMs) });
  }

  /** Records the time spent queueing analytics on the request path; the writes themselves run in the background. */
  private trackTimed(timing: ReportPerformanceTiming, name: Parameters<typeof createEvent>[0], publisherId: string, sessionId: string, metadata?: Record<string, string | number | boolean>): void {
    const startedAt = clockMs();
    this.track(name, publisherId, sessionId, metadata, timing.requestId);
    timing.analyticsMs = (timing.analyticsMs ?? 0) + (clockMs() - startedAt);
  }

  private logSlowSpans(timing: ReportPerformanceTiming): void {
    const spans: Array<[string, number | undefined]> = [
      ['company', timing.companyResolutionMs],
      ['ai-profile', timing.aiProfileMs],
      ['catalogue', timing.catalogueCacheLookupMs],
      ['exclusion', timing.exclusionMs],
      ['ranking', timing.preselectionMs + timing.deterministicRankingMs],
      ['ai-rerank', timing.aiRerankingMs],
      ['ai-content', timing.aiExplanationsMs],
      ['sections', timing.sectionAllocationMs],
      ['persist', timing.persistenceMs],
    ];
    for (const [span, durationMs] of spans) this.noteSpan({ requestId: timing.requestId, publisherId: timing.publisherId }, span, durationMs ?? 0);
  }

  private canUseAI(definition: ReturnType<PublisherRegistry['get']>): definition is NonNullable<ReturnType<PublisherRegistry['get']>> {
    return Boolean(this.ai?.config.enabled && this.ai.config.provider !== 'none' && definition?.manifest?.features?.aiEnabled !== false && isProfessionalAIProvider(this.ai.provider));
  }

  private aiTimeoutMs(): number {
    return Math.min(this.ai?.config.timeoutMs ?? AI_OPERATION_TIMEOUT_CAP_MS, AI_OPERATION_TIMEOUT_CAP_MS);
  }

  /**
   * Runs one optional AI stage under the capped timeout. `observe` records the provider's response diagnostics
   * (HTTP status, finish reason, token usage) for ai_performance; prompts and headers are never logged.
   */
  private async runAI<T>(operation: string, work: (observe: ObserveAIResponse) => Promise<T>, context: Pick<ServerLogFields, 'requestId' | 'publisherId' | 'part' | 'aiRetryCount'> = {}, timeoutOverrideMs?: number): Promise<AIOutcome<T>> {
    const requestStart = new Date().toISOString();
    const startedAt = clockMs();
    const timeoutMs = Math.min(this.aiTimeoutMs(), timeoutOverrideMs ?? Number.POSITIVE_INFINITY);
    let observed: AIResponseDiagnostics | undefined;
    const observe: ObserveAIResponse = (raw) => { observed = aiResponseDiagnostics(raw) ?? observed; return raw; };
    const base = { aiRetryCount: 0, ...context, aiOperation: operation, aiModel: this.ai?.config.model, aiRequestStart: requestStart, aiTimeoutMs: timeoutMs };
    try {
      const value = await withTimeout(work(observe), timeoutMs);
      this.logger?.info('ai_performance', { ...base, aiDurationMs: Math.max(0, clockMs() - startedAt), aiSuccess: true, aiFallbackUsed: false, ...aiDiagnosticFields(observed) });
      return { value };
    } catch (error) {
      const errorCode = error instanceof AIProviderError ? error.code : error instanceof Error ? error.message : 'unknown';
      const diagnostics = error instanceof AIProviderError && Object.keys(error.diagnostics).length ? error.diagnostics : observed;
      this.logger?.info('ai_performance', { ...base, aiDurationMs: Math.max(0, clockMs() - startedAt), aiSuccess: false, aiFallbackUsed: true, aiErrorCode: safeLogText(errorCode, 120), aiErrorMessage: safeLogText(error instanceof Error ? error.message : 'unknown', 300), ...aiDiagnosticFields(diagnostics) });
      return { errorCode: safeLogText(errorCode, 120) };
    }
  }

  /**
   * Finds explanations to regenerate once, in one explanations-only call (part R):
   * - restated: more than five consecutive words, or most content words, from the headline or excerpt
   *   (explanation_restated);
   * - misframed: an own-company story (the reader's own company is its subject) whose explanation uses competitor
   *   or rival wording (own_company_misframed).
   * A regenerated explanation that passes both checks replaces the original in `accepted` (in place). Returns the
   * article IDs still failing afterwards, with the reason, which get the fallback instead. IDs and rule codes only
   * are logged, never text.
   */
  private async regenerateExplanations(input: Pick<GenerateReportInput, 'publisherId' | 'requestId'>, profile: ReturnType<typeof buildProfessionalProfile>, accepted: Array<{ articleId: string; explanation: string; angle?: string }>, recommendations: ReportContentRequest['recommendations'], articleById: ReadonlyMap<string, NormalizedArticle>, outcomes: ReadonlyArray<{ part: string; request: ReportContentRequest }>): Promise<Map<string, 'restated' | 'misframed'>> {
    const ownCompanyIds = new Set(recommendations.filter((item) => item.relationship === 'own_company').map((item) => item.article.id));
    const restatedRule = (articleId: string, explanation: string) => {
      const article = articleById.get(articleId);
      return article ? explanationRestatement(explanation, { title: article.title, description: article.description ?? article.summary ?? article.contentSnippet }) : undefined;
    };
    const misframed = (articleId: string, explanation: string) => ownCompanyIds.has(articleId) && ownCompanyMisframed(explanation);
    const restated = new Map<string, RestatedRule>();
    const misframedIds = new Set<string>();
    for (const item of accepted) {
      const rule = restatedRule(item.articleId, item.explanation);
      if (rule) restated.set(item.articleId, rule);
      if (misframed(item.articleId, item.explanation)) misframedIds.add(item.articleId);
    }
    if (!restated.size && !misframedIds.size) return new Map();
    const partOf = (articleId: string) => outcomes.find((outcome) => outcome.request.recommendations.some((item) => item.article.id === articleId))?.part;
    // Misframed own-company stories first: they are the more visible error.
    const retryable = [
      ...recommendations.filter((item) => misframedIds.has(item.article.id)),
      ...recommendations.filter((item) => restated.has(item.article.id) && !misframedIds.has(item.article.id)),
    ].slice(0, EXPLANATION_BATCH_SIZE);
    const request: ReportContentRequest = { publisherId: input.publisherId, profile, includeSummary: false, ...(retryable.some((item) => restated.has(item.article.id)) ? { rewriteRestated: true } : {}), ...(retryable.some((item) => misframedIds.has(item.article.id)) ? { rewriteOwnCompany: true } : {}), recommendations: retryable };
    const outcome = retryable.length ? await this.runAI('report_content', async (observe) => {
      const raw = observe(await (this.ai!.provider as ProfessionalAIProvider).generateReportContent(request));
      const result = validateReportContent(raw, request);
      if (!result) throw new Error('invalid_report_content');
      return result;
    }, { publisherId: input.publisherId, requestId: input.requestId, part: 'R' }) : {};
    const failed = new Map<string, 'restated' | 'misframed'>();
    for (const articleId of new Set([...misframedIds, ...restated.keys()])) {
      const rewrite = outcome.value?.explanations?.find((item) => item.articleId === articleId);
      const stillRestated = !rewrite || Boolean(restatedRule(articleId, rewrite.explanation));
      const stillMisframed = !rewrite || misframed(articleId, rewrite.explanation);
      const fixed = !stillRestated && !stillMisframed;
      if (fixed) {
        const index = accepted.findIndex((item) => item.articleId === articleId);
        accepted[index] = { ...accepted[index], explanation: rewrite.explanation, ...(rewrite.angle ? { angle: rewrite.angle } : {}) };
      } else failed.set(articleId, misframedIds.has(articleId) || stillMisframed ? 'misframed' : 'restated');
      const rule = restated.get(articleId);
      if (rule) this.logger?.info('explanation_restated', { requestId: input.requestId, publisherId: input.publisherId, articleId: safeLogText(articleId, 200), part: partOf(articleId), restatedRule: rule, outcome: fixed ? 'regenerated' : 'fallback' });
      if (misframedIds.has(articleId)) this.logger?.info('own_company_misframed', { requestId: input.requestId, publisherId: input.publisherId, articleId: safeLogText(articleId, 200), part: partOf(articleId), outcome: fixed ? 'regenerated' : 'fallback' });
    }
    return failed;
  }

  /**
   * One extra explanations-only call (part W) for shown stories whose "why" would otherwise be hidden: no AI
   * explanation (weak_kept, not returned, failed batch, still restated or misframed after part R), or a final text
   * that repeats the headline or excerpt. At most one batch (EXPLANATION_BATCH_SIZE), the lead story first, with the
   * same request shape as the E calls (reader, company, executive, own-company flags, lead excerpt) and the restated
   * rewrite rule. A result is accepted only if it passes the restated/copied and misframed checks. Returns the
   * accepted explanations by article ID; logs why_retry with counts and IDs only.
   */
  private async retryMissingWhys(input: Pick<GenerateReportInput, 'publisherId' | 'requestId'>, profile: ReturnType<typeof buildProfessionalProfile>, missing: ReportContentRequest['recommendations'], timeoutMs: number): Promise<Map<string, { explanation: string; angle?: string }>> {
    const accepted = new Map<string, { explanation: string; angle?: string }>();
    const batch = missing.slice(0, EXPLANATION_BATCH_SIZE);
    if (!batch.length) return accepted;
    const ownCompany = batch.some((item) => item.relationship === 'own_company');
    const request: ReportContentRequest = { publisherId: input.publisherId, profile, includeSummary: false, rewriteRestated: true, ...(ownCompany ? { rewriteOwnCompany: true } : {}), recommendations: batch };
    const outcome = timeoutMs >= Math.min(MIN_WHY_RETRY_MS, this.aiTimeoutMs() / 2) ? await this.runAI('report_content', async (observe) => {
      const raw = observe(await (this.ai!.provider as ProfessionalAIProvider).generateReportContent(request));
      const result = validateReportContent(raw, request);
      if (!result) throw new Error('invalid_report_content');
      return result;
    }, { publisherId: input.publisherId, requestId: input.requestId, part: 'W' }, timeoutMs) : { errorCode: 'no_time_left' };
    for (const item of batch) {
      const rewrite = outcome.value?.explanations?.find((entry) => entry.articleId === item.article.id);
      if (!rewrite || whyRestatesStory(rewrite.explanation, item.article) || (item.relationship === 'own_company' && ownCompanyMisframed(rewrite.explanation))) continue;
      accepted.set(item.article.id, { explanation: rewrite.explanation, angle: angleForArticle(normalizeAngle(rewrite.angle), item.article) });
    }
    const join = (ids: string[]) => safeLogText(ids.join(','), 1_000);
    this.logger?.info('why_retry', { requestId: input.requestId, publisherId: input.publisherId, part: 'W', attempted: batch.length, acceptedCount: accepted.size, articleIds: join(batch.map((item) => item.article.id)), acceptedIds: join([...accepted.keys()]), skippedCount: missing.length - batch.length, ...(outcome.errorCode ? { aiErrorCode: outcome.errorCode } : {}) });
    return accepted;
  }

  /**
   * One rerank_dropped line per article the AI rerank (stage report/theme) or a content call (stage content: weak or
   * not returned) took out of the report: article ID and reason only.
   */
  private logRerankDrops(input: { requestId?: string; publisherId: string }, stage: 'report' | 'theme' | 'content', drops: ReadonlyArray<{ articleId: string; reason: RerankDropReason }>): void {
    for (const drop of drops) this.logger?.info('rerank_dropped', { requestId: input.requestId, publisherId: input.publisherId, stage, articleId: safeLogText(drop.articleId, 200), rejectReason: drop.reason });
  }

  /** One ai_quality_warning line per issue: scope, article ID and code only, never the text. */
  private logQualityWarnings(input: Pick<GenerateReportInput, 'publisherId' | 'requestId'>, scope: 'summary' | 'explanation', warnings: Array<{ code: ContentQualityCode; articleId?: string }>): void {
    for (const warning of warnings) this.logger?.info('ai_quality_warning', { requestId: input.requestId, publisherId: input.publisherId, stage: scope, qualityCode: warning.code, articleId: warning.articleId ? safeLogText(warning.articleId, 200) : undefined });
  }

  /**
   * One ai_explanation_rejected line per discarded explanation, plus not_returned for requested articles the
   * model never explained. Logs article IDs, reason codes and field names only, never explanation text.
   * Returns the not_returned article IDs when the response did carry explanation entries (the model skipped
   * them); a missing, malformed or empty list is a broken response, not a per-article skip, so it returns none.
   */
  private logExplanationRejections(input: Pick<GenerateReportInput, 'publisherId' | 'requestId'>, request: ReportContentRequest, accepted: Array<{ articleId: string }>, rejections: Array<ExplanationRejection | ExplanationShapeIssue>, part?: string): string[] {
    const base = { requestId: input.requestId, publisherId: input.publisherId, part };
    const mentioned = new Set(accepted.map((item) => item.articleId));
    for (const rejection of rejections) {
      const articleId = 'articleId' in rejection ? rejection.articleId : undefined;
      if (articleId) mentioned.add(articleId);
      this.logger?.info('ai_explanation_rejected', { ...base, rejectReason: rejection.reason, articleId: articleId ? safeLogText(articleId, 200) : undefined, presentFields: rejection.presentFields ? safeLogText(rejection.presentFields.join(','), 200) : undefined });
    }
    const notReturned = request.recommendations.map((recommendation) => recommendation.article.id).filter((id) => !mentioned.has(id));
    for (const articleId of notReturned) this.logger?.info('ai_explanation_rejected', { ...base, rejectReason: 'not_returned', articleId: safeLogText(articleId, 200) });
    // A list with no entries at all is as broken as a missing one: nothing was explained, nothing was judged.
    const brokenList = rejections.some((rejection) => rejection.reason === 'explanations_missing' || rejection.reason === 'explanations_not_array') || mentioned.size === 0;
    return brokenList ? [] : notReturned;
  }

  private enrichedProfileCacheKey(publisherId: string, domain: string, profile: ReturnType<typeof buildProfessionalProfile>): string {
    return `${publisherId}:${domain.toLowerCase()}:${profile.profileVersion}:${profile.company.analysisVersion}:${profile.role.normalizedTitle}`;
  }

  private async enrichProfileWithAI(publisherId: string, normalized: ResolvedCompanyInput, company: Awaited<ReturnType<CompanyContextProvider['getContext']>>, profile: ReturnType<typeof buildProfessionalProfile>, requestId?: string): Promise<ReturnType<typeof buildProfessionalProfile> | null> {
    if (!this.ai) return null;
    const key = this.enrichedProfileCacheKey(publisherId, normalized.domain, profile);
    const cached = this.enrichedProfileCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.profile;
    this.enrichedProfileCache.delete(key);
    const pending = this.enrichedProfileInFlight.get(key);
    if (pending) return (await pending) ?? null;
    const operation = this.runEnrichment(publisherId, normalized, company, profile, requestId);
    this.enrichedProfileInFlight.set(key, operation.then((result) => result.profile));
    try {
      const result = await operation;
      // Only a complete enrichment is cached; a failed or partial one is retried once in the background so the
      // next visitor finds a warm cache instead of the same fallback.
      if (result.complete && result.profile) this.enrichedProfileCache.set(key, { profile: result.profile, expiresAt: Date.now() + ENRICHED_PROFILE_TTL_MS });
      else this.retryEnrichmentInBackground(key, publisherId, normalized, company, profile, requestId, result);
      return result.profile ?? null;
    } finally {
      if (this.enrichedProfileInFlight.get(key) !== this.enrichmentRetries.get(key)) this.enrichedProfileInFlight.delete(key);
    }
  }

  /**
   * The main enrichment and, for a generic titled role, the subject vocabulary run as two parallel calls, each
   * under its own AI time cap. Whichever succeeds is merged; `reuse` carries a part that already succeeded.
   */
  private async runEnrichment(publisherId: string, normalized: ResolvedCompanyInput, company: Awaited<ReturnType<CompanyContextProvider['getContext']>>, profile: ReturnType<typeof buildProfessionalProfile>, requestId?: string, reuse: EnrichmentParts = {}, retryCount = 0): Promise<EnrichmentResult> {
    const provider = this.ai!.provider as ProfessionalAIProvider;
    // Out-of-domain roles (software, IT, data, finance, HR) need vocabulary for this publisher's industry too.
    const titleTopics = roleSubjectTerms(profile.role) ? profile.role.titleTopics ?? [] : profile.role.outsideDomain && profile.role.subjectLabel ? [profile.role.subjectLabel] : [];
    const needsVocabulary = titleTopics.length > 0 && typeof provider.generateSubjectVocabulary === 'function';
    const domain = publisherDomain(this.registry.get(publisherId)?.manifest);
    const context = { publisherId, requestId, aiRetryCount: retryCount };
    const [main, vocabulary] = await Promise.all([
      reuse.main ? Promise.resolve(reuse.main) : this.runAI('professional_profile_enrichment', async (observe) => {
        const raw = observe(await provider.enhanceProfessionalProfile({ publisherId, ...(domain ? { publisherDomain: domain } : {}), submittedCompanyUrl: normalized.canonicalUrl, submittedJobTitle: profile.jobTitle, company, role: profile.role, profile }));
        if (!validateProfessionalProfileEnhancement(raw)) throw new Error('invalid_profile_enrichment');
        return raw;
      }, context).then((outcome) => outcome.value),
      !needsVocabulary || reuse.vocabulary ? Promise.resolve(reuse.vocabulary) : this.runAI('subject_vocabulary', async (observe) => {
        const terms = validateSubjectVocabulary(observe(await provider.generateSubjectVocabulary!({ publisherId, ...(domain ? { publisherDomain: domain } : {}), jobTitle: profile.jobTitle, titleTopics, industry: company.industry, companyName: profile.companyName ?? company.name })));
        if (!terms.length) throw new Error('invalid_subject_vocabulary');
        return terms;
      }, context).then((outcome) => outcome.value),
    ]);
    const parts: EnrichmentParts = { main, vocabulary };
    const raw = { ...(main && typeof main === 'object' ? main : {}), ...(vocabulary ? { subjectVocabulary: vocabulary } : {}) };
    // An obvious typo in the title ("Softere Enginer") is corrected by the main enrichment; the role is then
    // analysed from the corrected title, and the submitted wording is kept on the profile.
    const correctedTitle = acceptTitleCorrection(profile.jobTitle, validateProfessionalProfileEnhancement(main)?.correctedJobTitle);
    const base = correctedTitle ? buildProfessionalProfile(company, correctedTitle, new Date(profile.generatedAt), profile.submittedJobTitle ?? profile.jobTitle) : profile;
    const merged = main || vocabulary ? mergeProfessionalProfileEnhancement(base, raw) : null;
    return { profile: merged ?? undefined, complete: Boolean(main) && (!needsVocabulary || Boolean(vocabulary)), needsVocabulary, parts };
  }

  /** One background retry of the parts that failed; a complete result warms the cache. Logs enrichment_retry. */
  private retryEnrichmentInBackground(key: string, publisherId: string, normalized: ResolvedCompanyInput, company: Awaited<ReturnType<CompanyContextProvider['getContext']>>, profile: ReturnType<typeof buildProfessionalProfile>, requestId: string | undefined, first: EnrichmentResult): void {
    if (this.enrichmentRetries.has(key)) return;
    const retryOperations = [first.parts.main ? undefined : 'professional_profile_enrichment', !first.needsVocabulary || first.parts.vocabulary ? undefined : 'subject_vocabulary'].filter(Boolean).join(',');
    const retry = this.runEnrichment(publisherId, normalized, company, profile, requestId, first.parts, 1)
      .then((result) => {
        if (result.complete && result.profile) this.enrichedProfileCache.set(key, { profile: result.profile, expiresAt: Date.now() + ENRICHED_PROFILE_TTL_MS });
        this.logger?.info('enrichment_retry', { requestId, publisherId, retryOperations, retrySuccess: result.complete });
        return result.profile;
      })
      .catch(() => undefined)
      .finally(() => {
        this.enrichmentRetries.delete(key);
        if (this.enrichedProfileInFlight.get(key) === retry) this.enrichedProfileInFlight.delete(key);
      });
    this.enrichmentRetries.set(key, retry);
    this.enrichedProfileInFlight.set(key, retry);
  }

  /** Resolves when background enrichment retries have finished (tests and graceful shutdown). */
  async flushEnrichmentRetries(): Promise<void> {
    await Promise.all([...this.enrichmentRetries.values()]);
  }

  /**
   * Loads every enabled archive publisher's catalogue (snapshot or source) ahead of the first request, which
   * also starts background index prebuilding. Publishers are warmed one at a time; failures are left for the
   * request path to retry and report.
   */
  async prewarmCatalogues(): Promise<string[]> {
    const warmed: string[] = [];
    for (const definition of this.registry.list()) {
      const publisherId = definition.config.publisherId;
      if (definition.manifest?.enabled === false) continue;
      if (await this.warmCatalogue(definition, publisherId)) warmed.push(publisherId);
    }
    return warmed;
  }

  /** Starts catalogue preparation independently of optional profile enrichment. */
  private async warmCatalogue(definition: NonNullable<ReturnType<PublisherRegistry['get']>>, publisherId: string, onArticleCount?: (count: number) => void): Promise<CatalogueCacheDiagnostics | undefined> {
    const runtimeInfo = this.runtimeDiagnostics?.(publisherId);
    const cacheKey = catalogueCacheKey(definition, runtimeInfo);
    const archiveAdapter = definition.adapter as typeof definition.adapter & { loadCatalogue?: (options?: { limit?: number; onDebug?: import('../core').DebugSink }) => Promise<unknown[]>; sourceTimings?: { sourceFetchMs?: number; sourceReadMs?: number; sourceParseMs?: number; normalizationMs?: number; cataloguePreparationMs?: number } };
    if (!cacheKey || !archiveAdapter.loadCatalogue) return undefined;
    const limit = Math.max(definition.config.content.candidateRetrievalLimit, 30);
    try {
      const result = await this.catalogueCache.get(publisherId, cacheKey, async () => {
        const raw = await archiveAdapter.loadCatalogue!({ limit, onDebug: undefined });
        const normalizationStartedAt = clockMs();
        // Normalized in slices so a large catalogue refresh never blocks the event loop for long.
        const normalized = (await mapInSlices(raw, (item) => definition.adapter.normalizeArticle(item))).filter((article): article is NormalizedArticle => Boolean(article));
        const seen = new Set<string>();
        const unique = normalized.filter((article) => {
          const keys = articleIdentityKeys(article);
          if (keys.some((key) => seen.has(key))) return false;
          keys.forEach((key) => seen.add(key));
          return true;
        });
        return { articles: unique, timings: { ...archiveAdapter.sourceTimings, normalizationMs: clockMs() - normalizationStartedAt } };
      });
      onArticleCount?.(result.articles.length);
      return result.diagnostics;
    } catch {
      // The authoritative retrieval path will retry and report the source failure with its normal stage diagnostics.
      return undefined;
    }
  }

  private async rankProfile(definition: NonNullable<ReturnType<PublisherRegistry['get']>>, publisherId: string, profile: ReturnType<typeof buildProfessionalProfile>, excludedArticleKeys = new Set<string>(), requestId?: string, archiveWide = false, onStage?: (stage: string, articlesSearched?: number) => void, fullPool = false, excludeArticle?: (article: NormalizedArticle) => boolean): Promise<{ ranked: RankedCandidate[]; relaxedPool: RankedCandidate[]; rankingDrops: SelectionDrop[]; finalLimit: number; retrievedCount: number; normalizedCount: number; normalizedArticleCount: number; preselectionInputCount: number; preselectionOutputCount: number; rawCandidateCount: number; normalizedCandidateCount: number; excludedArticleCount: number; uniqueCandidateCount: number; thresholdInputCount: number; deterministicEligible: number; aiEligibleCount: number; aiInputCount: number; aiFilteredCount: number; aiRerankSurvivors: number; aiRerankUsed: boolean; timings: CatalogueCacheDiagnostics & { catalogueCacheLookupMs: number; catalogueSelectionMs: number; currentReportExclusionMs: number; preselectionMs: number; deterministicRankingMs: number; aiRerankMs: number; finalFormattingMs: number } }> {
    const intent = createIntent(profile, publisherId);
    let candidates: unknown[];
    const runtimeInfo = this.runtimeDiagnostics?.(publisherId);
    const cacheKey = catalogueCacheKey(definition, runtimeInfo);
    let catalogueDiagnostics: CatalogueCacheDiagnostics = { catalogueCacheHit: false, catalogueCacheAgeMs: 0, catalogueRefreshMs: 0, catalogueRefreshReason: 'cold' };
    let normalizationMs = 0;
    let usedCatalogueCache = false;
    let catalogueItemCount = 0;
    let catalogueCacheLookupMs = 0;
    let catalogueSelectionMs = 0;
    let catalogueIndex: CatalogueArticleIndex | undefined;
    const catalogueLoadStartedAt = clockMs();
    try {
      const limit = Math.max(definition.config.content.candidateRetrievalLimit, 30);
      const archiveAdapter = definition.adapter as typeof definition.adapter & { loadCatalogue?: (options?: { limit?: number; onDebug?: import('../core').DebugSink }) => Promise<unknown[]>; selectCatalogue?: (articles: NormalizedArticle[], intent: Intent, options: { limit: number; archiveWide?: boolean; preselectionFields?: CatalogueArticleIndex['preselectionFields'] }) => NormalizedArticle[]; sourceTimings?: { sourceFetchMs?: number; sourceReadMs?: number; sourceParseMs?: number; normalizationMs?: number; cataloguePreparationMs?: number } };
      if (cacheKey && archiveAdapter.loadCatalogue) {
        usedCatalogueCache = true;
        const cacheLookupStartedAt = clockMs();
        const loaded = await this.catalogueCache.get(publisherId, cacheKey, async () => {
          const raw = await archiveAdapter.loadCatalogue!({ limit, onDebug: undefined });
          const normalizeStartedAt = clockMs();
          let normalized: NormalizedArticle[];
          try {
            normalized = (await mapInSlices(raw, (item) => definition.adapter.normalizeArticle(item))).filter((article): article is NormalizedArticle => Boolean(article));
          } catch (error) {
            annotateGenerationFailure(error, 'ranking');
            throw error;
          }
          normalizationMs = clockMs() - normalizeStartedAt;
          const seen = new Set<string>();
          const unique = normalized.filter((article) => {
            const keys = articleIdentityKeys(article);
            if (keys.some((key) => seen.has(key))) return false;
            keys.forEach((key) => seen.add(key));
            return true;
          });
          return { articles: unique, timings: { ...archiveAdapter.sourceTimings, normalizationMs, cataloguePreparationMs: clockMs() - catalogueLoadStartedAt } };
        });
        catalogueCacheLookupMs = clockMs() - cacheLookupStartedAt;
        const loadedFromSource = (loaded.diagnostics.sourceFetchMs ?? 0) > 0 || (loaded.diagnostics.sourceParseMs ?? 0) > 0 || (loaded.diagnostics.normalizationMs ?? 0) > 0;
        catalogueDiagnostics = { ...loaded.diagnostics, catalogueCacheHit: loaded.diagnostics.catalogueCacheHit && !loadedFromSource };
        catalogueItemCount = loaded.articles.length;
        catalogueIndex = loaded.index;
        if (publisherId === 'ibi') {
          const stats = (definition.adapter as { lastDiagnostics?: { sourceStats?: { sitemapDocumentsFetched?: number; sitemapUrlsFound?: number; articleUrlsAccepted?: number; articleUrlsSelected?: number; articlePagesFetched?: number } } }).lastDiagnostics?.sourceStats;
          this.logger?.info('ibi_generation_content_source', {
            requestId,
            publisherId,
            stage: 'retrieval',
            sitemapDocumentsFetched: stats?.sitemapDocumentsFetched,
            sitemapUrlsFound: stats?.sitemapUrlsFound,
            articleUrlsAccepted: stats?.articleUrlsAccepted,
            articleUrlsSelected: stats?.articleUrlsSelected,
            articlePagesFetched: stats?.articlePagesFetched,
            normalizedArticles: loaded.articles.length,
            retrievalCandidates: loaded.articles.length,
          });
        }
        const selectionStartedAt = clockMs();
        const selected = archiveAdapter.selectCatalogue ? archiveAdapter.selectCatalogue(loaded.articles, intent, { limit, archiveWide, preselectionFields: loaded.index.preselectionFields }) : loaded.articles;
        catalogueSelectionMs = clockMs() - selectionStartedAt;
        this.noteSpan({ requestId, publisherId }, 'catalogue-select', catalogueSelectionMs);
        candidates = selected;
      } else {
        candidates = await definition.adapter.search(intent, {
          limit,
          archiveWide,
          onDebug: (event) => {
            if (publisherId !== 'ibi' || event.type !== 'content_source') return;
            const stats = (definition.adapter as { lastDiagnostics?: { sourceStats?: { sitemapDocumentsFetched?: number; sitemapUrlsFound?: number; articleUrlsAccepted?: number; articleUrlsSelected?: number; articlePagesFetched?: number; normalizedArticles?: number; preselectionInputCount?: number; preselectionOutputCount?: number } } }).lastDiagnostics?.sourceStats;
            this.logger?.info('ibi_generation_content_source', {
              requestId,
              publisherId,
              stage: 'retrieval',
              sitemapDocumentsFetched: stats?.sitemapDocumentsFetched ?? event.pagesFetched,
              sitemapUrlsFound: stats?.sitemapUrlsFound,
              articleUrlsAccepted: stats?.articleUrlsAccepted ?? event.rawCount,
              articleUrlsSelected: stats?.articleUrlsSelected,
              articlePagesFetched: stats?.articlePagesFetched,
              normalizedArticles: stats?.normalizedArticles ?? event.normalizedCount,
              preselectionInputCount: stats?.preselectionInputCount,
              preselectionOutputCount: stats?.preselectionOutputCount,
              retrievalCandidates: event.normalizedCount,
            });
          },
        });
        normalizationMs = 0;
      }
    } catch (error) {
      annotateGenerationFailure(error, 'content_retrieval');
      this.logIbiError({ publisherId, requestId }, 'retrieval', error);
      throw error;
    }
    onStage?.('content_retrieved', usedCatalogueCache ? catalogueItemCount : candidates.length);
    const normalizedCandidates = usedCatalogueCache
      ? candidates as NormalizedArticle[]
      : candidates.flatMap((raw) => {
        const article = definition.adapter.normalizeArticle(raw);
        return article ? [article] : [];
      });
    const exclusionStartedAt = clockMs();
    // One sliced pass: identity keys parse each URL, which for a whole archive is too long to do synchronously.
    let excludedArticleCount = 0;
    const seenArticleKeys = new Set<string>();
    const unique: NormalizedArticle[] = [];
    await mapInSlices(normalizedCandidates, (article) => {
      const keys = articleIdentityKeys(article);
      if (keys.some((key) => excludedArticleKeys.has(key))) { excludedArticleCount += 1; return; }
      if (excludeArticle?.(article)) return;
      if (keys.some((key) => seenArticleKeys.has(key))) return;
      keys.forEach((key) => seenArticleKeys.add(key));
      unique.push(article);
    });
    const currentReportExclusionMs = clockMs() - exclusionStartedAt;
    const sourceStats = (definition.adapter as { lastDiagnostics?: { sourceStats?: { normalizedArticles?: number; preselectionInputCount?: number; preselectionOutputCount?: number } } }).lastDiagnostics?.sourceStats;
    const normalizedArticleCount = usedCatalogueCache ? catalogueItemCount : sourceStats?.normalizedArticles ?? normalizedCandidates.length;
    const preselectionInputCount = usedCatalogueCache ? normalizedArticleCount : archiveWide ? normalizedArticleCount : sourceStats?.preselectionInputCount ?? normalizedArticleCount;
    const preselectionLimit = Math.min(Math.max(definition.config.content.candidateRetrievalLimit, 30), 100);
    const preselectionStartedAt = clockMs();
    const scoreArticle = createProfessionalScorer(profile);
    const preselectionScores = new Map<NormalizedArticle, ReturnType<typeof scoreProfessionalArticle>>();
    // Archive-wide scoring touches every article (11.5k for SGI) and, right after a refresh, builds the match
    // indexes the background prebuild has not reached yet: in slices, so it never stalls other requests.
    const preselected = archiveWide
      ? (await mapInSlices(unique, (article) => {
        const result = scoreArticle(article, catalogueIndex?.professionalFields(article));
        preselectionScores.set(article, result);
        return { article, score: result.score };
      }))
        .sort((left, right) => right.score - left.score)
        .slice(0, preselectionLimit)
        .map(({ article }) => article)
      : unique;
    const preselectionOutputCount = usedCatalogueCache ? preselected.length : archiveWide ? preselected.length : sourceStats?.preselectionOutputCount ?? preselected.length;
    const preselectionMs = clockMs() - preselectionStartedAt;
    onStage?.('preselection_complete');
    const finalLimit = Math.min(definition.config.results.maximumRecommendations, definition.config.content.resultLimit);
    const aiAvailable = this.canUseAI(definition);
    const deterministicStartedAt = clockMs();
    const allScored = preselected
      .map((article) => {
        const result = preselectionScores.get(article) ?? scoreArticle(article, catalogueIndex?.professionalFields(article));
        return { article, relevanceSignals: result.relevanceSignals, deterministicScore: result.score, semanticSignals: [], finalScore: result.score, rankingMode: 'deterministic' as const, relevanceType: result.relevanceType === 'adjacent' ? 'adjacent' as const : 'direct' as const, confidence: result.confidence, directMatches: result.directMatches ?? [], adjacentMatches: result.adjacentMatches ?? [], scoreComponents: result.scoreComponents, result };
      });
    const scored: RankedCandidate[] = allScored
      .filter((item) => passesRelevanceThreshold(item.result))
      .sort((a, b) => (a.relevanceType === b.relevanceType
        ? b.deterministicScore - a.deterministicScore
          || (b.scoreComponents?.postRecencyScore ?? b.deterministicScore) - (a.scoreComponents?.postRecencyScore ?? a.deterministicScore)
        : a.relevanceType === 'direct' ? -1 : 1))
      .map(({ result: _result, ...item }) => item);
    // Before the AI calls: the same story twice (or two instalments of a recurring series) would take two
    // rerank slots and two report places. Only duplicates leave; the threshold has already been applied.
    const duplicates = collapseNearDuplicates(scored, DUPLICATE_SCAN_LIMIT);
    const deterministicRanked: RankedCandidate[] = duplicates.kept;
    if (duplicates.collapsed.length) this.logger?.info('duplicates_collapsed', { requestId, publisherId, duplicatesCollapsed: duplicates.collapsed.length, duplicatePairs: safeLogText(duplicates.collapsed.slice(0, 10).map((pair) => `${pair.removedId}>${pair.keptId}`).join(','), 2_000) });
    const deterministicRankingMs = clockMs() - deterministicStartedAt;
    const aiEligibleCount = aiAvailable ? Math.min(deterministicRanked.length, this.ai!.config.rerankLimit) : 0;
    this.logIbi({ publisherId, requestId }, 'ibi_generation_ranking_input', { stage: 'ranking', retrievalCandidates: candidates.length, rankingCandidateCount: preselected.length, normalizedArticles: unique.length, normalizedArticleCount, preselectionInputCount, preselectionOutputCount, deterministicEligible: deterministicRanked.length, eligibleCount: deterministicRanked.length });
    // fullPool (the main report): every ranked candidate comes back, so the report can remove rerank weak fits
    // first and only then take its places and apply the own-company cap. Theme search takes the top places here.
    const limitRanked = <T extends RankedCandidate>(items: T[]): T[] => (fullPool ? items : items.slice(0, finalLimit));
    let ranked = limitRanked(deterministicRanked);
    let aiRerankUsed = false;
    let aiFilteredCount = 0;
    const rerankKeepFalseIds = new Set<string>();
    const rerankBlendedScores = new Map<string, number>();
    // For the report's selection_trace: duplicates and rerank drops, IDs and codes only.
    const rankingDrops: SelectionDrop[] = duplicates.collapsed.map((pair) => ({ articleId: pair.removedId, outcome: 'duplicate' as const, reason: 'near_duplicate' }));
    const aiStartedAt = clockMs();
    if (aiAvailable && deterministicRanked.length > 0) {
      try {
        const semanticCandidates: SemanticCandidate[] = deterministicRanked.slice(0, aiEligibleCount).map((result) => ({
          articleId: result.article.id,
          title: result.article.title,
          description: result.article.description,
          categories: result.article.categories,
          tags: result.article.tags,
          contentSnippet: result.article.contentSnippet?.slice(0, 500),
          deterministicScore: result.deterministicScore,
          deterministicRelevanceType: result.relevanceType,
          relevanceSignals: result.relevanceSignals,
          publishedAt: result.article.publishedAt,
          category: result.article.category,
          matchedConcepts: [...result.directMatches, ...result.adjacentMatches],
        }));
        const { value: semanticResults } = await this.runAI('semantic_reranking', async (observe) => {
          const raw = observe(await this.ai!.provider.rerank(createEnrichedIntent(profile, publisherId), semanticCandidates));
          const validated = validateSemanticResults(raw, semanticCandidates);
          if (validated.length === 0) throw new Error('no_valid_rerank_results');
          return validated;
        }, { publisherId, requestId });
        if (!semanticResults) throw new Error('semantic_reranking_unavailable');
        const semanticById = new Map(semanticResults.map((result) => [result.articleId, result]));
        const deterministicWeight = definition.manifest?.ranking?.deterministicWeight ?? this.ai!.config.deterministicWeight;
        const semanticWeight = definition.manifest?.ranking?.semanticWeight ?? this.ai!.config.semanticWeight;
        const rerankDrops: Array<{ articleId: string; reason: RerankDropReason }> = [];
        const aiRankedCandidates = deterministicRanked.slice(0, aiEligibleCount).flatMap((result, index) => {
          const semantic = semanticById.get(result.article.id);
          if (!semantic) { rerankDrops.push({ articleId: result.article.id, reason: 'not_returned' }); return []; }
          const semanticScore = semantic.semanticScore ?? result.deterministicScore;
          if (semantic.keep === false) { rerankDrops.push({ articleId: result.article.id, reason: 'keep_false' }); rerankKeepFalseIds.add(result.article.id); return []; }
          const relevanceType = result.relevanceType === 'adjacent' ? 'adjacent' as const : semantic.relevanceType ?? result.relevanceType;
          const finalScore = calibrateRelevanceScore(combineHybridScore(result.deterministicScore, semanticScore, { deterministic: deterministicWeight, semantic: semanticWeight }), relevanceType);
          if (!passesRelevanceThreshold({ score: finalScore, relevanceSignals: result.relevanceSignals, relevanceType })) { rerankDrops.push({ articleId: result.article.id, reason: 'below_threshold' }); rerankBlendedScores.set(result.article.id, finalScore); return []; }
          return [{ ...result, semanticScore, semanticSignals: semantic.signals ?? [], finalScore, rankingMode: 'hybrid' as const, ...(semantic.weak ? { weakFit: true } : {}), relevanceType, confidence: semantic.confidence ?? result.confidence, index }];
        });
        const aiRanked = aiRankedCandidates
          .sort((a, b) => (a.relevanceType === b.relevanceType
            ? b.finalScore - a.finalScore
              || b.deterministicScore - a.deterministicScore
              || (b.scoreComponents?.postRecencyScore ?? b.deterministicScore) - (a.scoreComponents?.postRecencyScore ?? a.deterministicScore)
              || a.index - b.index
            : a.relevanceType === 'direct' ? -1 : 1));
        const aiLimited = limitRanked(aiRanked)
          .map(({ index: _index, ...result }) => result);
        aiFilteredCount = aiEligibleCount - aiRankedCandidates.length;
        // A valid deterministic candidate set is always a safe fallback. A
        // partial or over-aggressive semantic response must not turn a useful
        // theme search into an empty result.
        if (aiLimited.length > 0) {
          ranked = aiLimited;
          aiRerankUsed = true;
          this.logRerankDrops({ requestId, publisherId }, fullPool ? 'report' : 'theme', rerankDrops);
          for (const drop of rerankDrops) rankingDrops.push({ articleId: drop.articleId, outcome: 'dropped', reason: drop.reason });
        } else {
          ranked = limitRanked(deterministicRanked);
        }
      } catch { /* deterministic ranking remains authoritative */ }
    }
    const aiRerankMs = clockMs() - aiStartedAt;
    // Main report only: other candidates at or above the relaxed market-context floor, best first, for the
    // market-context guarantee (never the report's own places). Rerank drops count with their blended score;
    // a story the reranker marked keep:false is left out, and near-duplicates of ranked stories are removed.
    const relaxedPool = fullPool ? relaxedMarketPool(allScored, deterministicRanked, ranked, rerankKeepFalseIds, rerankBlendedScores) : [];
    onStage?.('ranking_complete');
    this.logIbi({ publisherId, requestId }, 'ibi_generation_ranking_output', { stage: 'ranking', deterministicEligible: deterministicRanked.length, aiRerankSurvivors: aiRerankUsed ? ranked.length : 0, finalRecommendations: ranked.length });
    const finalFormattingStartedAt = clockMs();
    const timings = { ...catalogueDiagnostics, normalizationMs: catalogueDiagnostics.normalizationMs ?? normalizationMs, cataloguePreparationMs: catalogueDiagnostics.cataloguePreparationMs ?? (clockMs() - catalogueLoadStartedAt), catalogueCacheLookupMs, catalogueSelectionMs, currentReportExclusionMs, preselectionMs, deterministicRankingMs, aiRerankMs, finalFormattingMs: clockMs() - finalFormattingStartedAt };
    return { ranked, relaxedPool, rankingDrops, finalLimit, retrievedCount: candidates.length, normalizedCount: unique.length, normalizedArticleCount, preselectionInputCount, preselectionOutputCount, rawCandidateCount: candidates.length, normalizedCandidateCount: normalizedCandidates.length, excludedArticleCount, uniqueCandidateCount: unique.length, thresholdInputCount: preselected.length, deterministicEligible: deterministicRanked.length, aiEligibleCount, aiInputCount: aiEligibleCount, aiFilteredCount, aiRerankSurvivors: aiRerankUsed ? ranked.length : 0, aiRerankUsed, timings };
  }

  /** Leads and privacy for the given articles, in one query. Empty when not enriched, slow or failing. */
  private async articleLeads(publisherId: string, articles: readonly NormalizedArticle[], maxChars: number, requestId?: string): Promise<Map<string, { lead: string; isPrivate: boolean }>> {
    const byId = new Map<string, { lead: string; isPrivate: boolean }>();
    if (!this.fullText?.covers(publisherId) || !articles.length) return byId;
    const idsByCode = new Map<string, string[]>();
    for (const article of articles) {
      const code = storyCodeFromUrl(article.url) ?? storyCodeFromUrl(article.canonicalUrl);
      if (code) idsByCode.set(code, [...(idsByCode.get(code) ?? []), article.id]);
    }
    if (!idsByCode.size) return byId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const rows = await Promise.race([
        this.fullText.leads(publisherId, [...idsByCode.keys()], maxChars),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('full_text_lookup_timeout')), FULL_TEXT_LOOKUP_TIMEOUT_MS); }),
      ]);
      for (const row of rows) for (const id of idsByCode.get(row.storyCode) ?? []) byId.set(id, { lead: row.lead, isPrivate: row.isPrivate });
    } catch (error) {
      this.logger?.error('full_text_lookup_failed', { requestId, publisherId, errorName: error instanceof Error ? error.name : 'unknown', errorCode: error instanceof Error && error.message === 'full_text_lookup_timeout' ? 'timeout' : 'query_failed' });
    } finally {
      if (timer) clearTimeout(timer);
    }
    return byId;
  }

  private recommendationsFromRanked(profile: ReturnType<typeof buildProfessionalProfile>, ranked: RankedCandidate[], explanationById = new Map<string, { explanation: string; angle?: string }>(), citedIds: ReadonlySet<string> = new Set(), lowerConfidenceIds: ReadonlySet<string> = new Set(), fallbackExplanation: (item: RankedCandidate) => string = (item) => factualLine(item.article)): ReportRecommendation[] {
    return ranked.map((item, index) => ({
      articleId: item.article.id,
      rank: index + 1,
      rawScore: item.finalScore,
      displayScore: displayRelevanceScore(item.finalScore),
      explanation: explanationById.get(item.article.id)?.explanation ?? fallbackExplanation(item),
      article: item.article,
      rankingMetadata: {
        relevanceSignals: item.relevanceSignals,
        rankingMode: item.rankingMode,
        rankingVersion: RANKING_VERSION,
        deterministicScore: item.deterministicScore,
        semanticScore: item.semanticScore,
        semanticSignals: item.semanticSignals,
        relevanceType: item.relevanceType,
        confidence: item.confidence,
        scoreComponents: item.scoreComponents,
        aiProvider: item.rankingMode === 'hybrid' ? this.ai?.provider.providerName : undefined,
        explanationSource: explanationById.has(item.article.id) ? 'ai' as const : 'deterministic' as const,
        ...(explanationById.get(item.article.id)?.angle ? { angle: explanationById.get(item.article.id)!.angle } : {}),
        ...(citedIds.has(item.article.id) ? { citedInSummary: true } : {}),
        ...(lowerConfidenceIds.has(item.article.id) ? { lowerConfidence: true } : {}),
      },
    }));
  }

  /**
   * shownArticleIds: articles already shown in other theme results this session (client-supplied, at most
   * MAX_SHOWN_THEME_ARTICLE_IDS). They are excluded alongside the main report's articles; unknown IDs match nothing.
   */
  async searchTheme(report: ReportRecord, theme: string, requestId?: string, performanceTiming?: ReportPerformanceTiming, shownArticleIds: string[] = []): Promise<ReportRecommendation[]> {
    const themeStartedAt = clockMs();
    const timing = performanceTiming ?? createPerformanceTiming(report.publisherId, requestId);
    timing.requestId = requestId ?? timing.requestId;
    timing.publisherId = report.publisherId;
    timing.theme = theme;
    const definition = this.registry.get(report.publisherId);
    if (!definition || definition.manifest?.enabled === false) throw new Error('invalid_publisher');
    const profile = profileForTheme(report.professionalProfile, theme);
    const excluded = new Set([...report.recommendations.flatMap((recommendation) => articleIdentityKeys(recommendation.article)), ...shownArticleIds.slice(0, MAX_SHOWN_THEME_ARTICLE_IDS).map((id) => `id:${id}`)]);
    const ranking = await this.rankProfile(definition, report.publisherId, profile, excluded, requestId, true);
    // Theme results meet the same bar as the report's own stories: never weaker than its weakest recommendation
    // (bounded to the relevance threshold and a strong fit), so fewer results beat a list of 24-28% matches.
    const floor = themeResultFloor(report);
    // Archive results must also be about the theme itself (its words, expansions or concept family in the story or
    // its matched concepts), not only match the reader's wider role context the focused profile carries.
    const ranked = ranking.ranked.filter((item) => displayRelevanceScore(item.finalScore) >= floor && articleSupportsTheme(theme, item.article, [...item.directMatches, ...item.adjacentMatches]));
    const failureStage = ranked.length > 0 ? 'complete' : ranking.aiFilteredCount > 0 && ranking.deterministicEligible > 0 ? 'ai_filtered_all' : ranking.deterministicEligible > 0 ? 'final_filter' : 'deterministic_threshold';
    const finalFormattingStartedAt = clockMs();
    const themeLogoProbes = this.startLogoProbes(definition, ranked.map((item) => item.article));
    const privacy = await this.articleLeads(report.publisherId, ranked.map((item) => item.article), 1, requestId);
    const themeLogoIds = await themeLogoProbes(LOGO_PROBE_FINAL_WAIT_MS);
    const recommendations = withSubscriberOnly(this.recommendationsFromRanked(profile, ranked, undefined, undefined, undefined, (item) => factualLine(item.article)), privacy)
      .map((recommendation) => (themeLogoIds.has(recommendation.articleId) ? { ...recommendation, rankingMetadata: { ...recommendation.rankingMetadata, imageIsLogo: true } } : recommendation));
    timing.cacheHit = ranking.timings.catalogueCacheHit && (ranking.timings.sourceFetchMs ?? 0) === 0 && (ranking.timings.sourceParseMs ?? 0) === 0 && (ranking.timings.normalizationMs ?? 0) === 0;
    timing.cacheAgeMs = ranking.timings.catalogueCacheAgeMs;
    timing.catalogueStale = ranking.timings.catalogueStale;
    timing.catalogueItemCount = ranking.normalizedArticleCount;
    timing.catalogueCacheLookupMs = ranking.timings.catalogueCacheLookupMs ?? 0;
    timing.catalogueSelectionMs = ranking.timings.catalogueSelectionMs;
    timing.catalogueSnapshotLookupMs = ranking.timings.catalogueSnapshotLookupMs ?? 0;
    timing.catalogueRefreshMs = ranking.timings.catalogueRefreshMs ?? 0;
    timing.catalogueRefreshReason = ranking.timings.catalogueRefreshReason;
    timing.sourceFetchMs = ranking.timings.sourceFetchMs ?? 0;
    timing.sourceReadMs = ranking.timings.sourceReadMs ?? 0;
    timing.sourceParseMs = ranking.timings.sourceParseMs ?? 0;
    timing.normalizationMs = ranking.timings.normalizationMs ?? 0;
    timing.preselectionMs = ranking.timings.preselectionMs;
    timing.deterministicRankingMs = ranking.timings.deterministicRankingMs;
    timing.aiRerankingMs = ranking.timings.aiRerankMs;
    timing.exclusionMs = ranking.timings.currentReportExclusionMs;
    timing.totalMs = clockMs() - themeStartedAt;
    this.logger?.info('theme_retrieval_diagnostics', { publisherId: report.publisherId, theme: safeLogText(theme, 160), catalogueCount: ranking.normalizedArticleCount, catalogueItemCount: ranking.normalizedArticleCount, rawCandidateCount: ranking.rawCandidateCount, candidateCount: ranking.retrievedCount, normalizedCandidateCount: ranking.normalizedCandidateCount, preselectionInputCount: ranking.preselectionInputCount, preselectionOutputCount: ranking.preselectionOutputCount, excludedCurrentReportCount: report.recommendations.length, excludedArticleCount: ranking.excludedArticleCount, uniqueCandidateCount: ranking.uniqueCandidateCount, thresholdInputCount: ranking.thresholdInputCount, deterministicEligibleCount: ranking.deterministicEligible, aiEligibleCount: ranking.aiEligibleCount, aiInputCount: ranking.aiInputCount, aiFilteredCount: ranking.aiFilteredCount, finalResultCount: ranked.length, finalRecommendationCount: ranked.length, excludedExistingCount: report.recommendations.length, eligibleCount: ranking.deterministicEligible, failureStage, ...ranking.timings, totalThemeSearchMs: clockMs() - themeStartedAt, finalFormattingMs: clockMs() - finalFormattingStartedAt });
    this.logSlowSpans(timing);
    this.logger?.info('theme_performance', { ...timing, totalMs: timing.totalMs, exclusionMs: timing.exclusionMs ?? 0 });
    return recommendations;
  }

  async generate(input: GenerateReportInput): Promise<ReportRecord> {
    const generationStartedAt = clockMs();
    const timing = input.performance ?? createPerformanceTiming(input.publisherId, input.requestId);
    timing.publisherId = input.publisherId;
    timing.requestId = input.requestId ?? timing.requestId;
    this.logIbi(input, 'ibi_generation_started', { stage: 'start' });
    const definition = this.registry.get(input.publisherId);
    if (!definition || definition.manifest?.enabled === false) {
      const error = new Error('invalid_publisher');
      this.logIbiError(input, 'publisher_resolution', error);
      throw error;
    }
    const jobTitle = input.jobTitle.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!jobTitle) throw new Error('job_title_required');
    const activeSession = input.sessionId ?? sessionId();
    this.trackTimed(timing, 'generation_started', input.publisherId, activeSession);
    const companyResolutionStartedAt = clockMs();
    const normalized = input.resolvedCompany ?? await this.resolveCompanyInput(input);
    const companyResolutionMs = clockMs() - companyResolutionStartedAt;
    timing.companyResolutionMs = companyResolutionMs;
    this.markStage(input, 'company_resolved');
    const resolutionDiagnostics: Partial<ServerLogFields> = {
      companyInputType: normalized.inputType,
      companyResolutionAttempted: normalized.inputType === 'company_name',
      companyResolutionSucceeded: true,
      resolvedHostnamePresent: Boolean(normalized.domain),
      resolutionMethod: normalized.resolutionMethod,
    };
    this.trackTimed(timing, 'company_analysis_started', input.publisherId, activeSession);
    let company: Awaited<ReturnType<CompanyContextProvider['getContext']>>;
    const companyContextStartedAt = clockMs();
    try { company = await this.companyProvider.getContext(normalized.domain); }
    catch (error) { annotateGenerationFailure(error, 'company_context'); this.logIbiError(input, 'company_context', error, resolutionDiagnostics); throw error; }
    timing.companyContextMs = clockMs() - companyContextStartedAt;
    this.noteSpan(input, 'company-context', timing.companyContextMs);
    if (normalized.displayName) company = { ...company, name: normalized.displayName };
    this.progress(input, { stage: 'company_resolved', details: { companyName: displayCompanyName(company.name || normalized.displayName) || companyLabelFromDomain(normalized.domain), jobTitle } });
    this.trackTimed(timing, 'company_analysis_completed', input.publisherId, activeSession, { industry: company.industry ?? 'unknown' });
    let profile: ReturnType<typeof buildProfessionalProfile>;
    const profileStartedAt = clockMs();
    try {
      profile = buildProfessionalProfile(company, jobTitle);
    } catch (error) {
      annotateGenerationFailure(error, 'profile');
      this.logIbiError(input, 'profile', error, resolutionDiagnostics);
      throw error;
    }
    const catalogueWarmup = this.warmCatalogue(definition, input.publisherId, (articlesSearched) => this.progress(input, { details: { articlesSearched } }));
    let aiProfileUsed = false;
    const aiProfileStartedAt = clockMs();
    let warmupDiagnostics: CatalogueCacheDiagnostics | undefined;
    if (this.canUseAI(definition)) {
      const [enriched, warmed] = await Promise.all([this.enrichProfileWithAI(input.publisherId, normalized, company, profile, input.requestId), catalogueWarmup]);
      warmupDiagnostics = warmed;
      if (enriched) { profile = enriched; aiProfileUsed = true; }
      profile = this.applyCompanyPeers(input.publisherId, normalized.domain, profile);
    } else {
      warmupDiagnostics = await catalogueWarmup;
    }
    timing.aiProfileMs = this.canUseAI(definition) ? clockMs() - aiProfileStartedAt : 0;
    const professionalProfileMs = clockMs() - profileStartedAt;
    timing.profileMs = professionalProfileMs;
    this.markStage(input, 'profile_built');
    // The loading page shows the corrected title and display company name once the profile is built.
    this.progress(input, { stage: 'profile_built', details: { themes: loadingThemes(profile), jobTitle: profile.jobTitle, ...(profile.companyName ? { companyName: profile.companyName } : {}) } });
    this.trackTimed(timing, 'role_analysis_completed', input.publisherId, activeSession, { roleFunction: profile.role.function });
    this.trackTimed(timing, 'profile_generated', input.publisherId, activeSession, { roleFunction: profile.role.function, industry: company.industry ?? 'unknown', aiProfileUsed });
    this.trackTimed(timing, 'retrieval_started', input.publisherId, activeSession);
    let ranking: Awaited<ReturnType<ReportGenerationService['rankProfile']>>;
    // Event previews and guides whose event (or publication) is over 30 days past stay out of the main briefing
    // only; focused reading still lists them.
    const generationNow = Date.now();
    const pastEventIds: string[] = [];
    try {
      // Archive-wide, like theme search: the professional scorer preselects across the whole catalogue. The
      // adapter's token preselection let company-name and leadership-word matches fill its 100 slots, so a
      // subject-anchored role lost on-subject stories about other companies that theme search then found.
      ranking = await this.rankProfile(definition, input.publisherId, profile, new Set<string>(), input.requestId, true, (stage, articlesSearched) => {
        this.markStage(input, stage);
        if (stage === 'content_retrieved') this.progress(input, { stage, details: { articlesSearched } });
        if (stage === 'ranking_complete') this.progress(input, { stage });
      }, true, (article) => {
        if (!isPastEventPreview(article, generationNow)) return false;
        pastEventIds.push(article.id);
        return true;
      });
    } catch (error) {
      const stage = (error as GenerationFailure).generationStage ?? 'ranking';
      annotateGenerationFailure(error, stage);
      this.logIbiError(input, stage, error, resolutionDiagnostics);
      throw error;
    }
    if (pastEventIds.length) this.logger?.info('past_event_excluded', { requestId: input.requestId, publisherId: input.publisherId, articleIds: pastEventIds.slice(0, 50).map((id) => safeLogText(id, 200)).join(','), excludedCount: pastEventIds.length });
    if (warmupDiagnostics && !warmupDiagnostics.catalogueCacheHit) {
      ranking.timings = {
        ...ranking.timings,
        catalogueCacheHit: false,
        sourceFetchMs: warmupDiagnostics.sourceFetchMs ?? ranking.timings.sourceFetchMs,
        sourceReadMs: warmupDiagnostics.sourceReadMs ?? ranking.timings.sourceReadMs,
        sourceParseMs: warmupDiagnostics.sourceParseMs ?? ranking.timings.sourceParseMs,
        normalizationMs: warmupDiagnostics.normalizationMs ?? ranking.timings.normalizationMs,
        catalogueSnapshotLookupMs: warmupDiagnostics.catalogueSnapshotLookupMs ?? ranking.timings.catalogueSnapshotLookupMs,
        cataloguePreparationMs: warmupDiagnostics.cataloguePreparationMs ?? ranking.timings.cataloguePreparationMs,
        catalogueRefreshMs: warmupDiagnostics.catalogueRefreshMs ?? ranking.timings.catalogueRefreshMs,
        catalogueRefreshReason: warmupDiagnostics.catalogueRefreshReason,
      };
    }
    // Rerank weak fits leave first, before the content call, so the summary is never built on them. Only then are
    // the report's places taken, with own-company articles held to about 60% while alternatives exist.
    // Recency orders the qualifying pool (older than 12 months clearly lower); it never removes a story.
    const pool = orderByRecency(ranking.ranked);
    const rerankWeakIds = new Set(pool.filter((item) => item.weakFit).map((item) => item.article.id));
    const afterRerank = removeWeakFits(pool, rerankWeakIds);
    this.logRerankDrops(input, 'report', afterRerank.removed.map((item) => ({ articleId: item.article.id, reason: 'weak_removed' as const })));
    const ownCompanyCap = limitOwnCompanyShare(afterRerank.kept, ranking.finalLimit, (item) => articleRelationship(item.article, profile) === 'own_company');
    const ranked = ownCompanyCap.selected;
    const trace = new SelectionTrace();
    for (const drop of ranking.rankingDrops) trace.note('ranking', drop.articleId, drop.outcome, drop.reason);
    for (const item of afterRerank.removed) trace.note('rerank', item.article.id, 'dropped', 'weak_removed');
    for (const id of afterRerank.lowerConfidenceIds) trace.note('rerank', id, 'weak', 'lower_confidence');
    const selectedIds = new Set(ranked.map((item) => item.article.id));
    for (const item of afterRerank.kept) if (!selectedIds.has(item.article.id)) trace.note('cap', item.article.id, ownCompanyCap.heldBack.includes(item) ? 'capped' : 'dropped', ownCompanyCap.heldBack.includes(item) ? 'own_company_cap' : 'no_place');
    const aiRerankUsed = ranking.aiRerankUsed;
    this.logger?.info('report_retrieval_diagnostics', { requestId: input.requestId, publisherId: input.publisherId, normalizedArticles: ranking.normalizedCount, normalizedArticleCount: ranking.normalizedArticleCount, catalogueItemCount: ranking.normalizedArticleCount, preselectionInputCount: ranking.preselectionInputCount, preselectionOutputCount: ranking.preselectionOutputCount, retrievalCandidates: ranking.retrievedCount, candidateCount: ranking.retrievedCount, rankingCandidateCount: ranking.retrievedCount, deterministicEligible: ranking.deterministicEligible, eligibleCount: ranking.deterministicEligible, finalRecommendations: ranked.length, finalRecommendationCount: ranked.length, ...ranking.timings });
    this.logIbi(input, 'ibi_generation_counts', { stage: 'ranking', retrievalCandidates: ranking.retrievedCount, normalizedArticles: ranking.normalizedCount, deterministicEligible: ranking.deterministicEligible, aiRerankSurvivors: ranking.aiRerankSurvivors, finalRecommendations: ranked.length });
    const aiAvailable = this.canUseAI(definition);
    this.trackTimed(timing, 'retrieval_completed', input.publisherId, activeSession, { resultCount: ranking.retrievedCount });
    this.trackTimed(timing, 'ranking_completed', input.publisherId, activeSession, { resultCount: ranked.length, rankingMode: aiRerankUsed ? 'hybrid' : 'deterministic', aiRerankUsed });
    const contentRanked = ranked;
    // Reserves: the best held-back own-company stories that could be restored if content weak fits thin the report.
    // At most two (from the three-story floor to five). They ride in the explanation batches only (never the summary
    // call), so a restored story has its own AI "why" like the others; unused explanations are discarded.
    const reserves = ownCompanyCap.heldBack.filter((item) => !rerankWeakIds.has(item.article.id)).slice(0, THIN_REPORT_STORIES - MIN_REPORT_RECOMMENDATIONS);
    const reserveIds = new Set(reserves.map((item) => item.article.id));
    // Market context: a briefing always has at least two stories not about the reader's own company when any
    // score at or above the relaxed floor. When the report's places hold fewer, the best candidates (competitors,
    // then same sector, then by score) ride in the explanation batches like the reserves, with up to as many
    // spares, and join after the content call only with an accepted AI "why". With just enough planned beside
    // own-company stories, two spares ride along in case the content call finds a planned one weak.
    const namesOwn = (item: RankedCandidate) => namesOwnCompany(item.article, profile);
    const plannedMarket = contentRanked.filter((item) => !namesOwn(item)).length;
    const marketNeededBefore = Math.max(0, MIN_MARKET_CONTEXT_STORIES - plannedMarket);
    const marketSpares = marketNeededBefore ? marketNeededBefore * 2 : plannedMarket === MIN_MARKET_CONTEXT_STORIES && plannedMarket < contentRanked.length ? MIN_MARKET_CONTEXT_STORIES : 0;
    const plannedIds = new Set([...contentRanked, ...reserves].map((item) => item.article.id));
    // Candidates: stories that passed everything but found no place first, then rerank weak fits, then the
    // relaxed pool; only stories that do not name the reader's company.
    const marketCandidates = marketSpares
      ? orderMarketContext([...afterRerank.kept, ...afterRerank.removed, ...ranking.relaxedPool].filter((item) => !plannedIds.has(item.article.id) && !namesOwn(item)), profile).slice(0, marketSpares)
      : [];
    const marketCandidateIds = new Set(marketCandidates.map((item) => item.article.id));
    const extraIds = new Set([...reserveIds, ...marketCandidateIds]);
    const explainedOnly = [...reserves, ...marketCandidates];
    const contentRecommendation = (item: RankedCandidate) => ({
      article: item.article,
      deterministicExplanation: factualLine(item.article),
      relevanceSignals: item.relevanceSignals,
      semanticSignals: item.semanticSignals,
      matchedConcepts: [...item.directMatches, ...item.adjacentMatches],
      score: Math.round(item.finalScore),
      relationship: articleRelationship(item.article, profile),
    });
    const deterministicRecommendations = contentRanked.map(contentRecommendation);
    const reserveRecommendations = explainedOnly.map(contentRecommendation);
    const themes = selectReportThemes(profile, contentRanked.map((item) => item.article));
    // Thin coverage for this reader (best match below a strong fit, or fewer than three direct matches): the summary
    // call is told so and writes a short, hedged note instead of building a pattern out of weak matches.
    const coverageLimited = hasLimitedCoverage(contentRanked);
    let generatedSummary = reportSummary(profile, ranked.length);
    const explanationById = new Map<string, { explanation: string; angle?: string }>();
    let citedIds = new Set<string>();
    const contentWeakIds = new Set<string>();
    // Articles a successful content call skipped: treated as weak fits rather than shown with template text.
    const notReturnedIds = new Map<string, string>();
    // Articles whose explanation batch failed or timed out, by part (E1...).
    const failedBatchIds = new Map<string, string>();
    // Articles whose explanation still restated the story after one regeneration (shown with the fallback).
    const restatedFallbackIds = new Set<string>();
    // Own-company stories whose explanation still framed the reader's company as a competitor after one regeneration.
    const misframedFallbackIds = new Set<string>();
    let aiSummaryUsed = false;
    let aiExplanationUsed = false;
    let themeDescriptions: Record<string, string> | undefined;
    let aiThemeLinks: Record<string, string[]> | undefined;
    let summaryFallbackReason: string | undefined = !aiAvailable ? 'ai_unavailable' : ranked.length === 0 ? 'no_recommendations' : undefined;
    const aiExplanationStartedAt = clockMs();
    // One query for the selected articles: leads for the AI content call and the subscriberOnly flag.
    // Logo probes run alongside the AI content calls and are only waited on briefly at the end.
    const logoProbes = this.startLogoProbes(definition, [...contentRanked, ...explainedOnly].map((item) => item.article));
    const articleTexts = await this.articleLeads(input.publisherId, [...contentRanked, ...explainedOnly].map((item) => item.article), AI_LEAD_CHARS, input.requestId);
    if (aiAvailable && ranked.length > 0) {
      // Parallel calls, each under its own AI time cap and falling back independently: S (summary, cited IDs, theme
      // lines) only affects the summary and theme cards; a failed E batch only affects its own articles.
      const explanationsEnabled = this.ai!.config.explanationsEnabled;
      // Lead excerpts ride only on the AI request objects, never on the recommendations that are persisted.
      const withLead = <R extends { article: NormalizedArticle }>(recommendation: R) => {
        const leadExcerpt = articleTexts.get(recommendation.article.id)?.lead;
        return leadExcerpt ? { ...recommendation, leadExcerpt } : recommendation;
      };
      const contentRecommendations = deterministicRecommendations.map(withLead);
      // Report stories first, reserves and market-context candidates last: never more than the batch limit.
      const explainedRecommendations = [...contentRecommendations, ...reserveRecommendations.map(withLead)];
      const parts: Array<{ part: string; request: ReportContentRequest }> = [
        { part: 'S', request: { publisherId: input.publisherId, profile, themes, includeExplanations: false, ...(coverageLimited ? { coverage: 'limited' as const } : {}), recommendations: contentRecommendations } },
        ...(explanationsEnabled ? explanationBatches(explainedRecommendations).map((batch, index) => ({ part: `E${index + 1}`, request: { publisherId: input.publisherId, profile, includeSummary: false, recommendations: batch } })) : []),
      ];
      // What each article's figures can be dated from (title, description, lead): only for the year check, never logged.
      const yearSources = new Map(explainedRecommendations.map((recommendation) => {
        const timing = articleTiming(recommendation.article.publishedAt);
        const text = [recommendation.article.title, recommendation.article.description ?? recommendation.article.summary ?? recommendation.article.contentSnippet, 'leadExcerpt' in recommendation ? recommendation.leadExcerpt : undefined].filter(Boolean).join(' ');
        return [recommendation.article.id, { text, olderYear: timing.older ? timing.published : undefined }];
      }));
      const outcomes = await Promise.all(parts.map(async ({ part, request }) => {
        const rejections: Array<ExplanationRejection | ExplanationShapeIssue> = [];
        const outcome = await this.runAI('report_content', async (observe) => {
          const raw = observe(await (this.ai!.provider as ProfessionalAIProvider).generateReportContent(request));
          const result = validateReportContent(raw, request, (rejection) => rejections.push(rejection));
          if (!result) throw new Error('invalid_report_content');
          return result;
        }, { publisherId: input.publisherId, requestId: input.requestId, part });
        return { part, request, rejections, ...outcome };
      }));
      const summaryPart = outcomes.find((outcome) => outcome.part === 'S')!;
      if (summaryPart.value?.summary) {
        generatedSummary = summaryPart.value.summary;
        aiSummaryUsed = true;
        citedIds = new Set(summaryPart.value.citedArticleIds ?? []);
        this.logQualityWarnings(input, 'summary', summaryQualityWarnings(summaryPart.value.summary, summaryPart.value.citedArticleIds ?? [], { jobTitle: profile.jobTitle, companyName: profile.companyName ?? profile.company.name }, yearSources).map((code) => ({ code })));
      } else summaryFallbackReason = summaryPart.errorCode ?? 'summary_missing';
      themeDescriptions = summaryPart.value?.themeDescriptions;
      aiThemeLinks = summaryPart.value?.themeArticleIds;
      const explanationOutcomes = outcomes.filter((outcome) => outcome.part !== 'S');
      for (const outcome of explanationOutcomes) if (!outcome.value) for (const recommendation of outcome.request.recommendations) failedBatchIds.set(recommendation.article.id, outcome.part);
      for (const outcome of explanationOutcomes) for (const articleId of outcome.value?.weakArticleIds ?? []) contentWeakIds.add(articleId);
      if (explanationsEnabled) {
        const accepted = explanationOutcomes.flatMap((outcome) => {
          if (!outcome.value) return [];
          const skipped = this.logExplanationRejections(input, outcome.request, [...(outcome.value.explanations ?? []), ...(outcome.value.weakArticleIds ?? []).map((articleId) => ({ articleId }))], outcome.rejections, outcome.part);
          for (const articleId of skipped) notReturnedIds.set(articleId, outcome.part);
          return outcome.value.explanations ?? [];
        });
        const articleById = new Map([...ranked, ...explainedOnly].map((item) => [item.article.id, item.article]));
        // An explanation that only retells the headline and excerpt shown above it is weak: regenerate those once
        // from the reader's side; one still restated (or not returned) falls back like any unexplained story.
        // An own-company story whose "why" calls the reader's company a competitor is regenerated in the same call.
        const regenerationFailed = await this.regenerateExplanations(input, profile, accepted, explainedRecommendations, articleById, explanationOutcomes);
        for (const [articleId, reason] of regenerationFailed) (reason === 'misframed' ? misframedFallbackIds : restatedFallbackIds).add(articleId);
        for (const item of accepted.filter((entry) => !regenerationFailed.has(entry.articleId))) {
          const article = articleById.get(item.articleId);
          explanationById.set(item.articleId, { explanation: item.explanation, angle: article ? angleForArticle(normalizeAngle(item.angle), article) : normalizeAngle(item.angle) });
        }
        aiExplanationUsed = explanationById.size > 0;
        this.logQualityWarnings(input, 'explanation', explanationQualityWarnings(accepted, new Map([...ranked, ...explainedOnly].map((item) => {
          const timing = articleTiming(item.article.publishedAt);
          return [item.article.id, { title: item.article.title, olderYear: timing.older ? timing.published : undefined, sourceText: yearSources.get(item.article.id)?.text }];
        }))));
      }
    }
    let aiExplanationMs = clockMs() - aiExplanationStartedAt;
    const isOwn = (item: RankedCandidate) => articleRelationship(item.article, profile) === 'own_company';
    const executive = Boolean(profile.role.executive);
    const isMarket = (item: RankedCandidate) => !namesOwn(item);
    const removedWeak = removeWeakFits(contentRanked, new Set([...contentWeakIds, ...notReturnedIds.keys()]));
    // Executives: competitor and same-sector stories the content call flagged weak are not all removed; the best
    // stay (lower confidence) so the report keeps two market stories and own-company stories at most 60%.
    const marketKept = executive ? keepMarketWeakFits(removedWeak, contentRanked, isMarket) : { ...removedWeak, keptMarket: [] as RankedCandidate[] };
    let afterContent = marketKept;
    const contentDropReason = (id: string) => (contentWeakIds.has(id) ? 'weak_removed' as const : 'not_returned' as const);
    this.logRerankDrops(input, 'content', afterContent.removed.map((item) => ({ articleId: item.article.id, reason: contentDropReason(item.article.id) })));
    for (const item of afterContent.removed) trace.note('content', item.article.id, 'dropped', contentDropReason(item.article.id));
    for (const id of removedWeak.lowerConfidenceIds) trace.note('content', id, 'weak', 'report_minimum');
    for (const item of marketKept.keptMarket) trace.note('content', item.article.id, 'weak', 'market_balance');
    if (notReturnedIds.size) {
      const removedIds = new Set(afterContent.removed.map((item) => item.article.id));
      for (const [articleId, part] of notReturnedIds) if (!extraIds.has(articleId)) this.logger?.info('not_returned_treated_as_weak', { requestId: input.requestId, publisherId: input.publisherId, part, articleId: safeLogText(articleId, 200), operation: removedIds.has(articleId) ? 'removed' : 'kept_lower_confidence' });
    }
    // Stories not about the reader's company come before any own-company restore: market candidates (relaxed) with
    // an accepted, non-restated AI explanation, never a content weak fit, up to the two-story market floor (for
    // executives, also into a thin report's empty places, then the best remaining market weak fits as lower
    // confidence). Held-back own-company reserves then refill a thin report (under five stories), never past 60%
    // while five or more other stories are eligible (executives: while the report holds two or more).
    const explanationsAttempted = aiAvailable && this.ai!.config.explanationsEnabled && ranked.length > 0;
    const explainedAndFit = (item: RankedCandidate) => !contentWeakIds.has(item.article.id) && (!explanationsAttempted || explanationById.has(item.article.id));
    const restorable = reserves.filter(explainedAndFit);
    // Other-company stories still eligible to show: past the rerank and not removed as content weak fits.
    const contentRemoved = new Set(afterContent.removed);
    const nonOwnEligible = afterRerank.kept.filter((item) => !isOwn(item) && !contentRemoved.has(item)).length;
    const marketNeeded = Math.max(0, MIN_MARKET_CONTEXT_STORIES - afterContent.kept.filter(isMarket).length);
    const thinNeeded = Math.max(0, THIN_REPORT_STORIES - afterContent.kept.length);
    // Only executives fill thin places with them; other roles take them only for the two-story market floor.
    const marketAdded = marketCandidates.filter(explainedAndFit).slice(0, executive ? Math.max(marketNeeded, thinNeeded) : marketNeeded);
    for (const item of marketAdded) trace.note('restore', item.article.id, 'relaxed', 'market_context');
    if (executive && afterContent.kept.length + marketAdded.length < THIN_REPORT_STORIES && afterContent.removed.some(isMarket)) {
      const more = keepMarketWeakFits(afterContent, contentRanked, isMarket, afterContent.kept.filter(isMarket).length + THIN_REPORT_STORIES - afterContent.kept.length - marketAdded.length);
      for (const item of more.keptMarket) trace.note('restore', item.article.id, 'weak', 'market_before_own');
      afterContent = { ...more, keptMarket: [...afterContent.keptMarket, ...more.keptMarket] };
    }
    const beforeRestore = [...afterContent.kept, ...marketAdded];
    const ownKept = beforeRestore.filter(isOwn).length;
    const marketInReport = beforeRestore.filter(isMarket).length;
    const capRestore = nonOwnEligible >= THIN_REPORT_STORIES || (executive && marketInReport >= MIN_MARKET_CONTEXT_STORIES);
    const maxRestore = capRestore ? Math.max(0, Math.floor((OWN_COMPANY_MAX_SHARE * beforeRestore.length - ownKept) / (1 - OWN_COMPANY_MAX_SHARE) + 1e-9)) : restorable.length;
    const restoredOwn = beforeRestore.length < THIN_REPORT_STORIES ? restoreHeldBack(beforeRestore, restorable.slice(0, maxRestore), afterRerank.kept) : { kept: beforeRestore, restored: [] as RankedCandidate[] };
    for (const item of restoredOwn.restored) trace.note('restore', item.article.id, 'restored', 'thin_report');
    const withMarket = restoredOwn.kept;
    // Over the report's places: the lowest-ranked own-company stories make room for the market stories.
    let marketDisplaced = 0;
    for (let index = withMarket.length - 1; index >= 0 && withMarket.length > ranking.finalLimit; index -= 1) {
      if (namesOwn(withMarket[index])) { trace.note('balance', withMarket[index].article.id, 'capped', 'market_displaced'); withMarket.splice(index, 1); marketDisplaced += 1; }
    }
    // Executives with two or more market stories: own-company stories never above 60%; the lowest-ranked leave.
    if (executive && withMarket.filter(isMarket).length >= MIN_MARKET_CONTEXT_STORIES) {
      for (let index = withMarket.length - 1; index >= 0 && withMarket.length > MIN_REPORT_RECOMMENDATIONS && withMarket.filter(isOwn).length > withMarket.length * OWN_COMPANY_MAX_SHARE; index -= 1) {
        if (isOwn(withMarket[index])) { trace.note('balance', withMarket[index].article.id, 'capped', 'own_company_share'); withMarket.splice(index, 1); marketDisplaced += 1; }
      }
    }
    const weakFit = { kept: withMarket, lowerConfidenceIds: new Set([...afterRerank.lowerConfidenceIds, ...afterContent.lowerConfidenceIds]) };
    // Reserves and market candidates the content call flagged weak (or skipped) are removed too: logged like the rest.
    const shownIds = new Set(weakFit.kept.map((item) => item.article.id));
    const extraRemoved = explainedOnly.filter((item) => !shownIds.has(item.article.id) && (contentWeakIds.has(item.article.id) || notReturnedIds.has(item.article.id)));
    this.logRerankDrops(input, 'content', extraRemoved.map((item) => ({ articleId: item.article.id, reason: contentDropReason(item.article.id) })));
    for (const item of extraRemoved) trace.note('content', item.article.id, 'dropped', contentDropReason(item.article.id));
    for (const item of marketCandidates) if (!shownIds.has(item.article.id) && !extraRemoved.includes(item)) trace.note('restore', item.article.id, 'dropped', 'not_needed');
    for (const item of weakFit.kept) {
      const outcome = trace.outcome(item.article.id);
      if (outcome !== 'weak' && outcome !== 'restored' && outcome !== 'relaxed') trace.note('final', item.article.id, 'selected');
    }
    const finalCoverageLimited = coverageLimited || hasLimitedCoverage(restoredOwn.kept);
    const coverageNote = finalCoverageLimited ? limitedCoverageNote(definition.manifest?.name ?? definition.config.publisherName, profile, themes) : undefined;
    if (!aiSummaryUsed) generatedSummary = finalCoverageLimited ? limitedCoverageSummary(profile) : reportSummary(profile, weakFit.kept.length);
    if (rerankWeakIds.size || contentWeakIds.size || notReturnedIds.size) this.logger?.info('weak_fit_removed', { requestId: input.requestId, publisherId: input.publisherId, weakFlagged: new Set([...rerankWeakIds, ...contentWeakIds, ...notReturnedIds.keys()]).size, weakFromRerank: rerankWeakIds.size, weakFromContent: contentWeakIds.size, weakRemoved: afterRerank.removed.length + afterContent.removed.length, weakKeptLowerConfidence: weakFit.lowerConfidenceIds.size, finalRecommendationCount: weakFit.kept.length });
    // Before a "why" box is hidden, the shown stories without a usable explanation get one more AI attempt (part W),
    // the lead first, alongside the logo probes and within the content budget (one regular call plus one retry round).
    if (aiAvailable && this.ai!.config.explanationsEnabled && weakFit.kept.length) {
      const lead = preferRecentLead(weakFit.kept)[0];
      const needsWhy = (item: RankedCandidate) => {
        const explanation = explanationById.get(item.article.id)?.explanation;
        return !explanation || Boolean(whyRestatesStory(explanation, item.article)) || (articleRelationship(item.article, profile) === 'own_company' && ownCompanyMisframed(explanation));
      };
      const missing = [lead, ...weakFit.kept.filter((item) => item !== lead)].filter(needsWhy).map((item) => {
        const recommendation = contentRecommendation(item);
        const leadExcerpt = articleTexts.get(item.article.id)?.lead;
        return leadExcerpt ? { ...recommendation, leadExcerpt } : recommendation;
      });
      if (missing.length) {
        const retryStartedAt = clockMs();
        const remainingMs = Math.min(this.aiTimeoutMs(), 2 * this.aiTimeoutMs() - (retryStartedAt - aiExplanationStartedAt));
        const retried = await this.retryMissingWhys(input, profile, missing, remainingMs);
        for (const [articleId, value] of retried) {
          explanationById.set(articleId, value);
          restatedFallbackIds.delete(articleId);
          misframedFallbackIds.delete(articleId);
        }
        if (retried.size) aiExplanationUsed = true;
        aiExplanationMs += clockMs() - retryStartedAt;
      }
    }
    timing.cacheHit = ranking.timings.catalogueCacheHit && (ranking.timings.sourceFetchMs ?? 0) === 0 && (ranking.timings.sourceParseMs ?? 0) === 0 && (ranking.timings.normalizationMs ?? 0) === 0;
    timing.cacheAgeMs = ranking.timings.catalogueCacheAgeMs;
    timing.catalogueStale = ranking.timings.catalogueStale;
    timing.catalogueItemCount = ranking.normalizedArticleCount;
    timing.catalogueCacheLookupMs = ranking.timings.catalogueCacheLookupMs ?? 0;
    timing.catalogueSelectionMs = ranking.timings.catalogueSelectionMs;
    timing.catalogueSnapshotLookupMs = ranking.timings.catalogueSnapshotLookupMs ?? 0;
    timing.catalogueRefreshMs = ranking.timings.catalogueRefreshMs ?? 0;
    timing.catalogueRefreshReason = ranking.timings.catalogueRefreshReason;
    timing.sourceFetchMs = ranking.timings.sourceFetchMs ?? 0;
    timing.sourceReadMs = ranking.timings.sourceReadMs ?? 0;
    timing.sourceParseMs = ranking.timings.sourceParseMs ?? 0;
    timing.normalizationMs = ranking.timings.normalizationMs ?? 0;
    timing.preselectionMs = ranking.timings.preselectionMs;
    timing.deterministicRankingMs = ranking.timings.deterministicRankingMs;
    timing.aiRerankingMs = ranking.timings.aiRerankMs;
    timing.aiExplanationsMs = aiExplanationMs;
    timing.briefingSummaryMs = aiExplanationMs;
    this.markStage(input, 'ai_complete');
    this.progress(input, { stage: 'ai_complete' });
    // A shown story without an AI explanation gets its own first sentence; say why, per article (IDs only).
    if (aiAvailable && this.ai!.config.explanationsEnabled) {
      for (const item of weakFit.kept) {
        const articleId = item.article.id;
        if (explanationById.has(articleId)) continue;
        const reason = misframedFallbackIds.has(articleId) ? 'own_company_misframed' : restatedFallbackIds.has(articleId) ? 'restated' : contentWeakIds.has(articleId) ? 'weak_kept' : notReturnedIds.has(articleId) ? 'not_returned_kept' : failedBatchIds.has(articleId) ? 'batch_failed' : 'no_explanation';
        this.logger?.info('explanation_fallback', { requestId: input.requestId, publisherId: input.publisherId, articleId: safeLogText(articleId, 200), part: notReturnedIds.get(articleId) ?? failedBatchIds.get(articleId), rejectReason: reason });
      }
    }
    const logoIds = await logoProbes(LOGO_PROBE_FINAL_WAIT_MS);
    // The lead prefers the last six months when a comparably relevant recent story exists.
    weakFit.kept = preferRecentLead(weakFit.kept);
    // The final text is checked whatever produced it: a first-sentence fallback (weak_kept, not_returned_kept,
    // batch_failed, misframed, AI off) repeats the excerpt by construction, so its "why" box is hidden too.
    const finalRestated = new Set(restatedFallbackIds);
    for (const item of weakFit.kept) {
      if (finalRestated.has(item.article.id)) continue;
      const rule = whyRestatesStory(explanationById.get(item.article.id)?.explanation ?? factualLine(item.article), item.article);
      if (!rule) continue;
      finalRestated.add(item.article.id);
      this.logger?.info('explanation_restated', { requestId: input.requestId, publisherId: input.publisherId, articleId: safeLogText(item.article.id, 200), part: 'final', restatedRule: rule, outcome: 'hidden' });
    }
    const rawRecommendations = withSubscriberOnly(this.recommendationsFromRanked(profile, weakFit.kept, explanationById, citedIds, weakFit.lowerConfidenceIds), articleTexts).map((recommendation) => ({
      ...recommendation,
      rankingMetadata: {
        ...recommendation.rankingMetadata,
        aiProvider: aiRerankUsed || aiExplanationUsed ? this.ai?.provider.providerName : undefined,
        ...(finalRestated.has(recommendation.articleId) ? { explanationRestated: true } : {}),
        ...(logoIds.has(recommendation.articleId) ? { imageIsLogo: true } : {}),
      },
    }));
    const sectionAllocationStartedAt = clockMs();
    const allocation = allocateEditorialSections(rawRecommendations, definition.manifest?.reportSections ?? []);
    const sectionAllocationMs = clockMs() - sectionAllocationStartedAt;
    timing.sectionAllocationMs = sectionAllocationMs;
    const recommendations = allocation.recommendations;
    // Each theme card lists the report stories that support it (the AI's links, else stories naming the theme); a
    // theme no story supports is not shown, so its card never promises stories focused reading cannot list.
    const matchedById = new Map(weakFit.kept.map((item) => [item.article.id, [...item.directMatches, ...item.adjacentMatches]]));
    const chosenSupport = themeSupport(themes, recommendations.map((item) => ({ articleId: item.articleId, article: item.article, matchedConcepts: matchedById.get(item.articleId) })), aiThemeLinks);
    // A theme whose stories equal or sit within another theme's is merged into it; never more themes than stories.
    // A theme whose AI line says no supplied story covers it ("No supplied article directly addresses regulation")
    // is dropped whatever the text match found: its card would contradict itself.
    const denied = dropDeniedThemes(themes, chosenSupport, themeDescriptions);
    if (denied.dropped.length) {
      themeDescriptions = denied.descriptions;
      this.logger?.info('theme_unsupported_dropped', { requestId: input.requestId, publisherId: input.publisherId, themeCount: themes.length, removedCount: denied.dropped.length });
    }
    const consolidated = consolidateThemes(themes, denied.support, recommendations.length);
    const themeArticleIds = consolidated.support;
    // All chosen themes stay on the profile (focused search accepts them); reportThemes shows only supported ones.
    const unsupportedThemes = consolidated.themes.filter((theme) => !themeArticleIds[theme]).length;
    if (unsupportedThemes || consolidated.merged) this.logger?.info('theme_unsupported_removed', { requestId: input.requestId, publisherId: input.publisherId, themeCount: themes.length, removedCount: unsupportedThemes, mergedCount: consolidated.merged });
    const ownCompanyCount = recommendations.filter((recommendation) => articleRelationship(recommendation.article, profile) === 'own_company').length;
    this.logger?.info('own_company_share', { requestId: input.requestId, publisherId: input.publisherId, ownCompanyShare: recommendations.length ? Number((ownCompanyCount / recommendations.length).toFixed(2)) : 0, ownCompanyCount, recommendationCount: recommendations.length, ownCompanyDeferred: ownCompanyCap.deferred - restoredOwn.restored.length + marketDisplaced, ownCompanyRestored: restoredOwn.restored.length, nonOwnCompanyEligible: nonOwnEligible, nonOwnCompanyRerankWeak: afterRerank.removed.filter((item) => !isOwn(item)).length, nonOwnCompanyRelaxed: marketAdded.length, ownCompanyCapExceeded: ownCompanyCount > recommendations.length * OWN_COMPANY_MAX_SHARE });
    this.logger?.info('selection_trace', { requestId: input.requestId, publisherId: input.publisherId, ...trace.line(recommendations.map((recommendation) => recommendation.articleId)) });
    const report: ReportRecord = {
      id: reportId(), publisherId: input.publisherId, sessionId: activeSession, companyUrl: normalized.canonicalUrl, companyDomain: normalized.domain, companyName: profile.companyName, jobTitle: profile.jobTitle, professionalProfile: { ...profile, themes: consolidated.themes, themeArticleIds, ...(ranking.normalizedArticleCount > 0 ? { catalogueArticleCount: ranking.normalizedArticleCount } : {}), ...(coverageNote ? { coverage: { limited: true as const, note: coverageNote } } : {}) }, retrievalContext: profile.retrieval, overallMatchScore: displayRelevanceScore(recommendations.length ? recommendations.reduce((sum, item) => sum + item.displayScore, 0) / recommendations.length : 0), generatedSummary, summarySource: aiSummaryUsed ? 'ai' : 'deterministic', summaryFallbackReason: aiSummaryUsed ? undefined : summaryFallbackReason, recommendations, sections: allocation.sections, ...(themeDescriptions ? { themeDescriptions } : {}), generationVersion: GENERATION_VERSION, rankingVersion: RANKING_VERSION, professionalProfileVersion: profile.profileVersion, aiProviderVersion: aiProfileUsed || aiRerankUsed || aiSummaryUsed || aiExplanationUsed ? `${this.ai?.provider.providerName}:${this.ai?.config.model}` : 'deterministic', publisherConfigVersion: definition.manifest?.publisherConfigVersion ?? 'legacy', widgetVersion: WIDGET_VERSION, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const persistenceStartedAt = clockMs();
    try { await this.reports.save(report); } catch (error) { annotateGenerationFailure(error, 'report_persistence'); this.logIbiError(input, 'report_persistence', error); throw error; }
    const persistenceMs = clockMs() - persistenceStartedAt;
    timing.persistenceMs = persistenceMs;
    timing.totalMs = clockMs() - generationStartedAt;
    this.markStage(input, 'report_persisted');
    this.progress(input, { stage: 'report_persisted' });
    this.trackTimed(timing, 'report_generated', input.publisherId, activeSession, { reportId: report.id, resultCount: recommendations.length, rankingMode: aiRerankUsed ? 'hybrid' : 'deterministic', aiProfileUsed, aiRerankUsed, aiSummaryUsed, aiExplanationUsed });
    this.logIbi(input, 'ibi_generation_completed', { stage: 'complete', finalRecommendations: recommendations.length });
    this.logger?.info('report_generation_diagnostics', {
      requestId: input.requestId,
      publisherId: input.publisherId,
      companyResolutionMs,
      professionalProfileMs,
      sourceFetchMs: ranking.timings.sourceFetchMs ?? 0,
      sourceParseMs: ranking.timings.sourceParseMs ?? 0,
      normalizationMs: ranking.timings.normalizationMs ?? 0,
      cataloguePreparationMs: ranking.timings.cataloguePreparationMs ?? 0,
      aiExplanationMs,
      sectionAllocationMs,
      persistenceMs,
      totalGenerationMs: clockMs() - generationStartedAt,
      catalogueItemCount: ranking.normalizedArticleCount,
      candidateCount: ranking.retrievedCount,
      finalRecommendationCount: recommendations.length,
      ...ranking.timings,
    });
    timing.exclusionMs = ranking.timings.currentReportExclusionMs;
    this.logSlowSpans(timing);
    this.logger?.info('report_performance', { ...timing, totalMs: timing.totalMs });
    return report;
  }
}
