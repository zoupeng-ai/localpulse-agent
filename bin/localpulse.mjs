#!/usr/bin/env node
/**
 * LocalPulse CLI — 3-Tier Local-First Signal Triage & Low-Concurrency LLM Governor
 * Commands:
 *   localpulse bench [--events 500] [--concurrency 1] [--tok-per-sec 25] [--dedup-window 120] [--json]
 *   localpulse triage <events.jsonl> [--rules rules.json] [--concurrency 1] [--db path.db] [--json]
 *   localpulse demo [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { runLocalPulsePipeline } from '../src/engine.mjs';
import { runCompositeStressSuite, runStormBenchmark } from '../src/benchmark.mjs';
import { SignalStore } from '../src/store.mjs';
import { createOllamaSummarizer } from '../src/ollama_adapter.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'help';
  const positional = [];
  const flags = {};
  for (let i = cmd === 'help' ? 0 : 1; i < args.length; i += 1) {
    const token = args[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positional.push(token);
    }
  }
  return { cmd: flags.help ? 'help' : cmd, positional, flags };
}

function parseJsonl(content) {
  const events = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    events.push(JSON.parse(trimmed));
  }
  return events;
}

function printHelp() {
  console.log(`LocalPulse CLI v1.2.0 — Low-Concurrency Local Personal Agent Async Signal Engine

Usage:
  localpulse bench  [--events 500] [--concurrency 1] [--tok-per-sec 25] [--dedup-window 120] [--json]
  localpulse stress [--concurrency 1] [--tok-per-sec 25] [--json]
  localpulse triage <events.jsonl> [--rules rules.json] [--concurrency 1] [--db store.db] [--ollama http://127.0.0.1:11434/v1] [--model qwen2.5:7b] [--json]
  localpulse demo   [--json]

Examples:
  node bin/localpulse.mjs bench --events 500 --concurrency 1
  node bin/localpulse.mjs stress --concurrency 1
  node bin/localpulse.mjs triage samples/events_sample.jsonl --rules samples/rules_sample.json
  node bin/localpulse.mjs demo`);
}

function formatMs(ms) {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

async function cmdBench(flags) {
  const result = await runStormBenchmark({
    eventCount: flags.events ? Number(flags.events) : 500,
    concurrency: flags.concurrency ? Number(flags.concurrency) : 1,
    tokPerSec: flags['tok-per-sec'] ? Number(flags['tok-per-sec']) : 25,
    dedupWindowSec: flags['dedup-window'] ? Number(flags['dedup-window']) : 120,
    seed: flags.seed ? Number(flags.seed) : 20261216,
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`LocalPulse Signal Storm Benchmark (${result.config.eventCount} events, concurrency=${result.config.concurrency}, ${result.config.tokPerSec} tok/s)`);
  console.log('------------------------------------------------------------------------');
  console.log(`LLM Calls       : Naive FIFO = ${result.naive.llmCalls}  ->  LocalPulse = ${result.localPulse.llmCalls}  (Saved ${result.summary.llmCallsSavedPct}%)`);
  console.log(`P0 Urgent Recall: ${result.summary.p0Recalled}/${result.summary.p0Total} (${result.summary.p0RecallPct}%)`);
  console.log(`P0 P95 Wait     : Naive FIFO = ${formatMs(result.naive.p0P95WaitMs)}  ->  LocalPulse = ${formatMs(result.localPulse.p0P95WaitMs)}  (-${result.summary.p0P95LatencyReductionPct}%)`);
  console.log(`P0 Max Wait     : Naive FIFO = ${formatMs(result.naive.p0MaxWaitMs)}  ->  LocalPulse = ${formatMs(result.localPulse.p0MaxWaitMs)}`);
  console.log(`Peak Queue Depth: Naive FIFO = ${result.naive.peakQueueDepth}  ->  LocalPulse = ${result.localPulse.peakQueueDepth}  (-${result.summary.queueCollapsePct}%)`);
  console.log(`L0 Speed        : ${result.funnel.l0AvgMsPerEvent} ms/event | Max Observed Concurrency = ${result.localPulse.maxObservedConcurrency}/${result.config.concurrency}`);
  console.log(`Tier Breakdown  : P0=${result.funnel.p0Count}, P1=${result.funnel.p1Count}, P2=${result.funnel.p2RawCount} (${result.funnel.p2DigestCalls} digests), L0-Filtered=${result.funnel.l0ExactDedup + result.funnel.l0NearDedup + result.funnel.l0BurstCoalesced + result.funnel.l0MutedDropped}, L1-Drop=${result.funnel.l1Dropped}`);
}

async function cmdTriage(positional, flags) {
  const inputPath = positional[0];
  if (!inputPath) {
    console.error('Error: missing <events.jsonl> path. Run `localpulse --help` for usage.');
    process.exitCode = 1;
    return;
  }
  const rawContent = fs.readFileSync(path.resolve(inputPath), 'utf8');
  const events = parseJsonl(rawContent);
  let rules = {};
  if (flags.rules) {
    rules = JSON.parse(fs.readFileSync(path.resolve(flags.rules), 'utf8'));
  }

  let summarizer;
  if (flags.ollama) {
    const baseUrl = typeof flags.ollama === 'string' ? flags.ollama : 'http://127.0.0.1:11434/v1';
    summarizer = createOllamaSummarizer({
      baseUrl,
      model: flags.model ? String(flags.model) : 'qwen2.5:7b',
    });
  }

  const result = await runLocalPulsePipeline(events, {
    rules,
    maxConcurrency: flags.concurrency ? Number(flags.concurrency) : 1,
    summarizer,
  });

  if (flags.db) {
    const store = new SignalStore(path.resolve(String(flags.db)));
    await store.init();
    store.saveProcessed(result.llmProcessed);
    store.close();
  }

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`LocalPulse Triage Complete: ${result.counts.inputEvents} events -> ${result.counts.llmCallsExecuted} LLM calls (Saved ${result.counts.llmCallsSavedPct}%)`);
  console.log(`Tiers: P0=${result.counts.p0Count} | P1=${result.counts.p1Count} | P2=${result.counts.p2RawSurvivors} (${result.counts.p2DigestCalls} digests) | Dropped/Coalesced=${result.counts.l0Filtered + result.counts.l1Dropped}`);
  console.log(`Concurrency Invariant: maxObserved=${result.counts.maxObservedConcurrency} | L0 avg=${result.l0Stats.avgMsPerEvent} ms/event`);
  console.log('');
  for (const item of result.llmProcessed) {
    console.log(`- [${item.tier}] ${item.output.summary}`);
  }
}

async function cmdStress(flags) {
  const suite = await runCompositeStressSuite({
    concurrency: flags.concurrency ? Number(flags.concurrency) : 1,
    tokPerSec: flags['tok-per-sec'] ? Number(flags['tok-per-sec']) : 25,
  });

  // Verify SQLite WAL zero-loss persistence across all 3 scenarios
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localpulse-stress-wal-'));
  let walBackend = 'unknown';
  let walZeroLoss = true;
  try {
    for (const sc of suite.scenarios) {
      const dbPath = path.join(tmpDir, `${sc.id}.db`);
      const store = new SignalStore(dbPath);
      walBackend = await store.init();
      store.saveProcessed(sc.processedRecords);
      const persistedAll = store.listByTier(null);
      const persistedP0 = store.listByTier('P0');
      sc.walBackend = walBackend;
      sc.walPersistedCount = persistedAll.length;
      sc.walP0PersistedCount = persistedP0.length;
      sc.walZeroLoss =
        persistedAll.length === sc.processedRecords.length &&
        persistedP0.length === sc.tiers.p0;
      if (!sc.walZeroLoss) walZeroLoss = false;
      store.close();
      delete sc.processedRecords;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  suite.walBackend = walBackend;
  suite.walZeroLoss = walZeroLoss;

  if (flags.json) {
    console.log(JSON.stringify(suite, null, 2));
    return;
  }

  console.log(`LocalPulse 3-Scenario Composite Stress Suite (concurrency=${suite.concurrency}, ${suite.tokPerSec} tok/s, store=${suite.walBackend})`);
  console.log('----------------------------------------------------------------------------------------');
  for (const sc of suite.scenarios) {
    console.log(`[${sc.id}] ${sc.name}`);
    console.log(`  Events -> LLM Calls : ${sc.inputEvents} -> ${sc.governedLlmCalls} (Saved ${sc.llmCallsSavedPct}%)`);
    console.log(`  P0 Recall / Wait    : ${sc.p0Recalled}/${sc.p0Total} (${sc.p0RecallPct}%) | P0 P95 ${formatMs(sc.naiveP0P95WaitMs)} -> ${formatMs(sc.governedP0P95WaitMs)} (-${sc.p0P95LatencyReductionPct}%)`);
    console.log(`  Concurrency / WAL   : maxObserved=${sc.maxObservedConcurrency}/${suite.concurrency} | WAL persisted ${sc.walPersistedCount}/${sc.governedLlmCalls} (P0=${sc.walP0PersistedCount}, zeroLoss=${sc.walZeroLoss})`);
  }
}

async function cmdDemo(flags) {
  const sampleEvents = path.resolve(__dirname, '..', 'samples', 'events_sample.jsonl');
  const sampleRules = path.resolve(__dirname, '..', 'samples', 'rules_sample.json');
  await cmdTriage([sampleEvents], { ...flags, rules: sampleRules });
}

async function main() {
  const { cmd, positional, flags } = parseArgs(process.argv);
  if (cmd === 'bench') {
    await cmdBench(flags);
  } else if (cmd === 'stress') {
    await cmdStress(flags);
  } else if (cmd === 'triage') {
    await cmdTriage(positional, flags);
  } else if (cmd === 'demo') {
    await cmdDemo(flags);
  } else {
    printHelp();
  }
}

main().catch((err) => {
  console.error(`LocalPulse CLI error: ${err?.message || err}`);
  process.exitCode = 1;
});
