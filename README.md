# LocalPulse (v1.2)

**3-Tier Local-First Async Signal Triage & Low-Concurrency Local LLM Governor for Personal Agents**

> Built for **ModelScope AI Open 2027 (`raceId=455`) — Direction 5: Personal Agent** (Multi-Source High-Frequency Async Signal Personal Agent on Low-Concurrency Local Models).
> Licensed under **Apache-2.0**. Zero external npm runtime dependencies. Zero external CDNs. 100% local-first privacy.
> **Live Interactive Browser Workbench (Zero CDN):** https://zoupeng-ai.github.io/localpulse-agent/

## The Problem

Local LLMs running on laptops or workstations (`Ollama` / `llama.cpp`, 7B–14B quantized models at ~15–40 tok/s) can only sustain **`concurrency = 1..2`** before KV-cache memory pressure and context switching collapse throughput.

When a Personal Agent connects to real high-frequency async signal sources (GitHub webhooks, CI runners, Slack threads, email bursts, calendar reminders, RSS feeds, local file watchers), piping raw events straight into a local LLM causes catastrophic queue buildup: urgent **P0** signals (production outages, imminent meetings, security CVEs) starve for **30+ minutes** behind duplicate webhook pings and newsletter noise.

## The Architecture: 3-Tier LocalPulse Pipeline

![LocalPulse v1.2 Architecture](docs/architecture.svg)

## Verified 3-Scenario Composite Stress Suite (`npm run bench:stress`)

All 3 stress scenarios run deterministically at **`concurrency = 1`**, **`25 tok/s`**, with overlapping async concurrency probes and end-to-end **`node:sqlite` WAL** zero-loss persistence verification:

| Stress Scenario (500 Events Each) | Naive FIFO Calls | LocalPulse Calls | LLM Calls Saved | P0 Recall | P0 P95 Wait (Naive → LocalPulse) | Max Concurrency | SQLite WAL Zero-Loss |
| --- | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| **1. Multi-Source Burst Storm** (`burst_500_storm`) | `500` | **`40`** | **`92.0%`** | **`15/15 (100%)`** | `2058.40s → 9.72s` (**`-99.53%`**) | **`1/1`** | **`40/40 (PASS)`** |
| **2. Nighttime Quiet-Hours DND** (`quiet_hours_dnd`) | `500` | **`14`** | **`97.2%`** | **`10/10 (100%)`** | `1731.19s → 4.59s` (**`-99.73%`**) | **`1/1`** | **`14/14 (PASS)`** |
| **3. P0 Cascading Failure Storm** (`p0_cascade_incident_storm`) | `500` | **`26`** | **`94.8%`** | **`80/80 (100%)`** | `1980.82s → 4.41s` (**`-99.78%`**) | **`1/1`** | **`26/26 (PASS)`** |

## One-Click Judge Verification & Quick Start (Zero Dependencies · Node.js ≥ 20)

```bash
# One-click judge acceptance (Unit Tests + 3-Scenario Stress + SQLite WAL Audit + Zero-CDN Audit)
npm run judge:verify

# Run 3-scenario composite stress suite with SQLite WAL verification
npm run bench:stress

# Run single 500-event storm benchmark
npm run bench

# Run automated unit test suite
npm test

# Run sample triage demo
npm run demo
```

### Triage Your Own JSONL Stream (Deterministic or Live Local Ollama)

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

## Project Structure

- `src/engine.mjs` — Pure ESM 3-tier pipeline (`L0` prefilter/SimHash/coalescer, `L1` scorer, `buildBatchDigests`, `L2` `LocalModelScheduler`, `runLocalPulsePipeline`).
- `src/benchmark.mjs` — Seeded 3-scenario storm generators (`generateSignalStorm`, `generateQuietHoursStream`, `generateP0CascadeStorm`), discrete-event queue simulator, and `runCompositeStressSuite`.
- `src/store.mjs` — Persistent WAL signal store using Node.js built-in `node:sqlite` (with automatic JSONL fallback).
- `src/ollama_adapter.mjs` — Loopback-only (`127.0.0.1` / `localhost`) OpenAI-compatible local model adapter for Ollama / llama.cpp.
- `bin/localpulse.mjs` — Zero-dependency CLI (`bench`, `stress`, `triage`, `demo`).
- `scripts/judge_verify.mjs` — One-click judge acceptance runner (`npm run judge:verify`).
- `docs/index.html`, `docs/architecture.svg` & `docs/assets/` — Zero-CDN bilingual browser workbench synced with `src/`.
- `test/localpulse.test.mjs` — Automated tests covering L0/L1/L2 invariants, 3-scenario stress suite, SQLite WAL persistence, loopback guard, CLI E2E, and static zero-CDN/SVG checks.

## License

Apache License 2.0 — see [LICENSE](./LICENSE).
