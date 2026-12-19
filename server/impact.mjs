import { createHash } from 'node:crypto';
import { ApiError } from './network.mjs';
import { impactModel as model, impactTarget, predictImpact } from './naip.mjs';
import { searchScoreCache, searchScoreKey } from './search-score-cache.mjs';

const pending = new WeakSet();
const changed = () => new ApiError('This paper changed. Refresh and review the title and abstract again.', 409);

function normalize(value) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"').replace(/[‐‑‒–—−]/g, '-').replace(/\s+/g, ' ').trim() : '';
}

function unavailable(paper, title, abstract) {
  // Legacy PDF and webpage imports can contain the start of the body in the
  // abstract field. Only send these when extraction confirmed a real abstract.
  if (paper.abstractIsExcerpt || (['pdf', 'web'].includes(paper.source) && paper.abstractIsExcerpt !== false)) return 'excerpt';
  if (!title) return 'title';
  if (!abstract) return 'abstract';
  // The v1 context has 8192 tokens. Bound ASCII input, leaving room for the template.
  if (title.length + abstract.length > 8000) return 'length';
  if ([title, abstract].some(s => /[^ -~]/.test(s) || !/[a-z]/i.test(s))) return 'language';
  if (title.split(' ').length < 3) return 'title';
  if (abstract.split(' ').length < 50) return 'abstract';
}

export function impactSource(paper) {
  const title = normalize(paper.title), abstract = normalize(paper.abstract);
  const target = impactTarget();
  const binding = [model, 'v1', title, abstract];
  if (target.kind !== 'space') binding.push(target.url || 'invalid');
  const revision = createHash('sha256').update(JSON.stringify(binding)).digest('hex');
  const reason = target.kind === 'invalid' ? 'configuration' : unavailable(paper, title, abstract);
  return { title, abstract, revision, reason, target };
}

function cachedImpact(paper, revision) {
  const cache = paper.impactCache;
  if (!cache || pending.has(cache) || cache.revision !== revision || cache.model !== model) return;
  const { score, rawScore, createdAt } = cache;
  if (!Number.isFinite(rawScore) || !Number.isFinite(score) || score < 0 || score > 1 ||
      typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) return;
  return { score, rawScore, model, createdAt };
}

export function impactFields(paper) {
  const { revision, reason, target } = impactSource(paper);
  const result = { impactRevision: revision };
  if (target.kind === 'api') result.impactOrigin = target.origin;
  if (reason) result.impactUnavailable = reason;
  else {
    const impact = cachedImpact(paper, revision);
    if (impact) result.impact = impact;
  }
  return result;
}

function providerError(error) {
  if (error.code === 'IMPACT_ABORTED') return new ApiError('Impact prediction cancelled.', 499);
  if (error.code === 'IMPACT_TIMEOUT') return new ApiError('NAIP timed out. Try again later.', 504);
  if ([401, 403].includes(error.status)) return new ApiError('Check the credentials of the configured NAIP service.', 503);
  if (error.status === 429) return new ApiError('NAIP rate limit reached. Try again later.', 429);
  if (error.code === 'IMPACT_INVALID_RESPONSE') return new ApiError('NAIP returned an invalid score.', 502);
  return new ApiError('NAIP is unavailable. Try again later.', 502);
}

export function searchScoring(target = impactTarget()) {
  return {
    versions: target.kind === 'space' ? ['v2.1', 'v1'] : target.kind === 'api' ? ['v1'] : [],
    origin: target.origin || '',
  };
}

export function registerImpactRoutes(app, { store, wrap, paperById, fetchImpl, getSearchPaper }) {
  const jobs = new Map();
  const searchCache = searchScoreCache(store.directory);
  // Quality is never attached to the v1 paper or exported on import.
  const qualityScores = new WeakMap();
  const validRevision = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  app.post('/api/papers/:id/impact', wrap(async ({params: {id}, body}, response) => {
    if (body?.consent !== true || !validRevision(body.revision) ||
        Object.keys(body).some(key => !['consent', 'revision'].includes(key)))
      throw new ApiError('Provide consent: true and the current impact revision.');
    const local = store.paper(id);
    const searchPaper = () => id.startsWith('arxiv:') && getSearchPaper?.(id, body.revision);
    const paper = local || searchPaper() || paperById(id);
    return score(paper, body, response, local ? () => store.paper(id) : searchPaper, !!local);
  }));

  app.post('/api/search/score', wrap(async ({body}, response) => {
    if (typeof body?.id !== 'string' || !body.id.startsWith('arxiv:') || !validRevision(body.revision) ||
        !['v1', 'v2.1'].includes(body.version) || Object.keys(body).some(k => !['id','revision','version'].includes(k)))
      throw new ApiError('Provide an arXiv search ID, its revision and a supported score version.');
    // Never resolve this ID via the library. Even when a result card shows a
    // saved copy, the only text allowed for automatic scoring is from arXiv.
    const current = () => getSearchPaper(body.id, body.revision);
    const paper = current();
    if (!paper?.remote || paper.source !== 'arxiv' || paper.id !== body.id)
      throw new ApiError('Search result unavailable. Refresh the search.', 404);
    return score(paper, body, response, current, false);
  }));

  async function score(paper, body, response, currentPaper, local) {
    const version = body.version || 'v1';
    const quality = version === 'v2.1';
    const source = impactSource(paper);
    if (source.revision !== body.revision) throw changed();
    if (source.reason === 'configuration') throw new ApiError('Invalid NAIP API configuration.', 503);
    if (!searchScoring(source.target).versions.includes(version)) throw new ApiError('Score version unavailable for this service.', 422);
    if (source.reason) throw new ApiError('NAIP requires an English title and full abstract within the input limits.', 422);
    const send = (impact, cached) => response.json(body.version
      ? { score: impact.score, rawScore: impact.rawScore, version, cached }
      : { impact, cached });
    const cached = quality ? qualityScores.get(paper) : cachedImpact(paper, source.revision);
    if (cached) return send(cached, true);
    // Never use a digest alone to authorize a lookup. Only an active public
    // selection with validated content and destination can reach this cache.
    const digest = !local && paper.remote && paper.source === 'arxiv'
      ? searchScoreKey(model, version, source) : null;
    if (digest) {
      const hit = searchCache.get(digest);
      if (hit) {
        if (quality) {
          qualityScores.set(paper, hit);
          return send(hit, true);
        }
        const impact = { ...hit, model };
        paper.impactCache = { ...impact, revision: source.revision };
        return send(impact, true);
      }
    }

    function checkSource() {
      const current = currentPaper();
      if (paper !== current) throw changed();
      const { revision, reason } = impactSource(current);
      if (reason || revision !== source.revision) throw changed();
    }

    async function run(signal) {
      const scores = await predictImpact(source, { fetchImpl, signal, version }).catch(error => { throw providerError(error); });
      if (signal.aborted) throw new ApiError('Impact prediction cancelled.', 499);
      checkSource();
      const createdAt = new Date().toISOString();
      if (digest) searchCache.put(digest, { ...scores, createdAt });
      if (quality) {
        qualityScores.set(paper, scores);
        return scores;
      }
      const impact = { ...scores, model, createdAt };
      const previous = paper.impactCache, entry = { revision: source.revision, ...impact };
      paper.impactCache = entry;
      if (local) {
        pending.add(entry);
        try { await store.save(); }
        catch {
          if (paper.impactCache === entry) {
            if (previous === undefined) delete paper.impactCache;
            else paper.impactCache = previous;
          }
          throw new ApiError('Could not save the impact score.', 500);
        } finally { pending.delete(entry); }
        checkSource();
      }
      return impact;
    }

    // Requests for one paper share the prediction, including its atomic save.
    // Disconnecting one client must not cancel another client's request.
    const key = quality ? 'v2.1/' + paper.id + '/' + source.revision : paper;
    let job = jobs.get(key);
    if (job && job.revision !== source.revision) throw changed();
    if (!job) {
      if (jobs.size >= 2) throw new ApiError('Too many impact predictions. Try again shortly.', 429);
      const controller = new AbortController();
      job = { controller, revision: source.revision, clients: 0 };
      job.promise = run(controller.signal).finally(() => { if (jobs.get(key) === job) jobs.delete(key); });
      jobs.set(key, job);
    }
    job.clients++;
    const close = () => {
      if (!response.writableEnded && --job.clients === 0) {
        job.controller.abort();
        if (jobs.get(key) === job) jobs.delete(key);
      }
    };
    response.once('close', close);
    try {
      const impact = await job.promise;
      if (!response.destroyed) send(impact, false);
    } finally { response.off('close', close); }
  }

  // A quota error on an uncached result must not hide scores further down.
  return function cachedSearchScores(paper) {
    if (!paper.remote || paper.source !== 'arxiv') return;
    const source = impactSource(paper);
    if (source.reason) return;
    const scores = {};
    for (const version of searchScoring(source.target).versions) {
      const memory = version === 'v1' ? cachedImpact(paper, source.revision) : qualityScores.get(paper);
      const hit = memory || searchCache.get(searchScoreKey(model, version, source));
      if (hit) scores[version] = { score: hit.score, rawScore: hit.rawScore };
    }
    return Object.keys(scores).length ? scores : undefined;
  };
}
