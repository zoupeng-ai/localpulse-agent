/**
 * LocalPulse Persistent Signal Store
 * Uses Node.js built-in `node:sqlite` (WAL mode) when available, with a deterministic
 * zero-dependency JSONL fallback for older Node runtimes.
 */

import fs from 'node:fs';
import path from 'node:path';

export class SignalStore {
  constructor(filePath = ':memory:') {
    this.filePath = filePath;
    this.backend = 'memory';
    this._db = null;
    this._rows = [];
  }

  async init() {
    try {
      const sqlite = await import('node:sqlite');
      if (sqlite && typeof sqlite.DatabaseSync === 'function') {
        if (this.filePath !== ':memory:') {
          fs.mkdirSync(path.dirname(path.resolve(this.filePath)), { recursive: true });
        }
        this._db = new sqlite.DatabaseSync(this.filePath);
        this._db.exec('PRAGMA journal_mode = WAL;');
        this._db.exec(`
          CREATE TABLE IF NOT EXISTS signals (
            id TEXT PRIMARY KEY,
            tier TEXT NOT NULL,
            source TEXT NOT NULL,
            title TEXT NOT NULL,
            coalesced_count INTEGER NOT NULL DEFAULT 1,
            summary TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
        `);
        this.backend = 'node:sqlite';
        return this.backend;
      }
    } catch {
      // Fallback cleanly to JSONL / in-memory store
    }
    this.backend = this.filePath === ':memory:' ? 'memory' : 'jsonl';
    return this.backend;
  }

  saveProcessed(records) {
    const now = Date.now();
    if (this._db) {
      const stmt = this._db.prepare(`
        INSERT OR REPLACE INTO signals (id, tier, source, title, coalesced_count, summary, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const rec of records) {
        stmt.run(
          String(rec.id),
          String(rec.tier || 'P2'),
          String(rec.source || 'unknown'),
          String(rec.title || ''),
          Number(rec.coalescedCount || 1),
          String(rec.output?.summary || rec.summary || ''),
          now
        );
      }
      return records.length;
    }

    for (const rec of records) {
      const row = {
        id: String(rec.id),
        tier: String(rec.tier || 'P2'),
        source: String(rec.source || 'unknown'),
        title: String(rec.title || ''),
        coalesced_count: Number(rec.coalescedCount || 1),
        summary: String(rec.output?.summary || rec.summary || ''),
        created_at: now,
      };
      this._rows.push(row);
      if (this.backend === 'jsonl' && this.filePath !== ':memory:') {
        fs.mkdirSync(path.dirname(path.resolve(this.filePath)), { recursive: true });
        fs.appendFileSync(this.filePath, `${JSON.stringify(row)}\n`, 'utf8');
      }
    }
    return records.length;
  }

  listByTier(tier = null) {
    if (this._db) {
      if (tier) {
        return this._db
          .prepare('SELECT * FROM signals WHERE tier = ? ORDER BY created_at DESC')
          .all(String(tier));
      }
      return this._db.prepare('SELECT * FROM signals ORDER BY created_at DESC').all();
    }
    return tier ? this._rows.filter((r) => r.tier === tier) : [...this._rows];
  }

  close() {
    if (this._db && typeof this._db.close === 'function') {
      this._db.close();
      this._db = null;
    }
  }
}
