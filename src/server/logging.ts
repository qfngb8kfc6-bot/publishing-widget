export interface ServerLogFields {
  requestId?: string;
  publisherId?: string;
  route?: string;
  operation?: string;
  durationMs?: number;
  status?: number;
  errorType?: string;
  errorCode?: string;
  errorName?: string;
  errorMessage?: string;
  errorStack?: string;
  stage?: string;
  sitemapDocumentsFetched?: number;
  sitemapUrlsFound?: number;
  articleUrlsAccepted?: number;
  articleUrlsSelected?: number;
  articlePagesFetched?: number;
  normalizedArticles?: number;
  normalizedArticleCount?: number;
  preselectionInputCount?: number;
  preselectionOutputCount?: number;
  preselectionCount?: number;
  retrievalCandidates?: number;
  rankingCandidateCount?: number;
  deterministicEligible?: number;
  finalRecommendationCount?: number;
  aiRerankSurvivors?: number;
  finalRecommendations?: number;
  catalogueCount?: number;
  excludedExistingCount?: number;
  eligibleCount?: number;
  excludedCurrentReportCount?: number;
  deterministicEligibleCount?: number;
  aiEligibleCount?: number;
  finalResultCount?: number;
  rawCandidateCount?: number;
  normalizedCandidateCount?: number;
  excludedArticleCount?: number;
  uniqueCandidateCount?: number;
  thresholdInputCount?: number;
  aiInputCount?: number;
  aiFilteredCount?: number;
  theme?: string;
  registryMode?: string;
  sourceType?: string;
  sourceConfigured?: boolean;
  adapterResolved?: boolean;
  failureStage?: string;
  runtimeSource?: string;
  feedUrlPresent?: boolean;
  maxBytes?: number;
  candidateLimit?: number;
  runtimeCacheHit?: boolean;
  runtimeVersion?: number;
  configVersion?: string;
  companyInputType?: 'domain' | 'company_name';
  companyResolutionAttempted?: boolean;
  companyResolutionSucceeded?: boolean;
  resolvedHostnamePresent?: boolean;
  resolutionMethod?: string;
  contentLength?: number;
  maxResponseBytes?: number;
  companyResolutionMs?: number;
  professionalProfileMs?: number;
  sourceFetchMs?: number;
  sourceParseMs?: number;
  normalizationMs?: number;
  cataloguePreparationMs?: number;
  currentReportExclusionMs?: number;
  preselectionMs?: number;
  deterministicRankingMs?: number;
  aiRerankMs?: number;
  aiExplanationMs?: number;
  sectionAllocationMs?: number;
  finalFormattingMs?: number;
  persistenceMs?: number;
  totalGenerationMs?: number;
  sourceRefreshMs?: number;
  totalThemeSearchMs?: number;
  catalogueItemCount?: number;
  candidateCount?: number;
  catalogueCacheHit?: boolean;
  catalogueCacheAgeMs?: number;
  catalogueRefreshMs?: number;
  catalogueRefreshReason?: string;
  cacheHit?: boolean;
  cacheAgeMs?: number;
  runtimeMs?: number;
  profileMs?: number;
  catalogueCacheLookupMs?: number;
  catalogueSnapshotLookupMs?: number;
  sourceReadMs?: number;
  aiRerankingMs?: number;
  aiExplanationsMs?: number;
  briefingSummaryMs?: number;
  exclusionMs?: number;
  reportLookupMs?: number;
  totalMs?: number;
  catalogueStale?: boolean;
  aiOperation?: string;
  aiModel?: string;
  aiRequestStart?: string;
  aiDurationMs?: number;
  aiTimeoutMs?: number;
  aiSuccess?: boolean;
  aiRetryCount?: number;
  aiFallbackUsed?: boolean;
  aiErrorCode?: string;
  /** Which call of a split report_content request: S (summary + theme lines) or E1, E2… (explanation batches). */
  part?: string;
  /** Sanitized provider or validation error, at most 300 characters. */
  aiErrorMessage?: string;
  /** Article the rejected AI explanation was for (an ID, never explanation text). */
  articleId?: string;
  /** Also rerank_dropped: not_returned / keep_false / below_threshold / weak_removed (with articleId and stage report,
   * theme or content). */
  rejectReason?: string;
  /** theme_unsupported_removed: themes chosen, and those dropped for having no supporting report story (theme_unsupported_dropped: whose AI line says no story covers them). */
  themeCount?: number;
  removedCount?: number;
  /** theme_unsupported_removed: themes merged into another whose supporting stories include theirs, or over the story count. */
  mergedCount?: number;
  /** explanation_restated: which overlap rule fired, and what happened (regenerated / fallback; hidden for a final
   * text, e.g. a first-sentence fallback, that repeats the headline or excerpt); own_company_misframed uses outcome too. */
  restatedRule?: 'copied' | 'consecutive_words' | 'token_overlap';
  outcome?: string;
  /** catalogue_refresh_complete: time spent writing the persisted snapshot (0 when unchanged). */
  snapshotSaveMs?: number;
  /** heap_usage: process memory in MB, logged every 60s and after each catalogue stage. */
  heapUsedMb?: number;
  heapTotalMb?: number;
  rssMb?: number;
  externalMb?: number;
  /** enrichment_retry: comma-separated operations retried in the background and whether the result is complete. */
  retryOperations?: string;
  retrySuccess?: boolean;
  /** own_company_share: share and count of main-report recommendations about the reader's own company, and how
   * many own-company articles the ~60% cap moved out in favour of other qualifying articles. */
  ownCompanyShare?: number;
  ownCompanyCount?: number;
  recommendationCount?: number;
  ownCompanyDeferred?: number;
  /** own_company_share: held-back own-company articles restored because the report fell under five stories. */
  ownCompanyRestored?: number;
  /** own_company_share: other-company stories eligible to show; when under five, own-company stories may pass 60%. */
  nonOwnCompanyEligible?: number;
  /** own_company_share: market-context stories (not about the reader's company) added so a briefing has at least
   * two when any qualify: from the relaxed floor (report threshold minus 15) or stories the AI rerank flagged weak,
   * which keep their full score. */
  nonOwnCompanyRelaxed?: number;
  /** own_company_share: stories not about the reader's company that passed the threshold but the AI rerank flagged weak. */
  nonOwnCompanyRerankWeak?: number;
  /** own_company_share: true when own-company stories are more than 60% of the report (only allowed with nonOwnCompanyEligible < 5). */
  ownCompanyCapExceeded?: boolean;
  /** why_retry: shown stories given one extra explanation attempt (part W), how many passed, and their IDs. */
  attempted?: number;
  acceptedCount?: number;
  acceptedIds?: string;
  skippedCount?: number;
  /** past_event_excluded: IDs (comma-separated, ≤50) and count of past event previews left out of the main briefing. */
  articleIds?: string;
  excludedCount?: number;
  /** duplicates_collapsed: near-duplicate stories removed before the AI calls, and "removedId>keptId" pairs. */
  duplicatesCollapsed?: number;
  duplicatePairs?: string;
  /** selection_trace: one line per report, "articleId|stage|outcome|reason" entries joined by ";" (shown stories
   * first, at most 4,000 characters), and the number of articles traced. IDs and codes only, never text. */
  selectionTrace?: string;
  traceEntries?: number;
  /** report_retention_cleanup: reports and feedback rows deleted, and the retention period in days. */
  reportsDeleted?: number;
  feedbackDeleted?: number;
  retentionDays?: number;
  /** report_retention_cleanup: analytics events deleted and their retention period in days. */
  analyticsEventsDeleted?: number;
  analyticsRetentionDays?: number;
  /** weak_fit_removed counts. */
  weakFlagged?: number;
  weakFromRerank?: number;
  weakFromContent?: number;
  weakRemoved?: number;
  weakKeptLowerConfidence?: number;
  /** ai_quality_warning code: banned_phrase, duplicate_opening, too_long, no_specific_fact, too_few_citations, restates_reader, third_person_reader, old_fact_not_dated, unsupported_year, reader_company_subject, meta_opening, meta_phrase (too_long also applies to summaries over ~100 words). */
  qualityCode?: string;
  /** Index prebuild: articles indexed, synchronous time spent and number of event-loop slices. */
  articleCount?: number;
  busyMs?: number;
  slices?: number;
  /** Comma-separated field names present on the rejected item or response. */
  presentFields?: string;
  aiHttpStatus?: number;
  aiFinishReason?: string;
  aiPromptTokens?: number;
  aiCompletionTokens?: number;
  aiReasoningTokens?: number;
  /** wvc_sync_progress / wvc_sync_failed: page number, total pages and rows written (counts and codes only). */
  page?: number;
  totalPages?: number;
  recordsWritten?: number;
  /** lead_index_update: lead excerpts attached to the match index. */
  leadCount?: number;
}

export interface StructuredLogger { info(message: string, fields?: ServerLogFields): void; error(message: string, fields?: ServerLogFields): void; }

/** Keep diagnostics useful without allowing exception text to become a secret sink. */
export function safeLogText(value: unknown, limit = 4_000): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value
    .replace(/bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password)=)[^&#\s]*/gi, '$1[redacted]')
    .replace(/(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|cookie|set-cookie)(\s*[:=]\s*)(["']?)([^,\s"']+)\3/gi, '$1$2[redacted]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, limit);
}

const megabytes = (bytes: number) => Math.round(bytes / 104857.6) / 10;

/** One heap_usage line: heap used and total, resident set size and external (Buffer) memory, in MB. */
export function logHeapUsage(logger: StructuredLogger | undefined, stage: string, publisherId?: string): void {
  const memory = process.memoryUsage();
  logger?.info('heap_usage', { stage, ...(publisherId ? { publisherId } : {}), heapUsedMb: megabytes(memory.heapUsed), heapTotalMb: megabytes(memory.heapTotal), rssMb: megabytes(memory.rss), externalMb: megabytes(memory.external) });
}

export function createStructuredLogger(environment: 'development' | 'test' | 'production' = 'production'): StructuredLogger {
  const write = (level: 'info' | 'error', message: string, fields: ServerLogFields = {}) => {
    const payload = { timestamp: new Date().toISOString(), level, message, ...fields };
    const safeProductionDiagnostic = ['ai_performance', 'ai_explanation_rejected', 'ai_quality_warning', 'catalogue_refresh_complete', 'index_prebuild_complete', 'weak_fit_removed', 'duplicates_collapsed', 'explanation_fallback', 'explanation_restated', 'own_company_misframed', 'theme_unsupported_removed', 'theme_unsupported_dropped', 'not_returned_treated_as_weak', 'own_company_share', 'past_event_excluded', 'why_retry', 'rerank_dropped', 'selection_trace', 'report_retention_cleanup', 'enrichment_retry', 'heap_usage', 'report_performance', 'theme_performance', 'slow_span', 'wvc_sync_progress', 'wvc_catalogue_sync_started', 'lead_index_update'].includes(message);
    if (level === 'error' || environment !== 'production' || safeProductionDiagnostic) console[level]('[publisher-widget]', JSON.stringify(payload));
  };
  return { info: (message, fields) => write('info', message, fields), error: (message, fields) => write('error', message, fields) };
}

export function createRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}
