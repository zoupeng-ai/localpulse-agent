# ModelScope AI Open 2027 (`raceId=455`) — Direction 5 Submission

## Project Overview

- **Project Name:** LocalPulse (`localpulse-agent`, v1.2)
- **Track:** ModelScope AI Open 2027 — **Direction 5: Personal Agent** (Multi-Source High-Frequency Async Signal Personal Agent on Low-Concurrency Local Models)
- **Live Browser Workbench (Zero CDN):** https://zoupeng-ai.github.io/localpulse-agent/
- **Vector Architecture Diagram:** [`docs/architecture.svg`](./docs/architecture.svg) ([Online SVG](https://zoupeng-ai.github.io/localpulse-agent/architecture.svg))
- **License:** Apache-2.0
- **Author:** `zoupeng-ai`
- **Runtime Dependencies:** `0` external npm packages (Node.js 20+ ESM, built-in `node:sqlite` WAL persistence, zero-CDN offline browser workbench)

## Problem Statement (Direction 5 Core Bottleneck)

Personal Agents running on consumer laptops or edge workstations rely on local models (Ollama / llama.cpp 7B–14B quantized weights) whose safe concurrency is **`1..2`**. Real personal workspaces generate bursty, asynchronous, multi-source streams (GitHub webhooks, CI logs, Slack channels, email alerts, calendar reminders, RSS feeds, file-watch saves). Feeding these streams directly into a local LLM creates two fatal failure modes:

1. **Head-of-Line Starvation:** A 50-event webhook storm saturates a `concurrency=1` local model for tens of minutes, delaying urgent P0 outages or imminent calendar alerts by **30+ minutes**.
2. **Compute & Battery Exhaustion:** 85–95% of personal async events are duplicates, muted newsletters, or batchable updates that should never trigger an autoregressive decode pass.

## Technical Solution: 3-Tier Local-First Governor

![LocalPulse v1.2 Architecture](docs/architecture.svg)

1. **L0 Deterministic Prefilter & Coalescer (`src/engine.mjs`, `< 0.05 ms/event`):**
   - Normalized **FNV-1a** exact content hashing (`dedupWindowSec`).
   - **32-bit SimHash** unigram/bigram fingerprinting with configurable Hamming threshold for near-duplicate collapse.
   - Muted-source & muted-keyword suppression with an **Urgent P0 Bypass Guard** so critical incidents are never accidentally muted.
   - Per-thread/per-repo **burst coalescing** collapsing rapid webhook/file-watch storms into single structured digests retaining `coalescedCount` & `coalescedIds`.
2. **L1 Rule, Authority, Deadline & Novelty Priority Scorer (`src/engine.mjs`):**
   - Transparent explainable scoring across sender authority (`vipSenders`), deadline proximity (`deadlineUrgentMinutes`), urgent/actionable rules, novelty decay across repeated threads, and Quiet-Hours `focusMode`.
   - Strict gating so non-urgent actionable items (`P1`) cannot falsely preempt true `P0` emergencies.
   - Groups `P2` informational survivors into compact per-source **Batch Digests** (`buildBatchDigests`).
3. **L2 Low-Concurrency Local Model Scheduler (`LocalModelScheduler`):**
   - Hard semaphore enforcing `maxObservedConcurrency === 1` (configurable `1..4`).
   - Priority preemption queue (`P0` > `P1` > `P2`) guaranteeing urgent signals jump ahead of queued background digests.
   - Per-minute token budget + queue-depth backpressure routing overflow `P2` items to a **dead-letter queue** while never dropping `P0` items.
   - **Loopback-Only Privacy Guard (`src/ollama_adapter.mjs`):** Refuses any non-loopback endpoint by default when live Ollama / llama.cpp inference is enabled.
   - **Built-in SQLite WAL Store (`src/store.mjs`):** Persists triaged signal history locally via `node:sqlite` (`PRAGMA journal_mode = WAL`) with zero-loss readback verification.

## Verified 3-Scenario Composite Stress Suite (`npm run bench:stress`)

All 3 scenarios tested deterministically at `concurrency = 1`, `25 tok/s`, with live overlapping async concurrency probes and end-to-end `node:sqlite` WAL persistence readback:

| Scenario (500 Events Each) | Naive FIFO Calls | LocalPulse Calls | LLM Calls Saved | P0 Recall | P0 P95 Wait (Naive → LocalPulse) | Max Concurrency | SQLite WAL Zero-Loss |
| --- | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| **1. 500-Event Burst Storm** | `500` | **`40`** | **`92.0%`** | **`15/15 (100%)`** | `2058.40s → 9.72s` (**`-99.53%`**) | **`1/1`** | **`40/40 (PASS)`** |
| **2. Nighttime Quiet-Hours DND** | `500` | **`14`** | **`97.2%`** | **`10/10 (100%)`** | `1731.19s → 4.59s` (**`-99.73%`**) | **`1/1`** | **`14/14 (PASS)`** |
| **3. P0 Cascading Failure Storm** | `500` | **`26`** | **`94.8%`** | **`80/80 (100%)`** | `1980.82s → 4.41s` (**`-99.78%`**) | **`1/1`** | **`26/26 (PASS)`** |

## One-Click Judge Verification

```bash
git clone https://github.com/zoupeng-ai/localpulse-agent.git
cd localpulse-agent

# One-click judge acceptance (Unit Tests + 3-Scenario Stress + SQLite WAL Audit + Zero-CDN Audit)
npm run judge:verify

# Individual commands
npm test
npm run bench:stress
npm run demo
```

## Paired Portfolio Assets

Pairs directly with **[AgentWorkloadSim](https://zoupeng-ai.github.io/agent-workload-sim/)** (Direction 3 — Inference Economics) and **[TaskForge](https://zoupeng-ai.github.io/taskforge-bench/)** (Direction 8 — OpenDCAI/PKU Resettable Benchmarks).
