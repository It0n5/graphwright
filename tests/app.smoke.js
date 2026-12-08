// Headless smoke test for app.js + render.js. Run: node tests/app.smoke.js
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
const root = path.join(__dirname, '..');

// ---- minimal DOM shim
class ClassList { constructor() { this.s = new Set(); } add(...c) { c.forEach(x => this.s.add(x)); } remove(...c) { c.forEach(x => this.s.delete(x)); } toggle(c, f) { if (f === undefined) f = !this.s.has(c); f ? this.s.add(c) : this.s.delete(c); return f; } contains(c) { return this.s.has(c); } }
class Element {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.attrs = {}; this.style = { setProperty(k, v) { this[k] = v; } }; this.classList = new ClassList(); this.listeners = {}; this.hidden = false; this.disabled = false; this.value = ''; this.dataset = {}; this._text = ''; this.width = 300; this.height = 150; this.selectionStart = 0; this.selectionEnd = 0; }
  get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = v; }
  get className() { return [...this.classList.s].join(' '); } set className(v) { this.classList = new ClassList(); v.split(/\s+/).filter(Boolean).forEach(c => this.classList.add(c)); }
  set innerHTML(v) { this.children = []; this._text = v; } get innerHTML() { return this._text; }
  set textContent(v) { this.children = []; this._text = String(v); } get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  append(...nodes) { for (const n of nodes) { if (typeof n === 'string') { this._text += n; continue; } n.parent = this; this.children.push(n); } }
  appendChild(n) { this.append(n); return n; } prepend(n) { n.parent = this; this.children.unshift(n); } replaceChildren(...n) { this.children = []; this.append(...n); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); }
  cloneNode() { const e = new Element(this.tagName); e._text = this._text; e.className = this.className; return e; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); } removeEventListener() {}
  dispatch(t, ev = {}) { for (const fn of this.listeners[t] || []) fn({ type: t, target: this, preventDefault() {}, closest: () => null, ...ev }); }
  setAttribute(k, v) { this.attrs[k] = v; } getAttribute(k) { return this.attrs[k]; } closest() { return null; } focus() {} blur() {} setSelectionRange() {} setRangeText() {} click() { this.dispatch('click'); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 1200, height: 700 }; }
  querySelectorAll(sel) { const out = []; const walk = e => { for (const c of e.children) { if (matches(c, sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getContext(kind) { if (kind === '2d') return ctx2d(); if (kind === 'webgl2') return fakeGL(); return null; }
  toDataURL() { return 'data:image/jpeg;base64,AAAA'; } toBlob(cb) { cb(new Blob(['x'])); }
}
function matches(e, sel) { for (const part of sel.split(',')) { let s = part.trim(); let notHidden = false; if (s.endsWith(':not([hidden])')) { notHidden = true; s = s.slice(0, -14); } let ok = true; if (s.startsWith('#')) ok = e.id === s.slice(1); else if (s.startsWith('.')) ok = e.classList.contains(s.slice(1)); else ok = e.tagName === s.toUpperCase(); if (ok && notHidden && e.hidden) ok = false; if (ok) return true; } return false; }
function ctx2d() { return new Proxy({ measureText: () => ({ width: 24 }) }, { get: (t, k) => k in t ? t[k] : (typeof k === 'string' ? () => {} : undefined), set: () => true }); }
function fakeGL() { const consts = {}; return new Proxy({}, { get: (t, k) => { if (k === 'canvas') return null; if (typeof k !== 'string') return undefined; if (k === 'getExtension') return () => ({ loseContext() {} }); if (/^[A-Z_0-9]+$/.test(k)) return consts[k] || (consts[k] = Object.keys(consts).length + 1); return () => true; } }); }
const byId = new Map();
const document = {
  documentElement: new Element('html'), body: new Element('body'), activeElement: null, hidden: false,
  createElement(tag) { return new Element(tag); }, getElementById(id) { return byId.get(id) || null; },
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); }, querySelector(sel) { return this.body.querySelector(sel); }, addEventListener() {},
};
// build the element tree from index.html ids (crude: every id="x" becomes an element registered by id; tags matter only for a few)
const html = fs.readFileSync(path.join(root, 'app/index.html'), 'utf8');
for (const m of html.matchAll(/<(\w+)([^>]*?)\sid="([^"]+)"[^>]*>/g)) { const el = new Element(m[1]); el.id = m[3]; const cls = /class="([^"]+)"/.exec(m[2]); if (cls) el.className = cls[1]; byId.set(m[3], el); document.body.append(el); }
for (const [seg, vals] of [['modeSeg', ['2d', '3d']], ['backendSeg', ['webgpu', 'webgl2']], ['tabs', ['results', 'log', 'tools', 'data']]]) for (const v of vals) { const b = new Element('button'); b.dataset[seg === 'tabs' ? 'tab' : 'v'] = v; byId.get(seg).append(b); }
for (const t of ['results', 'log', 'tools', 'data']) byId.get('tab-' + t).classList.add('tab');
for (const id of ['legend']) if (!byId.has(id)) { const e = new Element('div'); e.id = id; byId.set(id, e); document.body.append(e); }
byId.get('shotChk').checked = true; byId.get('autoShowChk').checked = true; byId.get('shotChk').parentElement = new Element('label');
const rafQ = []; const store = new Map();
const ctx = {
  console, performance, setTimeout, clearTimeout, Blob, URL, JSON, Math, Number, String, Object, Array, Map, Set, Symbol, Promise, Float32Array, Int32Array, Uint32Array, Proxy, Reflect, Date, RegExp, Error, TypeError, parseInt, parseFloat, isNaN,
  document, navigator: { userAgent: 'node' }, location: { protocol: 'https:', origin: 'https://example.test' },
  requestAnimationFrame: fn => { rafQ.push(fn); return rafQ.length; }, matchMedia: () => ({ matches: false, addEventListener() {} }),
  localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
  ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} }, EventSource: class {}, fetch: () => Promise.reject(new TypeError('no network')),
  confirm: () => true, prompt: () => 'years', devicePixelRatio: 1, getComputedStyle: () => ({ getPropertyValue: n => ({ '--canvas': '#0B111B', '--ink': '#E8ECF1', '--ink-2': '#9AA6B8', '--accent': '#F5B942', '--font-ui': 'sans-serif' })[n] || '' }),
  AbortController, addEventListener() {}, structuredClone,
};
// fake Worker: runs the blob source in its own VM context (exercises the real worker path)
const blobs = new Map(); let blobSeq = 0;
ctx.URL = { createObjectURL: b => { const u = 'blob:' + (++blobSeq); blobs.set(u, b); return u; }, revokeObjectURL() {} };
ctx.Worker = class { constructor(url) { this.queue = []; this.ready = false; blobs.get(url).text().then(src => { const w = { self: {}, Date, Math, Float32Array, Set, console, setTimeout, clearTimeout }; w.self.postMessage = m => { if (this.onmessage) this.onmessage({ data: structuredClone(m) }); }; vm.createContext(w); vm.runInContext(src, w, { filename: 'layout-worker.js' }); this.w = w; this.ready = true; for (const m of this.queue) w.self.onmessage({ data: m }); this.queue = []; }); } postMessage(m) { const c = structuredClone(m); if (this.ready) this.w.self.onmessage({ data: c }); else this.queue.push(c); } terminate() {} };
ctx.window = ctx; ctx.globalThis = ctx; ctx.self = ctx;
vm.createContext(ctx);
const run = f => vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
run('engine/engine.js'); run('app/render.js'); run('app/app.js');

const tick = async (n = 3) => { for (let i = 0; i < n; i++) { const q = rafQ.splice(0); for (const fn of q) fn(); await new Promise(r => setTimeout(r, 0)); } };
(async () => {
  await new Promise(r => setTimeout(r, 30)); await tick(5);
  const gw = ctx.graphwright; assert.ok(gw && gw.state.renderer, 'renderer initialised'); assert.equal(gw.state.renderer.kind, 'webgl2');
  assert.ok(gw.store.nodes.size > 50, 'demo loaded'); assert.ok(gw.state.scene.n === gw.store.nodes.size, 'scene built');
  assert.equal(gw.state.layout.mode, 'worker', 'layout runs in the worker'); await new Promise(r => setTimeout(r, 400)); await tick(2); assert.ok(gw.state.layout.gotFirst, 'worker delivered positions');
  const d = (name, args) => gw.bus.dispatch(name, args || {}, { source: 'test' });
  let r = await d('view_describe', { budget: 5 }); assert.ok(r.ok, r.error); assert.equal(r.result.mode, '3d'); assert.ok(r.result.counts.visibleNodes > 50);
  r = await d('view_show', { cypher: 'MATCH (p:Person)-[r:WORKS_AT]->(c:Company {name:"Helix Robotics"}) RETURN p, r, c' }); assert.ok(r.ok, r.error); assert.ok(r.result.visibleNodes > 1 && r.result.hidden > 0);
  await tick(3);
  r = await d('select_by_cypher', { cypher: 'MATCH (c:Company) RETURN c' }); assert.ok(r.ok, r.error); assert.ok(gw.state.selection.size >= 1);
  r = await d('select_expand', { depth: 1 }); assert.ok(r.ok, r.error);
  r = await d('camera_look_at', { id: [...gw.state.scene.ids][0] }); assert.ok(r.ok, r.error); await tick(30);
  r = await d('camera_set', { dTheta: 0.3, zoomBy: 1.2, pan: [10, 5] }); assert.ok(r.ok, r.error);
  for (const name of ['radial', 'layered', 'grid', 'circle', 'random', 'force']) { r = await d('layout_run', { name, seed: 3 }); assert.ok(r.ok, name + ': ' + r.error); await tick(4); }
  r = await d('view_set_mode', { mode: '2d' }); assert.ok(r.ok, r.error); await tick(3); assert.equal(gw.state.cam.mode, '2d');
  r = await d('camera_set', { zoomBy: 2, pan: [-20, 0] }); assert.ok(r.ok, r.error);
  r = await d('style_rule', { label: 'Person', color: '#ff0000', size: 4 }); assert.ok(r.ok, r.error);
  r = await d('style_size_by', { mode: 'property', property: 'years' }); assert.ok(r.ok, r.error);
  r = await d('style_reset'); assert.ok(r.ok);
  r = await d('view_show_all'); assert.ok(r.ok, r.error); await tick(3); assert.equal(gw.state.scene.n, gw.store.nodes.size);
  r = await d('layout_pin', { ids: [0, 1], x: 5, y: 6 }); assert.ok(r.ok, r.error); assert.equal(r.result.pinned, 2); r = await d('layout_unpin'); assert.ok(r.ok);
  r = await d('view_nearest', { x: 600, y: 350 }); assert.ok(r.ok, r.error);
  r = await d('view_snapshot', { maxWidth: 400 }); assert.ok(r.ok, r.error); assert.ok(r.result.dataUrl.startsWith('data:'));
  r = await d('view_fit', { ids: [0, 1, 2] }); assert.ok(r.ok, r.error);
  r = await d('query_run', { cypher: 'CREATE (n:Test {name:"smoke"}) RETURN n' }); assert.ok(r.ok, r.error); await tick(3); assert.ok(gw.state.scene.index.has(r.result.rows[0][0].id), 'new node appears in the scene');
  r = await d('graph_undo'); assert.ok(r.ok); await tick(3);
  r = await d('view_set_mode', { mode: '3d' }); assert.ok(r.ok); await tick(3);
  r = await d('log_list', { limit: 5 }); assert.ok(r.ok && r.result.length === 5);
  r = await d('view_set_backend', { backend: 'webgl2' }); assert.ok(r.ok, r.error); await tick(2);
  // UI paths: editor run + results table, error rendering, inspector states, log/tools tabs
  byId.get('cypher').value = 'MATCH (p:Person)-[k:KNOWS]->(q) RETURN p, k, q, p.years, labels(p) LIMIT 5'; byId.get('runBtn').dispatch('click'); await tick(3);
  assert.ok(byId.get('tab-results').querySelectorAll('table').length === 1, 'results table rendered');
  byId.get('cypher').value = 'MATCH (p:Person RETURN p'; byId.get('runBtn').dispatch('click'); await tick(2);
  assert.ok(byId.get('tab-results').querySelector('.err'), 'error box rendered');
  byId.get('cypher').value = 'MATCH (a:Person {name:"Amara Okafor"}), (b:Project {name:"Aurora"}) MATCH p = shortestPath((a)-[*..6]-(b)) RETURN p'; byId.get('runBtn').dispatch('click'); await tick(2);
  assert.ok(byId.get('tab-results').querySelectorAll('.chip').length > 2, 'path chips rendered');
  byId.get('explainBtn').dispatch('click'); await tick(2);
  await d('select_set', { nodeIds: [0] }); await tick(1); assert.ok(byId.get('inspector').querySelectorAll('.props').length === 1, 'node inspector');
  const firstRel = [...gw.store.rels.keys()][0]; await d('select_set', { relIds: [firstRel] }); await tick(1); assert.ok(byId.get('inspector').textContent.includes(':'), 'rel inspector');
  await d('select_set', { nodeIds: [0, 1, 2] }); await tick(1); assert.ok(byId.get('inspector').textContent.includes('3 nodes'), 'multi inspector');
  await d('select_clear'); await tick(1); assert.ok(byId.get('inspector').textContent.includes('Schema'), 'schema inspector');
  for (const t of byId.get('tabs').querySelectorAll('button')) t.dispatch('click');
  assert.ok(byId.get('tab-log').querySelectorAll('.log-row').length > 10, 'log rendered'); assert.ok(byId.get('tab-tools').querySelectorAll('details').length > 30, 'tools rendered');
  // agent plumbing (no transport here, but instructions + tool wrappers must build)
  const man = gw.bus.manifest('mcp'); assert.ok(man.every(t => /^[A-Za-z0-9_-]{1,64}$/.test(t.name) && t.description.length <= 1024 && JSON.stringify(t.inputSchema).length <= 4096), 'tool names/schemas within sample limits');
  assert.equal(byId.get('askForm').hidden, true, 'agent form hidden without a transport');
  // new round: edge selection, policy, multi-statement, csv, legend, arrows buffer
  const e0 = gw.state.scene.edges[0]; await d('select_set', { relIds: [e0.id] }); await tick(2); assert.ok(byId.get('inspector').textContent.includes(':' + e0.type), 'rel inspector via selection');
  assert.ok(gw.state.scene.arrowInst.length === gw.state.scene.m * 11, 'arrow instances sized');
  assert.ok(byId.get('legend').children.length >= 5, 'legend rendered');
  byId.get('policySel').value = 'deny'; byId.get('policySel').dispatch('change'); r = await gw.bus.dispatch('graph_create_node', { labels: ['X'] }, { source: 'agent' }); assert.equal(r.ok, false, 'read-only policy blocks agent writes');
  byId.get('policySel').value = 'auto'; byId.get('policySel').dispatch('change');
  byId.get('cypher').value = 'CREATE (:Tmp {k:1}); CREATE (:Tmp {k:2}); MATCH (t:Tmp) RETURN count(t)'; byId.get('runBtn').dispatch('click'); await tick(3);
  assert.equal(gw.store.labelIndex.get('Tmp').size, 2, 'multi-statement run');
  assert.ok(byId.get('histSel').children.length >= 2, 'history recorded');
  byId.get('csvMode').value = 'nodes'; byId.get('dataText').value = 'code,name\nA,Alpha\nB,Beta'; byId.get('csvLabel').value = 'Team'; byId.get('csvId').value = 'code'; byId.get('csvBtn').dispatch('click'); await tick(3);
  assert.equal(gw.store.labelIndex.get('Team').size, 2, 'csv nodes imported');
  byId.get('csvMode').value = 'rels'; byId.get('csvMode').dispatch('change'); byId.get('csvLabel').value = 'ALLIED'; byId.get('csvFrom').value = 'Team.code=a'; byId.get('csvTo').value = 'Team.code=b'; byId.get('dataText').value = 'a,b\nA,B'; byId.get('csvBtn').dispatch('click'); await tick(3);
  assert.equal(gw.store.typeIndex.get('ALLIED').size, 1, 'csv rels imported');
  r = await d('query_run', { cypher: 'SHOW INDEXES' }); assert.ok(r.ok && r.result.rows.length >= 5, 'demo indexes present');
  // colour by property, search, generator
  r = await d('style_color_by', { property: 'role' }); assert.ok(r.ok, r.error); assert.equal(r.result.kind, 'categorical'); assert.ok(byId.get('legend').textContent.includes('engineer'));
  r = await d('style_color_by', { property: 'years' }); assert.ok(r.ok, r.error); assert.equal(r.result.kind, 'numeric');
  r = await d('style_color_by', { property: 'nope' }); assert.equal(r.ok, false);
  r = await d('style_color_by', { property: '' }); assert.ok(r.ok && r.result.property === null);
  byId.get('search').value = 'amara'; byId.get('search').dispatch('keydown', { key: 'Enter' }); await tick(3); assert.ok(gw.state.selection.size >= 1, 'search selects');
  r = await d('algo_communities', { writeProperty: 'community' }); assert.ok(r.ok && r.result.count >= 1); await tick(2);
  r = await d('style_color_by', { property: 'community' }); assert.ok(r.ok, r.error);
  byId.get('genCount').value = '1500'; byId.get('genBtn').dispatch('click'); await new Promise(r => setTimeout(r, 50)); await tick(4);
  assert.equal(gw.store.nodes.size, 1500, 'generated graph loaded'); assert.equal(gw.state.scene.n, 1500, 'scene rebuilt for generated graph');
  await new Promise(r => setTimeout(r, 300)); await tick(3); assert.ok(gw.state.layout.mode === 'worker' && gw.state.scene.pos.some(v => v !== 0), 'worker laying out the generated graph');
  r = await d('io_load_demo', {}); await tick(3);
  // profile, guardrails, full-text search, checkpoints
  byId.get('cypher').value = 'MATCH (p:Person)-[:KNOWS]->(q) RETURN p.name, count(q) AS n ORDER BY n DESC LIMIT 3'; byId.get('profileBtn').dispatch('click'); await tick(3);
  assert.ok(byId.get('tab-results').querySelectorAll('table').length >= 2, 'profile table and result table');
  r = await d('query_run', { cypher: 'MATCH (a), (b), (c), (d) RETURN count(*)', timeoutMs: 200 }); assert.equal(r.ok, false); assert.ok(['timeout', 'too_many_rows'].includes(r.code), JSON.stringify(r));
  r = await d('search_fulltext', { query: 'helix' }); assert.ok(r.ok && r.result.hits[0].name === 'Helix Robotics', JSON.stringify(r));
  byId.get('ckSave').dispatch('click'); await new Promise(res => setTimeout(res, 30)); await tick(2);
  r = await d('db_checkpoint_list'); assert.ok(r.ok && r.result.checkpoints.length === 1, 'checkpoint saved from the UI ' + JSON.stringify(r));
  await d('query_run', { cypher: 'MATCH (n:Technology) DETACH DELETE n' }); assert.equal(gw.store.labelIndex.get('Technology').size, 0);
  byId.get('ckSel').value = r.result.checkpoints[0].name; byId.get('ckRestore').dispatch('click'); await new Promise(res => setTimeout(res, 30)); await tick(3);
  assert.equal(gw.store.labelIndex.get('Technology').size, 10, 'checkpoint restored from the UI');
  assert.equal(byId.get('extractBtn').hidden, true, 'extract needs an agent');
  // persistence round trip
  await new Promise(r => setTimeout(r, 600));
  assert.ok(store.get('graphwright.db').length > 1000, 'db persisted');
  console.log('smoke ok:', gw.bus.commands.size, 'commands,', gw.store.nodes.size, 'nodes,', gw.bus.log.length, 'log entries');
})().catch(e => { console.error('SMOKE FAILED', e); process.exit(1); });
