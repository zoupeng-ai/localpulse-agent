# LocalPulse

**3-Tier Local-First Async Signal Triage & Low-Concurrency Local LLM Governor for Personal Agents**

> Built for **ModelScope AI Open 2027 (`raceId=455`) — Direction 5: Personal Agent** (Multi-Source High-Frequency Async Signal Personal Agent on Low-Concurrency Local Models).
> Licensed under **Apache-2.0**. Zero external npm runtime dependencies. Zero external CDNs. 100% local-first privacy.

## The Problem

Local LLMs running on laptops or workstations (`Ollama` / `llama.cpp`, 7B–14B quantized models at ~15–40 tok/s) can only sustain **`concurrency = 1..2`** before KV-cache memory pressure and context switching collapse throughput.

When a Personal Agent connects to real high-frequency async signal sources (GitHub webhooks, CI runners, Slack threads, email bursts, calendar reminders, RSS feeds, local file watchers), piping raw events straight into a local LLM causes catastrophic queue buildup: urgent **P0** signals (production outages, imminent meetings, security CVEs) starve for **30+ minutes** behind duplicate webhook pings and newsletter noise.

## The Architecture: 3-Tier LocalPulse Pipeline

```text
Multi-Source Async Stream (GitHub, Slack, Email, Calendar, PagerDuty, RSS, FileWatch)
        │
        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ L0 · Deterministic Prefilter & Coalescer (< 0.05 ms/event, 0 LLM calls)    │
│  • Exact FNV-1a normalized content-hash dedup                              │
│  • 32-bit SimHash near-duplicate collapse (configurable Hamming radius)    │
│  • Muted-source & muted-keyword drop (urgent P0 bypass guard)              │
│  • Per-repo / per-thread burst coalescing (50 rapid pings -> 1 digest)     │
└────────────────────────────────────────────────────────────────────────────┘
        │
        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ L1 · Rule, Authority, Deadline & Novelty Priority Scorer (0 LLM calls)     │
│  • P0 (Urgent/Preempt): outages, imminent deadlines, CVEs, VIP escalations │
│  • P1 (Actionable): PR reviews, direct mentions, teammate DMs              │
│  • P2 (Batch Digest): grouped into compact per-source batch digests        │
│  • DROP: low-value noise & stale repeats (novelty decay + focus mode)      │
└────────────────────────────────────────────────────────────────────────────┘
        │
        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ L2 · Low-Concurrency Local Model Governor (maxConcurrency = 1..2)          │
│  • Strict semaphore invariant (maxObservedConcurrency <= maxConcurrency)   │
│  • Priority preemption queue (P0 jumps ahead of queued P1 / P2 backlog)    │
│  • Per-minute token budget + P2 dead-letter backpressure (never drops P0)  │
│  • Pluggable backend: deterministic local summarizer OR loopback Ollama    │
│  • Optional WAL persistence via Node.js built-in `node:sqlite`             │
└────────────────────────────────────────────────────────────────────────────┘
```

## Reproducible 500-Event Storm Benchmark

Run locally with zero API keys:

```bash
npm run bench
# equivalent to:
node bin/localpulse.mjs bench --events 500 --concurrency 1 --tok-per-sec 25
```

Verified results (`seed=20261216`, `500` multi-source events over 300s, `concurrency=1`, `25 tok/s`):

| Metric | Naive FIFO Local-LLM | LocalPulse 3-Tier Governor | Delta |
| --- | ---: | ---: | ---: |
| **Local LLM Invocations** | `500` | **`40`** | **`-92.0%` calls saved** |
| **P0 Urgent Signal Recall** | `15/15 (100%)` | **`15/15 (100%)`** | **Zero missed P0** |
| **P0 Urgent P95 Wait Latency** | `2,058.40 s` (34.3 min) | **`9.72 s`** | **`-99.53%` wait reduction** |
| **Peak Queue Backlog** | `449` jobs | **`3` jobs** | **`-99.33%` queue collapse** |
| **L0 Prefilter Speed** | — | **`~0.025 ms/event`** | **`< 2 ms` budget** |
| **Max Observed Concurrency** | `1/1` | **`1/1`** | **Strict invariant** |

## Quick Start

### 1. Run the Automated Test Suite (28 Tests)

```bash
npm test
```

### 2. Run the Sample Triage Demo

```bash
npm run demo
```

### 3. Triage Your Own JSONL Stream (Deterministic or Live Local Ollama)

```bash
# Zero-key deterministic mode + SQLite WAL persistence
node bin/localpulse.mjs triage samples/events_sample.jsonl \
  --rules samples/rules_sample.json \
  --concurrency 1 \
  --db ./tmp/localpulse.db

# Opt-in live local Ollama / llama.cpp inference (strictly loopback-only)
node bin/localpulse.mjs triage samples/events_sample.jsonl \
  --concurrency 1 \
  --ollama http://127.0.0.1:11434/v1 \
  --model qwen2.5:7b
```

### 4. Interactive Offline Browser Workbench

Open `docs/index.html` directly (or deploy via GitHub Pages). Zero external CDNs, zero outbound `fetch()` calls, bilingual EN/ZH UI, dark/light theme, interactive sliders for burst size / concurrency / tok/s / dedup window, inline SVG latency & funnel charts, and live P0/P1/P2/DROP feed inspection.

## Project Structure

- `src/engine.mjs` — Pure ESM 3-tier pipeline (`L0` prefilter/SimHash/coalescer, `L1` scorer, `buildBatchDigests`, `L2` `LocalModelScheduler`, `runLocalPulsePipeline`).
- `src/benchmark.mjs` — Seeded multi-source storm generator + discrete-event local LLM queue simulator (`Naive FIFO` vs `LocalPulse`).
- `src/store.mjs` — Persistent WAL signal store using Node.js built-in `node:sqlite` (with automatic JSONL fallback).
- `src/ollama_adapter.mjs` — Loopback-only (`127.0.0.1` / `localhost`) OpenAI-compatible local model adapter for Ollama / llama.cpp.
- `bin/localpulse.mjs` — Zero-dependency CLI (`bench`, `triage`, `demo`).
- `docs/index.html` & `docs/assets/` — Zero-CDN bilingual browser workbench synced with `src/`.
- `test/localpulse.test.mjs` — 28 automated tests covering L0/L1/L2 invariants, storm recall, SQLite WAL persistence, loopback guard, CLI E2E, and static zero-CDN/zero-fetch checks.

## License

Apache License 2.0 — see [LICENSE](./LICENSE).
