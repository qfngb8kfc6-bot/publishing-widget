import { describe, expect, it } from 'vitest';
import { cardMarkup } from '../src/hosted-cards';
import { sgiEuropeManifest } from '../src/publishers/sgi-europe';
import { MemoryPublisherStore } from '../src/publishers/store';
import { createProductionApp } from '../src/server/production';

const AI_ENDPOINT = 'https://ai.example.test/v1/chat/completions';
const STORIES: Array<[string, string]> = [
  ['Garmin Q3: wearables lead growth and profit', 'Garmin said third-quarter revenue rose 20% as wearables and fitness devices led growth and lifted profit.'],
  ['Nike relaunches its app and e-commerce platform', 'Nike rebuilt its digital experience with a new e-commerce platform that merges two apps.'],
  ['Whoop raises $200m for wearable health tracking', 'Sports tech start-up Whoop raised funding for its wearable and app and plans new hires.'],
  ['Strava adds AI coaching to its fitness app', 'Strava launched AI coaching for subscribers of its fitness app, built on workout data.'],
  ['Polar expands connected fitness subscriptions', 'Polar said subscriptions for its connected fitness platform grew as wearables sales rose.'],
];
const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>SGI</title>${STORIES.map(([title, description], index) => `<item><title>${title}</title><link>https://www.sgieurope.com/news/w-${index}/2400${index}.article</link><guid>https://www.sgieurope.com/news/w-${index}/2400${index}.article</guid><description>${description}</description><pubDate>${new Date(Date.now() - (index + 1) * 86_400_000).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;
const excerptOf = new Map(STORIES);
const readerWhy = (title: string) => `Your team should compare ${title.split(' ')[0]}'s move with its own roadmap before planning next season.`;

/**
 * The E calls copy the excerpt for the target stories (so part R regenerates them, and it copies again); part W, the
 * second rewrite call, then writes a reader-first "why" ('fill') or copies once more ('copy').
 */
function app(targets: (title: string) => boolean, retry: 'fill' | 'copy') {
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const rewriteCalls: string[][] = [];
  const instance = createProductionApp({
    environment: 'test',
    serverEnvironment: { AI_ENABLED: 'true', AI_PROVIDER: 'openai-compatible', AI_API_KEY: 'sk-test-why-retry', AI_MODEL: 'test-model', AI_ENDPOINT, AI_TIMEOUT_MS: '2000' },
    publisherStore: new MemoryPublisherStore([sgiEuropeManifest]),
    fetchImpl: async (input, init) => {
      if (String(input) !== AI_ENDPOINT) return new Response(rss, { status: 200, headers: { 'Content-Type': 'application/rss+xml' } });
      const body = JSON.parse(String(init?.body));
      const { operation, payload } = JSON.parse(body.messages[1].content.replace('BEGIN_REFERENCE_JSON\n', '').replace('\nEND_REFERENCE_JSON', ''));
      const reply = (content: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: 'stop' }] });
      if (operation === 'subject-vocabulary') return reply({ terms: ['wearables', 'connected fitness', 'fitness app', 'mobile apps'] });
      if (operation === 'professional-profile-enrichment') return reply({ professionalInterests: ['sports tech'] });
      if (operation !== 'report-content') return new Response('no', { status: 500 });
      if (body.messages[0].content.includes('Do not write explanations')) return reply({ summary: 'Garmin and Polar grew wearables revenue; watch app subscriptions.', citedArticleIds: ['a1', 'a2'] });
      const articles = payload.articles as Array<{ id: string; title: string }>;
      const rewrite = String(body.messages[0].content).includes('RESTATED: the earlier explanations');
      if (rewrite) rewriteCalls.push(articles.map((article) => article.title));
      const isW = rewrite && rewriteCalls.length >= 2;
      return reply({ explanations: articles.map((article) => ({ articleId: article.id, angle: 'product innovation', explanation: targets(article.title) && !(isW && retry === 'fill') ? excerptOf.get(article.title)! : readerWhy(article.title) })) });
    },
    companyContextProvider: { getContext: async (domain: string) => ({ domain, canonicalUrl: `https://${domain}/`, name: 'XXL', industry: 'sporting goods retail', topics: ['wearables', 'fitness'], entities: ['XXL'], source: 'submitted-domain' as const, fetchedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), analysisVersion: 'test' }) },
    logger: { info: (message, fields) => logs.push({ message, fields: (fields ?? {}) as Record<string, unknown> }), error: () => undefined },
  });
  const generate = async () => {
    const response = await instance.handle(new Request('https://discovery.ldsystems.uk/api/reports/generate?mode=sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ publisherId: 'sgi-europe', companyUrl: 'xxl.no', jobTitle: 'Software Engineer' }) }));
    expect(response.status).toBe(201);
    const { reportId } = await response.json() as { reportId: string };
    return (await instance.reportStore.get(reportId, 'sgi-europe'))!;
  };
  return { logs, rewriteCalls, generate };
}

const shownWhy = (item: Parameters<typeof cardMarkup>[0]) => cardMarkup(item, { publisherName: 'SGI Europe', link: () => '' }).includes('Why this matters');
const whyRetryLogs = (logs: ReturnType<typeof app>['logs']) => logs.filter((entry) => entry.message === 'why_retry');

describe('one extra "why" attempt before a box is hidden (part W)', () => {
  it('fills two failed explanations with the retry, IDs and counts only in the log', async () => {
    const failing = (title: string) => title.startsWith('Garmin') || title.startsWith('Whoop');
    const target = app(failing, 'fill');
    const report = await target.generate();
    expect(report.recommendations.length).toBeGreaterThanOrEqual(3);
    const failed = report.recommendations.filter((item) => failing(item.article.title));
    expect(failed).toHaveLength(2);
    for (const item of report.recommendations) {
      expect(item.rankingMetadata?.explanationRestated).toBeUndefined();
      expect(shownWhy(item)).toBe(true);
    }
    for (const item of failed) expect(item.explanation).toBe(readerWhy(item.article.title));
    // R, then W for just those two.
    expect(target.rewriteCalls).toHaveLength(2);
    expect(target.rewriteCalls[1].sort()).toEqual(failed.map((item) => item.article.title).sort());
    const [log] = whyRetryLogs(target.logs);
    expect(log.fields).toMatchObject({ part: 'W', attempted: 2, acceptedCount: 2 });
    expect(String(log.fields.articleIds).split(',').sort()).toEqual(failed.map((item) => item.articleId).sort());
    expect(JSON.stringify(log.fields)).not.toMatch(/Garmin|Whoop|roadmap/);
    expect(target.logs.some((entry) => entry.message === 'explanation_fallback' && failed.some((item) => entry.fields.articleId === item.articleId))).toBe(false);
  });

  it('still hides the boxes when the retry repeats the excerpt too', async () => {
    const failing = (title: string) => title.startsWith('Garmin') || title.startsWith('Whoop');
    const target = app(failing, 'copy');
    const report = await target.generate();
    for (const item of report.recommendations) {
      expect(shownWhy(item)).toBe(!failing(item.article.title));
      expect(Boolean(item.rankingMetadata?.explanationRestated)).toBe(failing(item.article.title));
    }
    expect(whyRetryLogs(target.logs)[0].fields).toMatchObject({ attempted: 2, acceptedCount: 0, acceptedIds: '' });
  });

  it('makes no extra call when every explanation is present', async () => {
    const target = app(() => false, 'fill');
    const report = await target.generate();
    expect(report.recommendations.every(shownWhy)).toBe(true);
    expect(target.rewriteCalls).toHaveLength(0);
    expect(whyRetryLogs(target.logs)).toHaveLength(0);
  });

  it('puts the lead story first (one batch of at most four)', async () => {
    const target = app(() => true, 'fill');
    const report = await target.generate();
    const lead = report.recommendations[0];
    const retried = target.rewriteCalls[1];
    expect(retried.length).toBe(Math.min(4, report.recommendations.length));
    expect(retried[0]).toBe(lead.article.title);
    expect(report.recommendations.every(shownWhy)).toBe(true);
    expect(whyRetryLogs(target.logs)[0].fields).toMatchObject({ attempted: retried.length, acceptedCount: retried.length, skippedCount: report.recommendations.length - retried.length });
  });
});
