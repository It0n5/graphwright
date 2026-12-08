/* Graphwright app. Browser only. Everything the UI does goes through the command bus, so the agent and MCP clients drive the same code. */
(function () {
'use strict';
const E = window.GraphEngine, GW = window.GW, M4 = GW.M4;
const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const engine = E.createEngine(); const { store, bus } = engine; const CypherError = E.CypherError;
const P = (props, required) => ({ type: 'object', properties: props, required: required || [] });
const S = (type, description, extra) => ({ type, description, ...(extra || {}) });
const PALETTE_DARK = ['#F5B942', '#5AC8FA', '#F26B8A', '#7ED37E', '#B48CFF', '#FF9F5A', '#4ED1B5', '#D9DEE6', '#FFD166', '#8CB4FF'];
const PALETTE_LIGHT = ['#C98A12', '#1C86C8', '#C63A5C', '#2E9C4B', '#7A4FD6', '#D9661F', '#12907A', '#6B7280', '#B48A00', '#3D6ED8'];
const AGENT_TOOLS = ['view_describe', 'query_run', 'schema_describe', 'search_fulltext', 'view_show', 'view_show_all', 'select_set', 'select_by_cypher', 'select_clear', 'select_expand', 'camera_look_at', 'camera_set', 'view_fit', 'view_set_mode', 'layout_run', 'layout_stop', 'style_color_by', 'style_rule', 'style_size_by', 'style_reset', 'db_checkpoint_save', 'db_checkpoint_list', 'db_checkpoint_restore', 'io_run_script', 'graph_get', 'graph_neighbors', 'graph_create_node', 'graph_create_rel', 'graph_set', 'graph_delete', 'graph_undo', 'graph_redo', 'graph_history', 'algo_communities', 'algo_shortest_path', 'algo_pagerank', 'algo_degree', 'algo_components', 'layout_pin', 'layout_unpin', 'query_explain', 'query_validate', 'graph_stats', 'io_import_csv', 'io_generate', 'io_load_demo'];

const state = {
  mode: '3d', renderer: null, backendPref: navigator.gpu ? 'webgpu' : 'webgl2', cam: new GW.Camera(), scene: new GW.Scene(), layout: null, layoutName: 'force', followLayout: true,
  selection: new Set(), hover: -1, filter: null, styleRules: {}, sizeBy: 'degree', sizeProp: null, sizePropScale: 1, labelColors: new Map(), colorBy: null,
  needsRender: true, needsRebuild: false, dpr: Math.min(2, window.devicePixelRatio || 1), tween: false, proxy: false, lastResult: null,
  reducedMotion: window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  agent: { transport: null, sample: null, turns: [], busy: false, ctl: null, images: false, toolsOk: false, toolsMax: 0 }, downloads: null,
};
const theme = {};
const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
function hexToRgb(h) { h = String(h).replace('#', ''); if (h.length === 3) h = h.split('').map(c => c + c).join(''); const n = parseInt(h, 16); if (Number.isNaN(n)) return [0.5, 0.5, 0.5]; return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; }
function readTheme() {
  theme.canvasHex = cssVar('--canvas') || '#0B111B'; theme.canvas = hexToRgb(theme.canvasHex); theme.ink = cssVar('--ink'); theme.ink2 = hexToRgb(cssVar('--ink-2')); theme.accent = cssVar('--accent'); theme.accentRgb = hexToRgb(theme.accent);
  theme.font = cssVar('--font-ui') || 'system-ui, sans-serif'; theme.mono = cssVar('--font-mono') || 'monospace'; const [r, g, b] = theme.canvas; theme.dark = 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5;
  if (state.scene.n) state.scene.restyle(store, styleObj()); state.needsRender = true;
}
const labelColor = (label, palette) => { if (!state.labelColors.has(label)) state.labelColors.set(label, state.labelColors.size); return palette[state.labelColors.get(label) % palette.length]; };
function labelHex(label) { const rule = state.styleRules[label]; if (rule && rule.color) return rule.color; return labelColor(label, theme.dark ? PALETTE_DARK : PALETTE_LIGHT); }
function styleObj() {
  const dims = state.mode === '2d' ? 2 : 3;
  return {
    dims,
    nameOf: node => { const p = node.props; const v = p.name ?? p.title ?? p.label ?? null; return v != null ? String(v) : `${[...node.labels][0] || 'node'} #${node.id}`; },
    colorOf: (node, label) => { const cb = state.colorBy; if (cb) { const v = node.props[cb.property]; if (v == null) return theme.dark ? [0.35, 0.38, 0.44] : [0.72, 0.75, 0.8]; if (cb.kind === 'numeric') { const t = cb.max > cb.min ? (Number(v) - cb.min) / (cb.max - cb.min) : 0.5; const a = hexToRgb(theme.dark ? '#5AC8FA' : '#1C86C8'), b = hexToRgb(theme.dark ? '#F5B942' : '#C98A12'); return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; } const pal = theme.dark ? PALETTE_DARK : PALETTE_LIGHT; const i = cb.index.get(JSON.stringify(v)); return hexToRgb(pal[(i == null ? 0 : i) % pal.length]); } return hexToRgb(labelHex(label)); },
    sizeOf: (node, degree) => { const rule = state.styleRules[[...node.labels][0]]; const base = rule && rule.size ? Number(rule.size) : 3.2; if (state.sizeBy === 'degree') return base * (0.7 + 0.32 * Math.sqrt(degree)); if (state.sizeBy === 'property' && state.sizeProp) { const v = Number(node.props[state.sizeProp]); return Number.isFinite(v) && v > 0 ? base * clamp(0.6 + 3 * Math.sqrt(v) / state.sizePropScale, 0.6, 4) : base * 0.6; } return base; },
  };
}
const selNodes = () => { const s = new Set(); for (const id of state.selection) if (id >= 0) s.add(id); return s; };
const nodeBrief = id => { const n = store.nodes.get(id); return n ? { id, name: styleObj().nameOf(n), labels: [...n.labels] } : null; };
const relBrief = id => { const r = store.rels.get(id); return r ? { relId: id, type: r.type, start: r.start, end: r.end } : null; };

// ---------------------------------------------------------------- persistence
const LS = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage may be unavailable */ } }, del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } } };
const KV = (() => {
  let dbp = null;
  const open = () => { if (dbp) return dbp; dbp = new Promise((res, rej) => { try { const req = indexedDB.open('graphwright', 1); req.onupgradeneeded = () => req.result.createObjectStore('kv'); req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); req.onblocked = () => rej(new Error('blocked')); } catch (e) { rej(e); } }); return dbp; };
  return {
    async get(key) { try { const db = await open(); return await new Promise((res, rej) => { const r = db.transaction('kv', 'readonly').objectStore('kv').get(key); r.onsuccess = () => res(r.result === undefined ? null : r.result); r.onerror = () => rej(r.error); }); } catch (e) { const v = LS.get(key); if (v == null) return null; try { return JSON.parse(v); } catch (x) { return null; } } },
    async set(key, value) { try { const db = await open(); await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(value, key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); } catch (e) { try { LS.set(key, JSON.stringify(value)); } catch (x) { /* out of room */ } } },
    async del(key) { try { const db = await open(); await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').delete(key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); } catch (e) { /* ignore */ } LS.del(key); },
  };
})();
let dbTimer = null, posTimer = null;
function persistDbSoon() { clearTimeout(dbTimer); dbTimer = setTimeout(() => { KV.set('graphwright.db', store.toJSON()); }, 400); }
function persistPositions() { state.scene.savePositions(); const pos = {}; for (const [id, p] of state.scene.posMap) if (store.nodes.has(id)) pos[id] = [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10, Math.round(p[2] * 10) / 10]; KV.set('graphwright.view', { mode: state.mode, cam: state.cam.serialize(), pos, pinned: [...state.scene.fixed], styleRules: state.styleRules, sizeBy: state.sizeBy, sizeProp: state.sizeProp, layout: state.layoutName, colorBy: state.colorBy ? state.colorBy.property : null }); }
function persistPositionsSoon() { clearTimeout(posTimer); posTimer = setTimeout(persistPositions, 800); }
async function restore() {
  let loaded = false; let j = await KV.get('graphwright.db');
  if (!j) { const legacy = LS.get('graphwright.db'); if (legacy) { try { j = JSON.parse(legacy); } catch (e) { j = null; } } }
  if (j) { try { if (j.nodes && j.nodes.length) { store.load(j); loaded = true; } } catch (e) { /* corrupt snapshot: fall through to demo */ } }
  if (!loaded) E.loadDemo(store);
  let v = await KV.get('graphwright.view'); if (!v) { const legacy = LS.get('graphwright.view'); if (legacy) { try { v = JSON.parse(legacy); } catch (e) { v = null; } } }
  if (v) { try { const j = v; if (j.mode === '2d' || j.mode === '3d') state.mode = j.mode; if (j.colorBy) state.pendingColorBy = j.colorBy; if (j.pos) for (const id in j.pos) state.scene.posMap.set(Number(id), Float32Array.from(j.pos[id])); if (j.pinned) for (const id of j.pinned) state.scene.fixed.add(id); if (j.styleRules) state.styleRules = j.styleRules; if (j.sizeBy) state.sizeBy = j.sizeBy; if (j.sizeProp) state.sizeProp = j.sizeProp; if (j.layout) state.layoutName = j.layout; if (j.cam) { applyCam(j.cam); state.restoredCam = true; } } catch (e) { /* ignore */ } }
  return loaded;
}
function applyCam(c) { const cam = state.cam; if (!c) return; if (c.mode === '2d') { if (c.center) cam.center = [Number(c.center[0]) || 0, Number(c.center[1]) || 0]; if (c.zoom > 0) cam.zoom = c.zoom; } else { if (c.target) cam.target = c.target.map(Number); if (c.theta != null) cam.theta = Number(c.theta); if (c.phi != null) cam.phi = clamp(Number(c.phi), -1.5, 1.5); if (c.distance > 0) cam.dist = Number(c.distance); } }

// ---------------------------------------------------------------- layout driver (worker when possible, main thread otherwise)
class LayoutDriver {
  constructor() { this.mode = 'none'; this.local = null; this.worker = null; this.running = false; this.dims = 3; this.workerOk = null; this.gotFirst = false; }
  start(alpha = 1) { this.wantRunning = true; this.dims = state.mode === '2d' ? 2 : 3; if (this.local) { this.local.stop(); this.local = null; } if (!state.scene.n) { this.mode = 'none'; this.running = false; return; } if (this.workerOk !== false && typeof Worker !== 'undefined' && typeof Blob !== 'undefined') this._initWorker(alpha); else this._local(alpha); $('hud').textContent = hudText(); }
  _initWorker(alpha) {
    if (!this.worker) { try { this.worker = new GW.LayoutWorker({ onPositions: (pos, running) => this._onPositions(pos, running), onError: () => this._workerFailed() }); } catch (e) { this.worker = null; this.workerOk = false; return this._local(alpha); } }
    this.mode = 'worker'; this.running = true; this.gotFirst = false; this.worker.init(state.scene, this.dims, alpha);
    clearTimeout(this.watch); this.watch = setTimeout(() => { if (!this.gotFirst && this.mode === 'worker') this._workerFailed(); }, 3000);
  }
  _workerFailed() { this.workerOk = false; if (this.worker) { this.worker.terminate(); this.worker = null; } if (this.mode === 'worker') { this.mode = 'none'; this._local(0.6); $('hud').textContent = hudText(); } }
  _local(alpha) { this.mode = 'local'; this.local = new GW.ForceLayout(state.scene, { dims: this.dims }); this.local.start(alpha); this.running = true; }
  _onPositions(pos, running) {
    this.gotFirst = true; clearTimeout(this.watch); this.workerOk = true; const sc = state.scene; if (pos.length !== sc.pos.length) return;
    if (sc.fixed.size) for (const id of sc.fixed) { const i = sc.index.get(id); if (i === undefined) continue; pos[i * 3] = sc.pos[i * 3]; pos[i * 3 + 1] = sc.pos[i * 3 + 1]; pos[i * 3 + 2] = sc.pos[i * 3 + 2]; }
    sc.pos.set(pos); sc.dirty = true; state.needsRender = true; const was = this.running; this.running = running;
    if (was && !running) onLayoutDone(); else if (running && state.followLayout && ++fitCounter % 8 === 0) state.cam.fit(sc.bounds());
  }
  frame() {
    if (this.mode !== 'local' || !this.local) return; if (!this.local.running) { if (this.running) { this.running = false; onLayoutDone(); } return; }
    const t0 = performance.now(); let ticks = 0; do { this.local.tick(); ticks++; } while (this.local.running && performance.now() - t0 < 7 && ticks < 12);
    state.needsRender = true; if (state.followLayout && ++fitCounter % 12 === 0) state.cam.fit(state.scene.bounds()); if (!this.local.running) { this.running = false; onLayoutDone(); }
  }
  reheat(alpha = 0.3) { this.wantRunning = true; if (this.mode === 'worker' && this.worker) { this.running = true; this.worker.reheat(alpha); } else if (this.mode === 'local' && this.local) { this.local.reheat(alpha); this.running = true; } else this.start(alpha); if (this.running) $('layoutBtn').textContent = 'Stop'; }
  stop() { this.wantRunning = false; if (this.mode === 'worker' && this.worker) this.worker.stop(); if (this.local) this.local.stop(); this.running = false; }
  sync() { if (this.mode === 'none' || (this.mode === 'local' && !this.local)) { if (this.wantRunning && state.scene.n) this.start(0.5); return; } if (this.mode === 'worker' && this.worker) { this.dims = state.mode === '2d' ? 2 : 3; this.worker.init(state.scene, this.dims, Math.max(0.3, this.worker.alpha || 0)); this.running = true; } else if (this.mode === 'local' && this.local) { this.local.scene = state.scene; this.local.dims = state.mode === '2d' ? 2 : 3; this.local._prep(); } }
  syncFixed() { if (this.mode === 'worker' && this.worker) this.worker.setFixed(state.scene.fixed); }
  move(i) { const sc = state.scene; if (this.mode === 'worker' && this.worker) this.worker.move(i, sc.pos[i * 3], sc.pos[i * 3 + 1], sc.pos[i * 3 + 2]); }
  pushPositions() { this.wantRunning = false; if (this.mode === 'worker' && this.worker) this.worker.setPositions(state.scene.pos); if (this.local) this.local.stop(); if (this.worker) this.worker.stop(); this.running = false; }
  setDims(d) { this.dims = d; if (this.mode === 'worker' && this.worker) this.worker.setDims(d); if (this.local) this.local.dims = d; }
}
// ---------------------------------------------------------------- scene / renderer
function computeColorBy(property) {
  const vals = new Map(); let numeric = true, min = Infinity, max = -Infinity;
  for (const n of store.nodes.values()) { const v = n.props[property]; if (v == null) continue; const k = JSON.stringify(v); const e = vals.get(k) || { v, count: 0 }; e.count++; vals.set(k, e); if (typeof v !== 'number') numeric = false; else { if (v < min) min = v; if (v > max) max = v; } }
  if (!vals.size) throw new CypherError(`No node has a value for '${property}'`, { hint: 'schema_describe lists the properties that exist' });
  if (numeric && vals.size > 10) return { property, kind: 'numeric', min, max };
  const order = [...vals.values()].sort((a, b) => b.count - a.count || orderKey(a.v, b.v)); return { property, kind: 'categorical', index: new Map(order.map((x, i) => [JSON.stringify(x.v), i])), top: order.slice(0, 12).map(x => ({ value: x.v, count: x.count })) };
}
const orderKey = (a, b) => (typeof a === 'number' && typeof b === 'number') ? a - b : String(a).localeCompare(String(b));
function renderLegend() { const el = $('legend'); el.textContent = '';
  const cb = state.colorBy;
  if (cb) {
    const title = document.createElement('button'); title.style.setProperty('--c', 'transparent'); title.textContent = `by ${cb.property}, back to labels`; title.title = 'Colour by label again'; title.addEventListener('click', () => bus.dispatch('style_color_by', { property: '' }, { source: 'user' })); el.append(title);
    if (cb.kind === 'numeric') { const b = document.createElement('button'); b.style.setProperty('--c', theme.dark ? '#5AC8FA' : '#1C86C8'); b.textContent = `${cb.min} to ${cb.max}`; b.style.background = `linear-gradient(90deg, ${theme.dark ? '#5AC8FA33' : '#1C86C833'}, ${theme.dark ? '#F5B94266' : '#C98A1266'})`; el.append(b); return; }
    const pal = theme.dark ? PALETTE_DARK : PALETTE_LIGHT;
    cb.top.forEach(({ value, count }, i) => { const b = document.createElement('button'); b.style.setProperty('--c', pal[i % pal.length]); b.textContent = `${typeof value === 'string' ? value : JSON.stringify(value)} ${count}`; b.title = `Select nodes where ${cb.property} = ${JSON.stringify(value)}`; b.addEventListener('click', () => bus.dispatch('select_by_cypher', { cypher: `MATCH (n) WHERE n.\`${cb.property}\` = $v RETURN n`, params: { v: value } }, { source: 'user' })); el.append(b); });
    return;
  } const labels = [...store.labelIndex.entries()].filter(([, s]) => s.size).sort((a, b) => b[1].size - a[1].size).slice(0, 12); for (const [label, set] of labels) { const b = document.createElement('button'); b.style.setProperty('--c', labelHex(label)); b.textContent = `${label} ${set.size}`; b.title = 'Select all :' + label; b.addEventListener('click', () => bus.dispatch('select_by_cypher', { cypher: `MATCH (n:\`${label}\`) RETURN n` }, { source: 'user' })); el.append(b); } }
function rebuildScene() {
  const f = state.filter; state.scene.rebuild(store, f ? f.nodeIds : null, f ? f.relIds : null, styleObj());
  for (const id of [...state.selection]) if ((id >= 0 && !store.nodes.has(id)) || (id < 0 && !store.rels.has(-id - 1))) state.selection.delete(id);
  state.scene.setSelection(selNodes(), state.hover = -1); if (state.layout) state.layout.sync(); state.needsRender = true; updateCounts(); renderInspector(); renderLegend(); $('empty').hidden = store.nodes.size > 0;
}
async function initRenderer(pref) {
  const host = $('canvasHost'); const old = state.renderer; state.renderer = null;
  if (old) { old.destroy(); host.innerHTML = ''; }
  const make = () => { const c = document.createElement('canvas'); c.className = 'gl'; host.appendChild(c); return c; };
  let r = null, why = '';
  if (pref === 'webgpu' && navigator.gpu) { const c = make(); try { r = await GW.GPURenderer.create(c, { onLost: () => { toast('WebGPU device lost, switching to WebGL2'); initRenderer('webgl2'); } }); } catch (e) { why = e.message; c.remove(); } }
  if (!r) { const c = make(); try { r = new GW.GL2Renderer(c); if (pref === 'webgpu') toast('WebGPU unavailable here (' + (why || 'no adapter') + '), using WebGL2'); } catch (e) { c.remove(); $('hud').textContent = 'No WebGPU or WebGL2 in this browser: ' + e.message; return null; } }
  state.renderer = r; resize(); updateBackendUI(); state.needsRender = true; return r;
}
function resize() {
  const rect = $('stage').getBoundingClientRect(); const cw = Math.max(1, rect.width), ch = Math.max(1, rect.height); state.cam.w = cw; state.cam.h = ch;
  const w = Math.round(cw * state.dpr), h = Math.round(ch * state.dpr);
  if (state.renderer) state.renderer.resize(w, h);
  const lc = $('labels'); lc.width = w; lc.height = h; lc.style.width = cw + 'px'; lc.style.height = ch + 'px'; labelCtx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  state.needsRender = true;
}
const labelCtx = $('labels').getContext('2d');
function renderNow() {
  const sc = state.scene; if (!state.renderer) return;
  const bufKey = theme.canvasHex + '|' + theme.accent + '|' + theme.dark;
  if (sc.dirty || state.bufKey !== bufKey) { sc.writeBuffers({ base: [...theme.ink2, theme.dark ? 0.5 : 0.6], hi: [...theme.accentRgb, 0.95] }, state.selection); state.bufKey = bufKey; }
  try { state.renderer.render(sc, state.cam, { clear: theme.canvas, light: [0.35, 0.6, 0.72], hi: [...theme.accentRgb, 1] }); } catch (e) { console.error(e); }
  GW.drawLabels(labelCtx, sc, state.cam, { minRadius: 6.5, max: 220, fontSize: 12, font: theme.font, monoFont: theme.mono, color: theme.ink, hiColor: theme.accent, halo: theme.canvasHex, selection: state.selection });
  state.needsRender = false;
}
let fitCounter = 0;
function frame() {
  requestAnimationFrame(frame);
  if (state.needsRebuild) { state.needsRebuild = false; rebuildScene(); }
  if (state.layout) state.layout.frame();
  if (state.needsRender) renderNow();
}
function onLayoutDone() { if (state.followLayout) fit(true); state.followLayout = false; persistPositionsSoon(); $('layoutBtn').textContent = 'Run layout'; $('hud').textContent = hudText(); }
function hudText() { const r = state.renderer; return (r ? (r.kind === 'webgpu' ? 'WebGPU, 4x MSAA' : 'WebGL2') : '') + (state.layout && state.layout.running ? (state.layout.mode === 'worker' ? ', layout settling in a worker' : ', layout settling') : '') + (state.filter ? `, showing ${state.scene.n} of ${store.nodes.size} nodes` : ''); }

// ---------------------------------------------------------------- camera helpers
function tweenCam(to, ms = 380) {
  if (state.reducedMotion) ms = 0; const cam = state.cam; const from = {}; for (const k in to) from[k] = Array.isArray(cam[k]) ? cam[k].slice() : cam[k];
  const t0 = performance.now(); state.followLayout = false; state.tween = true;
  const step = () => { const t = ms ? clamp((performance.now() - t0) / ms, 0, 1) : 1; const e = 1 - Math.pow(1 - t, 3); for (const k in to) { if (Array.isArray(to[k])) cam[k] = to[k].map((v, i) => from[k][i] + (v - from[k][i]) * e); else if (k === 'zoom') cam.zoom = from.zoom * Math.pow(to.zoom / from.zoom, e); else cam[k] = from[k] + (to[k] - from[k]) * e; } state.needsRender = true; if (t < 1) requestAnimationFrame(step); else state.tween = false; };
  step();
}
function fit(animate, indices) {
  const b = state.scene.bounds(indices); if (!b) return; const c2 = new GW.Camera(); Object.assign(c2, state.cam, { target: [...state.cam.target], center: [...state.cam.center] }); c2.fit(b);
  const to = c2.mode === '2d' ? { center: c2.center, zoom: c2.zoom } : { target: c2.target, dist: c2.dist }; if (animate) tweenCam(to); else { Object.assign(state.cam, to); state.needsRender = true; }
}
function lookAt(id, opts = {}) {
  const i = state.scene.index.get(id); if (i === undefined) throw new CypherError(`Node ${id} is not in the current view`, { hint: 'Use view_show_all or view_show first' });
  const p = [state.scene.pos[i * 3], state.scene.pos[i * 3 + 1], state.scene.pos[i * 3 + 2]];
  if (state.cam.mode === '2d') tweenCam({ center: [p[0], p[1]], zoom: opts.zoom || Math.max(state.cam.zoom, 2.5) }); else tweenCam({ target: p, dist: opts.distance || clamp(state.cam.dist, 120, 420) });
}
function zoomAt(f, x, y) { const cam = state.cam; state.followLayout = false; if (cam.mode === '2d') { const wx = cam.center[0] + (x - cam.w / 2) / cam.zoom, wy = cam.center[1] - (y - cam.h / 2) / cam.zoom; cam.zoom = clamp(cam.zoom * f, 0.02, 200); cam.center = [wx - (x - cam.w / 2) / cam.zoom, wy + (y - cam.h / 2) / cam.zoom]; } else cam.dist = clamp(cam.dist / f, 5, 90000); state.needsRender = true; }
function moveNode(i, dx, dy) { const cam = state.cam, sc = state.scene; const view = cam.view(); const o = i * 3; const vz = M4.transform(view, sc.pos[o], sc.pos[o + 1], sc.pos[o + 2])[2]; const wpp = cam.worldPerPixel(vz); const inv = M4.invert(view); if (!inv) return; const d = M4.transformDir(inv, dx * wpp, -dy * wpp, 0); sc.pos[o] += d[0]; sc.pos[o + 1] += d[1]; if (cam.mode === '3d') sc.pos[o + 2] += d[2]; sc.vel[o] = sc.vel[o + 1] = sc.vel[o + 2] = 0; sc.dirty = true; }
function panTarget(dx, dy) { const cam = state.cam; const wpp = cam.worldPerPixel(-cam.dist); const inv = M4.invert(cam.view()); if (!inv) return; const d = M4.transformDir(inv, -dx * wpp, dy * wpp, 0); cam.target = [cam.target[0] + d[0], cam.target[1] + d[1], cam.target[2] + d[2]]; }
function setMode(mode) {
  if (mode !== '2d' && mode !== '3d') throw new CypherError('mode must be "2d" or "3d"'); if (mode === state.mode) return;
  state.mode = mode; state.cam.mode = mode; const sc = state.scene;
  sc.dirty = true;
  if (mode === '2d') { for (let i = 0; i < sc.n; i++) sc.pos[i * 3 + 2] = 0; for (const p of sc.posMap.values()) p[2] = 0; }
  else { let flat = true; for (let i = 0; i < sc.n && flat; i++) if (Math.abs(sc.pos[i * 3 + 2]) > 1e-3) flat = false; if (flat) for (let i = 0; i < sc.n; i++) sc.pos[i * 3 + 2] = (sc.rnd() - 0.5) * 60; }
  state.layout.setDims(mode === '2d' ? 2 : 3); state.layout.reheat(0.5);
  state.followLayout = true; updateModeUI(); state.needsRender = true; persistPositionsSoon();
}
function startForce(seed) { const dims = state.mode === '2d' ? 2 : 3; if (seed != null) { state.scene.rnd = E.mulberry32(Number(seed)); GW.instantLayouts.random(state.scene, { dims, spacing: 55 }); state.scene.dirty = true; } state.layout.start(1); state.layoutName = 'force'; $('layoutBtn').textContent = 'Stop'; $('hud').textContent = hudText(); }

// ---------------------------------------------------------------- selection
function setSelection(ids, { add = false } = {}) { if (!add) state.selection.clear(); for (const id of ids) state.selection.add(id); state.scene.setSelection(selNodes(), state.hover); state.needsRender = true; renderInspector(); }
function toggleSelect(id, multi) { if (multi) { if (state.selection.has(id)) state.selection.delete(id); else state.selection.add(id); } else { state.selection.clear(); state.selection.add(id); } state.scene.setSelection(selNodes(), state.hover); state.needsRender = true; renderInspector(); }
function idsFromResult(res) {
  const nodes = new Set(), rels = new Set();
  const walk = v => { if (!v || typeof v !== 'object') return; if (Array.isArray(v)) return v.forEach(walk); if (v._type === 'node') nodes.add(v.id); else if (v._type === 'rel') { rels.add(v.id); nodes.add(v.start); nodes.add(v.end); } else if (v._type === 'path') { v.nodes.forEach(walk); v.rels.forEach(walk); } else for (const k in v) walk(v[k]); };
  for (const row of res.rows) row.forEach(walk); return { nodes, rels };
}
function runForIds(cypher, params) { const res = E.runQuery(store, String(cypher), params || {}, { label: 'view: ' + String(cypher).slice(0, 60) }); return { res, ...idsFromResult(res) }; }

// ---------------------------------------------------------------- view commands
function describeView(budget) {
  const sc = state.scene, cam = state.cam; const pr = sc.n ? GW.projectAll(sc, cam) : null; const w = cam.w, h = cam.h; const list = [];
  for (let i = 0; i < sc.n; i++) { const o = i * 4; if (pr[o + 3] < 0) continue; const x = pr[o], y = pr[o + 1]; if (x < 0 || y < 0 || x > w || y > h) continue; list.push({ i, x, y, r: pr[o + 2] }); }
  list.sort((a, b) => b.r - a.r || sc.degree[b.i] - sc.degree[a.i]);
  const nodes = list.slice(0, budget == null ? 25 : Math.max(0, budget | 0)).map(({ i, x, y, r }) => { const node = store.nodes.get(sc.ids[i]); return { id: node.id, name: sc.names[i], labels: [...node.labels], degree: sc.degree[i], screen: [Math.round(x), Math.round(y)], radiusPx: Math.round(r), selected: state.selection.has(node.id) || undefined }; });
  const sel = [...state.selection].map(id => id >= 0 ? nodeBrief(id) : relBrief(-id - 1)).filter(Boolean);
  return { mode: state.mode, backend: state.renderer ? state.renderer.kind : null, viewport: { width: Math.round(w), height: Math.round(h) }, camera: cam.serialize(), counts: { visibleNodes: sc.n, visibleRels: sc.m, onScreen: list.length, totalNodes: store.nodes.size, totalRels: store.rels.size }, filter: state.filter ? { active: true, source: state.filter.source } : { active: false }, layout: { name: state.layoutName, running: !!(state.layout && state.layout.running), pinned: sc.fixed.size }, selectionCount: sel.length, selection: sel.slice(0, 40), hovered: state.hover >= 0 ? nodeBrief(sc.ids[state.hover]) : null, sizeBy: state.sizeBy, colorBy: state.colorBy ? state.colorBy.property : null, styleRules: state.styleRules, labelColors: Object.fromEntries([...state.labelColors.keys()].map(l => [l, labelHex(l)])), nodes };
}
function snapshotCanvas(maxWidth) { const r = state.renderer; if (!r) return null; renderNow(); const src = r.canvas; const scale = maxWidth ? Math.min(1, maxWidth / src.width) : 1; const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(src.width * scale)); c.height = Math.max(1, Math.round(src.height * scale)); const ctx = c.getContext('2d'); ctx.fillStyle = theme.canvasHex; ctx.fillRect(0, 0, c.width, c.height); try { ctx.drawImage(src, 0, 0, c.width, c.height); ctx.drawImage($('labels'), 0, 0, c.width, c.height); } catch (e) { return null; } return c; }
function snapshotBlob(maxWidth) { return new Promise(res => { const c = snapshotCanvas(maxWidth || 1400); if (!c) return res(null); c.toBlob(b => res(b), 'image/jpeg', 0.82); }); }
function registerViewCommands() {
  bus.register({ name: 'view_describe', category: 'view', description: 'Describe what is on screen: mode (2d/3d), backend, camera, counts, active filter, layout status, selection, and the most prominent on-screen nodes with pixel coordinates. Call it before deciding how to change the view.', params: P({ budget: S('integer', 'How many on-screen nodes to list (default 25)') }), run: ({ budget }) => describeView(budget) });
  bus.register({ name: 'view_snapshot', category: 'view', description: 'Render the current view to a JPEG data URL (for humans and MCP clients; the in-page agent gets screenshots automatically).', params: P({ maxWidth: S('integer', 'Downscale to this width in pixels (default 1200)') }), run: ({ maxWidth }) => { const c = snapshotCanvas(maxWidth || 1200); if (!c) throw new CypherError('Snapshot failed'); return { width: c.width, height: c.height, dataUrl: c.toDataURL('image/jpeg', 0.8) }; } });
  bus.register({ name: 'view_set_mode', category: 'view', description: 'Switch between the 2D (flat, orthographic) and 3D (orbit, perspective) views. The layout re-settles automatically.', params: P({ mode: S('string', undefined, { enum: ['2d', '3d'] }) }, ['mode']), run: ({ mode }) => { setMode(String(mode).toLowerCase()); return { mode: state.mode }; } });
  bus.register({ name: 'view_set_backend', category: 'view', description: 'Choose the rendering backend: "webgpu" (preferred, falls back automatically) or "webgl2".', params: P({ backend: S('string', undefined, { enum: ['webgpu', 'webgl2'] }) }, ['backend']), run: async ({ backend }) => { state.backendPref = backend === 'webgl2' ? 'webgl2' : 'webgpu'; await initRenderer(state.backendPref); return { backend: state.renderer && state.renderer.kind }; } });
  bus.register({ name: 'view_fit', category: 'view', description: 'Move the camera so that all visible nodes (or the given node ids) fill the viewport.', params: P({ ids: S('array', 'Node ids to fit; omit for everything visible', { items: { type: 'integer' } }) }), run: ({ ids }) => { const idx = ids ? ids.map(id => state.scene.index.get(Number(id))).filter(i => i !== undefined) : null; if (ids && !idx.length) throw new CypherError('None of those nodes are visible'); fit(true, idx); return { fitted: idx ? idx.length : state.scene.n }; } });
  bus.register({ name: 'view_show', category: 'view', description: 'Filter the view to a subgraph: pass a Cypher query that returns nodes/relationships/paths (all relationships among the returned nodes are shown), or explicit nodeIds. Other nodes are hidden until view_show_all. Returns the counts shown.', params: P({ cypher: S('string', 'Query whose returned nodes/rels/paths define the subgraph'), params: S('object'), nodeIds: S('array', undefined, { items: { type: 'integer' } }), fit: S('boolean', 'Fit the camera afterwards (default true)') }),
    run: ({ cypher, params, nodeIds, fit: doFit }) => { let nodes; let source; if (cypher) { const r = runForIds(cypher, params); nodes = r.nodes; source = String(cypher); if (!nodes.size) throw new CypherError('The query returned no nodes or relationships to show', { hint: 'Return node, relationship or path variables, e.g. MATCH (a)-[r]->(b) RETURN a, r, b' }); } else if (nodeIds && nodeIds.length) { nodes = new Set(nodeIds.map(Number).filter(id => store.nodes.has(id))); source = 'ids'; if (!nodes.size) throw new CypherError('None of those node ids exist'); } else throw new CypherError('Pass cypher or nodeIds'); state.filter = { nodeIds: nodes, relIds: null, source }; rebuildScene(); state.layout.reheat(0.4); state.followLayout = doFit !== false; if (doFit !== false) fit(true); $('hud').textContent = hudText(); return { visibleNodes: state.scene.n, visibleRels: state.scene.m, hidden: store.nodes.size - state.scene.n }; } });
  bus.register({ name: 'view_show_all', category: 'view', description: 'Remove any view filter so the whole graph is displayed.', params: P({}), run: () => { state.filter = null; rebuildScene(); state.layout.reheat(0.3); state.followLayout = true; fit(true); $('hud').textContent = hudText(); return { visibleNodes: state.scene.n, visibleRels: state.scene.m }; } });
  bus.register({ name: 'view_nearest', category: 'view', description: 'Which node is at (or nearest to) a screen position, in CSS pixels from the top-left of the canvas.', params: P({ x: S('number'), y: S('number') }, ['x', 'y']), run: ({ x, y }) => { const sc = state.scene; const pr = GW.projectAll(sc, state.cam); let best = -1, bd = Infinity; for (let i = 0; i < sc.n; i++) { const o = i * 4; if (pr[o + 3] < 0) continue; const d = Math.hypot(pr[o] - x, pr[o + 1] - y); if (d < bd) { bd = d; best = i; } } if (best < 0) return null; return { ...nodeBrief(sc.ids[best]), distancePx: Math.round(bd) }; } });
  bus.register({ name: 'camera_set', category: 'camera', description: 'Set or nudge the camera. 3D: target [x,y,z], distance, theta (azimuth, radians), phi (elevation, radians) plus deltas dTheta, dPhi, zoomBy (>1 zooms in). 2D: center [x,y], zoom (pixels per world unit), zoomBy, pan [dxPx, dyPx]. Animated.', params: P({ target: S('array', undefined, { items: { type: 'number' } }), distance: S('number'), theta: S('number'), phi: S('number'), dTheta: S('number'), dPhi: S('number'), zoomBy: S('number'), center: S('array', undefined, { items: { type: 'number' } }), zoom: S('number'), pan: S('array', '[dx, dy] in pixels', { items: { type: 'number' } }) }),
    run: a => { const cam = state.cam; const to = {}; if (cam.mode === '3d') { if (a.target) to.target = a.target.map(Number); if (a.distance) to.dist = clamp(Number(a.distance), 5, 90000); if (a.theta != null) to.theta = Number(a.theta); if (a.phi != null) to.phi = clamp(Number(a.phi), -1.5, 1.5); if (a.dTheta) to.theta = (to.theta ?? cam.theta) + Number(a.dTheta); if (a.dPhi) to.phi = clamp((to.phi ?? cam.phi) + Number(a.dPhi), -1.5, 1.5); if (a.zoomBy) to.dist = clamp((to.dist ?? cam.dist) / Number(a.zoomBy), 5, 90000); if (a.pan) { const wpp = cam.worldPerPixel(-cam.dist); const inv = M4.invert(cam.view()); const d = M4.transformDir(inv, -a.pan[0] * wpp, a.pan[1] * wpp, 0); const t = to.target || cam.target; to.target = [t[0] + d[0], t[1] + d[1], t[2] + d[2]]; } } else { if (a.center) to.center = a.center.map(Number); if (a.zoom) to.zoom = clamp(Number(a.zoom), 0.02, 200); if (a.zoomBy) to.zoom = clamp((to.zoom ?? cam.zoom) * Number(a.zoomBy), 0.02, 200); if (a.pan) { const c = to.center || cam.center; const z = to.zoom || cam.zoom; to.center = [c[0] - a.pan[0] / z, c[1] + a.pan[1] / z]; } } if (!Object.keys(to).length) throw new CypherError('Nothing to change; pass camera fields for the current mode (' + cam.mode + ')'); tweenCam(to); return cam.serialize(); } });
  bus.register({ name: 'camera_look_at', category: 'camera', description: 'Center the camera on a node (and zoom to a comfortable distance).', params: P({ id: S('integer'), distance: S('number', '3D distance (optional)'), zoom: S('number', '2D zoom (optional)') }, ['id']), run: ({ id, distance, zoom }) => { lookAt(Number(id), { distance, zoom }); return { lookingAt: nodeBrief(Number(id)) }; } });
  bus.register({ name: 'select_set', category: 'select', description: 'Select nodes (and optionally relationships) by id, replacing the current selection unless add=true. Selected nodes are highlighted and shown in the inspector.', params: P({ nodeIds: S('array', undefined, { items: { type: 'integer' } }), relIds: S('array', undefined, { items: { type: 'integer' } }), add: S('boolean') }), run: ({ nodeIds, relIds, add }) => { const ids = [...(nodeIds || []).map(Number).filter(id => store.nodes.has(id)), ...(relIds || []).map(id => -Number(id) - 1).filter(k => store.rels.has(-k - 1))]; setSelection(ids, { add: !!add }); return { selected: state.selection.size }; } });
  bus.register({ name: 'select_by_cypher', category: 'select', description: 'Select every node and relationship returned by a Cypher query (they stay visible; nothing is hidden).', params: P({ cypher: S('string'), params: S('object'), add: S('boolean') }, ['cypher']), run: ({ cypher, params, add }) => { const r = runForIds(cypher, params); setSelection([...r.nodes, ...[...r.rels].map(id => -id - 1)], { add: !!add }); return { selectedNodes: r.nodes.size, selectedRels: r.rels.size, rows: r.res.rows.length }; } });
  bus.register({ name: 'select_clear', category: 'select', description: 'Clear the selection.', params: P({}), run: () => { setSelection([]); return { selected: 0 }; } });
  bus.register({ name: 'select_expand', category: 'select', description: 'Grow the selection to include neighbours within `depth` hops (default 1) among visible nodes.', params: P({ depth: S('integer') }), run: ({ depth }) => { const d = clamp(depth || 1, 1, 6); const sc = state.scene; let frontier = new Set([...selNodes()].map(id => sc.index.get(id)).filter(i => i !== undefined)); const seen = new Set(frontier); const adj = new Map(); for (const e of sc.edges) { if (!adj.has(e.a)) adj.set(e.a, []); if (!adj.has(e.b)) adj.set(e.b, []); adj.get(e.a).push(e.b); adj.get(e.b).push(e.a); } for (let h = 0; h < d; h++) { const next = new Set(); for (const i of frontier) for (const j of adj.get(i) || []) if (!seen.has(j)) { seen.add(j); next.add(j); } frontier = next; } setSelection([...seen].map(i => sc.ids[i])); return { selected: state.selection.size }; } });
  bus.register({ name: 'layout_run', category: 'layout', description: 'Arrange visible nodes: "force" (physics, animated), "radial" (rings around the most connected node or rootId), "layered" (top-down by relationship direction), "grid", "circle" (sphere in 3D) or "random". Optional seed makes results reproducible.', params: P({ name: S('string', undefined, { enum: ['force', 'radial', 'layered', 'grid', 'circle', 'random'] }), seed: S('integer'), rootId: S('integer', 'Root node for radial'), spacing: S('number', 'World units between nodes (default 55)') }),
    run: ({ name, seed, rootId, spacing }) => { const nm = name || state.layoutName || 'force'; const dims = state.mode === '2d' ? 2 : 3; if (nm === 'force') { startForce(seed); state.followLayout = true; } else { const fn = GW.instantLayouts[nm]; if (!fn) throw new CypherError(`Unknown layout ${nm}`, { hint: 'force, radial, layered, grid, circle, random' }); state.layout.stop(); if (seed != null) state.scene.rnd = E.mulberry32(Number(seed)); fn(state.scene, { dims, spacing: spacing || 55, root: rootId != null ? Number(rootId) : null }); state.scene.dirty = true; state.scene.savePositions(); state.layout.pushPositions(); state.layoutName = nm; fit(true); persistPositionsSoon(); $('layoutBtn').textContent = 'Run layout'; } $('layoutSel').value = nm; $('hud').textContent = hudText(); return { layout: nm, nodes: state.scene.n, running: !!(state.layout && state.layout.running) }; } });
  bus.register({ name: 'layout_stop', category: 'layout', description: 'Freeze the force layout where it is.', params: P({}), run: () => { state.layout.stop(); onLayoutDone(); return { running: false }; } });
  bus.register({ name: 'layout_pin', category: 'layout', description: 'Pin nodes so the layout does not move them; optionally place them at a position (x,y,z in world units).', params: P({ ids: S('array', undefined, { items: { type: 'integer' } }), x: S('number'), y: S('number'), z: S('number') }, ['ids']), run: ({ ids, x, y, z }) => { let n = 0; for (const id of ids.map(Number)) { const i = state.scene.index.get(id); if (i === undefined) continue; state.scene.fixed.add(id); n++; if (x != null) state.scene.pos[i * 3] = Number(x); if (y != null) state.scene.pos[i * 3 + 1] = Number(y); if (z != null && state.mode === '3d') state.scene.pos[i * 3 + 2] = Number(z); state.layout.move(i); } state.layout.syncFixed(); state.scene.dirty = true; state.needsRender = true; persistPositionsSoon(); return { pinned: n }; } });
  bus.register({ name: 'layout_unpin', category: 'layout', description: 'Unpin nodes (all pinned nodes when ids is omitted).', params: P({ ids: S('array', undefined, { items: { type: 'integer' } }) }), run: ({ ids }) => { if (ids) for (const id of ids) state.scene.fixed.delete(Number(id)); else state.scene.fixed.clear(); state.layout.syncFixed(); state.layout.reheat(0.2); return { pinned: state.scene.fixed.size }; } });
  bus.register({ name: 'style_rule', category: 'style', description: 'Set the colour (hex) and/or base size for nodes with a label.', params: P({ label: S('string'), color: S('string', 'Hex colour like #F26B8A'), size: S('number', 'Base radius in world units (default 3.2)') }, ['label']), run: ({ label, color, size }) => { const rule = state.styleRules[label] || {}; if (color) { if (!/^#?[0-9a-fA-F]{3,6}$/.test(color)) throw new CypherError('color must be a hex colour like #F26B8A'); rule.color = color.startsWith('#') ? color : '#' + color; } if (size) rule.size = clamp(Number(size), 0.5, 40); state.styleRules[label] = rule; state.scene.restyle(store, styleObj()); state.needsRender = true; renderInspector(); persistPositionsSoon(); return { label, ...rule }; } });
  bus.register({ name: 'style_size_by', category: 'style', description: 'Size nodes uniformly, by degree, or by a numeric property.', params: P({ mode: S('string', undefined, { enum: ['uniform', 'degree', 'property'] }), property: S('string') }, ['mode']), run: ({ mode, property }) => { state.sizeBy = mode; if (mode === 'property') { if (!property) throw new CypherError('property is required'); state.sizeProp = property; let max = 0; for (const n of store.nodes.values()) { const v = Number(n.props[property]); if (Number.isFinite(v) && v > max) max = v; } state.sizePropScale = Math.sqrt(max) || 1; } state.scene.restyle(store, styleObj()); state.needsRender = true; renderInspector(); persistPositionsSoon(); return { sizeBy: mode, property: state.sizeProp }; } });
  bus.register({ name: 'style_color_by', category: 'style', description: 'Colour nodes by a property value instead of by label: categorical values get distinct colours (the legend lists the most common ones), numeric values with many distinct numbers get a cool-to-warm gradient. Pass an empty property to go back to label colours. Pairs well with algo_communities writeProperty or algo_pagerank writeProperty.', params: P({ property: S('string') }, ['property']), run: ({ property }) => { state.colorBy = property ? computeColorBy(String(property)) : null; state.scene.restyle(store, styleObj()); state.needsRender = true; renderLegend(); renderInspector(); persistPositionsSoon(); return state.colorBy ? { property, kind: state.colorBy.kind, values: state.colorBy.kind === 'numeric' ? { min: state.colorBy.min, max: state.colorBy.max } : state.colorBy.top } : { property: null }; } });
  bus.register({ name: 'style_reset', category: 'style', description: 'Remove all style rules, colour by label and size by degree again.', params: P({}), run: () => { state.styleRules = {}; state.sizeBy = 'degree'; state.sizeProp = null; state.colorBy = null; renderLegend(); state.scene.restyle(store, styleObj()); state.needsRender = true; renderInspector(); return { ok: true }; } });
  bus.register({ name: 'log_list', category: 'misc', description: 'Recent command log entries (what the user, the agent and MCP clients did).', params: P({ limit: S('integer') }), run: ({ limit }) => bus.log.slice(-(limit || 30)).map(e => ({ id: e.id, name: e.name, source: e.source, ok: e.ok, ms: e.ms, error: e.error, summary: e.summary })) });
}

// ---------------------------------------------------------------- interaction
const stage = $('stage'); const pointers = new Map(); let drag = null, pinch = null;
const local = e => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
stage.addEventListener('pointerdown', e => {
  if (e.target.closest('button, a, .empty')) return; stage.setPointerCapture(e.pointerId); pointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); const [x, y] = local(e); $('askInput').blur(); $('cypher').blur();
  if (pointers.size === 1) { const i = GW.pick(state.scene, state.cam, x, y); drag = { x, y, sx: x, sy: y, node: i, moved: false, button: e.button, shift: e.shiftKey, multi: e.shiftKey || e.ctrlKey || e.metaKey }; if (i >= 0) { drag.id = state.scene.ids[i]; drag.wasFixed = state.scene.fixed.has(drag.id); state.scene.fixed.add(drag.id); state.layout.syncFixed(); } state.followLayout = false; }
  else if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), zoom: state.cam.zoom, dist: state.cam.dist }; if (drag && drag.node >= 0 && !drag.wasFixed) state.scene.fixed.delete(drag.id); drag = null; }
});
stage.addEventListener('pointermove', e => {
  const [x, y] = local(e); if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && pointers.size === 2) { const [a, b] = [...pointers.values()]; const f = Math.hypot(a.x - b.x, a.y - b.y) / pinch.d; if (state.cam.mode === '2d') state.cam.zoom = clamp(pinch.zoom * f, 0.02, 200); else state.cam.dist = clamp(pinch.dist / f, 5, 90000); state.needsRender = true; return; }
  if (drag) {
    const dx = x - drag.x, dy = y - drag.y; drag.x = x; drag.y = y; if (Math.hypot(x - drag.sx, y - drag.sy) > 3) drag.moved = true;
    if (drag.node >= 0) { moveNode(drag.node, dx, dy); state.layout.move(drag.node); if (state.layout.running || state.scene.n < 3000) state.layout.reheat(0.15); }
    else if (state.cam.mode === '2d') { state.cam.center[0] -= dx / state.cam.zoom; state.cam.center[1] += dy / state.cam.zoom; }
    else if (drag.button === 2 || drag.shift) panTarget(dx, dy);
    else { state.cam.theta -= dx * 0.006; state.cam.phi = clamp(state.cam.phi + dy * 0.006, -1.5, 1.5); }
    state.needsRender = true; return;
  }
  const i = GW.pick(state.scene, state.cam, x, y);
  if (i !== state.hover) { state.hover = i; state.scene.setSelection(selNodes(), i); state.needsRender = true; stage.style.cursor = i >= 0 ? 'pointer' : ''; }
  showTip(i, x, y);
});
function endPointer(e) {
  pointers.delete(e.pointerId); if (pinch && pointers.size < 2) pinch = null; if (!drag) return; const d = drag; drag = null;
  if (d.node >= 0 && !d.wasFixed) { state.scene.fixed.delete(d.id); state.layout.syncFixed(); }
  if (!d.moved && e.type === 'pointerup') { if (d.node >= 0) toggleSelect(d.id, d.multi); else { const k = GW.pickEdge(state.scene, state.cam, d.x, d.y); if (k >= 0) toggleSelect(-state.scene.edges[k].id - 1, d.multi); else if (!d.multi) setSelection([]); } }
  if (d.node >= 0 && d.moved) persistPositionsSoon();
}
stage.addEventListener('pointerup', endPointer); stage.addEventListener('pointercancel', endPointer);
stage.addEventListener('pointerleave', () => { if (state.hover >= 0 && !drag) { state.hover = -1; state.scene.setSelection(selNodes(), -1); state.needsRender = true; } $('tip').hidden = true; });
stage.addEventListener('wheel', e => { e.preventDefault(); const [x, y] = local(e); zoomAt(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016)), x, y); }, { passive: false });
stage.addEventListener('contextmenu', e => e.preventDefault());
stage.addEventListener('dblclick', e => { const [x, y] = local(e); const i = GW.pick(state.scene, state.cam, x, y); if (i >= 0) lookAt(state.scene.ids[i]); else fit(true); });
function showTip(i, x, y) { const tip = $('tip'); if (i < 0 || drag) { tip.hidden = true; return; } const node = store.nodes.get(state.scene.ids[i]); tip.textContent = ''; const l = document.createElement('span'); l.className = 'tip-label'; l.style.color = labelHex([...node.labels][0] || ''); l.textContent = ':' + [...node.labels].join(':'); tip.append(l, ' ' + state.scene.names[i]); tip.hidden = false; tip.style.left = (x + 14) + 'px'; tip.style.top = (y + 14) + 'px'; }
window.addEventListener('keydown', e => {
  const inText = /^(TEXTAREA|INPUT|SELECT)$/.test(document.activeElement && document.activeElement.tagName);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !inText) { e.preventDefault(); bus.dispatch(e.shiftKey ? 'graph_redo' : 'graph_undo', {}, { source: 'user' }); return; }
  if (inText) return;
  if (e.key === 'Escape') setSelection([]); else if (e.key === 'f') fit(true); else if (e.key === '2') setMode('2d'); else if (e.key === '3') setMode('3d');
});

// ---------------------------------------------------------------- UI: top bar, tabs, editor
function updateCounts() { $('counts').textContent = `${store.nodes.size} nodes, ${store.rels.size} relationships`; $('undoBtn').disabled = !store.undoStack.length; $('redoBtn').disabled = !store.redoStack.length; }
function updateModeUI() { for (const b of $('modeSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === state.mode); }
function updateBackendUI() { const kind = state.renderer ? state.renderer.kind : ''; for (const b of $('backendSeg').querySelectorAll('button')) { b.classList.toggle('on', b.dataset.v === kind); if (b.dataset.v === 'webgpu' && !navigator.gpu) { b.disabled = true; b.title = 'WebGPU is not available in this browser'; } } $('hud').textContent = hudText(); }
$('modeSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (b) bus.dispatch('view_set_mode', { mode: b.dataset.v }, { source: 'user' }); });
$('backendSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (b && !b.disabled) bus.dispatch('view_set_backend', { backend: b.dataset.v }, { source: 'user' }); });
$('layoutBtn').addEventListener('click', () => { if (state.layout.running && $('layoutSel').value === 'force') bus.dispatch('layout_stop', {}, { source: 'user' }); else bus.dispatch('layout_run', { name: $('layoutSel').value }, { source: 'user' }); });
$('layoutSel').addEventListener('change', () => bus.dispatch('layout_run', { name: $('layoutSel').value }, { source: 'user' }));
$('fitBtn').addEventListener('click', () => bus.dispatch('view_fit', {}, { source: 'user' }));
$('undoBtn').addEventListener('click', () => bus.dispatch('graph_undo', {}, { source: 'user' }));
$('redoBtn').addEventListener('click', () => bus.dispatch('graph_redo', {}, { source: 'user' }));
$('panelBtn').addEventListener('click', () => { document.body.classList.toggle('side-open'); setTimeout(resize, 50); });
$('search').addEventListener('keydown', async e => {
  if (e.key === 'Escape') { $('search').value = ''; $('search').blur(); setSelection([]); return; } if (e.key !== 'Enter') return; const q = $('search').value.trim(); if (!q) return;
  const fq = /[*~"+\-:]/.test(q) ? q : q.split(/\s+/).map(w => w.length > 3 ? `${w}* ${w}~` : `${w}*`).join(' ');
  const r = await bus.dispatch('search_fulltext', { query: fq, limit: 60 }, { source: 'user' });
  if (!r.ok) return toast(r.error); const hits = r.result.hits; if (!hits.length) return toast('No node matches ' + JSON.stringify(q));
  const ids = hits.filter(h => h.score >= hits[0].score * 0.5).map(h => h.id); setSelection(ids);
  const vis = ids.filter(id => state.scene.index.has(id)); if (!vis.length) return toast(`${ids.length} match${ids.length === 1 ? 'es' : ''} hidden by the current view; use Show all`);
  if (vis.length === 1) lookAt(vis[0]); else bus.dispatch('view_fit', { ids: vis }, { source: 'user' });
});
$('genBtn').addEventListener('click', async () => { const n = Math.max(1, Math.min(100000, Number($('genCount').value) || 5000)); if (n > 30000 && !await askDialog(`${n} nodes will take a while to lay out and to save. Continue?`)) return; const r = await bus.dispatch('io_generate', { nodes: n, degree: 3, seed: Date.now() % 100000 }, { source: 'user' }); if (!r.ok) toast(r.error); else toast(`Generated ${r.result.nodes} nodes and ${r.result.relationships} relationships`); });
$('emptyDemo').addEventListener('click', () => bus.dispatch('io_load_demo', {}, { source: 'user' }));
for (const b of $('tabs').querySelectorAll('button')) b.addEventListener('click', () => showTab(b.dataset.tab));
function showTab(name) { for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === name); for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== 'tab-' + name; if (name === 'log') renderLog(); if (name === 'data') renderCheckpoints(); if (name === 'tools') renderTools(); }
const editor = $('cypher');
editor.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runCypher(); } else if (e.key === 'Tab') { e.preventDefault(); const s = editor.selectionStart; editor.setRangeText('  ', s, editor.selectionEnd, 'end'); } });
$('runBtn').addEventListener('click', runCypher);
$('profileBtn').addEventListener('click', async () => {
  const src = editor.value; const q = src.replace(/^\s*(EXPLAIN|PROFILE)\s+/i, ''); if (!q.trim()) return; const shift = src.length - q.length - 8;
  const r = await bus.dispatch('query_run', { cypher: 'PROFILE ' + q }, { source: 'user' });
  if (!r.ok) { if (r.pos != null) r.pos += shift; return showQueryError(r); }
  renderResults(r.result, q); showTab('results');
});
$('explainBtn').addEventListener('click', async () => { const r = await bus.dispatch('query_explain', { cypher: editor.value }, { source: 'user' }); if (r.ok) renderResults({ columns: ['step'], rows: r.result.plan.map(s => [s]), stats: {}, ms: 0, plan: true }, ''); else showQueryError(r); });
$('showAllBtn').addEventListener('click', () => bus.dispatch('view_show_all', {}, { source: 'user' }));
$('showBtn').addEventListener('click', async () => { const r = await bus.dispatch('view_show', { cypher: editor.value }, { source: 'user' }); if (!r.ok) showQueryError(r); else showTab('results'); });
let history = []; try { history = JSON.parse(LS.get('graphwright.history') || '[]'); } catch (e) { history = []; }
function renderHistory() { const sel = $('histSel'); sel.textContent = ''; const o = document.createElement('option'); o.value = ''; o.textContent = 'history'; sel.append(o); history.forEach((q, i) => { const op = document.createElement('option'); op.value = String(i); op.textContent = q.replace(/\s+/g, ' ').slice(0, 60); sel.append(op); }); }
function remember(q) { history = [q, ...history.filter(x => x !== q)].slice(0, 25); LS.set('graphwright.history', JSON.stringify(history)); renderHistory(); }
$('histSel').addEventListener('change', () => { const i = $('histSel').value; if (i !== '') { editor.value = history[Number(i)]; editor.focus(); } $('histSel').value = ''; });
async function runCypher() {
  const cypher = editor.value.trim(); if (!cypher) return; $('qstatus').textContent = 'running'; remember(cypher);
  const statements = E.splitStatements(cypher);
  if (statements.length > 1) { const r = await bus.dispatch('io_run_script', { script: cypher }, { source: 'user' }); if (!r.ok) { showQueryError(r); return; } renderResults({ columns: ['statement', 'rows', 'stats'], rows: r.result.map(x => [x.statement, x.rows, JSON.stringify(x.stats)]), stats: {}, ms: 0 }, cypher); showTab('results'); return; }
  const r = await bus.dispatch('query_run', { cypher }, { source: 'user' });
  if (!r.ok) { showQueryError(r); return; }
  renderResults(r.result, cypher); showTab('results');
  if ($('autoShowChk').checked) { const ids = idsFromResult(r.result); if (ids.nodes.size) { state.filter = { nodeIds: ids.nodes, relIds: null, source: cypher }; rebuildScene(); state.layout.reheat(0.35); state.followLayout = true; fit(true); $('hud').textContent = hudText(); } }
}
function showQueryError(r) {
  const el = $('tab-results'); el.textContent = ''; const box = document.createElement('div'); box.className = 'err';
  const h = document.createElement('div'); h.className = 'err-title'; h.textContent = r.error; box.append(h);
  if (r.pos != null) { const src = editor.value; const start = Math.max(0, r.pos - 30), end = Math.min(src.length, r.pos + 30); const pre = document.createElement('pre'); pre.className = 'err-snip'; pre.textContent = (start > 0 ? '…' : '') + src.slice(start, end).replace(/\n/g, ' ') + (end < src.length ? '…' : '') + '\n' + ' '.repeat((start > 0 ? 1 : 0) + (r.pos - start)) + '^'; box.append(pre); try { editor.focus(); editor.setSelectionRange(r.pos, r.pos + 1); } catch (e) { /* ignore */ } }
  if (r.hint) { const p = document.createElement('div'); p.className = 'muted'; p.textContent = r.hint; box.append(p); }
  if (r.expected && r.expected.length) { const p = document.createElement('div'); p.className = 'muted'; p.textContent = 'Expected: ' + r.expected.join(', '); box.append(p); }
  el.append(box); $('qstatus').textContent = 'error'; showTab('results');
}
function statsText(st) { if (!st) return ''; const parts = []; if (st.nodesCreated) parts.push(`${st.nodesCreated} nodes created`); if (st.relationshipsCreated) parts.push(`${st.relationshipsCreated} relationships created`); if (st.propertiesSet) parts.push(`${st.propertiesSet} properties set`); if (st.labelsAdded) parts.push(`${st.labelsAdded} labels added`); if (st.nodesDeleted) parts.push(`${st.nodesDeleted} nodes deleted`); if (st.relationshipsDeleted) parts.push(`${st.relationshipsDeleted} relationships deleted`); return parts.length ? ', ' + parts.join(', ') : ''; }
function chipFor(v) {
  const b = document.createElement('button'); b.className = 'chip';
  if (v._type === 'node') { const label = v.labels[0] || ''; b.style.setProperty('--c', labelHex(label)); b.textContent = (v.labels.length ? ':' + v.labels.join(':') + ' ' : '') + (v.props.name ?? v.props.title ?? '#' + v.id); b.title = JSON.stringify(v.props); b.addEventListener('click', e => { toggleSelect(v.id, e.shiftKey); if (state.scene.index.has(v.id)) lookAt(v.id); }); }
  else if (v._type === 'rel') { b.classList.add('rel'); b.textContent = '[:' + v.type + ']'; b.title = JSON.stringify(v.props); b.addEventListener('click', e => { toggleSelect(-v.id - 1, e.shiftKey); }); }
  return b;
}
function renderValue(v) {
  const span = document.createElement('span');
  if (v === null || v === undefined) { span.className = 'muted'; span.textContent = 'null'; }
  else if (typeof v === 'object' && v._type === 'node' || typeof v === 'object' && v._type === 'rel') span.append(chipFor(v));
  else if (typeof v === 'object' && v._type === 'path') { v.nodes.forEach((n, i) => { span.append(chipFor(n)); if (i < v.rels.length) { const r = v.rels[i]; const arrow = document.createElement('span'); arrow.className = 'arrow'; arrow.textContent = r.start === n.id ? '→' : '←'; span.append(arrow, chipFor(r), arrow.cloneNode(true)); } }); }
  else if (Array.isArray(v) && v.some(x => x && typeof x === 'object' && x._type)) v.forEach((x, i) => { if (i) span.append(', '); span.append(renderValue(x)); });
  else if (typeof v === 'object') { span.className = 'mono'; span.textContent = JSON.stringify(v); }
  else { span.textContent = String(v); if (typeof v === 'number') span.className = 'num'; }
  return span;
}
function renderResults(res, cypher) {
  state.lastResult = res; const el = $('tab-results'); el.textContent = ''; if (!res) return;
  const head = document.createElement('div'); head.className = 'res-head';
  head.textContent = res.plan ? `Plan, ${res.rows.length} steps` : `${res.rows.length}${res.truncated ? ' of ' + res.totalRows : ''} rows, ${res.ms} ms${statsText(res.stats)}`;
  const json = document.createElement('button'); json.className = 'btn small'; json.textContent = 'JSON'; json.addEventListener('click', () => { const pre = document.createElement('pre'); pre.className = 'json'; pre.textContent = JSON.stringify(res, null, 2); el.replaceChildren(head, pre); }); head.append(' ', json); el.append(head);
  if (res.warnings && res.warnings.length) for (const w of res.warnings) { const d = document.createElement('div'); d.className = 'warn'; d.textContent = w; el.append(d); }
  if (res.profile && res.profile.length) {
    const t = document.createElement('table'); t.className = 'profile'; const hr = document.createElement('tr'); for (const h of ['step', 'rows out', 'ms']) { const th = document.createElement('th'); th.textContent = h; hr.append(th); } t.append(hr);
    const maxMs = Math.max(0.01, ...res.profile.map(x => x.ms));
    for (const x of res.profile) { const tr = document.createElement('tr'); const a = document.createElement('td'); a.className = 'mono'; a.textContent = x.step; const b = document.createElement('td'); b.className = 'num'; b.textContent = x.rows.toLocaleString(); const c = document.createElement('td'); c.className = 'num bar'; c.textContent = x.ms; c.style.setProperty('--w', Math.round(x.ms / maxMs * 100) + '%'); tr.append(a, b, c); t.append(tr); }
    const wrap = document.createElement('div'); wrap.className = 'scroll-x'; wrap.append(t); el.append(wrap);
  }
  if (!res.columns.length) { const d = document.createElement('div'); d.className = 'muted'; d.textContent = res.plan ? '' : 'No rows returned.'; el.append(d); $('qstatus').textContent = 'done'; return; }
  const table = document.createElement('table'); const thead = document.createElement('thead'); const tr = document.createElement('tr'); for (const c of res.columns) { const th = document.createElement('th'); th.textContent = c; tr.append(th); } thead.append(tr); table.append(thead);
  const tb = document.createElement('tbody'); for (const row of res.rows) { const r = document.createElement('tr'); for (const v of row) { const td = document.createElement('td'); td.append(renderValue(v)); r.append(td); } tb.append(r); } table.append(tb);
  const wrap = document.createElement('div'); wrap.className = 'scroll-x'; wrap.append(table); el.append(wrap); $('qstatus').textContent = 'done';
}
function renderLog() {
  const el = $('tab-log'); el.textContent = ''; const entries = bus.log.slice(-200).reverse(); if (!entries.length) { el.innerHTML = '<p class="muted">Every command from you, the agent and MCP clients lands here.</p>'; return; }
  for (const e of entries) { const row = document.createElement('div'); row.className = 'log-row ' + (e.ok ? 'ok' : 'bad'); const t = new Date(e.t).toLocaleTimeString(); const src = document.createElement('span'); src.className = 'src ' + e.source; src.textContent = e.source; const nm = document.createElement('span'); nm.className = 'mono'; nm.textContent = e.name; const ms = document.createElement('span'); ms.className = 'muted'; ms.textContent = e.ms != null ? e.ms + ' ms' : ''; const sum = document.createElement('span'); sum.className = 'sum'; sum.textContent = e.ok ? (e.summary || '') : (e.error || ''); sum.title = JSON.stringify(e.args); const time = document.createElement('span'); time.className = 'muted'; time.textContent = t; row.append(time, src, nm, ms, sum); el.append(row); }
}
function renderTools() {
  const el = $('tab-tools'); el.textContent = '';
  const intro = document.createElement('p'); intro.textContent = `Every action in this app is a command. ${bus.commands.size} commands are exposed as tools with JSON schemas, so an agent can operate the database and the 3D view exactly like you do. The in-page agent uses them directly; external agents reach them through the local proxy (HTTP or MCP).`; el.append(intro);
  const cfg = document.createElement('pre'); cfg.className = 'json'; cfg.textContent = `# Local proxy (Node 22+, no dependencies)\nnode proxy/server.js --port 8787 --root dist\n# then open http://localhost:8787 and drive the live tab:\ncurl -X POST http://localhost:8787/api/db/command -H 'content-type: application/json' \\\n  -d '{"name":"view_show","args":{"cypher":"MATCH (p:Person)-[r]->(c:Company) RETURN p,r,c"}}'\n\n# MCP (stdio): add to your client, e.g. claude_desktop_config.json\n{ "mcpServers": { "graphwright": { "command": "node", "args": ["/path/to/proxy/server.js", "--mcp", "--port", "8787"] } } }`; el.append(cfg);
  const man = bus.manifest('mcp'); const copy = document.createElement('button'); copy.className = 'btn small'; copy.textContent = 'Copy manifest'; copy.addEventListener('click', () => { const text = JSON.stringify(man, null, 2); if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast('Manifest copied'), () => { $('dataText').value = text; showTab('data'); toast('Manifest is in the Data text box'); }); else { $('dataText').value = text; showTab('data'); } }); el.append(copy);
  const list = document.createElement('div'); list.className = 'tool-list';
  for (const c of bus.list()) { const d = document.createElement('details'); const s = document.createElement('summary'); s.innerHTML = `<span class="mono">${c.name}</span> <span class="muted">${c.category}${c.mutates ? ', writes' : ''}</span>`; d.append(s); const p = document.createElement('p'); p.textContent = c.description; d.append(p); const pre = document.createElement('pre'); pre.className = 'json'; pre.textContent = JSON.stringify(c.params, null, 1); d.append(pre); list.append(d); }
  el.append(list);
}
function renderData() {
  $('proxyRow').hidden = !state.proxy;
}
$('demoBtn').addEventListener('click', () => bus.dispatch('io_load_demo', {}, { source: 'user' }));
$('clearBtn').addEventListener('click', async () => { if (await askDialog('Delete every node and relationship? You can undo this.')) bus.dispatch('graph_clear', { confirm: true }, { source: 'user' }); });
$('resetBtn').addEventListener('click', async () => { if (!await askDialog('Forget the saved graph and layout in this browser and reload the demo?')) return; LS.del('graphwright.db'); LS.del('graphwright.view'); location.reload(); });
async function exportTo(format) {
  const r = await bus.dispatch('io_export', { format }, { source: 'user' }); if (!r.ok) return toast(r.error);
  const text = format === 'cypher' ? r.result.cypher : JSON.stringify(r.result); const name = format === 'cypher' ? 'graph.cypher.txt' : 'graph.json';
  if (state.downloads) { try { await state.downloads.save({ filename: name, data: text }); toast('Saved ' + name); return; } catch (e) { if (e && e.code === 'declined') return; } }
  try { const blob = new Blob([text], { type: 'text/plain' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); } catch (e) { /* fall through */ }
  $('dataText').value = text; toast('Export is in the text box below (copy it)');
}
$('exportBtn').addEventListener('click', () => exportTo('json')); $('exportCypherBtn').addEventListener('click', () => exportTo('cypher'));
$('importBtn').addEventListener('click', async () => {
  const text = $('dataText').value.trim(); if (!text) return toast('Paste JSON or a Cypher script first');
  let r; if (text.startsWith('{')) { let data; try { data = JSON.parse(text); } catch (e) { return toast('That is not valid JSON'); } r = await bus.dispatch('io_import', { data, merge: $('importMergeChk').checked }, { source: 'user' }); }
  else r = await bus.dispatch('io_run_script', { script: text }, { source: 'user' });
  if (!r.ok) toast(r.error); else { const w = (r.result && r.result.warnings) || []; toast(w.length ? 'Imported with warnings: ' + w.join('; ') : 'Imported'); if (!state.filter) fit(true); }
});
$('csvMode').addEventListener('change', () => { const rels = $('csvMode').value === 'rels'; $('csvRelFields').hidden = !rels; $('csvId').hidden = rels; $('csvLabel').placeholder = rels ? 'relationship type' : 'node label'; });
$('csvBtn').addEventListener('click', async () => {
  const csv = $('dataText').value; if (!csv.trim()) return toast('Paste CSV (with a header row) into the text box first');
  const mode = $('csvMode').value; const args = { csv, mode };
  const parseEnd = (t) => { const m = /^\s*([^.=]+)\.([^=]+)=(.+)$/.exec(t || ''); return m ? { label: m[1].trim(), property: m[2].trim(), column: m[3].trim() } : null; };
  if (mode === 'nodes') { args.label = $('csvLabel').value.trim(); if ($('csvId').value.trim()) args.idProperty = $('csvId').value.trim(); if (!args.label) return toast('Give the nodes a label'); }
  else { args.type = $('csvLabel').value.trim(); args.from = parseEnd($('csvFrom').value); args.to = parseEnd($('csvTo').value); if (!args.type || !args.from || !args.to) return toast('Fill in the type and both ends as Label.property=column'); }
  const r = await bus.dispatch('io_import_csv', args, { source: 'user' }); if (!r.ok) toast(r.error); else { toast(`Imported: ${JSON.stringify(r.result).slice(0, 120)}`); if (!state.filter) fit(true); }
});
async function renderCheckpoints() {
  let list = []; try { list = (await bus.commands.get('db_checkpoint_list').run({})).checkpoints; } catch (e) { list = []; }
  const sel = $('ckSel'); const keep = sel.value; sel.textContent = '';
  if (!list.length) { const o = document.createElement('option'); o.value = ''; o.textContent = 'none saved yet'; sel.append(o); }
  for (const c of list) { const o = document.createElement('option'); o.value = c.name; o.textContent = `${c.name} (${c.nodes} nodes)`; sel.append(o); }
  if (keep && list.some(c => c.name === keep)) sel.value = keep; $('ckRestore').disabled = $('ckDelete').disabled = !list.length;
}
$('ckSave').addEventListener('click', async () => { const name = await askDialog('Name this checkpoint', { input: `checkpoint ${new Date().toLocaleString()}` }); if (name === null) return; const r = await bus.dispatch('db_checkpoint_save', { name: name || undefined }, { source: 'user' }); toast(r.ok ? `Saved checkpoint "${r.result.saved}"` : r.error); renderCheckpoints(); });
$('ckRestore').addEventListener('click', async () => { const name = $('ckSel').value; if (!name) return; if (!await askDialog(`Replace the current graph with "${name}"? The current graph is saved as a checkpoint first.`)) return; const r = await bus.dispatch('db_checkpoint_restore', { name }, { source: 'user' }); toast(r.ok ? `Restored "${name}"` : r.error); renderCheckpoints(); });
$('ckDelete').addEventListener('click', async () => { const name = $('ckSel').value; if (!name) return; if (!await askDialog(`Delete the checkpoint "${name}"?`)) return; const r = await bus.dispatch('db_checkpoint_delete', { name }, { source: 'user' }); if (!r.ok) toast(r.error); renderCheckpoints(); });
$('extractBtn').addEventListener('click', () => {
  const text = $('dataText').value.trim(); if (!text) return toast('Paste some text into the box first');
  if (text.length > 20000) return toast('That is a lot of text; paste up to about 20,000 characters at a time');
  document.body.classList.add('side-open');
  ask(`Turn the text below into graph data.
1. Reuse labels, relationship types and property names from the schema where they fit; otherwise use clear new ones (PascalCase labels, UPPER_SNAKE_CASE relationship types, camelCase properties).
2. Call db_checkpoint_save first.
3. Write everything with one io_run_script call. MERGE every entity on its name property so repeated mentions and existing nodes are reused, MERGE the relationships, and store facts such as dates, amounts and roles as properties.
4. Call view_show with a query that returns the nodes you created or touched and the relationships between them.
5. Reply with one or two sentences on what you added.

Text:
<<<
${text}
>>>`, `Extract a graph from the pasted text (${text.length.toLocaleString()} characters)`);
});
$('pushBtn').addEventListener('click', async () => { try { const res = await fetch('/api/db/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: store.toJSON() }) }); toast(res.ok ? 'Pushed to the proxy store' : 'Push failed'); } catch (e) { toast('Push failed: ' + e.message); } });
$('pullBtn').addEventListener('click', async () => { try { const res = await fetch('/api/db/export'); const j = await res.json(); const r = await bus.dispatch('io_import', { data: j, merge: false }, { source: 'user' }); toast(r.ok ? 'Pulled from the proxy store' : r.error); } catch (e) { toast('Pull failed: ' + e.message); } });

// ---------------------------------------------------------------- inspector
function parseInput(text) { const t = text.trim(); if (t === '') return null; if (/^(true|false|null|-?\d+(\.\d+)?|\[.*\]|\{.*\})$/s.test(t)) { try { return JSON.parse(t); } catch (e) { /* string */ } } return text; }
function propRow(ent, kind, key, value) {
  const tr = document.createElement('tr'); const k = document.createElement('td'); k.className = 'k'; k.textContent = key; const v = document.createElement('td'); const inp = document.createElement('input'); inp.value = typeof value === 'string' ? value : JSON.stringify(value); inp.title = 'Enter to save. Numbers, true/false, null and [lists] are parsed; anything else is text.';
  const commit = async () => { const nv = parseInput(inp.value); if (JSON.stringify(nv) === JSON.stringify(value)) return; const r = await bus.dispatch('graph_set', { id: ent.id, kind, props: { [key]: nv } }, { source: 'user' }); if (!r.ok) { toast(r.error); inp.value = typeof value === 'string' ? value : JSON.stringify(value); } };
  inp.addEventListener('change', commit); inp.addEventListener('keydown', e => { if (e.key === 'Enter') inp.blur(); }); v.append(inp); tr.append(k, v); return tr;
}
function renderInspector() {
  const el = $('inspector'); el.textContent = ''; const sel = [...state.selection]; const h = document.createElement('h2');
  if (!sel.length) {
    h.textContent = 'Schema'; el.append(h); const sch = E.describeSchema(store, { samples: 1 });
    if (!Object.keys(sch.labels).length) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'No nodes yet. Load the demo from the Data tab, or run CREATE (n:Person {name:"Ada"}).'; el.append(p); }
    const ul = document.createElement('div'); ul.className = 'schema';
    for (const [label, info] of Object.entries(sch.labels).sort((a, b) => b[1].count - a[1].count)) { const row = document.createElement('div'); row.className = 'srow'; const sw = document.createElement('input'); sw.type = 'color'; sw.value = labelHex(label); sw.title = 'Colour for :' + label; sw.addEventListener('input', () => bus.dispatch('style_rule', { label, color: sw.value }, { source: 'user' })); const b = document.createElement('button'); b.className = 'link'; b.textContent = label; b.title = 'Select all :' + label; b.addEventListener('click', () => bus.dispatch('select_by_cypher', { cypher: `MATCH (n:\`${label}\`) RETURN n` }, { source: 'user' })); const c = document.createElement('span'); c.className = 'muted'; c.textContent = info.count; const props = document.createElement('div'); props.className = 'muted small'; props.textContent = Object.keys(info.properties).join(', '); row.append(sw, b, c, props); ul.append(row); }
    el.append(ul);
    const rt = Object.entries(sch.relationshipTypes).sort((a, b) => b[1].count - a[1].count);
    if (rt.length) { const h3 = document.createElement('h3'); h3.textContent = 'Relationships'; el.append(h3); const rl = document.createElement('div'); rl.className = 'schema'; for (const [type, info] of rt) { const row = document.createElement('div'); row.className = 'srow'; const b = document.createElement('button'); b.className = 'link mono'; b.textContent = type; b.title = 'Show only these relationships'; b.addEventListener('click', () => bus.dispatch('view_show', { cypher: `MATCH (a)-[r:\`${type}\`]->(b) RETURN a, r, b` }, { source: 'user' })); const c = document.createElement('span'); c.className = 'muted'; c.textContent = info.count; const pat = document.createElement('div'); pat.className = 'muted small'; pat.textContent = Object.keys(info.patterns).slice(0, 3).join('  '); row.append(b, c, pat); rl.append(row); } el.append(rl); }
    if (sch.indexes && sch.indexes.length) { const h3 = document.createElement('h3'); h3.textContent = 'Indexes'; el.append(h3); const il = document.createElement('div'); il.className = 'schema'; for (const i of sch.indexes) { const row = document.createElement('div'); row.className = 'muted small mono'; row.textContent = `${i.type === 'FULLTEXT' || i.type === 'VECTOR' ? i.type.toLowerCase().replace('fulltext', 'full-text') + ' ' + i.name + ' ' : ''}:${i.label}(${i.property})${i.unique ? ' unique' : ''}`; il.append(row); } el.append(il); }
    const sz = document.createElement('label'); sz.className = 'field'; sz.textContent = 'Size by '; const sel2 = document.createElement('select'); for (const [v, t] of [['degree', 'connections'], ['uniform', 'nothing'], ['property', 'a property']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; sel2.append(o); } sel2.value = state.sizeBy; sel2.addEventListener('change', async () => { if (sel2.value === 'property') { const p = await askDialog('Which numeric property should set node size?', { input: state.sizeProp || 'years' }); if (p) bus.dispatch('style_size_by', { mode: 'property', property: p }, { source: 'user' }); else sel2.value = state.sizeBy; } else bus.dispatch('style_size_by', { mode: sel2.value }, { source: 'user' }); }); sz.append(sel2); el.append(sz);
    if (state.filter) { const p = document.createElement('p'); p.className = 'muted small'; p.textContent = `Showing ${state.scene.n} of ${store.nodes.size} nodes. `; const b = document.createElement('button'); b.className = 'link'; b.textContent = 'Show all'; b.addEventListener('click', () => bus.dispatch('view_show_all', {}, { source: 'user' })); p.append(b); el.append(p); }
    return;
  }
  const toolbar = document.createElement('div'); toolbar.className = 'row';
  const btn = (label, fn, cls) => { const b = document.createElement('button'); b.className = 'btn small' + (cls ? ' ' + cls : ''); b.textContent = label; b.addEventListener('click', fn); toolbar.append(b); return b; };
  if (sel.length === 1 && sel[0] >= 0) {
    const node = store.nodes.get(sel[0]); if (!node) return; const labels = [...node.labels];
    h.textContent = styleObj().nameOf(node); el.append(h);
    const lab = document.createElement('div'); lab.className = 'labels'; for (const l of labels) { const s = document.createElement('span'); s.className = 'lbl'; s.style.setProperty('--c', labelHex(l)); s.textContent = ':' + l; lab.append(s); } const idm = document.createElement('span'); idm.className = 'muted small'; idm.textContent = `id ${node.id}, ${store.degree(node.id)} connections`; lab.append(idm); el.append(lab);
    btn('Neighbours', () => bus.dispatch('select_expand', { depth: 1 }, { source: 'user' })); btn('Focus', () => bus.dispatch('view_show', { cypher: `MATCH (n) WHERE id(n) = ${node.id} OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m` }, { source: 'user' })); btn('Look at', () => bus.dispatch('camera_look_at', { id: node.id }, { source: 'user' }));
    const pinned = state.scene.fixed.has(node.id); btn(pinned ? 'Unpin' : 'Pin', () => bus.dispatch(pinned ? 'layout_unpin' : 'layout_pin', { ids: [node.id] }, { source: 'user' }).then(renderInspector));
    btn('Delete', async () => { if (await askDialog(`Delete ${h.textContent} and its ${store.degree(node.id)} relationships? You can undo.`)) bus.dispatch('graph_delete', { nodeIds: [node.id], detach: true }, { source: 'user' }); }, 'danger'); el.append(toolbar);
    const table = document.createElement('table'); table.className = 'props'; for (const k of Object.keys(node.props).sort()) table.append(propRow(node, 'node', k, node.props[k])); el.append(table);
    const add = document.createElement('div'); add.className = 'row'; const ki = document.createElement('input'); ki.placeholder = 'new property'; const vi = document.createElement('input'); vi.placeholder = 'value'; const ab = document.createElement('button'); ab.className = 'btn small'; ab.textContent = 'Add'; ab.addEventListener('click', async () => { if (!ki.value.trim()) return; const r = await bus.dispatch('graph_set', { id: node.id, props: { [ki.value.trim()]: parseInput(vi.value) } }, { source: 'user' }); if (!r.ok) toast(r.error); }); add.append(ki, vi, ab); el.append(add);
    const rels = document.createElement('div'); rels.className = 'rels'; const seen = new Set();
    for (const [rel, other] of store.adjacent(node, 'both')) { if (seen.has(rel.id)) continue; seen.add(rel.id); const row = document.createElement('div'); row.className = 'rel-row'; const out = rel.start === node.id; const t = document.createElement('button'); t.className = 'link mono'; t.textContent = (out ? '→ ' : '← ') + rel.type; t.addEventListener('click', () => toggleSelect(-rel.id - 1, false)); row.append(t, ' ', chipFor(E.toPlain(other))); rels.append(row); }
    if (seen.size) { const h3 = document.createElement('h3'); h3.textContent = 'Relationships'; el.append(h3, rels); }
    return;
  }
  if (sel.length === 1 && sel[0] < 0) {
    const rel = store.rels.get(-sel[0] - 1); if (!rel) return; const a = store.nodes.get(rel.start), b = store.nodes.get(rel.end);
    h.textContent = ':' + rel.type; el.append(h); const line = document.createElement('div'); line.className = 'labels'; line.append(chipFor(E.toPlain(a)), ' → ', chipFor(E.toPlain(b))); el.append(line);
    btn('Delete', async () => { if (await askDialog('Delete this relationship? You can undo.')) bus.dispatch('graph_delete', { relIds: [rel.id] }, { source: 'user' }); }, 'danger'); el.append(toolbar);
    const table = document.createElement('table'); table.className = 'props'; for (const k of Object.keys(rel.props).sort()) table.append(propRow(rel, 'rel', k, rel.props[k])); el.append(table);
    const add = document.createElement('div'); add.className = 'row'; const ki = document.createElement('input'); ki.placeholder = 'new property'; const vi = document.createElement('input'); vi.placeholder = 'value'; const ab = document.createElement('button'); ab.className = 'btn small'; ab.textContent = 'Add'; ab.addEventListener('click', async () => { if (!ki.value.trim()) return; const r = await bus.dispatch('graph_set', { id: rel.id, kind: 'rel', props: { [ki.value.trim()]: parseInput(vi.value) } }, { source: 'user' }); if (!r.ok) toast(r.error); }); add.append(ki, vi, ab); el.append(add);
    return;
  }
  const ns = selNodes(); h.textContent = `${ns.size} nodes${sel.length - ns.size ? `, ${sel.length - ns.size} relationships` : ''} selected`; el.append(h);
  btn('Focus', () => bus.dispatch('view_show', { nodeIds: [...ns] }, { source: 'user' })); btn('Fit', () => bus.dispatch('view_fit', { ids: [...ns] }, { source: 'user' })); btn('Neighbours', () => bus.dispatch('select_expand', { depth: 1 }, { source: 'user' })); btn('Clear', () => setSelection([])); el.append(toolbar);
  const list = document.createElement('div'); list.className = 'labels wrap'; for (const id of [...ns].slice(0, 60)) list.append(chipFor(E.toPlain(store.nodes.get(id)))); if (ns.size > 60) { const m = document.createElement('span'); m.className = 'muted'; m.textContent = ` and ${ns.size - 60} more`; list.append(m); } el.append(list);
}

// ---------------------------------------------------------------- agent
function agentInstructions() {
  const desc = describeView(12); const brief = { mode: desc.mode, counts: desc.counts, filter: desc.filter, layout: desc.layout, selection: desc.selection.slice(0, 10), selectionCount: desc.selectionCount, onScreenNodes: desc.nodes.map(n => `${n.id}:${n.name} (${n.labels.join(':')}) at ${n.screen[0]},${n.screen[1]}`) };
  return `You operate Graphwright, a graph database workbench that is open in the user's browser. You act only through the tools; each tool is one of the app's own commands, so whatever you do is visible to the user at once and is undoable with graph_undo.

Data model: labelled property graph queried with a Cypher subset (MATCH, OPTIONAL MATCH, WHERE, WITH, RETURN, UNWIND, CREATE, MERGE with ON CREATE/ON MATCH, SET, REMOVE, DELETE, DETACH DELETE, CALL db.* and algo.* procedures, variable-length paths, shortestPath, list comprehensions, CASE, aggregations, ORDER BY, SKIP, LIMIT, parameters). Also: UNION, FOREACH, EXISTS {} / COUNT {} / CALL {} subqueries, pattern comprehensions, reduce(), CREATE INDEX / CREATE CONSTRAINT ... IS UNIQUE / SHOW INDEXES. Division is floating point; use toInteger() to truncate. Node ids come from id(n). If a write is refused by policy, tell the user instead of retrying.

Working method:
1. For questions about the data, write Cypher and call query_run (use LIMIT; call schema_describe first if the schema below is not enough).
2. To change what the user sees: view_show (a Cypher query whose returned nodes/relationships define the visible subgraph) or view_show_all; select_by_cypher / select_set to highlight; camera_look_at, camera_set, view_fit to move the camera; layout_run to rearrange; style_rule to colour or resize labels; style_color_by to colour nodes by any property (e.g. after algo_communities with writeProperty, or algo_pagerank with writeProperty); view_set_mode for 2d/3d.
3. Call view_describe before spatial decisions (it lists on-screen nodes with pixel coordinates). If a screenshot is attached, it shows the current view.
4. Prefer few tool calls with small results. Never dump whole tables into the chat.
5. Use search_fulltext to find nodes by approximate name. Call db_checkpoint_save before large or destructive changes. Queries have a time limit: if one times out, narrow it (labels, indexed properties, LIMIT) instead of retrying it unchanged.
6. Finish with a short plain-text answer (one to three sentences): what you did and what you found. No markdown headings.

Schema:
${engine.schemaText()}

Current view (JSON): ${JSON.stringify(brief)}`;
}
function shrink(v, limit = 24000) {
  let s = JSON.stringify(v); if (s.length <= limit) return v;
  if (v && Array.isArray(v.rows)) { let rows = v.rows; while (s.length > limit && rows.length > 3) { rows = rows.slice(0, Math.max(3, Math.floor(rows.length / 2))); s = JSON.stringify({ ...v, rows, truncated: true, totalRows: v.totalRows || v.rows.length, note: `only the first ${rows.length} rows are shown here; refine the query or use LIMIT` }); } return JSON.parse(s); }
  if (v && Array.isArray(v.nodes)) return { ...v, nodes: v.nodes.slice(0, 40), relationships: (v.relationships || []).slice(0, 40), truncated: true };
  return { truncated: true, text: s.slice(0, limit - 60) + '…' };
}
function toolWrappers(bubble) {
  const names = AGENT_TOOLS.filter(n => bus.has(n)); const max = state.agent.toolsMax || names.length;
  return names.slice(0, max).map(n => { const def = bus.manifest('mcp', [n])[0]; return { name: def.name, description: def.description, inputSchema: def.inputSchema, execute: async input => { markTool(bubble, n, input); const r = await bus.dispatch(n, input || {}, { source: 'agent' }); if (!r.ok) throw new Error(r.error + (r.hint ? '. ' + r.hint : '') + (r.pos != null ? ` (position ${r.pos})` : '')); return shrink(r.result); } }; });
}
function addBubble(role, text) { const chat = $('chat'); const b = document.createElement('div'); b.className = 'bubble ' + role; const t = document.createElement('div'); t.className = 'text'; t.textContent = text; b.append(t); chat.append(b); chat.scrollTop = chat.scrollHeight; return b; }
function setBubbleText(b, text) { b.querySelector('.text').textContent = text; const chat = $('chat'); chat.scrollTop = chat.scrollHeight; }
function markTool(b, name, input) { let box = b.querySelector('.tools'); if (!box) { box = document.createElement('div'); box.className = 'tools'; b.prepend(box); } const chip = document.createElement('span'); chip.className = 'tchip'; const arg = input && (input.cypher || input.mode || input.name || input.label || (input.id != null ? '#' + input.id : '') || (input.nodeIds ? input.nodeIds.length + ' ids' : '')); chip.textContent = name + (arg ? ': ' + String(arg).replace(/\s+/g, ' ').slice(0, 70) : ''); chip.title = JSON.stringify(input); box.append(chip); }
function noteBubble(b, text) { const n = document.createElement('div'); n.className = 'note'; n.textContent = text; b.append(n); }
const AGENT_ERRORS = { rate_limited: 'Rate limited; try again in a moment.', refused: 'Claude declined that request; try rephrasing.', prompt_too_large: 'Too much context; the conversation was trimmed, try again.', session_expired: 'Your session expired; sign in again.', empty_completion: 'No answer came back; try rephrasing.', invalid_json: 'The answer could not be parsed.', tools_unavailable: 'This view cannot run page tools.', upstream_error: 'Something went wrong upstream; try again.' };
async function setupAgent() {
  const a = state.agent;
  if (window.claude && typeof window.claude.use === 'function') {
    try { const sample = await window.claude.use('sample'); if (sample) { a.transport = 'sample'; a.sample = sample; try { const lim = await sample.limits(); a.images = !!lim.images; a.toolsOk = !!lim.tools; a.toolsMax = lim.tools ? lim.tools.maxCount : 0; } catch (e) { a.toolsOk = true; } } } catch (e) { /* no capability */ }
    try { state.downloads = await window.claude.use('downloads'); } catch (e) { /* ignore */ }
  }
  if (!a.transport && state.proxy) { a.transport = 'proxy'; a.toolsOk = true; }
  renderAgentAvailability();
}
function renderAgentAvailability() {
  const a = state.agent; const note = $('agentNote'); const form = $('askForm'); $('extractBtn').hidden = !(a.transport && a.toolsOk);
  if (!a.transport) { form.hidden = true; note.hidden = false; note.textContent = 'The agent needs a model. Start the local proxy with ANTHROPIC_API_KEY set (see the README), then open the address it prints.'; return; }
  form.hidden = false; note.hidden = true; $('shotChk').parentElement.hidden = !(a.transport === 'sample' && a.images); $('tierSel').hidden = a.transport !== 'sample';
  if (!a.toolsOk) { note.hidden = false; note.textContent = 'This view cannot run page tools, so the agent can only talk about the graph, not act on it.'; }
  if (!$('chat').children.length) addBubble('assistant', 'I can query the graph and drive the view. Try: "show the people who work at Helix Robotics and who they know", "colour projects by status", or "which city is the biggest hub?"');
}
$('policySel').addEventListener('change', () => { bus.policy.writes = $('policySel').value; LS.set('graphwright.policy', bus.policy.writes); });
bus.confirm = (name, args) => { const argText = JSON.stringify(args); return askDialog(`The agent wants to run ${name} ${argText.length > 160 ? argText.slice(0, 157) + '…' : argText}. Allow it?`); };
$('askForm').addEventListener('submit', e => { e.preventDefault(); ask($('askInput').value); });
$('askInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask($('askInput').value); } });
$('stopBtn').addEventListener('click', () => { if (state.agent.ctl) state.agent.ctl.abort(); });
async function ask(text, display) {
  const a = state.agent; text = text.trim(); if (!text || a.busy || !a.transport) return; a.busy = true; $('askInput').value = ''; $('askBtn').disabled = true; $('stopBtn').hidden = false;
  addBubble('user', display || text); const bubble = addBubble('assistant', 'Thinking…'); a.turns.push({ role: 'user', content: text }); a.ctl = new AbortController();
  try {
    if (a.transport === 'sample') {
      const input = [{ role: 'user', content: agentInstructions() }, ...a.turns.slice(-14)]; const opts = { modelTier: $('tierSel').value, cache: false, signal: a.ctl.signal, onText: ({ text: t }) => setBubbleText(bubble, t) };
      if (a.toolsOk) opts.tools = toolWrappers(bubble);
      if (a.images && $('shotChk').checked) { const blob = await snapshotBlob(1200); if (blob) opts.images = [blob]; }
      const res = await a.sample(input, opts); setBubbleText(bubble, res.text); a.turns.push({ role: 'assistant', content: res.text }); if (res.truncated) noteBubble(bubble, 'The answer was cut short.');
    } else { const reply = await askViaProxy(bubble, a.ctl.signal); setBubbleText(bubble, reply); a.turns.push({ role: 'assistant', content: reply }); }
  } catch (e) {
    const code = e && e.code; if (code === 'cancelled') { setBubbleText(bubble, (e.text || '') + ' (stopped)'); a.turns.pop(); }
    else { setBubbleText(bubble, (e && e.text) || ''); noteBubble(bubble, AGENT_ERRORS[code] || (e && e.message) || 'Something went wrong.'); a.turns.pop(); if (['not_granted', 'sampling_disabled', 'not_declared', 'capability_disabled', 'capability_removed'].includes(code)) { a.transport = null; renderAgentAvailability(); } }
  } finally { a.busy = false; a.ctl = null; $('askBtn').disabled = false; $('stopBtn').hidden = true; if (a.turns.length > 30) a.turns.splice(0, a.turns.length - 30); }
}
async function askViaProxy(bubble, signal) {
  const tools = bus.manifest('anthropic', AGENT_TOOLS.filter(n => bus.has(n))); const messages = state.agent.turns.slice(-14).map(t => ({ role: t.role, content: t.content })); let text = '';
  for (let round = 0; round < 10; round++) {
    const res = await fetch('/api/llm/anthropic', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ max_tokens: 2048, system: agentInstructions(), tools, messages }), signal });
    const data = await res.json(); if (!res.ok || data.error) throw new Error((data.error && data.error.message) || res.statusText || 'proxy error');
    messages.push({ role: 'assistant', content: data.content }); text += data.content.filter(b => b.type === 'text').map(b => b.text).join(''); setBubbleText(bubble, text || 'Working…');
    const uses = data.content.filter(b => b.type === 'tool_use'); if (data.stop_reason !== 'tool_use' || !uses.length) break;
    const results = [];
    for (const u of uses) { markTool(bubble, u.name, u.input); const r = await bus.dispatch(u.name, u.input || {}, { source: 'agent' }); results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(r.ok ? shrink(r.result) : { error: r.error, hint: r.hint }), is_error: !r.ok }); }
    messages.push({ role: 'user', content: results }); text += '\n\n';
  }
  return text.trim() || 'Done.';
}

// ---------------------------------------------------------------- proxy bridge
async function connectProxy() {
  if (!document.querySelector('meta[name="graphwright-proxy"]')) return;
  if (/[?&]token=/.test(location.search)) { try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) { /* keep the URL */ } }
  try { const r = await fetch('/api/ping', { cache: 'no-store' }); if (!r.ok) return; const j = await r.json(); if (!j || !j.graphwright) return; } catch (e) { return; }
  state.proxy = true; $('proxyDot').hidden = false; renderData();
  try { await fetch('/api/bridge/manifest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tools: bus.manifest('mcp') }) }); } catch (e) { /* optional */ }
  const es = new EventSource('/api/events');
  es.onmessage = async ev => { let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; } if (!msg || msg.type !== 'command') return; const res = await bus.dispatch(msg.name, msg.args || {}, { source: 'mcp' }); try { await fetch('/api/bridge/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: msg.id, ...res }) }); } catch (e) { /* proxy gone */ } };
  es.onerror = () => { $('proxyDot').classList.add('off'); };
  es.onopen = () => { $('proxyDot').classList.remove('off'); };
}

// ---------------------------------------------------------------- misc
function askDialog(message, { input = null } = {}) {
  const dlg = $('dlg'); if (!dlg || typeof dlg.showModal !== 'function') return Promise.resolve(input === null ? true : input);
  $('dlgMsg').textContent = message; const inp = $('dlgInput'); inp.hidden = input === null; inp.value = input || '';
  return new Promise(resolve => { const done = () => { dlg.removeEventListener('close', done); const ok = dlg.returnValue === 'ok'; resolve(input === null ? ok : (ok ? inp.value.trim() : null)); }; dlg.addEventListener('close', done); dlg.showModal(); if (input !== null) inp.focus(); });
}
let toastTimer = null;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3200); }

// ---------------------------------------------------------------- boot
async function boot() {
  registerViewCommands();
  E.registerCheckpointCommands(bus, store, { get: k => KV.get('graphwright.' + k), del: k => KV.del('graphwright.' + k),
    set: async (k, v) => { await KV.set('graphwright.' + k, v); if (await KV.get('graphwright.' + k) == null) throw new Error('Browser storage is full; delete some checkpoints first'); } });
  readTheme();
  const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)'); if (mq && mq.addEventListener) mq.addEventListener('change', () => { readTheme(); renderInspector(); });
  new MutationObserver(() => { readTheme(); renderInspector(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  state.layout = new LayoutDriver(); const hadSave = await restore(); state.cam.mode = state.mode; updateModeUI(); $('layoutSel').value = state.layoutName in GW.instantLayouts || state.layoutName === 'force' ? state.layoutName : 'force';
  for (const l of [...store.labelIndex.keys()].sort()) labelColor(l, PALETTE_DARK);
  store.on(ev => { persistDbSoon(); if (ev.type === 'load') { state.filter = null; state.colorBy = null; rebuildScene(); startForce(); state.followLayout = true; } else { state.needsRebuild = true; if (ev.type !== 'schema') state.layout.reheat(0.3); } setTimeout(() => { if (document.querySelector('#tab-log:not([hidden])')) renderLog(); }, 0); });
  bus.on(() => { updateCounts(); if (document.querySelector('#tab-log:not([hidden])')) renderLog(); });
  bus.on(e => { if (e && e.name && e.name.startsWith('db_checkpoint') && !$('tab-data').hidden) renderCheckpoints(); });
  editor.value = 'MATCH (p:Person)-[r:WORKS_AT]->(c:Company)\nRETURN p, r, c LIMIT 50'; renderHistory(); const pol = LS.get('graphwright.policy'); if (pol && ['auto', 'confirm', 'deny'].includes(pol)) { bus.policy.writes = pol; $('policySel').value = pol; }
  if (state.pendingColorBy) { try { state.colorBy = computeColorBy(state.pendingColorBy); } catch (e) { state.colorBy = null; } }
  rebuildScene(); await initRenderer(state.backendPref); window.addEventListener('resize', resize); new ResizeObserver(resize).observe(stage);
  if (hadSave && state.scene.posMap.size >= state.scene.n) { if (!state.restoredCam) fit(false); state.followLayout = false; } else { startForce(); state.followLayout = true; }
  requestAnimationFrame(frame); renderInspector(); updateCounts(); renderData(); $('empty').hidden = store.nodes.size > 0; if (!hadSave) persistDbSoon();
  window.addEventListener('beforeunload', persistPositions); document.addEventListener('visibilitychange', () => { if (document.hidden) persistPositions(); });
  await connectProxy(); setupAgent();
}
window.graphwright = { engine, store, bus, state, describe: () => describeView(25) };
boot().catch(e => { console.error(e); $('hud').textContent = 'Failed to start: ' + e.message; });
})();
