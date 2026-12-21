import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { Store, defaultSettings } from '../server/storage.mjs';
import { createApp } from '../server/index.mjs';
import { createWorkspaceBackup, parseWorkspaceBackup, restoreWorkspaceBackup } from '../server/workspace-backup.mjs';
import { readModelStream } from '../server/model-stream.mjs';
import { callModel, listProviderModels, validateSettings } from '../server/models.mjs';
import { isPublicAddress, validatePublicUrl } from '../server/network.mjs';
import * as diagnostics from '../shared/connection-diagnostic.mjs';
import * as limits from '../shared/model-limits.mjs';

const require = createRequire(import.meta.url);

function tempDir(prefix = 'pw-core-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function loadTs(relPath, customRequire = () => ({})) {
  const code = ts.transpileModule(
    fs.readFileSync(new URL(`../src/${relPath}`, import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const ctx = { exports: {}, require: customRequire, URL, URLSearchParams, Map, Set, Date, setTimeout, clearTimeout };
  vm.runInNewContext(code, ctx);
  return ctx.exports;
}

test('SQLite store migrates legacy store.json losslessly and persists incremental changes', async () => {
  const dir = tempDir();
  try {
    const legacy = {
      version: 3,
      settings: { ...defaultSettings, model: 'gpt-5-mini' },
      papers: [
        {
          id: 'p-1',
          title: 'Attention Is All You Need',
          authors: ['Vaswani'],
          abstract: 'We propose a new simple network architecture.',
          text: 'Full text\0with embedded NUL and 中文',
          pages: [{ number: 1, text: 'Page 1 body' }, { number: 2, text: 'Page 2 body' }],
          tags: [],
          pageCount: 2,
          source: 'arxiv',
          url: 'https://arxiv.org/abs/1706.03762',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      conversations: [{ id: 'c-1', paperId: 'p-1', title: 'Init', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      activeConversations: { 'paper:p-1': 'c-1' },
      chats: [{ id: 'm-1', paperId: 'p-1', conversationId: 'c-1', role: 'user', content: 'Hello', createdAt: '2026-01-01T00:00:00.000Z' }],
      annotations: [{ id: 'a-1', paperId: 'p-1', kind: 'highlight', page: 1, quote: 'network', body: '', color: 'yellow', tags: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      activities: [],
      collections: [{ id: 'status-reading', name: 'Reading', kind: 'status', status: 'reading', parentId: null, paperIds: ['p-1'], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
    };
    fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify(legacy));
    const events = [];
    const store = await new Store(dir, { onChange: (ev) => events.push(ev) }).init();
    assert.ok(fs.existsSync(path.join(dir, 'store.sqlite')), 'Creates store.sqlite');
    assert.equal(store.paper('p-1')?.pages.length, 2);

    store.paper('p-1').favorite = true;
    await store.save();
    assert.ok(events.some((e) => e.scopes?.includes('papers') && e.paperIds?.includes('p-1')));
    store.close();

    const reopened = await new Store(dir).init();
    assert.equal(reopened.paper('p-1')?.favorite, true);
    assert.equal(reopened.paper('p-1')?.text, legacy.papers[0].text);
    assert.equal(reopened.paper('p-1')?.pages[1]?.text, 'Page 2 body');
    assert.equal(reopened.data.chats[0]?.content, 'Hello');
    assert.equal(reopened.data.annotations[0]?.quote, 'network');
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SSE /api/events streams live invalidation on server mutations', async () => {
  const dir = tempDir();
  const app = await createApp({ dataDir: dir });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const controller = new AbortController();
  try {
    const res = await fetch(`${base}/api/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readEvent = async () => {
      while (true) {
        const idx = buffer.indexOf('\n\n');
        if (idx >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'));
          if (dataLine) return JSON.parse(dataLine.slice(5).trim());
        }
        const { done, value } = await reader.read();
        if (done) throw new Error('Stream ended unexpectedly');
        buffer += decoder.decode(value, { stream: true });
      }
    };
    const first = await readEvent();
    assert.equal(first.type, 'connected');

    const createRes = await fetch(`${base}/api/collections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'SSE Test Folder' }),
    });
    assert.equal(createRes.status, 200);

    const change = await readEvent();
    assert.equal(change.type, 'change');
    assert.ok(change.scopes?.includes('collections'));
  } finally {
    controller.abort();
    app.locals.events?.close();
    app.locals.store?.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listProviderModels discovers OpenAI & Anthropic models without requiring a prefilled model ID and isolates keys by origin', async () => {
  const seen = [];
  const saved = validateSettings({
    profiles: [{ id: 'p1', name: 'P1', provider: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-saved', model: 'm1', models: ['m1'] }],
    activeProfileId: 'p1',
  }, defaultSettings);

  const openaiResult = await listProviderModels(
    { id: 'p1', provider: 'openai', baseUrl: 'https://api.example.com/v1' },
    saved,
    {
      fetchImpl: async (url, opts) => {
        seen.push({ url, headers: opts.headers });
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5-mini' }, { id: 'gpt-5' }] }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  );
  assert.deepEqual(openaiResult.models, ['gpt-5-mini', 'gpt-5']);
  assert.equal(seen[0].url, 'https://api.example.com/v1/models');
  assert.equal(seen[0].headers.Authorization, 'Bearer sk-saved');

  // Changing origin must NOT leak saved key
  await assert.rejects(
    () => listProviderModels({ id: 'p1', provider: 'openai', baseUrl: 'https://other.example.com/v1' }, saved),
    /API key/i,
  );

  // Anthropic discovery works with no model filled
  const antResult = await listProviderModels(
    { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-1' },
    saved,
    {
      fetchImpl: async (url, opts) => {
        seen.push({ url, headers: opts.headers });
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  );
  assert.deepEqual(antResult.models, ['claude-sonnet-4-5']);
  assert.equal(seen[1].url, 'https://api.anthropic.com/v1/models?limit=100');
  assert.equal(seen[1].headers['x-api-key'], 'sk-ant-1');
});

test('SettingsDialog discovers and picks available models without manual model entry', async () => {
  const dom = new JSDOM('<div id="root"></div>');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import('react-dom/client');
  const code = ts.transpileModule(
    fs.readFileSync(new URL('../src/SettingsDialog.tsx', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const calls = [];
  const exports = {};
  const settings = {
    ...defaultSettings,
    profiles: [{ id: 'one', name: 'Local', provider: 'openai', baseUrl: 'http://localhost:9999/v1', model: '', models: [], apiKeyConfigured: false }],
    activeProfileId: 'one',
  };
  vm.runInNewContext(code, {
    exports,
    window: dom.window,
    document: dom.window.document,
    crypto: globalThis.crypto,
    require: (name) =>
      name.endsWith('.css') ? {}
      : name === './i18n' ? { t: (cn, en) => en || cn, useLocale: () => ({ locale: 'en' }) }
      : name === '../shared/connection-diagnostic.mjs' ? diagnostics
      : name === '../shared/model-limits.mjs' ? limits
      : name === './model-selection' ? { useModelSelection: () => ({ pending: false }), writeWorkspaceSettings: async (load, cb) => { cb(await load()); return { ok: true }; } }
      : name === './types' ? {
          api: async (route, opts) => {
            calls.push({ route, body: JSON.parse(opts.body) });
            if (route === '/settings/models') return { ok: true, models: ['model-alpha', 'model-beta'], total: 2 };
            if (route === '/settings/test') return { ok: true, message: 'Connection successful', model: 'model-alpha' };
            return validateSettings(JSON.parse(opts.body), settings);
          },
        }
      : require(name),
  });
  const root = createRoot(document.getElementById('root'));
  try {
    await act(async () => root.render(React.createElement(exports.default, { current: settings, onClose: () => {}, onSaved: () => {} })));
    const testBtn = document.querySelector('.settings-actions .soft-button');
    assert.equal(testBtn.disabled, false, 'Test connection works even when model field is blank');
    await act(async () => document.querySelector('.discover-models-button').click());
    assert.equal(calls[0].route, '/settings/models');
    assert.equal(document.querySelector('#model').value, 'model-alpha', 'First discovered model auto-selected');
    const chips = [...document.querySelectorAll('.discovered-model-option')];
    assert.equal(chips.length, 2);
    await act(async () => chips[1].click());
    assert.ok(document.querySelector('#models-list').value.includes('model-beta'), 'Clicking discovered chip adds model');
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('Backup preserves OpenReview queries, non-zh/en BCP 47 languages, and does not corrupt prose matching short IDs', async () => {
  const dirA = tempDir('pw-bk-a-');
  const dirB = tempDir('pw-bk-b-');
  try {
    const storeA = await new Store(dirA).init();
    storeA.data.papers.push({
      id: 'a',
      title: 'Paper a about a model',
      authors: ['Alice'],
      abstract: 'In a study, a method improves accuracy.',
      text: 'Body text with a token.',
      pages: [{ number: 1, text: 'Body text with a token.' }],
      tags: [],
      pageCount: 1,
      source: 'web',
      url: 'https://openreview.net/forum?id=abc123XYZ',
      createdAt: '2026-01-01T00:00:00.000Z',
      readingVersions: [
        {
          id: 'v1',
          style: 'quick',
          language: 'ja',
          markdown: '## 概要\n\nThis has a word a inside.',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      activeReadingId: 'v1',
    });
    await storeA.save();
    const backup = await createWorkspaceBackup(storeA);
    storeA.close();

    const parsed = await parseWorkspaceBackup(backup.buffer);
    const storeB = await new Store(dirB).init();
    storeB.data.papers.push({
      id: 'a',
      title: 'Existing paper',
      authors: [],
      abstract: 'Existing.',
      text: 'Existing.',
      pages: [{ number: 1, text: 'Existing.' }],
      tags: [],
      pageCount: 1,
      source: 'pdf',
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    await storeB.save();
    const summary = await restoreWorkspaceBackup(storeB, parsed);
    assert.equal(summary.restoredPaperIds.length, 1);
    const imported = storeB.data.papers.find((p) => p.title === 'Paper a about a model');
    assert.ok(imported);
    assert.notEqual(imported.id, 'a');
    assert.equal(imported.url, 'https://openreview.net/forum?id=abc123XYZ');
    assert.equal(imported.readingVersions[0].language, 'ja');
    assert.equal(imported.readingVersions[0].markdown, '## 概要\n\nThis has a word a inside.');
    storeB.close();
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Anthropic stream handles empty zero-arg tool_use delta and callModel merges consecutive user messages', async () => {
  const sse = [
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"list_figures","input":{}}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n');
  const res = new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  const parsed = await readModelStream(res, true, () => {}, () => {});
  assert.equal(parsed.content.length, 1);
  assert.equal(parsed.content[0].name, 'list_figures');
  assert.deepEqual(parsed.content[0].input, {});

  let sentBody;
  const settings = {
    ...defaultSettings,
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-20250514',
    apiKey: 'sk-ant-test',
  };
  await callModel(
    settings,
    [
      { role: 'system', content: 'S'.repeat(2500) },
      { role: 'user', content: 'First user turn' },
      { role: 'user', content: 'Second consecutive user turn' },
    ],
    {
      fetchImpl: async (_url, opts) => {
        sentBody = JSON.parse(opts.body);
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  );
  assert.equal(sentBody.messages.length, 1);
  assert.equal(sentBody.messages[0].content.length, 2);
  assert.ok(Array.isArray(sentBody.system) && sentBody.system[0].cache_control?.type === 'ephemeral');
});

test('Network SSRF guards and Demo section URL preservation work cleanly', async () => {
  assert.equal(isPublicAddress('fe80::1%en0'), false);
  assert.equal(isPublicAddress('192.0.0.5'), false);
  assert.equal(isPublicAddress('192.0.2.5'), false);
  assert.equal(isPublicAddress('192.0.78.24'), true);
  await assert.rejects(() => validatePublicUrl('http://localhost./api'), /local|private/i);

  const { readingSectionUrl } = loadTs('reading-sections.ts');
  assert.equal(
    readingSectionUrl('http://localhost:4318/zh/?demo=1&paper=demo-1', 'demo-1', 'v1', 2),
    'http://localhost:4318/zh/?demo=1&paper=demo-1#reading=v1&section=2',
  );
});

test('legacy messages keep their SQLite identity across edits, reordering and paper deletion', async t => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const legacy = {
    version: 2,
    papers: [{id: 'p', title: 'Paper', authors: [], tags: [], text: 'Text'}],
    conversations: [{id: 'c', paperId: 'p', title: 'Initial conversation'}],
    chats: [
      {role: 'user', paperId: 'p', conversationId: 'c', content: 'Original'},
      {role: 'assistant', paperId: 'p', conversationId: 'c', content: 'Answer'},
      {id: 'keep', role: 'user', paperId: null, content: 'Unrelated'},
    ],
  };
  const file = path.join(dir, 'store.json');
  fs.writeFileSync(file, JSON.stringify(legacy));
  const migrated = await new Store(dir).init();
  migrated.close();

  const edited = await new Store(dir).init();
  try {
    edited.data.chats[0].content = 'Edited';
    edited.data.chats.reverse();
    await edited.save();
  } finally { edited.close(); }

  const app = await createApp({dataDir: dir});
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    assert.deepEqual(app.locals.store.data.chats.map(m => m.content), ['Unrelated', 'Answer', 'Edited']);
    const result = await fetch('http://127.0.0.1:' + server.address().port + '/api/papers/p', {method: 'DELETE'});
    assert.equal(result.status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    app.locals.store.close();
  }
  const reopened = await new Store(dir).init();
  try {
    assert.deepEqual(reopened.data.chats, [legacy.chats[2]]);
    assert.deepEqual(reopened.data.conversations, []);
    assert.deepEqual(reopened.data.papers, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), legacy);
  } finally { reopened.close(); }
});
