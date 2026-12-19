import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Keep the cache out of the workspace store and backup. Use only a digest as
// the key: the revision already binds the normalized paper title and abstract.
export function searchScoreKey(model, version, { revision, target }) {
  return createHash('sha256').update(JSON.stringify([
    model, version, revision, target.kind, target.url || target.origin,
  ])).digest('hex');
}

const valid = row => Number.isFinite(row?.score) && row.score >= 0 && row.score <= 1 &&
  Number.isFinite(row.rawScore) && typeof row.createdAt === 'string' &&
  Number.isFinite(Date.parse(row.createdAt)) && new Date(row.createdAt).toISOString() === row.createdAt;

// Short transactions let separate workbench processes share a directory. A
// missing, locked or damaged optional cache must never break a live prediction.
export function optionalCache(file) {
  return function access(write, work) {
    let db;
    try {
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info) {
        if (!write) return;
        try { closeSync(openSync(file, 'wx', 0o600)); }
        catch (error) { if (error.code !== 'EEXIST') return; }
      }
      const current = info || lstatSync(file);
      if (!current.isFile() || current.nlink !== 1) return;
      db = new DatabaseSync(file, { readOnly: !write });
      db.exec('PRAGMA busy_timeout=75');
      return work(db);
    } catch { /* A cache miss is safe. */ }
    finally { db?.close(); }
  };
}

export function searchScoreCache(directory, capacity = 3000) {
  const access = optionalCache(join(directory, 'search-scores.sqlite'));
  return {
    get(key) {
      return access(false, db => {
        const row = db.prepare('SELECT score, rawScore, createdAt FROM scores WHERE digest = ?').get(key);
        if (valid(row)) return { ...row };
      });
    },
    put(key, row) {
      if (!/^[0-9a-f]{64}$/.test(key) || !valid(row)) return;
      access(true, db => {
        db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS scores (
            digest TEXT PRIMARY KEY, score REAL NOT NULL, rawScore REAL NOT NULL, createdAt TEXT NOT NULL
          ) STRICT;`);
        db.prepare('INSERT OR REPLACE INTO scores (digest,score,rawScore,createdAt) VALUES (?,?,?,?)')
          .run(key, row.score, row.rawScore, row.createdAt);
        // REPLACE assigns a new rowid. Keep the newest successful predictions.
        db.prepare('DELETE FROM scores WHERE rowid <= (SELECT rowid FROM scores ORDER BY rowid DESC LIMIT 1 OFFSET ?)')
          .run(capacity);
        db.exec('COMMIT');
      });
    },
  };
}
