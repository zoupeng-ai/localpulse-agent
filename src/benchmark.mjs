/**
 * LocalPulse Reproducible Multi-Source High-Frequency Signal Storm Benchmark
 * Pure ESM (zero external deps, zero Node-only imports — runs identically in Node & browser).
 */

import {
  TIER_RANK,
  runL0Prefilter,
  scoreSignalL1,
  buildBatchDigests,
  LocalModelScheduler,
  deterministicLocalSummarizer,
} from './engine.mjs';

/**
 * Deterministic 32-bit seeded PRNG (Mulberry32).
 */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rand, arr) {
  return arr[Math.floor(rand() * arr.length)];
}

function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1)
  );
  return sortedAsc[idx];
}

/**
 * Generate a realistic multi-source high-frequency burst stream (default: 500 events over 300s).
 * Includes:
 * - P0 urgent ground-truth signals (~3%: production outages, calendar starting in <=10m, CVE alerts, VIP escalations, main CI failure)
 * - P1 actionable signals (~8%: PR review requested, direct mentions, teammate DMs)
 * - P2 informational/batchable updates (~22%: team channel updates, RSS engineering posts, minor PR comments)
 * - Duplicate / near-duplicate webhook & file-watch burst storms (~47%)
 * - Muted newsletters / promotional spam / bot heartbeats (~20%)
 */
export function generateSignalStorm(options = {}) {
  const eventCount = Math.max(20, Math.min(5000, Math.floor(Number(options.eventCount ?? 500))));
  const seed = Math.floor(Number(options.seed ?? 20261216));
  const durationSec = Math.max(30, Math.floor(Number(options.durationSec ?? 300)));
  const rand = mulberry32(seed);

  const baseEpochMs = Date.UTC(2026, 11, 16, 1, 0, 0);
  const events = [];

  const p0Templates = [
    {
      source: 'pagerduty',
      sender: 'oncall-pagerduty',
      title: 'SEV1 Production outage: checkout API 5xx spike (>12%)',
      body: 'US-East gateway error budget exhausted. Immediate rollback required.',
      groundTruthTier: 'P0',
      promptTokens: 210,
      completionTokens: 90,
    },
    {
      source: 'calendar',
      sender: 'calendar-alarm',
      title: 'Design Review with VP-Eng starting in 10 minutes',
      body: 'Room 4B / Meet link ready. Please bring Q1 latency deck.',
      deadlineMinutes: 10,
      groundTruthTier: 'P0',
      promptTokens: 160,
      completionTokens: 70,
    },
    {
      source: 'alert',
      sender: 'security-bot',
      title: 'Security alert: CVE-2026-9182 critical RCE in gateway dependency',
      body: 'Active exploit detected in public package; patch immediately.',
      groundTruthTier: 'P0',
      promptTokens: 240,
      completionTokens: 100,
    },
    {
      source: 'github-pr',
      sender: 'maint-lead',
      title: 'Main branch failed deploy on release v2.14.0 — rollback required',
      body: 'Health checks failing on prod-eu-west after migration 042.',
      groundTruthTier: 'P0',
      promptTokens: 220,
      completionTokens: 95,
    },
    {
      source: 'email-direct',
      sender: 'stripe-billing',
      title: 'Urgent: Payment failed for primary cloud cluster invoice',
      body: 'Account suspension scheduled within 24 hours unless updated.',
      groundTruthTier: 'P0',
      promptTokens: 190,
      completionTokens: 80,
    },
  ];

  const p1Templates = [
    {
      source: 'github-pr',
      sender: 'alice-dev',
      title: 'Review requested on PR #418: Refactor connection pooler',
      body: '@you Could you review the retry backoff logic before EOD?',
      directMention: true,
      groundTruthTier: 'P1',
      promptTokens: 260,
      completionTokens: 95,
    },
    {
      source: 'dm',
      sender: 'bob-pm',
      title: 'DM: Please approve Q4 API contract schema changes',
      body: 'Client team waiting for action required sign-off today.',
      directMention: true,
      groundTruthTier: 'P1',
      promptTokens: 180,
      completionTokens: 80,
    },
    {
      source: 'github-pr',
      sender: 'ci-runner',
      title: 'Changes requested & CI failed on feature/oauth-pkce',
      body: 'Unit test token_refresh.test.mjs failed on Node 22.',
      groundTruthTier: 'P1',
      promptTokens: 230,
      completionTokens: 90,
    },
    {
      source: 'email-direct',
      sender: 'carol-design',
      title: 'Assigned to you: Mobile checkout accessibility audit',
      body: 'Deadline today at 18:00 — 3 contrast ratios need tweaking.',
      deadlineMinutes: 90,
      groundTruthTier: 'P1',
      promptTokens: 200,
      completionTokens: 85,
    },
  ];

  const p2Templates = [
    {
      source: 'slack-channel',
      sender: 'eng-updates',
      title: 'Weekly sprint notes posted for Platform Infra',
      body: 'Summary of completed tickets and staging benchmarks.',
      groundTruthTier: 'P2',
      promptTokens: 240,
      completionTokens: 85,
    },
    {
      source: 'rss',
      sender: 'hacker-news-feed',
      title: 'Engineering blog: Lessons from scaling SQLite WAL on NVMe',
      body: 'Deep dive into write amplification and checkpoint tuning.',
      groundTruthTier: 'P2',
      promptTokens: 320,
      completionTokens: 110,
    },
    {
      source: 'slack-channel',
      sender: 'frontend-guild',
      title: 'CSS grid subgrid notes and design token discussion',
      body: 'Sharing updated color tokens for dark mode polish.',
      groundTruthTier: 'P2',
      promptTokens: 210,
      completionTokens: 75,
    },
  ];

  const spamTemplates = [
    {
      source: 'newsletter',
      sender: 'saas-weekly',
      title: 'Weekly Digest: 12 AI Tools You Missed (Unsubscribe anytime)',
      body: 'Limited time sale — upgrade to Enterprise Pro today.',
      groundTruthTier: 'DROP',
      promptTokens: 380,
      completionTokens: 110,
    },
    {
      source: 'marketing',
      sender: 'cloud-promo',
      title: 'Promotional offer: Save 40% on managed vector DBs',
      body: 'Black Friday extended marketing campaign.',
      groundTruthTier: 'DROP',
      promptTokens: 300,
      completionTokens: 95,
    },
    {
      source: 'ci-bot',
      sender: 'health-daemon',
      title: 'Bot heartbeat: auto-sync ok on worker-pool-3',
      body: 'Routine periodic check passed with 0 deltas.',
      groundTruthTier: 'DROP',
      promptTokens: 150,
      completionTokens: 60,
    },
    {
      source: 'github-webhook',
      sender: 'dependabot',
      title: 'Dependabot bump eslint-plugin-import from 2.30.0 to 2.30.1',
      body: 'Automated patch version bump in devDependencies.',
      groundTruthTier: 'DROP',
      promptTokens: 220,
      completionTokens: 80,
    },
  ];

  const stormRepos = ['core-api', 'web-dashboard', 'worker-fleet', 'docs-site'];

  const p0Count = Math.max(3, Math.round(eventCount * 0.03));
  const p1Count = Math.max(5, Math.round(eventCount * 0.08));
  const spamCount = Math.round(eventCount * 0.22);
  const p2Count = Math.round(eventCount * 0.17);
  const stormCount = Math.max(0, eventCount - p0Count - p1Count - spamCount - p2Count);

  let idSeq = 1;

  // 1. P0 urgent signals distributed across the storm (especially mid-burst to stress queue starvation!)
  for (let i = 0; i < p0Count; i += 1) {
    const tpl = p0Templates[i % p0Templates.length];
    // Place P0 events across 15%..90% of the burst window so Naive FIFO queue is congested
    const offsetSec = Math.round(durationSec * (0.15 + rand() * 0.75));
    events.push({
      id: `evt_p0_${idSeq++}`,
      source: tpl.source,
      sender: tpl.sender,
      threadId: `p0_incident_${i + 1}`,
      title: `${tpl.title} [#${100 + i}]`,
      body: `${tpl.body} Correlation tag alpha-${i + 10}.`,
      deadlineMinutes: tpl.deadlineMinutes,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 900),
      promptTokens: tpl.promptTokens,
      completionTokens: tpl.completionTokens,
      groundTruthTier: 'P0',
    });
  }

  // 2. P1 actionable signals
  for (let i = 0; i < p1Count; i += 1) {
    const tpl = p1Templates[i % p1Templates.length];
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `evt_p1_${idSeq++}`,
      source: tpl.source,
      sender: tpl.sender,
      threadId: `p1_thread_${i + 1}`,
      title: `${tpl.title} (rev ${i + 1})`,
      body: `${tpl.body} Ref ticket ENG-${300 + i}.`,
      directMention: tpl.directMention,
      deadlineMinutes: tpl.deadlineMinutes,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 900),
      promptTokens: tpl.promptTokens,
      completionTokens: tpl.completionTokens,
      groundTruthTier: 'P1',
    });
  }

  // 3. P2 informational updates (distinct threads so they reach L1 P2 and get batch-digested)
  for (let i = 0; i < p2Count; i += 1) {
    const tpl = p2Templates[i % p2Templates.length];
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `evt_p2_${idSeq++}`,
      source: tpl.source,
      sender: tpl.sender,
      threadId: `p2_topic_${i + 1}`,
      title: `${tpl.title} — topic #${i + 1}`,
      body: `${tpl.body} Edition ${i + 1} notes for team review.`,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 900),
      promptTokens: tpl.promptTokens,
      completionTokens: tpl.completionTokens,
      groundTruthTier: 'P2',
    });
  }

  // 4. Duplicate & burst webhook storms (clustered in rapid 15-45s bursts!)
  const burstAnchors = [20, 65, 115, 175, 225];
  for (let i = 0; i < stormCount; i += 1) {
    const repo = stormRepos[i % stormRepos.length];
    const anchorSec = burstAnchors[i % burstAnchors.length];
    const jitterSec = Math.floor(rand() * 35);
    const kind = i % 3;
    if (kind === 0) {
      // Exact duplicate webhook retries
      events.push({
        id: `evt_storm_${idSeq++}`,
        source: 'github-webhook',
        sender: 'github-actions[bot]',
        repo,
        threadId: `${repo}-push-storm`,
        title: `Workflow run status queued on ${repo}/main`,
        body: `GitHub Actions job check_suite step queued for ${repo} commit 89ab12cd.`,
        tsMs: baseEpochMs + (anchorSec + jitterSec) * 1000 + Math.floor(rand() * 900),
        promptTokens: 210,
        completionTokens: 80,
        groundTruthTier: 'DROP',
      });
    } else if (kind === 1) {
      // Near-duplicate SimHash storm (minor counter/SHA variation)
      events.push({
        id: `evt_storm_${idSeq++}`,
        source: 'file-watch',
        sender: 'fs-watcher',
        repo,
        threadId: `${repo}-fs-save`,
        title: `Local workspace file modified in ${repo}/src/index.ts`,
        body: `Autosave snapshot event ${10000 + i} detected in ${repo} workspace directory.`,
        tsMs: baseEpochMs + (anchorSec + jitterSec) * 1000 + Math.floor(rand() * 900),
        promptTokens: 180,
        completionTokens: 70,
        groundTruthTier: 'DROP',
      });
    } else {
      // Rapid Slack channel thread chatter burst
      events.push({
        id: `evt_storm_${idSeq++}`,
        source: 'slack-channel',
        sender: pick(rand, ['deploy-bot', 'metrics-bot', 'standup-bot']),
        repo,
        threadId: `${repo}-deploy-log`,
        title: `Staging pod rolling update step ${(i % 5) + 1} for ${repo}`,
        body: `Container image pull & readiness probe update in staging cluster for ${repo}.`,
        tsMs: baseEpochMs + (anchorSec + jitterSec) * 1000 + Math.floor(rand() * 900),
        promptTokens: 195,
        completionTokens: 75,
        groundTruthTier: 'DROP',
      });
    }
  }

  // 5. Muted newsletters & marketing spam
  for (let i = 0; i < spamCount; i += 1) {
    const tpl = spamTemplates[i % spamTemplates.length];
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `evt_spam_${idSeq++}`,
      source: tpl.source,
      sender: tpl.sender,
      threadId: `spam_${i + 1}`,
      title: `${tpl.title} #${i + 1}`,
      body: `${tpl.body} Issue ${i + 1}.`,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 900),
      promptTokens: tpl.promptTokens,
      completionTokens: tpl.completionTokens,
      groundTruthTier: 'DROP',
    });
  }

  events.sort((a, b) => a.tsMs - b.tsMs);
  return events;
}

/**
 * Discrete-event simulator for a low-concurrency local LLM worker pool.
 * Models local prefill (4x faster than decode) + token generation latency accurately.
 */
export function simulateLocalLLMQueue(jobs, options = {}) {
  const concurrency = Math.max(1, Math.floor(Number(options.concurrency ?? 1)));
  const tokPerSec = Math.max(5, Number(options.tokPerSec ?? 25));
  const prioritize = Boolean(options.prioritize);

  const sorted = jobs
    .map((j, idx) => ({
      ...j,
      _seq: idx,
      _tierRank: TIER_RANK[j.tier || j.groundTruthTier || 'P2'] ?? TIER_RANK.P2,
    }))
    .sort((a, b) => a.tsMs - b.tsMs || a._seq - b._seq);

  const workerFreeAt = new Array(concurrency).fill(0);
  const readyQueue = [];
  const completed = [];
  let cursor = 0;
  let peakQueueDepth = 0;

  function serviceTimeMs(job) {
    const promptTok = Number(job.promptTokens ?? 220);
    const outTok = Number(job.completionTokens ?? 85);
    // Local llama.cpp/Ollama: prefill ~4x decode tok/s + decode at tokPerSec + 60ms local overhead
    const effectiveTokens = promptTok * 0.25 + outTok;
    return Math.round((effectiveTokens / tokPerSec) * 1000 + 60);
  }

  function nextFreeWorkerIdx() {
    let best = 0;
    for (let i = 1; i < workerFreeAt.length; i += 1) {
      if (workerFreeAt[i] < workerFreeAt[best]) best = i;
    }
    return best;
  }

  function pushReady(item) {
    if (!prioritize) {
      readyQueue.push(item);
      return;
    }
    let idx = readyQueue.length;
    while (idx > 0) {
      const prev = readyQueue[idx - 1];
      if (
        prev._tierRank < item._tierRank ||
        (prev._tierRank === item._tierRank && prev.tsMs <= item.tsMs)
      ) {
        break;
      }
      idx -= 1;
    }
    readyQueue.splice(idx, 0, item);
  }

  while (cursor < sorted.length || readyQueue.length > 0) {
    const wIdx = nextFreeWorkerIdx();
    let now = workerFreeAt[wIdx];

    if (readyQueue.length === 0 && cursor < sorted.length) {
      now = Math.max(now, sorted[cursor].tsMs);
    }

    // Enqueue all arrivals up to `now`
    while (cursor < sorted.length && sorted[cursor].tsMs <= now) {
      pushReady(sorted[cursor]);
      cursor += 1;
    }
    if (readyQueue.length > peakQueueDepth) {
      peakQueueDepth = readyQueue.length;
    }

    const job = readyQueue.shift();
    const startMs = Math.max(now, job.tsMs);
    const waitMs = Math.max(0, startMs - job.tsMs);
    const execMs = serviceTimeMs(job);
    const endMs = startMs + execMs;
    workerFreeAt[wIdx] = endMs;

    completed.push({
      id: job.id,
      tier: job.tier || job.groundTruthTier || 'P2',
      groundTruthTier: job.groundTruthTier || job.tier || 'P2',
      waitMs,
      execMs,
      totalLatencyMs: waitMs + execMs,
      startMs,
      endMs,
    });
  }

  const p0Waits = completed
    .filter((c) => c.groundTruthTier === 'P0' || c.tier === 'P0')
    .map((c) => c.waitMs)
    .sort((a, b) => a - b);

  const allWaits = completed.map((c) => c.waitMs).sort((a, b) => a - b);

  return {
    totalCalls: completed.length,
    peakQueueDepth,
    p0Count: p0Waits.length,
    p0P50WaitMs: percentile(p0Waits, 50),
    p0P95WaitMs: percentile(p0Waits, 95),
    p0MaxWaitMs: p0Waits.length ? p0Waits[p0Waits.length - 1] : 0,
    allP95WaitMs: percentile(allWaits, 95),
    completed,
  };
}

/**
 * Run full Naive FIFO vs LocalPulse 3-Tier Governed Pipeline benchmark.
 */
export async function runStormBenchmark(options = {}) {
  const eventCount = Math.max(20, Math.min(5000, Math.floor(Number(options.eventCount ?? 500))));
  const concurrency = Math.max(1, Math.min(8, Math.floor(Number(options.concurrency ?? 1))));
  const tokPerSec = Math.max(5, Math.min(200, Number(options.tokPerSec ?? 25)));
  const dedupWindowSec = Math.max(10, Math.min(1800, Number(options.dedupWindowSec ?? 120)));
  const seed = Math.floor(Number(options.seed ?? 20261216));

  const stream = generateSignalStorm({ eventCount, seed, durationSec: 300 });
  const groundTruthP0Ids = new Set(
    stream.filter((e) => e.groundTruthTier === 'P0').map((e) => e.id)
  );

  // Baseline 1: Naive FIFO local LLM (every event sent directly to local model)
  const naive = simulateLocalLLMQueue(stream, {
    concurrency,
    tokPerSec,
    prioritize: false,
  });

  // Candidate: LocalPulse 3-Tier Governed Pipeline (L0 -> L1 -> P2 Batch Digest -> L2 Priority Governor)
  const rules = { dedupWindowSec };
  const l0 = runL0Prefilter(stream, rules);
  const lastSeenByThread = new Map();
  const scored = l0.survivors.map((ev) => scoreSignalL1(ev, rules, { lastSeenByThread }));

  const p0 = scored.filter((e) => e.tier === 'P0');
  const p1 = scored.filter((e) => e.tier === 'P1');
  const p2 = scored.filter((e) => e.tier === 'P2');
  const l1Dropped = scored.filter((e) => e.tier === 'DROP');
  const p2Digests = buildBatchDigests(p2, 12);

  const governedJobs = [
    ...p0.map((e) => ({ ...e, promptTokens: e.promptTokens ?? 200, completionTokens: e.completionTokens ?? 85 })),
    ...p1.map((e) => ({ ...e, promptTokens: e.promptTokens ?? 210, completionTokens: e.completionTokens ?? 85 })),
    ...p2Digests.map((d) => ({ ...d, promptTokens: d.estimatedTokens ?? 260, completionTokens: 110 })),
  ];

  const governed = simulateLocalLLMQueue(governedJobs, {
    concurrency,
    tokPerSec,
    prioritize: true,
  });

  // Live L2 scheduler execution check (verifies concurrency invariant in real async execution)
  const liveScheduler = new LocalModelScheduler({
    maxConcurrency: concurrency,
    maxQueueDepth: 128,
    maxTokensPerMinute: 100000,
    summarizer: deterministicLocalSummarizer,
  });
  await Promise.all(governedJobs.map((j) => liveScheduler.enqueue(j)));
  await liveScheduler.drain();

  const recalledP0Ids = new Set();
  for (const item of p0) {
    for (const cid of item.coalescedIds || [item.id]) {
      if (groundTruthP0Ids.has(cid)) recalledP0Ids.add(cid);
    }
  }
  const p0RecallPct = groundTruthP0Ids.size
    ? Number(((recalledP0Ids.size / groundTruthP0Ids.size) * 100).toFixed(2))
    : 100;

  const llmCallsSavedPct = naive.totalCalls
    ? Number((((naive.totalCalls - governed.totalCalls) / naive.totalCalls) * 100).toFixed(2))
    : 0;

  const p0P95LatencyReductionPct =
    naive.p0P95WaitMs > 0
      ? Number(
          (((naive.p0P95WaitMs - governed.p0P95WaitMs) / naive.p0P95WaitMs) * 100).toFixed(2)
        )
      : 0;

  const queueCollapsePct =
    naive.peakQueueDepth > 0
      ? Number(
          (
            ((naive.peakQueueDepth - governed.peakQueueDepth) / naive.peakQueueDepth) *
            100
          ).toFixed(2)
        )
      : 0;

  return {
    config: {
      eventCount,
      concurrency,
      tokPerSec,
      dedupWindowSec,
      seed,
    },
    naive: {
      llmCalls: naive.totalCalls,
      p0P50WaitMs: naive.p0P50WaitMs,
      p0P95WaitMs: naive.p0P95WaitMs,
      p0MaxWaitMs: naive.p0MaxWaitMs,
      peakQueueDepth: naive.peakQueueDepth,
    },
    localPulse: {
      llmCalls: governed.totalCalls,
      p0P50WaitMs: governed.p0P50WaitMs,
      p0P95WaitMs: governed.p0P95WaitMs,
      p0MaxWaitMs: governed.p0MaxWaitMs,
      peakQueueDepth: governed.peakQueueDepth,
      maxObservedConcurrency: liveScheduler.maxObservedConcurrency,
      deadLetterCount: liveScheduler.deadLetter.length,
    },
    funnel: {
      inputEvents: stream.length,
      l0ExactDedup: l0.stats.exactDedupCount,
      l0NearDedup: l0.stats.nearDedupCount,
      l0BurstCoalesced: l0.stats.burstCoalescedCount,
      l0MutedDropped: l0.stats.mutedDroppedCount,
      l0AvgMsPerEvent: l0.stats.avgMsPerEvent,
      l1Dropped: l1Dropped.length,
      p0Count: p0.length,
      p1Count: p1.length,
      p2RawCount: p2.length,
      p2DigestCalls: p2Digests.length,
    },
    summary: {
      llmCallsSavedPct,
      p0Total: groundTruthP0Ids.size,
      p0Recalled: recalledP0Ids.size,
      p0RecallPct,
      p0P95LatencyReductionPct,
      queueCollapsePct,
    },
    samples: {
      p0: p0.slice(0, 15),
      p1: p1.slice(0, 15),
      p2Digests: p2Digests.slice(0, 10),
      dropped: [...l0.dropped.slice(0, 8), ...l1Dropped.slice(0, 4)],
    },
  };
}

/**
 * Scenario 2 Generator: Nighttime Quiet-Hours / Do-Not-Disturb stream (02:00-02:05 UTC).
 * Heavy non-urgent chatter, newsletters, and webhook noise mixed with critical overnight P0 incidents.
 */
export function generateQuietHoursStream(options = {}) {
  const eventCount = Math.max(100, Math.min(2000, Math.floor(Number(options.eventCount ?? 500))));
  const seed = Math.floor(Number(options.seed ?? 20261217));
  const durationSec = Math.max(60, Math.floor(Number(options.durationSec ?? 300)));
  const rand = mulberry32(seed);
  const baseEpochMs = Date.UTC(2026, 11, 16, 2, 0, 0); // 02:00 AM Quiet Hours

  const events = [];
  let seq = 1;

  const p0Templates = [
    { source: 'pagerduty', sender: 'oncall-pagerduty', title: 'SEV0 Overnight database primary failover failed', body: 'Production down: replica promotion stalled; rollback required.' },
    { source: 'alert', sender: 'security-bot', title: 'Security alert: CVE-2026-9910 secret leaked in prod bucket', body: 'Immediate credential rotation required.' },
    { source: 'email-direct', sender: 'stripe-billing', title: 'Urgent: Payment failed on primary settlement account', body: 'Immediate action needed to prevent outage.' },
    { source: 'pagerduty', sender: 'oncall', title: 'SEV1 Production outage: auth token verifier 503 spike', body: 'Login error rate exceeded 25%.' },
  ];

  const p0Count = Math.max(8, Math.round(eventCount * 0.02));
  const p1Count = Math.max(10, Math.round(eventCount * 0.04));
  const p2Count = Math.round(eventCount * 0.16);
  const spamCount = Math.round(eventCount * 0.28);
  const stormCount = Math.max(0, eventCount - p0Count - p1Count - p2Count - spamCount);

  for (let i = 0; i < p0Count; i += 1) {
    const tpl = p0Templates[i % p0Templates.length];
    const offsetSec = Math.round(durationSec * (0.1 + rand() * 0.8));
    events.push({
      id: `qh_p0_${seq++}`,
      source: tpl.source,
      sender: tpl.sender,
      threadId: `qh_incident_${i + 1}`,
      title: `${tpl.title} [Night #${i + 1}]`,
      body: `${tpl.body} Quiet-hours incident token qh-${100 + i}.`,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 800),
      promptTokens: 210,
      completionTokens: 85,
      groundTruthTier: 'P0',
    });
  }

  for (let i = 0; i < p1Count; i += 1) {
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `qh_p1_${seq++}`,
      source: 'github-pr',
      sender: 'teammate-eu',
      threadId: `qh_pr_${i + 1}`,
      title: `Review requested on PR #${800 + i}: Async refactor`,
      body: `@you Please review when online tomorrow (action required).`,
      directMention: true,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 800),
      promptTokens: 220,
      completionTokens: 85,
      groundTruthTier: 'P1',
    });
  }

  for (let i = 0; i < p2Count; i += 1) {
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `qh_p2_${seq++}`,
      source: i % 2 === 0 ? 'rss' : 'slack-channel',
      sender: i % 2 === 0 ? 'tech-feed' : 'team-watercooler',
      threadId: `qh_note_${i + 1}`,
      title: `Overnight team engineering digest item #${i + 1}`,
      body: `Asynchronous status summary and benchmark graph #${i + 1}.`,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 800),
      promptTokens: 240,
      completionTokens: 80,
      groundTruthTier: 'P2',
    });
  }

  const repos = ['api-core', 'web-ui', 'ml-pipeline'];
  for (let i = 0; i < stormCount; i += 1) {
    const repo = repos[i % repos.length];
    const anchor = [15, 75, 145, 220][i % 4];
    events.push({
      id: `qh_storm_${seq++}`,
      source: i % 2 === 0 ? 'github-webhook' : 'ci-bot',
      sender: 'nightly-ci-bot',
      repo,
      threadId: `${repo}-nightly-build`,
      title: `Nightly CI matrix job step ${(i % 6) + 1} queued for ${repo}`,
      body: `Scheduled nightly workflow check_run heartbeat for ${repo} sha deadbeef.`,
      tsMs: baseEpochMs + (anchor + Math.floor(rand() * 25)) * 1000 + Math.floor(rand() * 800),
      promptTokens: 190,
      completionTokens: 70,
      groundTruthTier: 'DROP',
    });
  }

  for (let i = 0; i < spamCount; i += 1) {
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `qh_spam_${seq++}`,
      source: i % 2 === 0 ? 'newsletter' : 'marketing',
      sender: 'overnight-promo',
      threadId: `qh_spam_${i + 1}`,
      title: `Weekly Digest & promotional offer #${i + 1} (unsubscribe)`,
      body: `Marketing campaign black friday limited time sale #${i + 1}.`,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 800),
      promptTokens: 310,
      completionTokens: 90,
      groundTruthTier: 'DROP',
    });
  }

  events.sort((a, b) => a.tsMs - b.tsMs);
  return events;
}

/**
 * Scenario 3 Generator: P0 Cascading Failure Storm (500 events).
 * Models a realistic multi-service production cascade: 16 distinct root/cascading P0 failures
 * plus duplicate pager echoes, heavy CI/webhook telemetry floods, and background chatter.
 */
export function generateP0CascadeStorm(options = {}) {
  const eventCount = Math.max(100, Math.min(2000, Math.floor(Number(options.eventCount ?? 500))));
  const seed = Math.floor(Number(options.seed ?? 20261218));
  const durationSec = Math.max(60, Math.floor(Number(options.durationSec ?? 300)));
  const rand = mulberry32(seed);
  const baseEpochMs = Date.UTC(2026, 11, 16, 14, 0, 0);

  const events = [];
  let seq = 1;

  const cascadeServices = [
    { svc: 'postgres-primary', msg: 'SEV0 Production down: replication lag >120s and write stall' },
    { svc: 'redis-session', msg: 'SEV1 Outage: OOM eviction storm dropping active sessions' },
    { svc: 'checkout-gateway', msg: 'SEV0 Incident: HTTP 503 error rate 34% — rollback required' },
    { svc: 'edge-tls-proxy', msg: 'Security alert: TLS handshake failure cascade across EU-West' },
    { svc: 'billing-worker', msg: 'Urgent: Payment failed storm on Stripe webhook queue' },
    { svc: 'auth-issuer', msg: 'SEV1 Production outage: JWT signing KMS timeout' },
    { svc: 'search-cluster', msg: 'SEV1 Outage: shard reallocation cascade saturating IOPS' },
    { svc: 'k8s-ingress', msg: 'SEV0 Deploy failed on main branch — immediate rollback required' },
  ];

  const uniqueP0Count = Math.min(18, Math.max(10, Math.round(eventCount * 0.032)));
  const p0EchoPerIncident = 4; // 16 * 4 = 64 duplicate pager echoes collapsed by L0 while preserving all IDs
  const p1Count = Math.max(8, Math.round(eventCount * 0.03));
  const p2Count = Math.round(eventCount * 0.14);
  const spamCount = Math.round(eventCount * 0.20);
  const p0TotalRaw = uniqueP0Count * (1 + p0EchoPerIncident);
  const stormCount = Math.max(0, eventCount - p0TotalRaw - p1Count - p2Count - spamCount);

  // 1. Unique P0 cascading incidents + rapid identical retry echoes (within 10-40s)
  for (let i = 0; i < uniqueP0Count; i += 1) {
    const spec = cascadeServices[i % cascadeServices.length];
    const startSec = 25 + Math.floor((i / uniqueP0Count) * (durationSec - 60));
    const incidentTag = `INC-${5000 + i}`;
    const title = `[${incidentTag}] ${spec.svc}: ${spec.msg}`;
    const body = `Cascading failure wave ${i + 1} on ${spec.svc}; oncall intervention required immediately.`;

    events.push({
      id: `cas_p0_${seq++}`,
      source: i % 2 === 0 ? 'pagerduty' : 'alert',
      sender: i % 2 === 0 ? 'oncall-pagerduty' : 'security-bot',
      threadId: `cascade_${incidentTag}`,
      title,
      body,
      tsMs: baseEpochMs + startSec * 1000,
      promptTokens: 225,
      completionTokens: 90,
      groundTruthTier: 'P0',
    });

    for (let e = 0; e < p0EchoPerIncident; e += 1) {
      events.push({
        id: `cas_p0_echo_${seq++}`,
        source: i % 2 === 0 ? 'pagerduty' : 'alert',
        sender: i % 2 === 0 ? 'oncall-pagerduty' : 'security-bot',
        threadId: `cascade_${incidentTag}`,
        title,
        body,
        tsMs: baseEpochMs + (startSec + 4 + e * 6) * 1000,
        promptTokens: 225,
        completionTokens: 90,
        groundTruthTier: 'P0',
      });
    }
  }

  for (let i = 0; i < p1Count; i += 1) {
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `cas_p1_${seq++}`,
      source: 'dm',
      sender: 'sre-peer',
      threadId: `cas_dm_${i + 1}`,
      title: `DM: Please approve hotfix mitigation PR #${900 + i}`,
      body: `@you Action required for secondary service drain.`,
      directMention: true,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 700),
      promptTokens: 200,
      completionTokens: 80,
      groundTruthTier: 'P1',
    });
  }

  for (let i = 0; i < p2Count; i += 1) {
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `cas_p2_${seq++}`,
      source: 'slack-channel',
      sender: 'ops-status-channel',
      threadId: `cas_status_${i + 1}`,
      title: `Regional dashboard snapshot #${i + 1} posted`,
      body: `Background latency chart update #${i + 1}.`,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 700),
      promptTokens: 220,
      completionTokens: 75,
      groundTruthTier: 'P2',
    });
  }

  const repos = ['checkout-svc', 'auth-svc', 'infra-k8s', 'billing-svc'];
  for (let i = 0; i < stormCount; i += 1) {
    const repo = repos[i % repos.length];
    const anchor = [10, 50, 100, 155, 215][i % 5];
    events.push({
      id: `cas_storm_${seq++}`,
      source: i % 2 === 0 ? 'github-webhook' : 'file-watch',
      sender: 'ops-telemetry-bot',
      repo,
      threadId: `${repo}-log-flood`,
      title: `Autoscaler probe event on ${repo} pod-set`,
      body: `Health check retry tick ${20000 + i} for ${repo} deployment.`,
      tsMs: baseEpochMs + (anchor + Math.floor(rand() * 30)) * 1000 + Math.floor(rand() * 700),
      promptTokens: 185,
      completionTokens: 65,
      groundTruthTier: 'DROP',
    });
  }

  for (let i = 0; i < spamCount; i += 1) {
    const offsetSec = Math.floor(rand() * durationSec);
    events.push({
      id: `cas_spam_${seq++}`,
      source: 'ci-bot',
      sender: 'health-daemon',
      threadId: `cas_hb_${i + 1}`,
      title: `Bot heartbeat: auto-sync ok on replica-${(i % 8) + 1}`,
      body: `Routine check passed; dependabot bump skipped.`,
      tsMs: baseEpochMs + offsetSec * 1000 + Math.floor(rand() * 700),
      promptTokens: 160,
      completionTokens: 60,
      groundTruthTier: 'DROP',
    });
  }

  events.sort((a, b) => a.tsMs - b.tsMs);
  return events;
}

async function evaluateScenario({ id, name, stream, rules, concurrency = 1, tokPerSec = 25, asyncProbeDelayMs = 1 }) {
  const groundTruthP0Ids = new Set(stream.filter((e) => e.groundTruthTier === 'P0').map((e) => e.id));

  const naive = simulateLocalLLMQueue(stream, { concurrency, tokPerSec, prioritize: false });
  const l0 = runL0Prefilter(stream, rules);
  const lastSeenByThread = new Map();
  const scored = l0.survivors.map((ev) => scoreSignalL1(ev, rules, { lastSeenByThread }));

  const p0 = scored.filter((e) => e.tier === 'P0');
  const p1 = scored.filter((e) => e.tier === 'P1');
  const p2 = scored.filter((e) => e.tier === 'P2');
  const l1Dropped = scored.filter((e) => e.tier === 'DROP');
  const p2Digests = buildBatchDigests(p2, 12);

  const governedJobs = [
    ...p0.map((e) => ({ ...e, promptTokens: e.promptTokens ?? 210, completionTokens: e.completionTokens ?? 85 })),
    ...p1.map((e) => ({ ...e, promptTokens: e.promptTokens ?? 210, completionTokens: e.completionTokens ?? 85 })),
    ...p2Digests.map((d) => ({ ...d, promptTokens: d.estimatedTokens ?? 260, completionTokens: 110 })),
  ];

  const governed = simulateLocalLLMQueue(governedJobs, { concurrency, tokPerSec, prioritize: true });

  // Real overlapping async concurrency probe (verifies hard semaphore maxObservedConcurrency === concurrency)
  let liveInFlight = 0;
  let observedLivePeak = 0;
  const liveScheduler = new LocalModelScheduler({
    maxConcurrency: concurrency,
    maxQueueDepth: 128,
    maxTokensPerMinute: 100000,
    summarizer: async (job) => {
      liveInFlight += 1;
      if (liveInFlight > observedLivePeak) observedLivePeak = liveInFlight;
      if (asyncProbeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, asyncProbeDelayMs));
      }
      const out = deterministicLocalSummarizer(job);
      liveInFlight -= 1;
      return out;
    },
  });
  await Promise.all(governedJobs.map((j) => liveScheduler.enqueue(j)));
  await liveScheduler.drain();

  const recalledP0Ids = new Set();
  for (const item of p0) {
    for (const cid of item.coalescedIds || [item.id]) {
      if (groundTruthP0Ids.has(cid)) recalledP0Ids.add(cid);
    }
  }

  const p0RecallPct = groundTruthP0Ids.size
    ? Number(((recalledP0Ids.size / groundTruthP0Ids.size) * 100).toFixed(2))
    : 100;
  const llmCallsSavedPct = naive.totalCalls
    ? Number((((naive.totalCalls - governed.totalCalls) / naive.totalCalls) * 100).toFixed(2))
    : 0;
  const p0P95LatencyReductionPct =
    naive.p0P95WaitMs > 0
      ? Number((((naive.p0P95WaitMs - governed.p0P95WaitMs) / naive.p0P95WaitMs) * 100).toFixed(2))
      : 0;

  return {
    id,
    name,
    inputEvents: stream.length,
    naiveLlmCalls: naive.totalCalls,
    governedLlmCalls: governed.totalCalls,
    llmCallsSavedPct,
    p0Total: groundTruthP0Ids.size,
    p0Recalled: recalledP0Ids.size,
    p0RecallPct,
    naiveP0P95WaitMs: naive.p0P95WaitMs,
    governedP0P95WaitMs: governed.p0P95WaitMs,
    p0P95LatencyReductionPct,
    maxObservedConcurrency: Math.max(liveScheduler.maxObservedConcurrency, observedLivePeak),
    l0AvgMsPerEvent: l0.stats.avgMsPerEvent,
    tiers: { p0: p0.length, p1: p1.length, p2Raw: p2.length, p2Digests: p2Digests.length, l1Dropped: l1Dropped.length },
    processedRecords: liveScheduler.results,
  };
}

/**
 * 3-Scenario Composite Stress Test Suite:
 *  1) 500-event multi-source burst storm
 *  2) Nighttime Quiet-Hours / Do-Not-Disturb (focusMode=true)
 *  3) P0 Cascading Failure Storm (dense multi-service P0 burst + echoes + telemetry flood)
 */
export async function runCompositeStressSuite(options = {}) {
  const concurrency = Math.max(1, Math.floor(Number(options.concurrency ?? 1)));
  const tokPerSec = Math.max(5, Number(options.tokPerSec ?? 25));
  const asyncProbeDelayMs = options.asyncProbeDelayMs ?? 1;

  const scenarios = [
    await evaluateScenario({
      id: 'burst_500_storm',
      name: '500-Event Multi-Source Burst Storm',
      stream: generateSignalStorm({ eventCount: 500, seed: 20261216, durationSec: 300 }),
      rules: { dedupWindowSec: 120, focusMode: false },
      concurrency,
      tokPerSec,
      asyncProbeDelayMs,
    }),
    await evaluateScenario({
      id: 'quiet_hours_dnd',
      name: 'Nighttime Quiet-Hours / DND (focusMode=true)',
      stream: generateQuietHoursStream({ eventCount: 500, seed: 20261217, durationSec: 300 }),
      rules: { dedupWindowSec: 120, focusMode: true },
      concurrency,
      tokPerSec,
      asyncProbeDelayMs,
    }),
    await evaluateScenario({
      id: 'p0_cascade_incident_storm',
      name: 'P0 Cascading Failure Storm (16 Incidents + Echo Flood)',
      stream: generateP0CascadeStorm({ eventCount: 500, seed: 20261218, durationSec: 300 }),
      rules: { dedupWindowSec: 120, focusMode: false },
      concurrency,
      tokPerSec,
      asyncProbeDelayMs,
    }),
  ];

  const allPassInvariants = scenarios.every(
    (s) =>
      s.p0RecallPct === 100 &&
      s.maxObservedConcurrency === concurrency &&
      s.llmCallsSavedPct > 90
  );

  return {
    concurrency,
    tokPerSec,
    allPassInvariants,
    scenarios,
  };
}
