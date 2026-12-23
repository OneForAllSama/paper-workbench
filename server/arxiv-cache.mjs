import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { arxivId } from './ingest.mjs';

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE, LIMIT = 100;
const MAX_BYTES = 512 * 1024;
const digest = query => createHash('sha256').update(query.trim()).digest('hex');
const fresh = (time, now, ttl) => Number.isSafeInteger(time) && time <= now && now - time < ttl;
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');

// Whitelist canonical arXiv metadata on both write and read. A search card can
// contain personal labels, local file paths or scores and must not be copied.
function publicResult(paper) {
  if (paper?.remote !== true || paper.source !== 'arxiv' ||
      typeof paper.url !== 'string' || typeof paper.title !== 'string' || !paper.title.trim() ||
      typeof paper.abstract !== 'string') return;
  const id = arxivId(paper.url);
  if (!id || id !== paper.arxivId || paper.id !== 'arxiv:' + id || paper.url !== 'https://arxiv.org/abs/' + id) return;
  return {
    id: 'arxiv:' + id, arxivId: id, title: paper.title, abstract: paper.abstract,
    authors: strings(paper.authors) ? paper.authors : [],
    institutions: strings(paper.institutions) ? paper.institutions : [],
    tags: strings(paper.tags) ? paper.tags : [],
    publishedAt: typeof paper.publishedAt === 'string' ? paper.publishedAt : null,
    url: paper.url, pdfUrl: 'https://arxiv.org/pdf/' + id,
    source: 'arxiv', favorite: false, remote: true,
  };
}

function readPapers(data) {
  let list;
  try { list = JSON.parse(data); } catch { return; }
  if (!Array.isArray(list) || !list.length || list.length > 15) return;
  const papers = list.map(publicResult);
  if (papers.every(Boolean)) return papers;
}

export function arxivCache(directory) {
  const file = join(directory, 'arxiv-search.sqlite');
  const memory = new Map();

  function remember(key, entry) {
    memory.delete(key);
    memory.set(key, entry);
    if (memory.size > LIMIT) memory.delete(memory.keys().next().value);
  }

  function access(create, work) {
    let db;
    try {
      if (!lstatSync(file, { throwIfNoEntry: false })) {
        if (!create) return;
        try { closeSync(openSync(file, 'wx', 0o600)); }
        catch (error) { if (error.code !== 'EEXIST') return; }
      }
      const info = lstatSync(file);
      if (!info.isFile() || info.nlink !== 1) return;
      db = new DatabaseSync(file);
      db.exec('PRAGMA busy_timeout=50; PRAGMA secure_delete=ON');
      if (create) db.exec(`CREATE TABLE IF NOT EXISTS searches (
        digest TEXT PRIMARY KEY, time INTEGER NOT NULL, papers TEXT NOT NULL
      ) STRICT`);
      const now = Date.now();
      db.prepare('DELETE FROM searches WHERE time <= ? OR time > ?').run(now - DAY, now);
      return work(db, now);
    } catch { /* A damaged or unavailable cache must not block a live search. */ }
    finally { db?.close(); }
  }

  return {
    // A browser may still have a search card after a service restart. Resolve
    // its exact ID and revision from canonical public metadata, never from a
    // local duplicate or caller-provided title. Reads do not renew the TTL.
    findPublic(id, matches, selection) {
      if (typeof id !== 'string' || !id.startsWith('arxiv:') || id.length > 100 ||
          arxivId('https://arxiv.org/abs/' + id.slice(6)) !== id.slice(6)) return;
      const isMatch = p => p.id === id && matches(p);
      const now = Date.now();
      // A newer search can replace a query while an older card is open.
      // Apply the same age, metadata and revision checks to active selections.
      if (selection && fresh(selection.time, now, DAY)) {
        const active = publicResult(selection.paper);
        if (active && isMatch(active)) return active;
      }
      for (const {time, papers} of memory.values()) {
        if (!fresh(time, now, DAY) || papers.length > 15) continue;
        const paper = papers.find(isMatch);
        if (paper) return publicResult(paper);
      }
      return access(false, (db, time) => {
        // Only parse candidate rows, one bounded query at a time. A substring
        // hit alone is never sufficient to identify a paper.
        const rows = db.prepare(`SELECT papers FROM searches
          WHERE time > ? AND time <= ? AND length(CAST(papers AS BLOB)) <= ?
          AND instr(papers, ?) > 0 ORDER BY time DESC, rowid DESC LIMIT ?`)
          .iterate(time - DAY, time, MAX_BYTES, JSON.stringify(id), LIMIT);
        for (const row of rows) {
          const paper = readPapers(row.papers)?.find(isMatch);
          if (paper) return paper;
        }
      });
    },
    // Only the explicit failure path may use a result older than one minute.
    get(query, { freshOnly = false } = {}) {
      const key = digest(query), now = Date.now();
      const previous = memory.get(key);
      if (previous && fresh(previous.time, now, MINUTE)) return previous;
      if (previous && !fresh(previous.time, now, DAY)) memory.delete(key);
      const stored = access(false, (db, time) => {
        const row = db.prepare('SELECT time, papers FROM searches WHERE digest = ? AND time > ? AND length(CAST(papers AS BLOB)) <= ?')
          .get(key, time - (freshOnly ? MINUTE : DAY), MAX_BYTES);
        if (!row || row.time > time) return;
        const papers = readPapers(row.papers);
        if (papers) return { time:row.time, papers };
      });
      if (stored && (!previous || previous.time <= stored.time)) {
        remember(key, stored);
        return stored;
      }
      if (!freshOnly && previous && fresh(previous.time, now, DAY)) return previous;
    },
    put(query, {time, papers}) {
      if (!fresh(time, Date.now(), DAY) || !Array.isArray(papers)) return false;
      const key = digest(query);
      const results = papers.map(publicResult).filter(Boolean);
      if (papers.length && !results.length) return false;
      remember(key, {time, papers:results});
      const data = JSON.stringify(results);
      return access(true, db => {
        // A successful empty response supersedes an earlier nonempty search.
        if (!results.length || results.length > 15 || Buffer.byteLength(data) > MAX_BYTES) {
          db.prepare('DELETE FROM searches WHERE digest = ?').run(key);
          return false;
        }
        db.exec('BEGIN IMMEDIATE');
        db.prepare('INSERT OR REPLACE INTO searches (digest,time,papers) VALUES (?,?,?)').run(key,time,data);
        db.prepare('DELETE FROM searches WHERE rowid IN (SELECT rowid FROM searches ORDER BY time DESC, rowid DESC LIMIT -1 OFFSET ?)')
          .run(LIMIT);
        db.exec('COMMIT');
        return true;
      }) ?? false;
    },
  };
}
