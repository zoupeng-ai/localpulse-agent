#!/usr/bin/env node
/**
 * One-Click Judge Acceptance Verifier for LocalPulse (ModelScope AI Open 2027 Direction 5).
 * Runs: (1) Full unit test suite, (2) 3-scenario composite stress suite + SQLite WAL zero-loss audit,
 *       (3) Static zero-CDN / zero-fetch / docs-sync / SVG / compliance audit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runCompositeStressSuite } from '../src/benchmark.mjs';
import { SignalStore } from '../src/store.mjs';

const ROOT = path.resolve(process.cwd());
const checks = [];

function record(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}: ${detail}`);
}

// 1. Full unit test suite
try {
  const out = execFileSync(process.execPath, ['--test', 'test/*.test.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const passMatch = out.match(/pass\s+(\d+)/i);
  const failMatch = out.match(/fail\s+(\d+)/i);
  const passed = passMatch ? Number(passMatch[1]) : 0;
  const failed = failMatch ? Number(failMatch[1]) : -1;
  record('Unit Test Suite', passed > 0 && failed === 0, `${passed} passed, ${failed} failed`);
} catch (err) {
  record('Unit Test Suite', false, err.message);
}

// 2. 3-Scenario Composite Stress Suite + SQLite WAL Zero-Loss Persistence Audit
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localpulse-judge-wal-'));
try {
  const suite = await runCompositeStressSuite({ concurrency: 1, tokPerSec: 25, asyncProbeDelayMs: 1 });
  let walZeroLoss = true;
  let walBackend = 'unknown';
  const summaryParts = [];

  for (const sc of suite.scenarios) {
    const dbPath = path.join(tmpDir, `${sc.id}.db`);
    const store = new SignalStore(dbPath);
    walBackend = await store.init();
    store.saveProcessed(sc.processedRecords);
    const persistedAll = store.listByTier(null);
    const persistedP0 = store.listByTier('P0');
    const scZeroLoss =
      persistedAll.length === sc.processedRecords.length && persistedP0.length === sc.tiers.p0;
    if (!scZeroLoss) walZeroLoss = false;
    store.close();
    summaryParts.push(
      `${sc.id}[saved=${sc.llmCallsSavedPct}%,P0=${sc.p0RecallPct}%,conc=${sc.maxObservedConcurrency},wal=${persistedAll.length}/${sc.processedRecords.length}]`
    );
  }

  const ok =
    suite.allPassInvariants &&
    walZeroLoss &&
    suite.scenarios.length === 3 &&
    suite.scenarios.every(
      (s) => s.p0RecallPct === 100 && s.maxObservedConcurrency === 1 && s.llmCallsSavedPct > 90
    );

  record(
    '3-Scenario Stress + SQLite WAL Audit',
    ok,
    `store=${walBackend}, zeroLoss=${walZeroLoss} | ${summaryParts.join(' ; ')}`
  );
} catch (err) {
  record('3-Scenario Stress + SQLite WAL Audit', false, err.message);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 3. Static zero-CDN, SVG, docs/assets sync, suite-nav & compliance audit
try {
  const html = fs.readFileSync(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  const svg = fs.readFileSync(path.join(ROOT, 'docs', 'architecture.svg'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const workflowsExist = fs.existsSync(path.join(ROOT, '.github', 'workflows'));

  const noExternalHtml =
    !/\bfetch\s*\(/.test(html) &&
    !/<script[^>]+src=["']https?:\/\//i.test(html) &&
    !/<link[^>]+href=["']https?:\/\//i.test(html);
  const svgUrls = [...svg.matchAll(/https?:\/\/[^\s"'<>]+/gi)]
    .map((m) => m[0])
    .filter((u) => u !== 'http://www.w3.org/2000/svg');
  const validSvg = svg.trim().startsWith('<svg') && svgUrls.length === 0;
  const hasSuiteNavAndSvg = html.includes('class="suite-nav"') && html.includes('./architecture.svg');
  const docsSynced = ['engine.mjs', 'benchmark.mjs'].every(
    (f) =>
      fs.readFileSync(path.join(ROOT, 'src', f), 'utf8') ===
      fs.readFileSync(path.join(ROOT, 'docs', 'assets', f), 'utf8')
  );

  const ok =
    noExternalHtml &&
    validSvg &&
    hasSuiteNavAndSvg &&
    docsSynced &&
    !workflowsExist &&
    pkg.license === 'Apache-2.0' &&
    pkg.dependencies === undefined;
  record(
    'Zero-CDN, SVG, Docs-Sync & Compliance Audit',
    ok,
    `zeroCDN=${noExternalHtml}, validSvg=${validSvg}, suiteNav+svg=${hasSuiteNavAndSvg}, docsSynced=${docsSynced}, noWorkflows=${!workflowsExist}, deps=0`
  );
} catch (err) {
  record('Zero-CDN, SVG, Docs-Sync & Compliance Audit', false, err.message);
}

const passedCount = checks.filter((c) => c.ok).length;
console.log(`\n=== Judge Verification Summary: ${passedCount}/${checks.length} PASSED ===`);
if (passedCount !== checks.length) {
  process.exit(1);
}
