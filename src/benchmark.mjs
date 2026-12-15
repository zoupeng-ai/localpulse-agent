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
