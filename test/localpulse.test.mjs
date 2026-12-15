import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  normalizeText,
  fnv1a32,
  simhash32,
  hammingDistance32,
  runL0Prefilter,
  scoreSignalL1,
  buildBatchDigests,
  LocalModelScheduler,
  runLocalPulsePipeline,
} from '../src/engine.mjs';
import {
  generateSignalStorm,
  generateQuietHoursStream,
  generateP0CascadeStorm,
  simulateLocalLLMQueue,
  runStormBenchmark,
  runCompositeStressSuite,
} from '../src/benchmark.mjs';
import { SignalStore } from '../src/store.mjs';
import { validateLocalEndpoint } from '../src/ollama_adapter.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

test('1. normalizeText strips URLs, hex hashes, and long numeric noise deterministically', () => {
  const a = normalizeText('Build 981234 failed at https://ci.example.com/run/42 commit 89ab12cd');
  const b = normalizeText('Build 112233 failed at https://ci.example.com/run/99 commit deadbeef');
  assert.equal(a, b);
  assert.equal(fnv1a32(a), fnv1a32(b));
});

test('2. simhash32 + hammingDistance32 detects near-duplicate text within small Hamming radius', () => {
  const fp1 = simhash32('Local workspace file modified in core-api/src/index.ts autosave snapshot alpha');
  const fp2 = simhash32('Local workspace file modified in core-api/src/index.ts autosave snapshot beta');
  const fp3 = simhash32('SEV1 production outage checkout gateway error rate spiked above 15 percent');
  assert.ok(hammingDistance32(fp1, fp2) <= 6, 'near-identical text should have small Hamming distance');
  assert.ok(hammingDistance32(fp1, fp3) > 6, 'unrelated text should have larger Hamming distance');
});

test('3. L0 prefilter collapses exact duplicates within dedupWindowSec', () => {
  const base = Date.UTC(2026, 11, 16, 1, 0, 0);
  const res = runL0Prefilter([
    { id: 'e1', source: 'github-webhook', title: 'Job queued', body: 'Step 1 queued', tsMs: base },
    { id: 'e2', source: 'github-webhook', title: 'Job queued', body: 'Step 1 queued', tsMs: base + 15000 },
    { id: 'e3', source: 'github-webhook', title: 'Job queued', body: 'Step 1 queued', tsMs: base + 30000 },
  ]);
  assert.equal(res.survivors.length, 1);
  assert.equal(res.survivors[0].coalescedCount, 3);
  assert.equal(res.stats.exactDedupCount, 2);
});

test('4. L0 prefilter allows identical event again after dedupWindowSec expires', () => {
  const base = Date.UTC(2026, 11, 16, 1, 0, 0);
  const res = runL0Prefilter(
    [
      { id: 'e1', source: 'dm', title: 'Please check staging', body: 'Need eyes on staging', tsMs: base },
      { id: 'e2', source: 'dm', title: 'Please check staging', body: 'Need eyes on staging', tsMs: base + 200_000 },
    ],
    { dedupWindowSec: 60 }
  );
  assert.equal(res.survivors.length, 2);
});

test('5. L0 prefilter collapses near-duplicate SimHash bursts', () => {
  const base = Date.UTC(2026, 11, 16, 1, 0, 0);
  const res = runL0Prefilter([
    {
      id: 'f1',
      source: 'file-watch',
      threadId: 't1',
      title: 'Workspace file saved in localpulse/src/engine.mjs during edit session',
      body: 'Autosave snapshot 10001 detected in localpulse directory',
      tsMs: base,
    },
    {
      id: 'f2',
      source: 'file-watch',
      threadId: 't2',
      title: 'Workspace file saved in localpulse/src/engine.mjs during edit session',
      body: 'Autosave snapshot 10002 detected in localpulse directory',
      tsMs: base + 5000,
    },
  ]);
  assert.equal(res.survivors.length, 1);
  assert.equal(res.survivors[0].coalescedCount, 2);
});

test('6. L0 prefilter collapses 50 rapid webhook pings on same repo/thread into 1 digest survivor', () => {
  const base = Date.UTC(2026, 11, 16, 1, 0, 0);
  const events = Array.from({ length: 50 }, (_, i) => ({
    id: `wh_${i}`,
    source: 'github-webhook',
    repo: 'payments-api',
    threadId: 'push-burst',
    title: `CI step ${i} running for payments-api branch feat-${i}`,
    body: `Runner slot ${i} executing lint check stage ${i}`,
    tsMs: base + i * 500,
  }));
  const res = runL0Prefilter(events, { dedupWindowSec: 120 });
  assert.equal(res.survivors.length, 1);
  assert.equal(res.survivors[0].coalescedCount, 50);
  assert.ok(res.stats.avgMsPerEvent < 2.0, `L0 should run <2ms/event, got ${res.stats.avgMsPerEvent}`);
});

test('7. L0 prefilter drops muted sources and muted keywords', () => {
  const res = runL0Prefilter([
    { id: 'm1', source: 'newsletter', title: 'Weekly news', body: 'Hello world' },
    { id: 'm2', source: 'email-direct', title: 'Black Friday Sale', body: 'Click unsubscribe here' },
    { id: 'm3', source: 'dm', title: 'Quick question', body: 'Can we sync on PR?' },
  ]);
  assert.equal(res.survivors.length, 1);
  assert.equal(res.survivors[0].id, 'm3');
  assert.equal(res.stats.mutedDroppedCount, 2);
});

test('8. L0 prefilter NEVER mutes urgent P0 signals even if source/keyword matches mute list', () => {
  const res = runL0Prefilter([
    {
      id: 'u1',
      source: 'newsletter',
      sender: 'security-bot',
      title: 'URGENT: SEV1 production outage detected (unsubscribe link in footer)',
      body: 'Immediate rollback required.',
    },
  ]);
  assert.equal(res.survivors.length, 1);
  assert.equal(res.dropped.length, 0);
});

test('9. L1 scorer classifies production outage / imminent calendar / CVE as P0', () => {
  const s1 = scoreSignalL1({
    id: 'p0_1',
    source: 'pagerduty',
    sender: 'oncall-pagerduty',
    title: 'SEV1 Production outage on checkout',
    body: 'Error rate spiked',
  });
  const s2 = scoreSignalL1({
    id: 'p0_2',
    source: 'calendar',
    sender: 'calendar-alarm',
    deadlineMinutes: 10,
    title: 'Board sync starting in 10 minutes',
    body: 'Join now',
  });
  assert.equal(s1.tier, 'P0');
  assert.equal(s2.tier, 'P0');
});

test('10. L1 scorer classifies direct PR review / DM action required as P1', () => {
  const s = scoreSignalL1({
    id: 'p1_1',
    source: 'github-pr',
    sender: 'alice-dev',
    directMention: true,
    title: 'Review requested on PR #99',
    body: '@you please check retry logic',
  });
  assert.equal(s.tier, 'P1');
});

test('11. L1 scorer classifies informational RSS / channel note as P2 and low-signal chatter as DROP', () => {
  const p2 = scoreSignalL1({
    id: 'p2_1',
    source: 'rss',
    sender: 'eng-blog',
    title: 'Notes on SQLite WAL tuning',
    body: 'Checkpointing details',
  });
  const drop = scoreSignalL1({
    id: 'd1',
    source: 'file-watch',
    sender: 'daemon',
    title: 'tmp file touched',
    body: 'ok',
  });
  assert.equal(p2.tier, 'P2');
  assert.equal(drop.tier, 'DROP');
});

test('12. L1 novelty decay dampens repeated non-urgent events on the same thread', () => {
  const lastSeenByThread = new Map();
  const base = Date.UTC(2026, 11, 16, 1, 0, 0);
  const first = scoreSignalL1(
    {
      id: 'n1',
      source: 'github-pr',
      sender: 'alice',
      threadKey: 'github-pr::pr-12',
      title: 'Review requested on PR #12',
      body: 'First ping',
      tsMs: base,
    },
    {},
    { lastSeenByThread }
  );
  const second = scoreSignalL1(
    {
      id: 'n2',
      source: 'github-pr',
      sender: 'alice',
      threadKey: 'github-pr::pr-12',
      title: 'Review requested on PR #12',
      body: 'Second ping',
      tsMs: base + 30_000,
    },
    {},
    { lastSeenByThread }
  );
  assert.ok(second.score < first.score);
  assert.ok(second.reasons.includes('novelty_decay'));
});

test('13. L1 focusMode dampens non-urgent signals without affecting P0', () => {
  const normal = scoreSignalL1(
    { id: 'fm1', source: 'dm', sender: 'bob', title: 'Action required: check copy', body: 'Thanks' },
    { focusMode: false }
  );
  const focused = scoreSignalL1(
    { id: 'fm1', source: 'dm', sender: 'bob', title: 'Action required: check copy', body: 'Thanks' },
    { focusMode: true }
  );
  const p0Focused = scoreSignalL1(
    { id: 'fm2', source: 'pagerduty', sender: 'oncall', title: 'SEV1 outage', body: 'Down' },
    { focusMode: true }
  );
  assert.ok(focused.score < normal.score);
  assert.equal(p0Focused.tier, 'P0');
});

test('14. buildBatchDigests collapses 25 P2 events from one source into 3 digest calls (max 12/digest)', () => {
  const p2 = Array.from({ length: 25 }, (_, i) => ({
    id: `p2_${i}`,
    source: 'slack-channel',
    title: `Update ${i}`,
    tsMs: 1000 + i * 1000,
    arrivalSeq: i,
    coalescedCount: 2,
  }));
  const digests = buildBatchDigests(p2, 12);
  assert.equal(digests.length, 3);
  assert.equal(digests[0].digestItemCount, 12);
  assert.equal(digests[1].digestItemCount, 12);
  assert.equal(digests[2].digestItemCount, 1);
  assert.equal(digests[0].coalescedCount, 24);
});

test('15. L2 LocalModelScheduler strictly enforces maxConcurrency=1 under concurrent async workload', async () => {
  let inFlight = 0;
  let peak = 0;
  const scheduler = new LocalModelScheduler({
    maxConcurrency: 1,
    summarizer: async (job) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 8));
      inFlight -= 1;
      return { model: 'probe', summary: job.title, tokensUsed: 100 };
    },
  });

  const jobs = Array.from({ length: 8 }, (_, i) => ({
    id: `j_${i}`,
    tier: 'P1',
    source: 'dm',
    title: `Job ${i}`,
  }));
  await Promise.all(jobs.map((j) => scheduler.enqueue(j)));
  await scheduler.drain();

  assert.equal(peak, 1);
  assert.equal(scheduler.maxObservedConcurrency, 1);
  assert.equal(scheduler.results.length, 8);
});

test('16. L2 LocalModelScheduler strictly enforces maxConcurrency=2 without exceeding cap', async () => {
  let inFlight = 0;
  let peak = 0;
  const scheduler = new LocalModelScheduler({
    maxConcurrency: 2,
    summarizer: async (job) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      return { model: 'probe', summary: job.title, tokensUsed: 100 };
    },
  });

  const jobs = Array.from({ length: 10 }, (_, i) => ({
    id: `c2_${i}`,
    tier: 'P1',
    source: 'dm',
    title: `Job ${i}`,
  }));
  await Promise.all(jobs.map((j) => scheduler.enqueue(j)));
  await scheduler.drain();

  assert.ok(peak <= 2 && peak >= 2, `Expected peak concurrency 2, got ${peak}`);
  assert.equal(scheduler.maxObservedConcurrency, 2);
});

test('17. L2 LocalModelScheduler preempts queued P2 backlog so P0 runs immediately next', async () => {
  const started = [];
  const scheduler = new LocalModelScheduler({
    maxConcurrency: 1,
    summarizer: async (job) => {
      started.push(`${job.tier}:${job.id}`);
      await new Promise((r) => setTimeout(r, 12));
      return { model: 'probe', summary: job.title, tokensUsed: 100 };
    },
  });

  // First P2 occupies the single slot immediately; next 4 P2s queue; then a P0 arrives!
  const p = [
    scheduler.enqueue({ id: 'p2_0', tier: 'P2', source: 'rss', title: 'first running' }),
    scheduler.enqueue({ id: 'p2_1', tier: 'P2', source: 'rss', title: 'queued 1' }),
    scheduler.enqueue({ id: 'p2_2', tier: 'P2', source: 'rss', title: 'queued 2' }),
    scheduler.enqueue({ id: 'p2_3', tier: 'P2', source: 'rss', title: 'queued 3' }),
    scheduler.enqueue({ id: 'p0_urgent', tier: 'P0', source: 'pagerduty', title: 'OUTAGE' }),
  ];
  await Promise.all(p);
  await scheduler.drain();

  assert.equal(started[0], 'P2:p2_0');
  assert.equal(started[1], 'P0:p0_urgent', 'P0 must jump ahead of all queued P2 jobs');
});

test('18. L2 dead-letter backpressure sheds overflow P2 when queue is full while preserving P0', async () => {
  const scheduler = new LocalModelScheduler({
    maxConcurrency: 1,
    maxQueueDepth: 4,
    summarizer: async (job) => {
      await new Promise((r) => setTimeout(r, 10));
      return { model: 'probe', summary: job.title, tokensUsed: 50 };
    },
  });

  const promises = [];
  for (let i = 0; i < 8; i += 1) {
    promises.push(scheduler.enqueue({ id: `p2_${i}`, tier: 'P2', source: 'rss', title: `P2 ${i}` }));
  }
  promises.push(scheduler.enqueue({ id: 'p0_must_run', tier: 'P0', source: 'alert', title: 'P0 alert' }));
  await Promise.all(promises);
  await scheduler.drain();

  assert.ok(scheduler.deadLetter.length >= 3, 'Overflow P2 items should route to dead-letter');
  assert.ok(
    scheduler.results.some((r) => r.id === 'p0_must_run'),
    'P0 must NEVER be dropped under queue backpressure'
  );
});

test('19. L2 token budget sheds P2 to dead-letter once budget exhausted while keeping P0 alive', async () => {
  const scheduler = new LocalModelScheduler({
    maxConcurrency: 1,
    maxTokensPerMinute: 300,
  });
  await scheduler.enqueue({ id: 'a1', tier: 'P1', source: 'dm', title: 'A1', estimatedTokens: 250 });
  const r2 = await scheduler.enqueue({ id: 'p2_drop', tier: 'P2', source: 'rss', title: 'P2', estimatedTokens: 200 });
  const r0 = await scheduler.enqueue({ id: 'p0_ok', tier: 'P0', source: 'alert', title: 'P0', estimatedTokens: 200 });
  await scheduler.drain();

  assert.equal(r2.status, 'dead_letter');
  assert.equal(r2.reason, 'token_budget_exceeded');
  assert.equal(r0.id, 'p0_ok');
});

test('20. generateSignalStorm produces deterministic reproducible streams for identical seed', () => {
  const a = generateSignalStorm({ eventCount: 200, seed: 42 });
  const b = generateSignalStorm({ eventCount: 200, seed: 42 });
  assert.equal(a.length, 200);
  assert.deepEqual(a, b);
});

test('21. 500-event storm benchmark achieves 100% P0 recall, >=80% LLM call savings, and >85% P0 P95 wait reduction', async () => {
  const report = await runStormBenchmark({
    eventCount: 500,
    concurrency: 1,
    tokPerSec: 25,
    dedupWindowSec: 120,
    seed: 20261216,
  });

  assert.equal(report.summary.p0RecallPct, 100, 'Must recall 100% of ground-truth P0 signals');
  assert.ok(
    report.summary.llmCallsSavedPct >= 80,
    `Expected >=80% LLM calls saved, got ${report.summary.llmCallsSavedPct}%`
  );
  assert.ok(
    report.summary.p0P95LatencyReductionPct >= 85,
    `Expected >=85% P0 P95 wait latency reduction, got ${report.summary.p0P95LatencyReductionPct}%`
  );
  assert.ok(
    report.localPulse.maxObservedConcurrency <= 1,
    `Expected maxObservedConcurrency <= 1, got ${report.localPulse.maxObservedConcurrency}`
  );
  assert.ok(
    report.funnel.l0AvgMsPerEvent < 2.0,
    `Expected L0 <2ms/event, got ${report.funnel.l0AvgMsPerEvent}`
  );
});

test('22. simulateLocalLLMQueue improves P0 P95 wait when prioritize=true vs FIFO on identical congested jobs', () => {
  const jobs = [];
  for (let i = 0; i < 40; i += 1) {
    jobs.push({
      id: `bg_${i}`,
      tier: 'P2',
      tsMs: i * 100,
      promptTokens: 250,
      completionTokens: 100,
    });
  }
  jobs.push({
    id: 'urgent_1',
    tier: 'P0',
    tsMs: 2500,
    promptTokens: 200,
    completionTokens: 80,
  });
  const fifo = simulateLocalLLMQueue(jobs, { concurrency: 1, tokPerSec: 20, prioritize: false });
  const prio = simulateLocalLLMQueue(jobs, { concurrency: 1, tokPerSec: 20, prioritize: true });
  assert.ok(
    prio.p0P95WaitMs < fifo.p0P95WaitMs * 0.25,
    `Expected priority wait (${prio.p0P95WaitMs}ms) << FIFO wait (${fifo.p0P95WaitMs}ms)`
  );
});

test('23. SignalStore persists and queries processed signals (SQLite WAL on Node 22+ or JSONL fallback)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localpulse-store-'));
  const dbPath = path.join(tmpDir, 'signals.db');
  try {
    const store = new SignalStore(dbPath);
    const backend = await store.init();
    assert.ok(['node:sqlite', 'jsonl'].includes(backend));
    store.saveProcessed([
      { id: 'x1', tier: 'P0', source: 'pagerduty', title: 'Outage', coalescedCount: 1, output: { summary: 'Urgent' } },
      { id: 'x2', tier: 'P1', source: 'dm', title: 'Review', coalescedCount: 2, output: { summary: 'Action' } },
    ]);
    const p0s = store.listByTier('P0');
    assert.equal(p0s.length, 1);
    assert.equal(p0s[0].id, 'x1');
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('24. Ollama adapter enforces loopback-only local-first privacy guard', () => {
  assert.equal(validateLocalEndpoint('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');
  assert.equal(validateLocalEndpoint('http://localhost:8080/v1'), 'http://localhost:8080/v1');
  assert.throws(() => validateLocalEndpoint('https://api.openai.com/v1'), /non-loopback/);
  assert.throws(() => validateLocalEndpoint('http://192.168.1.50:11434/v1'), /non-loopback/);
});

test('25. runLocalPulsePipeline end-to-end processes sample JSONL events cleanly', async () => {
  const lines = fs
    .readFileSync(path.join(ROOT, 'samples', 'events_sample.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'rules_sample.json'), 'utf8'));
  const res = await runLocalPulsePipeline(lines, { rules, maxConcurrency: 1 });

  assert.equal(res.counts.inputEvents, 16);
  assert.equal(res.counts.p0Count, 2);
  assert.equal(res.counts.p1Count, 2);
  assert.equal(res.counts.maxObservedConcurrency, 1);
  assert.ok(res.counts.llmCallsSavedPct >= 60);
});

test('26. CLI `bench --json`, `triage --json`, and `demo --json` work end-to-end', () => {
  const benchOut = execFileSync(
    process.execPath,
    [path.join(ROOT, 'bin', 'localpulse.mjs'), 'bench', '--events', '200', '--concurrency', '1', '--json'],
    { encoding: 'utf8' }
  );
  const benchJson = JSON.parse(benchOut);
  assert.equal(benchJson.config.eventCount, 200);
  assert.equal(benchJson.summary.p0RecallPct, 100);

  const demoOut = execFileSync(
    process.execPath,
    [path.join(ROOT, 'bin', 'localpulse.mjs'), 'demo', '--json'],
    { encoding: 'utf8' }
  );
  const demoJson = JSON.parse(demoOut);
  assert.equal(demoJson.counts.p0Count, 2);
});

test('27. docs/assets/*.mjs matches src/*.mjs byte-for-byte', () => {
  for (const file of ['engine.mjs', 'benchmark.mjs']) {
    const srcBuf = fs.readFileSync(path.join(ROOT, 'src', file), 'utf8');
    const docBuf = fs.readFileSync(path.join(ROOT, 'docs', 'assets', file), 'utf8');
    assert.equal(docBuf, srcBuf, `docs/assets/${file} must stay synced with src/${file}`);
  }
});

test('28. docs/index.html has zero external CDNs, zero outbound fetch(), and valid JS syntax', () => {
  const html = fs.readFileSync(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:\/\//i, 'No external script CDNs allowed');
  assert.doesNotMatch(html, /<link[^>]+href=["']https?:\/\//i, 'No external stylesheet CDNs allowed');
  assert.doesNotMatch(html, /\bfetch\s*\(/, 'No outbound fetch() calls allowed in offline browser workbench');
  assert.match(html, /id="inpEvents"/);
  assert.match(html, /id="chartLatency"/);
  assert.match(html, /id="chartFunnel"/);
  assert.ok(html.includes('./architecture.svg'));
  assert.ok(html.includes('class="suite-nav"'));
});

test('29. 3-scenario composite stress suite achieves 100% P0 recall, maxObservedConcurrency===1, >90% LLM savings, and WAL zero-loss', async () => {
  const suite = await runCompositeStressSuite({ concurrency: 1, tokPerSec: 25, asyncProbeDelayMs: 1 });
  assert.equal(suite.scenarios.length, 3);
  assert.equal(suite.allPassInvariants, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localpulse-test-wal-'));
  try {
    for (const sc of suite.scenarios) {
      assert.equal(sc.p0RecallPct, 100, `${sc.id} must maintain 100% P0 recall`);
      assert.equal(sc.maxObservedConcurrency, 1, `${sc.id} must strictly hold maxObservedConcurrency === 1`);
      assert.ok(sc.llmCallsSavedPct > 90, `${sc.id} must save >90% LLM calls, got ${sc.llmCallsSavedPct}%`);
      const store = new SignalStore(path.join(tmpDir, `${sc.id}.db`));
      await store.init();
      store.saveProcessed(sc.processedRecords);
      assert.equal(store.listByTier(null).length, sc.processedRecords.length);
      assert.equal(store.listByTier('P0').length, sc.tiers.p0);
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('30. CLI `stress --json` works end-to-end with SQLite WAL zero-loss confirmation', () => {
  const out = execFileSync(
    process.execPath,
    [path.join(ROOT, 'bin', 'localpulse.mjs'), 'stress', '--concurrency', '1', '--json'],
    { encoding: 'utf8' }
  );
  const parsed = JSON.parse(out);
  assert.equal(parsed.allPassInvariants, true);
  assert.equal(parsed.walZeroLoss, true);
  assert.equal(parsed.scenarios.length, 3);
});

test('31. docs/architecture.svg is valid zero-CDN SVG and embedded in README.md and docs/index.html', () => {
  const svg = fs.readFileSync(path.join(ROOT, 'docs', 'architecture.svg'), 'utf8');
  assert.ok(svg.trim().startsWith('<svg'));
  const externalUrls = [...svg.matchAll(/https?:\/\/[^\s"'<>]+/gi)]
    .map((m) => m[0])
    .filter((u) => u !== 'http://www.w3.org/2000/svg');
  assert.deepEqual(externalUrls, [], 'docs/architecture.svg must contain zero external URLs');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('docs/architecture.svg'));
  assert.ok(generateQuietHoursStream({ eventCount: 200 }).length === 200);
  assert.ok(generateP0CascadeStorm({ eventCount: 200 }).length === 200);
});
