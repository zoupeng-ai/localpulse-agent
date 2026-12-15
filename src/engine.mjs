/**
 * LocalPulse 3-Tier Local-First Signal Triage & Low-Concurrency Governor
 * Pure ESM (zero external dependencies, zero Node-only imports — runs identically in Node & browser).
 */

export const TIER_RANK = Object.freeze({
  P0: 0,
  P1: 1,
  P2: 2,
  DROP: 3,
});

export const DEFAULT_RULES = Object.freeze({
  dedupWindowSec: 120,
  nearDupMaxHamming: 3,
  noveltyDecayWindowSec: 600,
  deadlineUrgentMinutes: 20,
  focusMode: false,
  vipSenders: [
    'oncall',
    'pagerduty',
    'security-bot',
    'ceo',
    'cto',
    'vp-eng',
    'calendar-alarm',
    'stripe-billing',
    'maint-lead',
  ],
  mutedSources: ['newsletter', 'marketing', 'promo', 'digest-bot'],
  mutedKeywords: [
    'unsubscribe',
    'weekly digest',
    'promotional offer',
    'limited time sale',
    'black friday',
    'marketing campaign',
    'bot heartbeat',
    'auto-sync ok',
    'dependabot bump',
    '推广',
    '退订',
    '营销',
  ],
  urgentKeywords: [
    'sev0',
    'sev1',
    'p0',
    'production down',
    'outage',
    'incident',
    'security alert',
    'cve-',
    'secret leaked',
    'payment failed',
    'main branch failed',
    'deploy failed',
    'rollback required',
    'starting in',
    'urgent',
    '生产故障',
    '紧急',
    '告警',
    '马上开始',
  ],
  actionableKeywords: [
    'review requested',
    'changes requested',
    'assigned to you',
    '@you',
    'mentioned you',
    'direct message',
    'dm:',
    'please approve',
    'action required',
    'ci failed',
    'build failed',
    'deadline today',
    '请审批',
    '需要处理',
    '代码评审',
  ],
});

/**
 * Normalize text for deterministic hashing and SimHash shingling.
 */
export function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' <url> ')
    .replace(/\b[0-9a-f]{7,40}\b/g, ' <hex> ')
    .replace(/\b\d{4,}\b/g, ' <num> ')
    .replace(/[^\p{L}\p{N}\s@_-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 32-bit FNV-1a hash (unsigned integer).
 */
export function fnv1a32(input) {
  const str = String(input ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 32-bit SimHash over word unigrams and bigrams for fast near-duplicate detection.
 */
export function simhash32(text) {
  const norm = normalizeText(text);
  if (!norm) return 0;
  const tokens = norm.split(' ').filter(Boolean);
  const features = [];
  for (let i = 0; i < tokens.length; i += 1) {
    features.push(tokens[i]);
    if (i + 1 < tokens.length) {
      features.push(`${tokens[i]}_${tokens[i + 1]}`);
    }
  }
  const weights = new Int32Array(32);
  for (const feat of features) {
    const h = fnv1a32(feat);
    for (let bit = 0; bit < 32; bit += 1) {
      weights[bit] += (h >>> bit) & 1 ? 1 : -1;
    }
  }
  let fp = 0;
  for (let bit = 0; bit < 32; bit += 1) {
    if (weights[bit] >= 0) {
      fp |= 1 << bit;
    }
  }
  return fp >>> 0;
}

/**
 * Hamming distance between two 32-bit unsigned fingerprints.
 */
export function hammingDistance32(a, b) {
  let x = (a ^ b) >>> 0;
  let dist = 0;
  while (x !== 0) {
    x &= x - 1;
    dist += 1;
  }
  return dist;
}

function toEpochMs(ts, fallbackMs = 0) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts < 1e12 ? ts * 1000 : ts;
  }
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function buildThreadKey(event) {
  const source = String(event.source || 'unknown').toLowerCase();
  const thread =
    event.threadId ||
    event.thread_id ||
    event.repo ||
    event.channel ||
    event.sender ||
    'default';
  return `${source}::${String(thread).toLowerCase()}`;
}

function hasUrgentSignature(event, rules) {
  if (event.isUrgent === true || event.priorityHint === 'P0') return true;
  if (
    typeof event.deadlineMinutes === 'number' &&
    event.deadlineMinutes >= 0 &&
    event.deadlineMinutes <= rules.deadlineUrgentMinutes
  ) {
    return true;
  }
  const hay = `${event.title || ''} ${event.body || ''}`.toLowerCase();
  for (const kw of rules.urgentKeywords) {
    if (hay.includes(kw.toLowerCase())) return true;
  }
  return false;
}

/**
 * L0 Deterministic Prefilter, Exact/Near-Duplicate Collapser, and Burst Coalescer.
 * Runs in < 2ms per event with zero LLM calls.
 */
export function runL0Prefilter(rawEvents, userRules = {}) {
  const rules = {
    ...DEFAULT_RULES,
    ...userRules,
    vipSenders: userRules.vipSenders ?? DEFAULT_RULES.vipSenders,
    mutedSources: userRules.mutedSources ?? DEFAULT_RULES.mutedSources,
    mutedKeywords: userRules.mutedKeywords ?? DEFAULT_RULES.mutedKeywords,
    urgentKeywords: userRules.urgentKeywords ?? DEFAULT_RULES.urgentKeywords,
    actionableKeywords: userRules.actionableKeywords ?? DEFAULT_RULES.actionableKeywords,
  };

  const windowMs = Math.max(1, Number(rules.dedupWindowSec ?? 120)) * 1000;
  const maxHamming = Math.max(0, Number(rules.nearDupMaxHamming ?? 3));
  const mutedSourceSet = new Set(rules.mutedSources.map((s) => String(s).toLowerCase()));

  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const sorted = rawEvents.map((ev, idx) => ({
    ...ev,
    id: ev.id ?? `evt_${idx + 1}`,
    source: String(ev.source || 'unknown').toLowerCase(),
    sender: String(ev.sender || 'unknown'),
    title: String(ev.title || ''),
    body: String(ev.body || ''),
    tsMs: toEpochMs(ev.timestamp ?? ev.tsMs, idx * 1000),
    arrivalSeq: idx,
  }));
  sorted.sort((a, b) => a.tsMs - b.tsMs || a.arrivalSeq - b.arrivalSeq);

  const exactSeen = new Map(); // hash -> { tsMs, survivor }
  const simSeen = []; // [{ fp, tsMs, source, survivor }]
  const threadBuckets = new Map(); // threadKey -> { tsMs, survivor }

  const survivors = [];
  const dropped = [];
  const coalesced = [];

  let exactDedupCount = 0;
  let nearDedupCount = 0;
  let burstCoalescedCount = 0;
  let mutedDroppedCount = 0;

  for (const ev of sorted) {
    const urgent = hasUrgentSignature(ev, rules);
    const combinedText = `${ev.title} ${ev.body}`.trim();
    const combinedLower = combinedText.toLowerCase();

    // 1. Muted source / muted keyword suppression (never mutes explicit urgent signals)
    if (!urgent) {
      if (mutedSourceSet.has(ev.source)) {
        mutedDroppedCount += 1;
        dropped.push({
          ...ev,
          tier: 'DROP',
          l0Reason: `muted_source:${ev.source}`,
        });
        continue;
      }
      const matchedMutedKw = rules.mutedKeywords.find((kw) =>
        combinedLower.includes(String(kw).toLowerCase())
      );
      if (matchedMutedKw) {
        mutedDroppedCount += 1;
        dropped.push({
          ...ev,
          tier: 'DROP',
          l0Reason: `muted_keyword:${matchedMutedKw}`,
        });
        continue;
      }
    }

    const norm = normalizeText(combinedText);
    const exactKey = `${ev.source}|${fnv1a32(norm)}`;
    const fp = simhash32(combinedText);
    const threadKey = buildThreadKey(ev);

    // 2. Exact content-hash deduplication within dedupWindowSec
    const prevExact = exactSeen.get(exactKey);
    if (prevExact && ev.tsMs - prevExact.tsMs <= windowMs) {
      exactDedupCount += 1;
      prevExact.survivor.coalescedCount += 1;
      prevExact.survivor.coalescedIds.push(ev.id);
      prevExact.tsMs = ev.tsMs;
      coalesced.push({
        id: ev.id,
        mergedInto: prevExact.survivor.id,
        reason: 'exact_hash_dedup',
      });
      continue;
    }

    // 3. Near-duplicate SimHash collapse (same source within window)
    let matchedNear = null;
    if (norm.length >= 16) {
      for (let i = simSeen.length - 1; i >= 0; i -= 1) {
        const entry = simSeen[i];
        if (ev.tsMs - entry.tsMs > windowMs) {
          break;
        }
        if (entry.source !== ev.source) continue;
        // Do not collapse an urgent signal into a non-urgent survivor
        if (urgent && !entry.survivor._l0Urgent) continue;
        if (hammingDistance32(fp, entry.fp) <= maxHamming) {
          matchedNear = entry;
          break;
        }
      }
    }
    if (matchedNear) {
      nearDedupCount += 1;
      matchedNear.survivor.coalescedCount += 1;
      matchedNear.survivor.coalescedIds.push(ev.id);
      matchedNear.tsMs = ev.tsMs;
      coalesced.push({
        id: ev.id,
        mergedInto: matchedNear.survivor.id,
        reason: 'simhash_near_dedup',
      });
      continue;
    }

    // 4. Thread/Repo burst coalescing (non-urgent rapid bursts on same thread/repo)
    const prevThread = threadBuckets.get(threadKey);
    if (
      !urgent &&
      ev.burstCoalescable !== false &&
      prevThread &&
      ev.tsMs - prevThread.tsMs <= windowMs &&
      (ev.source === 'github-webhook' ||
        ev.source === 'ci-bot' ||
        ev.source === 'file-watch' ||
        ev.source === 'slack-channel' ||
        ev.source === 'rss' ||
        ev.source === 'webhook')
    ) {
      burstCoalescedCount += 1;
      prevThread.survivor.coalescedCount += 1;
      prevThread.survivor.coalescedIds.push(ev.id);
      prevThread.tsMs = ev.tsMs;
      coalesced.push({
        id: ev.id,
        mergedInto: prevThread.survivor.id,
        reason: 'burst_coalesce',
      });
      continue;
    }

    const survivor = {
      ...ev,
      exactHash: exactKey,
      simhash: fp,
      threadKey,
      coalescedCount: 1,
      coalescedIds: [ev.id],
      _l0Urgent: urgent,
    };
    survivors.push(survivor);
    exactSeen.set(exactKey, { tsMs: ev.tsMs, survivor });
    simSeen.push({ fp, tsMs: ev.tsMs, source: ev.source, survivor });
    threadBuckets.set(threadKey, { tsMs: ev.tsMs, survivor });
  }

  const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;

  return {
    survivors,
    dropped,
    coalesced,
    stats: {
      inputCount: rawEvents.length,
      survivorCount: survivors.length,
      exactDedupCount,
      nearDedupCount,
      burstCoalescedCount,
      mutedDroppedCount,
      filteredTotal: dropped.length + coalesced.length,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      avgMsPerEvent: rawEvents.length
        ? Number((elapsedMs / rawEvents.length).toFixed(4))
        : 0,
    },
  };
}

/**
 * L1 Deterministic Rule, Authority, Deadline & Novelty Priority Scorer.
 * Classifies each surviving signal into P0 / P1 / P2 / DROP.
 */
export function scoreSignalL1(event, userRules = {}, context = {}) {
  const rules = {
    ...DEFAULT_RULES,
    ...userRules,
    vipSenders: userRules.vipSenders ?? DEFAULT_RULES.vipSenders,
    urgentKeywords: userRules.urgentKeywords ?? DEFAULT_RULES.urgentKeywords,
    actionableKeywords: userRules.actionableKeywords ?? DEFAULT_RULES.actionableKeywords,
  };

  let score = 0;
  const reasons = [];
  const hay = `${event.title || ''} ${event.body || ''}`.toLowerCase();
  const senderLower = String(event.sender || '').toLowerCase();
  const sourceLower = String(event.source || '').toLowerCase();

  // Explicit urgent / priority hint
  if (event.isUrgent === true || event.priorityHint === 'P0') {
    score += 80;
    reasons.push('explicit_p0_flag');
  }

  // Deadline proximity
  if (typeof event.deadlineMinutes === 'number' && event.deadlineMinutes >= 0) {
    if (event.deadlineMinutes <= rules.deadlineUrgentMinutes) {
      score += 75;
      reasons.push(`deadline_imminent:${event.deadlineMinutes}m`);
    } else if (event.deadlineMinutes <= 120) {
      score += 38;
      reasons.push(`deadline_soon:${event.deadlineMinutes}m`);
    }
  }

  // Sender authority
  const vipMatch = rules.vipSenders.find((vip) =>
    senderLower.includes(String(vip).toLowerCase())
  );
  if (vipMatch) {
    score += 35;
    reasons.push(`vip_sender:${vipMatch}`);
  }

  // Urgent keyword matches
  let urgentHits = 0;
  for (const kw of rules.urgentKeywords) {
    if (hay.includes(String(kw).toLowerCase())) {
      urgentHits += 1;
      if (urgentHits === 1) {
        score += 55;
        reasons.push(`urgent_keyword:${kw}`);
      } else if (urgentHits === 2) {
        score += 20;
        reasons.push(`urgent_keyword_2:${kw}`);
      }
    }
  }

  // Actionable keyword matches
  let actionHits = 0;
  for (const kw of rules.actionableKeywords) {
    if (hay.includes(String(kw).toLowerCase())) {
      actionHits += 1;
      if (actionHits === 1) {
        score += 32;
        reasons.push(`actionable_keyword:${kw}`);
      } else if (actionHits === 2) {
        score += 8;
      }
    }
  }

  // Direct mention / source weight
  if (event.directMention === true) {
    score += 14;
    reasons.push('direct_mention');
  }
  if (sourceLower === 'calendar' || sourceLower === 'pagerduty' || sourceLower === 'alert') {
    score += 22;
    reasons.push(`high_signal_source:${sourceLower}`);
  } else if (sourceLower === 'dm' || sourceLower === 'github-pr' || sourceLower === 'email-direct') {
    score += 12;
    reasons.push(`direct_source:${sourceLower}`);
  } else if (sourceLower === 'rss' || sourceLower === 'slack-channel') {
    score += 18;
    reasons.push(`digest_source:${sourceLower}`);
  } else if (sourceLower === 'github-webhook') {
    score += 10;
  } else if (sourceLower === 'file-watch' || sourceLower === 'ci-bot') {
    score += 6;
  }

  // Only true urgency triggers (explicit P0, imminent deadline, urgent keyword, or VIP escalation) can reach P0
  const hasUrgentTrigger =
    event.isUrgent === true ||
    event.priorityHint === 'P0' ||
    urgentHits > 0 ||
    (typeof event.deadlineMinutes === 'number' &&
      event.deadlineMinutes >= 0 &&
      event.deadlineMinutes <= rules.deadlineUrgentMinutes) ||
    Boolean(vipMatch);
  if (!hasUrgentTrigger && score >= 75) {
    score = 69;
  }

  // Novelty decay: penalize repeated non-urgent messages from same threadKey inside decay window
  const lastSeenByThread = context.lastSeenByThread;
  let noveltyFactor = 1.0;
  if (lastSeenByThread && event.threadKey) {
    const prevTs = lastSeenByThread.get(event.threadKey);
    const decayMs = Math.max(1, Number(rules.noveltyDecayWindowSec ?? 600)) * 1000;
    if (prevTs !== undefined && event.tsMs - prevTs <= decayMs && score < 75) {
      noveltyFactor = 0.65;
      score = Math.round(score * noveltyFactor);
      reasons.push('novelty_decay');
    }
    lastSeenByThread.set(event.threadKey, event.tsMs);
  }

  // Focus mode raises non-urgent threshold
  if (rules.focusMode && score < 75) {
    score = Math.max(0, score - 12);
    reasons.push('focus_mode_dampen');
  }

  let tier = 'DROP';
  if (score >= 75) {
    tier = 'P0';
  } else if (score >= 42) {
    tier = 'P1';
  } else if (score >= 16) {
    tier = 'P2';
  }

  return {
    ...event,
    score,
    tier,
    tierRank: TIER_RANK[tier],
    reasons,
    noveltyFactor,
  };
}

/**
 * Group P2 signals into compact per-source batch digests so local LLM calls stay minimal.
 */
export function buildBatchDigests(p2Events, maxItemsPerDigest = 12) {
  if (!p2Events.length) return [];
  const bySource = new Map();
  for (const ev of p2Events) {
    const key = ev.source || 'misc';
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(ev);
  }
  const digests = [];
  let seq = 1;
  for (const [source, list] of bySource.entries()) {
    for (let i = 0; i < list.length; i += maxItemsPerDigest) {
      const slice = list.slice(i, i + maxItemsPerDigest);
      const totalRaw = slice.reduce((acc, item) => acc + (item.coalescedCount || 1), 0);
      digests.push({
        id: `digest_${source}_${seq++}`,
        source,
        sender: `${source}-digest`,
        tier: 'P2',
        tierRank: TIER_RANK.P2,
        isDigest: true,
        digestItemCount: slice.length,
        coalescedCount: totalRaw,
        tsMs: slice[slice.length - 1].tsMs,
        arrivalSeq: slice[slice.length - 1].arrivalSeq,
        title: `[Batch Digest] ${slice.length} ${source} updates (${totalRaw} raw events)`,
        body: slice.map((item) => `- ${item.title}`).join('\n'),
        itemIds: slice.map((item) => item.id),
        estimatedTokens: Math.min(480, 90 + slice.length * 24),
      });
    }
  }
  digests.sort((a, b) => a.tsMs - b.tsMs);
  return digests;
}

/**
 * Deterministic zero-key local summarizer (default L2 backend for reproducible runs).
 */
export function deterministicLocalSummarizer(job) {
  const prefix =
    job.tier === 'P0'
      ? '[URGENT ACTION]'
      : job.tier === 'P1'
        ? '[ACTIONABLE]'
        : '[DIGEST]';
  const collapsedNote =
    job.coalescedCount && job.coalescedCount > 1
      ? ` (coalesced ${job.coalescedCount} signals)`
      : '';
  const summary = `${prefix} ${job.title}${collapsedNote} — via ${job.source}/${job.sender}.`;
  const recommendedAction =
    job.tier === 'P0'
      ? 'Interrupt user immediately with desktop/mobile alert and one-click context.'
      : job.tier === 'P1'
        ? 'Surface in next focus break queue with drafted reply.'
        : 'Append to end-of-hour collapsed summary.';
  return {
    model: 'local-deterministic-summarizer',
    summary,
    recommendedAction,
    tokensUsed: job.estimatedTokens || (job.tier === 'P0' ? 140 : job.tier === 'P1' ? 160 : 220),
  };
}

/**
 * L2 Low-Concurrency Local Model Scheduler
 * Enforces strict maxConcurrency semaphore (default 1 for local 7B-14B models),
 * priority preemption (P0 > P1 > P2), per-minute token budget, and dead-letter backpressure.
 */
export class LocalModelScheduler {
  constructor(options = {}) {
    this.maxConcurrency = Math.max(1, Math.floor(Number(options.maxConcurrency ?? 1)));
    this.maxQueueDepth = Math.max(4, Math.floor(Number(options.maxQueueDepth ?? 64)));
    this.maxTokensPerMinute = Math.max(200, Math.floor(Number(options.maxTokensPerMinute ?? 6000)));
    this.summarizer = options.summarizer ?? deterministicLocalSummarizer;

    this.activeCount = 0;
    this.maxObservedConcurrency = 0;
    this.queue = [];
    this.results = [];
    this.deadLetter = [];
    this.tokensUsedThisWindow = 0;
    this.enqueueSeq = 0;
    this.executionOrder = [];
    this._idleResolvers = [];
  }

  _insertPriority(entry) {
    // Min-priority insertion: tierRank ASC (P0=0 < P1=1 < P2=2), then enqueueSeq ASC
    let idx = this.queue.length;
    while (idx > 0) {
      const prev = this.queue[idx - 1];
      if (
        prev.tierRank < entry.tierRank ||
        (prev.tierRank === entry.tierRank && prev.enqueueSeq <= entry.enqueueSeq)
      ) {
        break;
      }
      idx -= 1;
    }
    this.queue.splice(idx, 0, entry);
  }

  enqueue(job) {
    const tier = job.tier || 'P2';
    const tierRank = TIER_RANK[tier] ?? TIER_RANK.P2;
    const estTokens = job.estimatedTokens || 160;

    // Backpressure: if token budget exhausted or queue full, shed P2 to dead-letter (NEVER drop P0!)
    if (tier === 'P2') {
      if (this.tokensUsedThisWindow + estTokens > this.maxTokensPerMinute) {
        this.deadLetter.push({
          ...job,
          deadLetterReason: 'token_budget_exceeded',
        });
        return Promise.resolve({ status: 'dead_letter', reason: 'token_budget_exceeded', id: job.id });
      }
      if (this.queue.length >= this.maxQueueDepth) {
        this.deadLetter.push({
          ...job,
          deadLetterReason: 'queue_backpressure',
        });
        return Promise.resolve({ status: 'dead_letter', reason: 'queue_backpressure', id: job.id });
      }
    } else if (tier === 'P0' && this.queue.length >= this.maxQueueDepth) {
      // Evict lowest-priority (tail) P2 item so P0 always gets a slot
      for (let i = this.queue.length - 1; i >= 0; i -= 1) {
        if (this.queue[i].tier === 'P2') {
          const [evicted] = this.queue.splice(i, 1);
          this.deadLetter.push({
            ...evicted.job,
            deadLetterReason: 'preempted_by_p0',
          });
          evicted.resolve({ status: 'dead_letter', reason: 'preempted_by_p0', id: evicted.job.id });
          break;
        }
      }
    }

    return new Promise((resolve, reject) => {
      const entry = {
        job,
        tier,
        tierRank,
        enqueueSeq: this.enqueueSeq++,
        enqueuedAt: Date.now(),
        resolve,
        reject,
      };
      this._insertPriority(entry);
      this._pump();
    });
  }

  _pump() {
    while (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const entry = this.queue.shift();
      this.activeCount += 1;
      if (this.activeCount > this.maxObservedConcurrency) {
        this.maxObservedConcurrency = this.activeCount;
      }
      const startedAt = Date.now();
      this.executionOrder.push({
        id: entry.job.id,
        tier: entry.tier,
        enqueueSeq: entry.enqueueSeq,
      });

      Promise.resolve()
        .then(() => this.summarizer(entry.job))
        .then((output) => {
          const finishedAt = Date.now();
          const tokens = Number(output?.tokensUsed ?? entry.job.estimatedTokens ?? 150);
          this.tokensUsedThisWindow += tokens;
          const record = {
            id: entry.job.id,
            tier: entry.tier,
            source: entry.job.source,
            title: entry.job.title,
            coalescedCount: entry.job.coalescedCount || 1,
            waitMs: Math.max(0, startedAt - entry.enqueuedAt),
            execMs: Math.max(0, finishedAt - startedAt),
            output,
          };
          this.results.push(record);
          entry.resolve(record);
        })
        .catch((err) => {
          this.deadLetter.push({
            ...entry.job,
            deadLetterReason: `adapter_error:${err?.message || 'unknown'}`,
          });
          entry.reject(err);
        })
        .finally(() => {
          this.activeCount -= 1;
          if (this.queue.length > 0) {
            this._pump();
          } else if (this.activeCount === 0) {
            const resolvers = this._idleResolvers.splice(0, this._idleResolvers.length);
            for (const fn of resolvers) fn();
          }
        });
    }
  }

  drain() {
    if (this.activeCount === 0 && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._idleResolvers.push(resolve);
    });
  }
}

/**
 * Full 3-tier LocalPulse pipeline: L0 Prefilter -> L1 Scorer -> P2 Batch Digest -> L2 Concurrency Governor.
 */
export async function runLocalPulsePipeline(rawEvents, options = {}) {
  const rules = options.rules || {};
  const l0 = runL0Prefilter(rawEvents, rules);

  const lastSeenByThread = new Map();
  const scored = l0.survivors.map((ev) =>
    scoreSignalL1(ev, rules, { lastSeenByThread })
  );

  const p0 = [];
  const p1 = [];
  const p2 = [];
  const l1Dropped = [];

  for (const item of scored) {
    if (item.tier === 'P0') p0.push(item);
    else if (item.tier === 'P1') p1.push(item);
    else if (item.tier === 'P2') p2.push(item);
    else l1Dropped.push(item);
  }

  const p2Digests = buildBatchDigests(p2, options.maxItemsPerDigest ?? 12);

  const scheduler = new LocalModelScheduler({
    maxConcurrency: options.maxConcurrency ?? 1,
    maxQueueDepth: options.maxQueueDepth ?? 64,
    maxTokensPerMinute: options.maxTokensPerMinute ?? 12000,
    summarizer: options.summarizer ?? deterministicLocalSummarizer,
  });

  // Enqueue P0, P1, and batched P2 digests into L2 concurrency-governed scheduler
  const llmJobs = [...p0, ...p1, ...p2Digests];
  await Promise.all(llmJobs.map((job) => scheduler.enqueue(job)));
  await scheduler.drain();

  const totalInput = rawEvents.length;
  const llmCallsExecuted = scheduler.results.length;
  const llmCallsSavedPct = totalInput
    ? Number((((totalInput - llmCallsExecuted) / totalInput) * 100).toFixed(2))
    : 0;

  return {
    l0Stats: l0.stats,
    counts: {
      inputEvents: totalInput,
      l0Filtered: l0.stats.filteredTotal,
      l1Dropped: l1Dropped.length,
      p0Count: p0.length,
      p1Count: p1.length,
      p2RawSurvivors: p2.length,
      p2DigestCalls: p2Digests.length,
      llmCallsExecuted,
      deadLetterCount: scheduler.deadLetter.length,
      llmCallsSavedPct,
      maxObservedConcurrency: scheduler.maxObservedConcurrency,
    },
    triaged: { p0, p1, p2, p2Digests, l0Dropped: l0.dropped, l1Dropped, coalesced: l0.coalesced },
    llmProcessed: scheduler.results,
    deadLetter: scheduler.deadLetter,
    executionOrder: scheduler.executionOrder,
  };
}
