# ModelScope AI Open 2027 (`raceId=455`) — Direction 5 Submission

## Project Overview

- **Project Name:** LocalPulse (`localpulse-agent`)
- **Track:** ModelScope AI Open 2027 — **Direction 5: Personal Agent** (Multi-Source High-Frequency Async Signal Personal Agent on Low-Concurrency Local Models)
- **License:** Apache-2.0
- **Author:** `zoupeng-ai`
- **Runtime Dependencies:** `0` external npm packages (Node.js 20+ ESM, built-in `node:sqlite` WAL persistence, zero-CDN offline browser workbench)

## Problem Statement (Direction 5 Core Bottleneck)

Personal Agents running on consumer laptops or edge workstations rely on local models (Ollama / llama.cpp 7B–14B quantized weights) whose safe concurrency is **`1..2`**. Real personal workspaces generate bursty, asynchronous, multi-source streams (GitHub webhooks, CI logs, Slack channels, email alerts, calendar reminders, RSS feeds, file-watch saves). Feeding these streams directly into a local LLM creates two fatal failure modes:

1. **Head-of-Line Starvation:** A 50-event webhook storm saturates a `concurrency=1` local model for tens of minutes, delaying urgent P0 outages or imminent calendar alerts by **30+ minutes**.
2. **Compute & Battery Exhaustion:** 85–95% of personal async events are duplicates, muted newsletters, or batchable updates that should never trigger an autoregressive decode pass.

## Technical Solution: 3-Tier Local-First Governor

1. **L0 Deterministic Prefilter & Coalescer (`src/engine.mjs`, `~0.025 ms/event`):**
   - Normalized **FNV-1a** exact content hashing (`dedupWindowSec`).
   - **32-bit SimHash** unigram/bigram fingerprinting with configurable Hamming threshold for near-duplicate collapse.
   - Muted-source & muted-keyword suppression with an **Urgent P0 Bypass Guard** so critical incidents are never accidentally muted.
   - Per-thread/per-repo **burst coalescing** collapsing rapid webhook/file-watch storms into single structured digests retaining `coalescedCount` & `coalescedIds`.
2. **L1 Rule, Authority, Deadline & Novelty Priority Scorer (`src/engine.mjs`):**
   - Transparent explainable scoring across sender authority (`vipSenders`), deadline proximity (`deadlineUrgentMinutes`), urgent/actionable rules, novelty decay across repeated threads, and optional `focusMode`.
   - Strict gating so non-urgent actionable items (`P1`) cannot falsely preempt true `P0` emergencies.
   - Groups `P2` informational survivors into compact per-source **Batch Digests** (`buildBatchDigests`).
3. **L2 Low-Concurrency Local Model Scheduler (`LocalModelScheduler`):**
   - Hard semaphore enforcing `maxObservedConcurrency <= maxConcurrency` (default `1`).
   - Priority preemption queue (`P0` > `P1` > `P2`) guaranteeing urgent signals jump ahead of queued background digests.
   - Per-minute token budget + queue-depth backpressure routing overflow `P2` items to a **dead-letter queue** while never dropping `P0` items.
   - **Loopback-Only Privacy Guard (`src/ollama_adapter.mjs`):** Refuses any non-loopback endpoint by default when live Ollama / llama.cpp inference is enabled.
   - **Built-in SQLite WAL Store (`src/store.mjs`):** Persists triaged signal history locally via `node:sqlite` (`PRAGMA journal_mode = WAL`) with automatic JSONL fallback.

## Verified Benchmark Results (100% Reproducible)

Command:

```bash
node bin/localpulse.mjs bench --events 500 --concurrency 1 --tok-per-sec 25
```

- **Local LLM Calls:** `500` (Naive FIFO) → **`40`** (LocalPulse) — **`92.0%` reduction**
- **P0 Urgent Signal Recall:** **`15/15` (`100%`)**
- **P0 Urgent P95 Wait Latency:** `2058.40s` → **`9.72s`** (**`-99.53%`**)
- **Peak Queue Backlog:** `449` → **`3`** (**`-99.33%`**)
- **L0 Prefilter Speed:** **`0.0249 ms/event`**
- **Concurrency Invariant:** **`1/1`** verified in live async execution
- **Automated Verification:** **28/28 unit, concurrency-probe, benchmark, CLI, SQLite WAL, and static zero-CDN tests passing (`npm test`)**

## Paired Portfolio Asset

Pairs directly with **[AgentWorkloadSim](https://zoupeng-ai.github.io/agent-workload-sim/)** (ModelScope AI Open 2027 Direction 3 — Multi-Turn Agent Workload & KV Prefix-Cache Simulator), covering both cloud multi-turn inference efficiency (Direction 3) and low-concurrency local personal-agent signal governance (Direction 5).
