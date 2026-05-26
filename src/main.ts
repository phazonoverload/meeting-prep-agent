import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Actor, log } from 'apify';

interface Input {
  attendeeName: string;
  company: string;
  linkedinUrl?: string;
  role?: string;
  meetingContext?: string;
}

interface LinkedInData {
  linkedinUrl?: string;
  role?: string;
  background?: string;
  careerHistory?: string[];
  error?: string;
}

interface NewsItem {
  title: string;
  link: string;
  snippet: string;
}

interface CompanyData {
  description?: string;
  error?: string;
}

interface AttendeeBriefing {
  name: string;
  role: string;
  company: string;
  background: string;
  recentActivity: string[];
  likelyPriorities: string[];
  icebreakerAngle: string;
}

interface CompanySnapshot {
  name: string;
  oneLiner: string;
  stage: string;
  recentNews: string[];
  inferredPriorities: string[];
  watchOuts: string[];
}

interface Briefing {
  meetingSummary: string;
  attendees: AttendeeBriefing[];
  companySnapshot: CompanySnapshot;
  suggestedTalkingPoints: string[];
  openQuestions: string[];
  sources: string[];
}

function validateInput(input: unknown): asserts input is Input {
  if (!input || typeof input !== 'object') {
    throw new Error('Input must be a JSON object');
  }
  const i = input as Record<string, unknown>;
  if (!i.attendeeName || typeof i.attendeeName !== 'string') {
    throw new Error('Input must contain attendeeName');
  }
  if (!i.company || typeof i.company !== 'string') {
    throw new Error('Input must contain company');
  }
}

async function callSubActor(
  actorId: string,
  input: unknown,
  timeoutSecs = 60
): Promise<{ data: unknown; error?: string }> {
  try {
    log.info(`Calling sub-actor: ${actorId}`, { actorId, timeoutSecs });
    const run = await Actor.call(actorId, input, {
      timeout: timeoutSecs,
      waitSecs: timeoutSecs + 10,
    });
    if (run.status === 'FAILED' || run.status === 'ABORTED' || run.status === 'TIMED-OUT') {
      return { data: null, error: `Sub-actor ${actorId} ${run.status}` };
    }
    const datasetId = run.storageIds?.datasets?.default;
    if (!datasetId) {
      return { data: null, error: `No dataset returned from ${actorId}` };
    }
    const datasetClient = Actor.apifyClient.dataset(datasetId);
    const { items } = await datasetClient.listItems();
    return { data: items };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warning(`Sub-actor ${actorId} failed`, { error: msg });
    return { data: null, error: `${actorId}: ${msg}` };
  }
}

async function findLinkedInUrl(name: string, company: string): Promise<string | undefined> {
  const query = `site:linkedin.com/in "${name}" ${company}`;
  const result = await callSubActor('apify/google-search-scraper', {
    queries: query,
    resultsPerPage: 5,
    maxPages: 1,
    languageCode: 'en',
  }, 30);
  if (!result.data) return undefined;
  const items = result.data as Record<string, unknown>[];
  for (const item of items) {
    const link = String(item.link || '');
    const m = link.match(/linkedin\.com\/in\/[^/?]+/);
    if (m) return `https://www.${m[0]}`;
  }
  return undefined;
}

async function scrapeLinkedIn(url: string, attendee: Input): Promise<LinkedInData> {
  const result = await callSubActor('harvestapi/linkedin-profile-scraper', {
    urls: [url],
    profileScraperMode: 'Profile details no email ($4 per 1k)',
  });
  if (!result.data) {
    return { linkedinUrl: url, error: result.error || 'No data returned' };
  }
  const items = result.data as Record<string, unknown>[];
  if (items.length === 0) {
    return { linkedinUrl: url, error: 'LinkedIn scraper returned no items' };
  }
  const profile = items[0];
  const experience = profile.experience as Record<string, unknown>[] | undefined;
  const careerHistory = experience
    ? experience.map((e) => `${e.position as string} at ${e.companyName as string} (${e.duration as string})`)
    : undefined;
  return {
    linkedinUrl: url,
    role: (profile.headline as string) || attendee.role,
    background: (profile.about as string) || undefined,
    careerHistory,
  };
}

async function researchLinkedIn(input: Input): Promise<LinkedInData> {
  let url = input.linkedinUrl;
  if (!url) {
    log.info(`No LinkedIn URL provided, searching for ${input.attendeeName}...`);
    url = await findLinkedInUrl(input.attendeeName, input.company);
    if (!url) return { error: 'Could not find LinkedIn profile via search' };
    log.info(`Found LinkedIn URL: ${url}`);
  }
  return scrapeLinkedIn(url, input);
}

async function searchNews(input: Input): Promise<{ items: NewsItem[]; error?: string }> {
  const query = `${input.attendeeName} ${input.company} news`;
  const result = await callSubActor('apify/google-search-scraper', {
    queries: query,
    resultsPerPage: 5,
    maxPages: 1,
    languageCode: 'en',
  }, 60);
  if (!result.data) return { items: [], error: result.error || 'No news data returned' };
  const items = result.data as Record<string, unknown>[];
  const news: NewsItem[] = items
    .filter((i) => i.title && i.link)
    .map((i) => ({
      title: String(i.title || ''),
      link: String(i.link || ''),
      snippet: String(i.snippet || i.description || ''),
    }));
  return { items: news };
}

async function researchCompany(companyName: string): Promise<CompanyData> {
  const domain = `${companyName.toLowerCase().replace(/[^a-z0-9]/g, '')}.com`;
  const result = await callSubActor('apify/website-content-crawler', {
    startUrls: [{ url: `https://www.${domain}` }],
    maxCrawlDepth: 1,
    maxPages: 3,
  }, 60);
  if (!result.data) return { error: result.error || 'No company data returned' };
  const items = result.data as Record<string, unknown>[];
  const texts = items
    .map((i) => String(i.text || i.content || ''))
    .filter((t) => t.length > 50)
    .slice(0, 3);
  return {
    description: texts.join('\n\n').slice(0, 3000),
  };
}

function buildSynthesisPrompt(
  input: Input,
  linkedIn: LinkedInData,
  news: { items: NewsItem[]; error?: string },
  company: CompanyData
): string {
  const sections: string[] = [];

  sections.push(`## Attendee: ${input.attendeeName}`);
  sections.push(`Company: ${input.company}`);
  if (input.role) sections.push(`Stated Role: ${input.role}`);
  if (linkedIn.role) sections.push(`LinkedIn Headline: ${linkedIn.role}`);
  if (linkedIn.background) sections.push(`Bio/Summary: ${linkedIn.background}`);
  if (linkedIn.careerHistory?.length) {
    sections.push(`Career History: ${linkedIn.careerHistory.join(' -> ')}`);
  }
  if (linkedIn.error) {
    sections.push(`Note: LinkedIn data was unavailable (${linkedIn.error}). Rely on other sources and flag this in the briefing.`);
  }

  sections.push(`\n## Recent News`);
  if (news.items.length > 0) {
    for (const item of news.items) {
      sections.push(`- ${item.title} (${item.link})`);
      sections.push(`  ${item.snippet}`);
    }
  } else {
    sections.push(`No recent news found.${news.error ? ` (${news.error})` : ''}`);
  }

  sections.push(`\n## Company: ${input.company}`);
  if (company.description) sections.push(`Website Content:\n${company.description}`);
  if (company.error) sections.push(`Note: Company website data was unavailable (${company.error}).`);

  if (input.meetingContext) sections.push(`\n## Meeting Context\n${input.meetingContext}`);

  return sections.join('\n\n');
}

async function callOpenRouter(
  model: string,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  let token = process.env.APIFY_TOKEN;
  if (!token) {
    try {
      const auth = JSON.parse(readFileSync(join(homedir(), '.apify', 'auth.json'), 'utf-8')) as { token?: string };
      token = auth.token;
    } catch {
      // auth file not found - fall through
    }
  }
  if (!token) {
    throw new Error('No Apify token available. Set APIFY_TOKEN or run `apify login`.');
  }

  log.info('Calling OpenRouter API for AI synthesis', { model });

  const response = await fetch('https://openrouter.apify.actor/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.3,
      max_tokens: 4096,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'Unknown error');
    throw new Error(`OpenRouter API error: ${response.status} ${response.statusText} - ${errorText}`);
  }

  const result = await response.json() as Record<string, unknown>;
  const choices = result.choices as { message?: { content?: string } }[] | undefined;
  const content = choices?.[0]?.message?.content;
  if (content) return content;
  throw new Error(`OpenRouter returned no recognizable content: ${  JSON.stringify(result).slice(0, 1000)}`);
}

async function synthesize(
  input: Input,
  linkedIn: LinkedInData,
  news: { items: NewsItem[]; error?: string },
  company: CompanyData
): Promise<Briefing> {
  const model = process.env.OPENROUTER_MODEL || 'deepseek/deepseek-v4-flash';
  const researchData = buildSynthesisPrompt(input, linkedIn, news, company);

  const systemPrompt = `You are a professional research assistant preparing a pre-meeting brief. Be factual, concise, and useful. Flag when something is inferred versus directly sourced. Do not invent details.

Return valid JSON only, no markdown fences, no commentary. Use the following JSON schema:

{
  "meetingSummary": "2-3 sentence overview of who you're meeting and why it matters",
  "attendees": [
    {
      "name": "string",
      "role": "string",
      "company": "string",
      "background": "3-4 sentences on career, expertise, relevant context",
      "recentActivity": ["notable recent things: posts, talks, interviews"],
      "likelyPriorities": ["inferred from role + company context"],
      "icebreakerAngle": "one genuine, non-cringey conversation starter"
    }
  ],
  "companySnapshot": {
    "name": "string",
    "oneLiner": "string",
    "stage": "e.g. Series B, public, bootstrapped (flag if unknown)",
    "recentNews": ["string"],
    "inferredPriorities": ["what they're probably focused on right now"],
    "watchOuts": ["anything sensitive or worth being aware of"]
  },
  "suggestedTalkingPoints": ["string"],
  "openQuestions": ["things worth asking in the meeting"],
  "sources": ["URLs of any sources used"]
}

If a field can't be populated from available data, set it to null rather than hallucinating.`;

  const userPrompt = `Here is the research data for the upcoming meeting. Synthesize it into a structured briefing using the schema provided.\n\n${researchData}`;

  const maxRetries = 2;
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      log.info(`Calling OpenRouter for AI synthesis (attempt ${attempt})`, { model });

      const text = await callOpenRouter(model, systemPrompt, userPrompt);

      const cleaned = text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '').trim();
      const briefing = JSON.parse(cleaned) as Briefing;

      briefing.sources = [
        ...(linkedIn.linkedinUrl ? [linkedIn.linkedinUrl] : []),
        ...news.items.map((n) => n.link),
      ];
      if (news.items.length === 0 && linkedIn.error) {
        briefing.sources.push('Source note: News search unavailable');
      }

      return briefing;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      log.warning(`Synthesis attempt ${attempt} failed`, { error: lastError });
    }
  }

  throw new Error(`AI synthesis failed after ${maxRetries} attempts: ${lastError}`);
}

function renderMarkdown(briefing: Briefing): string {
  const lines: string[] = [];
  lines.push(`# ${briefing.meetingSummary}`);
  lines.push('');

  for (const att of briefing.attendees) {
    lines.push(`## ${att.name}`);
    if (att.role) lines.push(`**Role:** ${att.role}`);
    if (att.company) lines.push(`**Company:** ${att.company}`);
    lines.push('');
    lines.push(att.background);
    lines.push('');

    if (att.recentActivity?.length > 0) {
      lines.push('### Recent Activity');
      for (const a of att.recentActivity) lines.push(`- ${a}`);
      lines.push('');
    }

    if (att.likelyPriorities?.length > 0) {
      lines.push('### Likely Priorities');
      for (const p of att.likelyPriorities) lines.push(`- ${p}`);
      lines.push('');
    }

    if (att.icebreakerAngle) {
      lines.push(`**Icebreaker:** ${att.icebreakerAngle}`);
      lines.push('');
    }
  }

  const cs = briefing.companySnapshot;
  if (cs) {
    lines.push('## Company Snapshot');
    lines.push(`**${cs.name}:** ${cs.oneLiner}`);
    lines.push(`**Stage:** ${cs.stage}`);
    lines.push('');

    if (cs.recentNews?.length > 0) {
      lines.push('### Recent News');
      for (const n of cs.recentNews) lines.push(`- ${n}`);
      lines.push('');
    }

    if (cs.inferredPriorities?.length > 0) {
      lines.push('### Inferred Priorities');
      for (const p of cs.inferredPriorities) lines.push(`- ${p}`);
      lines.push('');
    }

    if (cs.watchOuts?.length > 0) {
      lines.push('### Watch Outs');
      for (const w of cs.watchOuts) lines.push(`- ${w}`);
      lines.push('');
    }
  }

  if (briefing.suggestedTalkingPoints?.length > 0) {
    lines.push('## Suggested Talking Points');
    for (const tp of briefing.suggestedTalkingPoints) lines.push(`- ${tp}`);
    lines.push('');
  }

  if (briefing.openQuestions?.length > 0) {
    lines.push('## Open Questions');
    for (const q of briefing.openQuestions) lines.push(`- ${q}`);
    lines.push('');
  }

  if (briefing.sources?.length > 0) {
    lines.push('## Sources');
    for (const s of briefing.sources) lines.push(`- ${s}`);
    lines.push('');
  }

  return lines.join('\n');
}

async function main(): Promise<void> {
  log.info('Starting Meeting Prep Agent');

  const input = await Actor.getInput<Input>();
  validateInput(input);

  log.info(`Processing attendee: ${input.attendeeName} at ${input.company}`);

  const [linkedInResult, newsResult, companyResult] = await Promise.allSettled([
    researchLinkedIn(input),
    searchNews(input),
    researchCompany(input.company),
  ]);

  const linkedIn: LinkedInData = linkedInResult.status === 'fulfilled' ? linkedInResult.value : { error: linkedInResult.reason?.message || 'Unknown error' };
  const news: { items: NewsItem[]; error?: string } = newsResult.status === 'fulfilled' ? newsResult.value : { items: [], error: newsResult.reason?.message || 'Unknown error' };
  const company: CompanyData = companyResult.status === 'fulfilled' ? companyResult.value : { error: companyResult.reason?.message || 'Unknown error' };

  log.info('Research phase complete. Running AI synthesis...');

  const briefing = await synthesize(input, linkedIn, news, company);

  log.info('Synthesis complete. Writing output...');

  await Actor.pushData(briefing);

  const markdown = renderMarkdown(briefing);
  await Actor.setValue('briefing.md', markdown, { contentType: 'text/markdown' });

  log.info(`Briefing ready for ${input.attendeeName}`, { meetingSummary: briefing.meetingSummary });
}

await Actor.init();
await main();
await Actor.exit();
