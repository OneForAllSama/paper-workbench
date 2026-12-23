import { impactFields } from './impact.mjs';
import {DEFAULT_ASSISTANT_PREFERENCES} from '../shared/assistant-prompts.mjs';
import {defaultCollections} from './collections.mjs';
import { DEFAULT_CONTEXT_CHARS, MIN_CONTEXT_CHARS, MAX_CONTEXT_CHARS, DEFAULT_OUTPUT_TOKENS } from '../shared/model-limits.mjs';
import { mkdir, readFile, chmod } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readingState, readingDerivationRevision } from "./reading.mjs";
import { currentVisualEvidence, visualEvidenceMatches } from "./vision.mjs";
import { usableInteractiveTranslation, INTERACTIVE_TRANSLATION_INCOMPLETE } from "./interactive.mjs";
import { captionSources, usableFigureCaptions, CAPTION_TRANSLATION_INCOMPLETE } from "./captions.mjs";
import { usableTranslationBindings } from "./translation-bindings.mjs";
import { recommendationSourceRevision } from './recommendation-source.mjs';

export const defaultSettings = {
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4.1-mini",
  apiKey: "",
  extraBody: {},
  contextChars: DEFAULT_CONTEXT_CHARS,
  maxOutputTokens: DEFAULT_OUTPUT_TOKENS,
  requestTimeoutSeconds: 90,
};

// Keep the active profile mirrored at top level for older clients and callers.
export function normalizeProfiles(settings = defaultSettings) {
  const { profiles: existing, activeProfileId, vision, recommendations, assistant, disabledProfiles = [], ...legacy } = settings;
  const profiles =
    Array.isArray(existing) && existing.length
      ? existing
      : [
          {
            ...defaultSettings,
            ...legacy,
            id: "default",
            name: "Default API",
            models: [legacy.model || defaultSettings.model],
          },
        ];
  for (const profile of profiles) {
    profile.maxOutputTokens ??= DEFAULT_OUTPUT_TOKENS;
    profile.modelCapabilities = Object.fromEntries((profile.models || [profile.model]).map(model => [model, profile.modelCapabilities?.[model] === "vision" ? "vision" : "text"]));
    profile.requestTimeoutSeconds ??= defaultSettings.requestTimeoutSeconds;
  }
  const active =
    profiles.find((profile) => profile.id === activeProfileId) || profiles[0];
  return { ...active, profiles, disabledProfiles, assistant: assistant || structuredClone(DEFAULT_ASSISTANT_PREFERENCES), activeProfileId: active.id, vision: vision || { enabled: false }, recommendations: recommendations || { enabled: false, profileId: '', model: '' } };
}

function isLocalBaseUrl(value) {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

const ROW_TABLES = [
  { key: "conversations", table: "conversations", extraCols: ["paper_id"], extraVal: (row) => [row.paperId ?? null] },
  { key: "chats", table: "chats", extraCols: ["conversation_id", "paper_id"], extraVal: (row) => [row.conversationId ?? null, row.paperId ?? null] },
  { key: "annotations", table: "annotations", extraCols: ["paper_id"], extraVal: (row) => [row.paperId ?? null] },
  { key: "activities", table: "activities", extraCols: ["paper_id"], extraVal: (row) => [row.paperId ?? null] },
  { key: "collections", table: "collections", extraCols: [], extraVal: () => [] },
];

export class Store {
  constructor(directory, { onChange } = {}) {
    this.directory = directory;
    this.file = path.join(directory, "store.sqlite");
    this.legacyFile = path.join(directory, "store.json");
    this.onChange = onChange;
    this.queue = Promise.resolve();
    this.db = null;
    this._rowKeys = new WeakMap();
    this._snapshots = {
      settings: null,
      activeConversations: null,
      papers: new Map(),
      paperPages: new Map(),
      conversations: new Map(),
      chats: new Map(),
      annotations: new Map(),
      activities: new Map(),
      collections: new Map(),
    };
  }
  _keyOf(row) {
    if (typeof row?.id === "string" && row.id) return row.id;
    let synthetic = this._rowKeys.get(row);
    if (!synthetic) {
      synthetic = `row:${randomUUID()}`;
      this._rowKeys.set(row, synthetic);
    }
    return synthetic;
  }
  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS papers (
        id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS paper_pages (
        paper_id TEXT PRIMARY KEY,
        text TEXT,
        pages TEXT
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        paper_id TEXT,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        conversation_id TEXT,
        paper_id TEXT,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS annotations (
        id TEXT PRIMARY KEY,
        paper_id TEXT,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activities (
        id TEXT PRIMARY KEY,
        paper_id TEXT,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collections (
        id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chats_conv ON chats(conversation_id, position);
      CREATE INDEX IF NOT EXISTS idx_chats_paper ON chats(paper_id, position);
      CREATE INDEX IF NOT EXISTS idx_annotations_paper ON annotations(paper_id, position);
      CREATE INDEX IF NOT EXISTS idx_activities_paper ON activities(paper_id, position);
      CREATE INDEX IF NOT EXISTS idx_conversations_paper ON conversations(paper_id, position);
    `);
  }
  _hydrateData(raw) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.papers) || !Array.isArray(raw.chats)) {
      throw new Error("Invalid data schema");
    }
    const data = raw;
    data.settings = normalizeProfiles({
      ...defaultSettings,
      ...data.settings,
    });
    if (!Array.isArray(data.conversations)) {
      data.conversations = [];
      data.activeConversations = {};
      const groups = new Map();
      for (const message of data.chats) {
        const key = message.paperId ? `paper:${message.paperId}` : "global";
        let conversation = groups.get(key);
        if (!conversation) {
          conversation = {
            id: randomUUID(),
            paperId: message.paperId || null,
            title: String(message.content || "").slice(0, 80),
            createdAt: message.createdAt || new Date().toISOString(),
            updatedAt: message.createdAt || new Date().toISOString(),
          };
          groups.set(key, conversation);
          data.conversations.push(conversation);
          data.activeConversations[key] = conversation.id;
        }
        message.conversationId = conversation.id;
        conversation.updatedAt = message.createdAt || conversation.updatedAt;
      }
      data.version = 3;
    }
    data.version = 3;
    data.activeConversations ||= {};
    data.annotations ||= [];
    data.activities ||= [];
    data.collections ||= defaultCollections();
    for (const conversation of data.conversations) conversation.kind ||= "question";
    return data;
  }
  _loadFromSqlite() {
    const metaRows = this.db.prepare("SELECT key, value FROM meta").all();
    if (!metaRows.length) return null;
    const meta = Object.fromEntries(metaRows.map((row) => [row.key, row.value]));
    // Older payloads may lack an ID. Preserve their actual SQLite key across
    // restarts so edits and deletes address the original row, even after reordering.
    const decodeRow = ({ id, payload }) => {
      const row = JSON.parse(payload);
      if (!row.id || typeof row.id !== "string") this._rowKeys.set(row, id);
      return row;
    };
    // node:sqlite can truncate TEXT at an embedded NUL in extracted PDF text.
    // Read the original UTF-8 bytes, including any text after that character.
    const pagesByPaper = new Map(
      this.db
        .prepare("SELECT paper_id, CAST(text AS BLOB) AS text, pages FROM paper_pages")
        .all()
        .map((row) => [row.paper_id, row]),
    );
    const papers = this.db
      .prepare("SELECT id, payload FROM papers ORDER BY position ASC")
      .all()
      .map((row) => {
        const paper = decodeRow(row);
        const body = pagesByPaper.get(row.id);
        if (body) {
          if (body.text !== null) paper.text = Buffer.from(body.text.buffer, body.text.byteOffset, body.text.byteLength).toString("utf8");
          if (body.pages !== null) paper.pages = JSON.parse(body.pages);
        }
        return paper;
      });
    const readTable = (table) =>
      this.db
        .prepare(`SELECT id, payload FROM ${table} ORDER BY position ASC`)
        .all()
        .map(decodeRow);
    const data = this._hydrateData({
      version: Number(meta.schema_version || 3),
      papers,
      conversations: readTable("conversations"),
      chats: readTable("chats"),
      annotations: readTable("annotations"),
      activities: readTable("activities"),
      collections: readTable("collections"),
      activeConversations: meta.activeConversations ? JSON.parse(meta.activeConversations) : {},
      settings: meta.settings ? JSON.parse(meta.settings) : defaultSettings,
    });
    this._recordBaselineSnapshots(data);
    return data;
  }
  _captureSnapshot() {
    const settings = JSON.stringify(this.data.settings);
    const activeConversations = JSON.stringify(this.data.activeConversations || {});
    const papers = new Map();
    const paperPages = new Map();
    for (let position = 0; position < this.data.papers.length; position++) {
      const paper = this.data.papers[position];
      const key = this._keyOf(paper);
      const { text, pages, ...meta } = paper;
      papers.set(key, { position, payload: JSON.stringify(meta) });
      const pagesJson = pages === undefined ? null : JSON.stringify(pages);
      const textVal = text === undefined ? null : text;
      paperPages.set(key, {
        text: textVal,
        pages: pagesJson,
        fingerprint: `${textVal === null ? "N" : textVal.length}:${pagesJson === null ? "N" : pagesJson.length}:${contentHash(`${textVal ?? ""}\0${pagesJson ?? ""}`)}`,
      });
    }
    const tables = {};
    for (const def of ROW_TABLES) {
      const map = new Map();
      const rows = this.data[def.key] || [];
      for (let position = 0; position < rows.length; position++) {
        const row = rows[position];
        const key = this._keyOf(row);
        map.set(key, {
          position,
          payload: JSON.stringify(row),
          extras: def.extraVal(row),
          paperId: row.paperId ?? null,
        });
      }
      tables[def.key] = map;
    }
    return { settings, activeConversations, papers, paperPages, tables };
  }
  _recordBaselineSnapshots(data) {
    this.data = data;
    const snap = this._captureSnapshot();
    this._snapshots.settings = snap.settings;
    this._snapshots.activeConversations = snap.activeConversations;
    this._snapshots.papers = new Map([...snap.papers].map(([k, v]) => [k, `${v.position}:${v.payload}`]));
    this._snapshots.paperPages = new Map([...snap.paperPages].map(([k, v]) => [k, v.fingerprint]));
    for (const def of ROW_TABLES) {
      this._snapshots[def.key] = new Map([...snap.tables[def.key]].map(([k, v]) => [k, `${v.position}:${v.payload}`]));
    }
  }
  _commitSnapshot(snap) {
    const scopes = new Set();
    const paperIds = new Set();
    const upsertMeta = this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    const upsertPaper = this.db.prepare("INSERT OR REPLACE INTO papers (id, position, payload) VALUES (?, ?, ?)");
    const deletePaper = this.db.prepare("DELETE FROM papers WHERE id = ?");
    const upsertPages = this.db.prepare("INSERT OR REPLACE INTO paper_pages (paper_id, text, pages) VALUES (?, ?, ?)");
    const deletePages = this.db.prepare("DELETE FROM paper_pages WHERE paper_id = ?");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      upsertMeta.run("schema_version", "3");
      if (snap.settings !== this._snapshots.settings) {
        upsertMeta.run("settings", snap.settings);
        scopes.add("settings");
      }
      if (snap.activeConversations !== this._snapshots.activeConversations) {
        upsertMeta.run("activeConversations", snap.activeConversations);
        scopes.add("chats");
      }

      // Sync papers metadata
      const nextPapersSnap = new Map();
      for (const [id, entry] of snap.papers) {
        const encoded = `${entry.position}:${entry.payload}`;
        nextPapersSnap.set(id, encoded);
        if (this._snapshots.papers.get(id) !== encoded) {
          upsertPaper.run(id, entry.position, entry.payload);
          scopes.add("papers");
          paperIds.add(id);
        }
      }
      for (const id of this._snapshots.papers.keys()) {
        if (!nextPapersSnap.has(id)) {
          deletePaper.run(id);
          scopes.add("papers");
          paperIds.add(id);
        }
      }

      // Sync paper_pages (rarely mutates after import)
      const nextPagesSnap = new Map();
      for (const [id, entry] of snap.paperPages) {
        nextPagesSnap.set(id, entry.fingerprint);
        if (this._snapshots.paperPages.get(id) !== entry.fingerprint) {
          upsertPages.run(id, entry.text, entry.pages);
          scopes.add("papers");
          paperIds.add(id);
        }
      }
      for (const id of this._snapshots.paperPages.keys()) {
        if (!nextPagesSnap.has(id)) {
          deletePages.run(id);
          scopes.add("papers");
          paperIds.add(id);
        }
      }

      // Sync normalized entity tables
      const nextTableSnaps = {};
      for (const def of ROW_TABLES) {
        const prevMap = this._snapshots[def.key];
        const nextMap = new Map();
        const cols = ["id", ...def.extraCols, "position", "payload"];
        const placeholders = cols.map(() => "?").join(", ");
        const upsert = this.db.prepare(`INSERT OR REPLACE INTO ${def.table} (${cols.join(", ")}) VALUES (${placeholders})`);
        const remove = this.db.prepare(`DELETE FROM ${def.table} WHERE id = ?`);
        for (const [id, entry] of snap.tables[def.key]) {
          const encoded = `${entry.position}:${entry.payload}`;
          nextMap.set(id, encoded);
          if (prevMap.get(id) !== encoded) {
            upsert.run(id, ...entry.extras, entry.position, entry.payload);
            scopes.add(def.key === "conversations" ? "chats" : def.key);
            if (entry.paperId) paperIds.add(entry.paperId);
          }
        }
        for (const id of prevMap.keys()) {
          if (!nextMap.has(id)) {
            remove.run(id);
            scopes.add(def.key === "conversations" ? "chats" : def.key);
          }
        }
        nextTableSnaps[def.key] = nextMap;
      }

      this.db.exec("COMMIT");
      this._snapshots.settings = snap.settings;
      this._snapshots.activeConversations = snap.activeConversations;
      this._snapshots.papers = nextPapersSnap;
      this._snapshots.paperPages = nextPagesSnap;
      for (const def of ROW_TABLES) {
        this._snapshots[def.key] = nextTableSnaps[def.key];
      }
      return { scopes: [...scopes], paperIds: [...paperIds] };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* Already rolled back */ }
      throw error;
    }
  }
  async init() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const hasSqlite = existsSync(this.file);
    try {
      this.db = new DatabaseSync(this.file);
      this._initSchema();
      await chmod(this.file, 0o600).catch(() => {});
    } catch {
      throw new Error(
        "Cannot open local SQLite data store. Preserve store.sqlite and restore a valid backup.",
      );
    }
    const loaded = hasSqlite ? this._loadFromSqlite() : null;
    if (loaded) {
      this.data = loaded;
      return this;
    }
    // Seamless lossless migration from legacy store.json if present.
    try {
      const legacy = JSON.parse(await readFile(this.legacyFile, "utf8"));
      this.data = this._hydrateData(legacy);
      await this.save();
      return this;
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.close();
        throw new Error(
          "Cannot read local data store. Preserve store.json and restore a valid backup.",
        );
      }
    }
    this.data = {
      version: 3,
      papers: [],
      chats: [],
      conversations: [],
      activeConversations: {},
      annotations: [],
      activities: [],
      collections: defaultCollections(),
      settings: normalizeProfiles(defaultSettings),
    };
    await this.save();
    return this;
  }
  save() {
    // Capture serialized state synchronously before queuing to prevent torn writes.
    const snap = this._captureSnapshot();
    this.queue = this.queue
      .catch(() => {})
      .then(async () => {
        if (!this.db) throw new Error("Local data store is closed.");
        const change = this._commitSnapshot(snap);
        await chmod(this.file, 0o600).catch(() => {});
        if (change.scopes.length) {
          this.onChange?.(change);
        }
      });
    return this.queue;
  }
  close() {
    if (this.db) {
      try { this.db.close(); } catch { /* Ignore close errors */ }
      this.db = null;
    }
  }
  paper(id) {
    return this.data.papers.find((paper) => paper.id === id);
  }
  publicSettings() {
    const sanitize = (profile) => {
      const { apiKey, profiles: _profiles, disabledProfiles: _disabledProfiles, ...settings } = profile;
      const local = isLocalBaseUrl(settings.baseUrl);
      return {
        ...settings,
        apiKeyConfigured: Boolean(apiKey),
        modelConfigured: Boolean(apiKey) || local,
      };
    };
    return {
      ...sanitize(this.data.settings),
      profiles: this.data.settings.profiles.map(sanitize),
      disabledProfiles: (this.data.settings.disabledProfiles || []).map(sanitize),
    };
  }
}

export function discoverFigures(paper) {
  if (!paper.filePath || !paper.pages?.length) return [];
  const seen = new Set();
  const figures = [];
  for (const page of paper.pages) {
    // Only caption-like line starts count. Prose such as "Figure 2 illustrates"
    // is a reference to another page, not evidence that this page holds a figure.
    const captions = page.text.matchAll(
      /^[ \t]*(?:Figure|Fig\.|图)[ \t]*([A-Z]?\d+(?:\.\d+)?)[ \t]*[:：.][ \t]*([^\r\n]{4,350})/gim,
    );
    for (const match of captions) {
      const number = match[1].toLowerCase();
      if (seen.has(number)) continue;
      seen.add(number);
      figures.push({
        id: `source-figure-${number.replaceAll(".", "-")}`,
        page: page.number,
        caption: match[0].trim(),
        kind: "page-preview",
        source: { kind: "extracted" },
      });
      if (figures.length === 6) return figures;
    }
  }
  return figures;
}

export function contentHash(text) {
  return createHash("sha256")
    .update(text || "")
    .digest("hex");
}

/** Filter invalid legacy display blocks without mutating or discarding stored history. */
export function publicReadingTranslation(translation, original, { language, pageCount, figures = [] } = {}) {
  if (!translation || !original) return translation;
  const result = { ...translation };
  // Preserve historical bytes, but never offer a broken quote/figure binding
  // or a sentinel response as a completed translated article.
  if (typeof original.markdown === "string" && !usableTranslationBindings(original.markdown, translation.markdown))
    result.stale = true;
  const boundFigures = original.figures || figures;
  if (original.interactive) {
    if (usableInteractiveTranslation(translation.interactive, original.interactive, {
      language, pageCount, figures: boundFigures,
    })) {
      delete result.interactiveTranslationError;
    } else {
      delete result.interactive;
      result.interactiveTranslationError = typeof translation.interactiveTranslationError === "string"
        ? translation.interactiveTranslationError.slice(0, 1000) : INTERACTIVE_TRANSLATION_INCOMPLETE;
    }
  }
  if (captionSources(boundFigures).length) {
    if (usableFigureCaptions(translation, boundFigures, { language })) delete result.captionTranslationError;
    else {
      delete result.figureCaptions;
      delete result.figureCaptionsSourceHash;
      result.captionTranslationError = typeof translation.captionTranslationError === "string"
        ? translation.captionTranslationError.slice(0, 1000) : CAPTION_TRANSLATION_INCOMPLETE;
    }
  } else {
    delete result.figureCaptions;
    delete result.figureCaptionsSourceHash;
    delete result.captionTranslationError;
  }
  return result;
}

export function publicPaper(paper, full = true) {
  const { filePath, recommendationCache: _recommendationCache, impactCache: _impactCache,
    impact: _impact, impactRevision: _revision, impactOrigin: _origin, impactUnavailable: _unavailable, ...result } = paper;
  Object.assign(result, impactFields(paper));
  result.institutions = paper.institutions || [];
  result.recommendationSourceRevision = recommendationSourceRevision(paper);
  Object.assign(result, readingState(paper));
  result.readingVersions = result.readingVersions.map(version => ({ ...version,
    figures: version.figures || paper.figures || [],
    derivationRevision: readingDerivationRevision(paper, version),
    translations: Object.fromEntries(Object.entries(version.translations || {}).map(([language, translation]) => [
      language, publicReadingTranslation(translation, version, { language, pageCount: paper.pages?.length, figures: paper.figures }),
    ])),
  }));
  if (paper.visualEvidence) {
    // Determine eligibility before a consumer narrows the paper to some pages.
    // A later excluded/stale observation must still supersede an older one.
    const eligible = new Set(currentVisualEvidence(paper));
    result.visualEvidence = paper.visualEvidence.map(evidence => ({
      ...evidence, stale: !visualEvidenceMatches(paper, evidence),
      eligibleForContext: eligible.has(evidence),
    }));
  }
  if (filePath) {
    result.hasPdf = true;
    result.localPdfUrl = `/api/papers/${encodeURIComponent(paper.id)}/file`;
    // Recompute old automatic candidates after parser improvements; preserve
    // manually supplied/agent crops and deliberate empty figure arrays.
    result.figures =
      paper.figures?.length &&
      paper.figures.every((figure) => figure.source?.kind === "extracted")
        ? discoverFigures(paper)
        : (paper.figures ?? discoverFigures(paper));
  }
  if (paper.translations) {
    result.translations = Object.fromEntries(
      Object.entries(paper.translations).map(([language, targets]) => [
        language,
        Object.fromEntries(
          Object.entries(targets).map(([target, translation]) => {
            const source =
              target === "abstract" ? paper.abstract : paper[target]?.markdown;
            const updatedAt =
              target === "abstract"
                ? paper.createdAt
                : paper[target]?.createdAt;
            return [
              target,
              {
                ...publicReadingTranslation(translation, paper[target], { language, pageCount: paper.pages?.length, figures: paper.figures }),
                stale: Boolean(translation.stale) || !usableTranslationBindings(source, translation.markdown) || (translation.sourceHash
                  ? translation.sourceHash !== contentHash(source)
                  : translation.sourceUpdatedAt !== updatedAt),
              },
            ];
          }),
        ),
      ]),
    );
  }
  if (!full) {
    delete result.text;
    delete result.pages;
  }
  return result;
}
