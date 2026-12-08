/* Graphwright engine. Pure JS, no DOM. Runs in a browser (main thread or worker) and in Node. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.GraphEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
'use strict';

// ---------------------------------------------------------------- utils
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

class CypherError extends Error {
  constructor(message, info) { super(message); this.name = 'CypherError'; Object.assign(this, info || {}); }
  toJSON() { const o = { message: this.message }; if (this.pos != null) o.pos = this.pos; if (this.expected) o.expected = this.expected; if (this.hint) o.hint = this.hint; if (this.code) o.code = this.code; return o; }
}
const isNode = v => !!v && typeof v === 'object' && v.__type === 'node';
const isRel = v => !!v && typeof v === 'object' && v.__type === 'rel';
const isPath = v => !!v && typeof v === 'object' && v.__type === 'path';
const isList = v => Array.isArray(v);
const isMap = v => !!v && typeof v === 'object' && !isList(v) && !v.__type;
const typeName = v => v === null || v === undefined ? 'null' : isNode(v) ? 'node' : isRel(v) ? 'relationship' : isPath(v) ? 'path' : isList(v) ? 'list' : isMap(v) ? 'map' : Number.isInteger(v) ? 'integer' : typeof v === 'number' ? 'float' : typeof v;

function deepEq(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (isList(a) !== isList(b)) return false;
  if (isList(a)) return a.length === b.length && a.every((x, i) => deepEq(x, b[i]));
  if (a.__type || b.__type) return a.__type === b.__type && a.id === b.id;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => deepEq(a[k], b[k]));
}
function levenshtein(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[n];
}
function suggest(name, candidates) {
  if (!name) return null; const lo = name.toLowerCase(); let best = null, bestD = Infinity;
  for (const c of candidates) { const d = levenshtein(lo, String(c).toLowerCase()); if (d < bestD) { bestD = d; best = c; } }
  return best && bestD <= Math.max(2, Math.floor(name.length / 3)) ? best : null;
}
function mulberry32(seed) { let a = seed >>> 0; return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function checkPropValue(v, key) {
  if (key === '__proto__') throw new CypherError('The property name __proto__ is not supported');
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === 'string' || t === 'boolean' || t === 'number') return v;
  if (isList(v)) { for (const x of v) if (x !== null && typeof x === 'object') throw new CypherError(`Property '${key}' must be a primitive or a list of primitives`); return v.slice(); }
  throw new CypherError(`Property '${key}' cannot hold a ${typeName(v)}; only primitives and lists of primitives are allowed`);
}

// ---------------------------------------------------------------- store
class GraphStore {
  constructor() { this._reset(); this.listeners = new Set(); this.undoStack = []; this.redoStack = []; this.maxUndo = 200; this.tx = null; this.version = 0; this.mutations = 0; this.queryTimeoutMs = 10000; this.maxRows = 1000000; }
  _reset() { this.nodes = new Map(); this.rels = new Map(); this.out = new Map(); this.inc = new Map(); this.labelIndex = new Map(); this.typeIndex = new Map(); this.nextId = 0; this.indexes = new Map(); this.indexesByLabel = new Map(); this.fulltext = new Map(); this.vectors = new Map(); }
  // ---- property indexes and uniqueness constraints
  indexKey(label, prop) { return label + '|' + prop; }
  createIndex({ label, prop, unique = false, name, ifNotExists = false }) {
    const key = this.indexKey(label, prop); const existing = this.indexes.get(key);
    if (existing) { if (ifNotExists || (existing.unique === !!unique)) return existing; if (unique && !existing.unique) { this.dropIndex(existing.name); } else throw new CypherError(`An index on :${label}(${prop}) already exists (${existing.name})`); }
    const idx = { name: name || `${unique ? 'constraint' : 'index'}_${label}_${prop}`, label, prop, unique: !!unique, map: new Map() };
    if (this._nameTaken(idx.name)) throw new CypherError(`An index or constraint named ${idx.name} already exists`);
    for (const id of this.labelIndex.get(label) || []) { const n = this.nodes.get(id); const v = n.props[prop]; if (v === undefined) continue; const k = keyOf(v); let set = idx.map.get(k); if (!set) { set = new Set(); idx.map.set(k, set); } if (unique && set.size) throw new CypherError(`Cannot create uniqueness constraint on :${label}(${prop}): nodes ${[...set][0]} and ${id} both have ${JSON.stringify(v)}`); set.add(id); }
    this.indexes.set(key, idx); let list = this.indexesByLabel.get(label); if (!list) { list = []; this.indexesByLabel.set(label, list); } list.push(idx); this.version++; this.emit({ type: 'schema', label, prop }); this._rec({ op: 'schema', action: 'create', def: { name: idx.name, label, prop, unique: idx.unique } }); return idx;
  }
  dropIndex(name, ifExists = false) {
    for (const [key, idx] of this.indexes) if (idx.name === name || key === name) { this.indexes.delete(key); const list = this.indexesByLabel.get(idx.label); if (list) list.splice(list.indexOf(idx), 1); this.version++; this.emit({ type: 'schema', dropped: idx.name }); this._rec({ op: 'schema', action: 'drop', def: { name: idx.name, label: idx.label, prop: idx.prop, unique: idx.unique } }); return idx; }
    for (const map of [this.fulltext, this.vectors]) if (map.has(name)) { const d = map.get(name); map.delete(name); this.version++; this.emit({ type: 'schema', dropped: name }); this._rec({ op: 'schema', action: 'drop', def: map === this.fulltext ? { kind: 'fulltext', name: d.name, labels: d.labels.slice(), props: d.props.slice() } : { kind: 'vector', name: d.name, label: d.label, prop: d.prop, dims: d.dims, similarity: d.similarity } }); return d; }
    if (ifExists) return null; throw new CypherError(`No index or constraint named ${name}`, { hint: 'SHOW INDEXES lists them' });
  }
  listIndexes() {
    return [...this.indexes.values()].map(i => ({ name: i.name, type: i.unique ? 'UNIQUENESS' : 'RANGE', label: i.label, property: i.prop, unique: i.unique, entries: i.map.size }))
      .concat([...this.fulltext.values()].map(f => ({ name: f.name, type: 'FULLTEXT', label: f.labels.join('|'), property: f.props.join(','), labels: f.labels.slice(), properties: f.props.slice(), unique: false, entries: f.cache ? f.cache.docs.size : null })))
      .concat([...this.vectors.values()].map(v => ({ name: v.name, type: 'VECTOR', label: v.label, property: v.prop, unique: false, dimensions: v.dims, similarity: v.similarity, entries: (this.labelIndex.get(v.label) || new Set()).size })));
  }
  _nameTaken(name) { return [...this.indexes.values()].some(i => i.name === name) || this.fulltext.has(name) || this.vectors.has(name); }
  createFulltext({ name, labels, props, ifNotExists = false }) {
    if (!labels || !labels.length || !props || !props.length) throw new CypherError('A full-text index needs at least one label and one property');
    name = name || `fulltext_${labels.join('_')}_${props.join('_')}`;
    if (this._nameTaken(name)) { if (ifNotExists) return this.fulltext.get(name) || null; throw new CypherError(`An index named ${name} already exists`); }
    const def = { name, labels: labels.slice(), props: props.slice(), cache: null }; this.fulltext.set(name, def); this.version++; this.emit({ type: 'schema', fulltext: name }); this._rec({ op: 'schema', action: 'create', def: { kind: 'fulltext', name, labels: def.labels.slice(), props: def.props.slice() } }); return def;
  }
  createVectorIndex({ name, label, prop, dims = null, similarity = 'cosine', ifNotExists = false }) {
    name = name || `vector_${label}_${prop}`; similarity = String(similarity || 'cosine').toLowerCase();
    if (!['cosine', 'euclidean'].includes(similarity)) throw new CypherError(`Unsupported vector similarity function ${similarity}; use cosine or euclidean`);
    if (this._nameTaken(name)) { if (ifNotExists) return this.vectors.get(name) || null; throw new CypherError(`An index named ${name} already exists`); }
    const def = { name, label, prop, dims: dims ? Number(dims) : null, similarity }; this.vectors.set(name, def); this.version++; this.emit({ type: 'schema', vector: name }); this._rec({ op: 'schema', action: 'create', def: { kind: 'vector', name, label, prop, dims: def.dims, similarity } }); return def;
  }
  _schemaApply(def, create) { if (create) this._loadIndex(def); else this.dropIndex(def.name, true); }
  _loadIndex(i) { try { if (i.kind === 'fulltext') this.createFulltext({ name: i.name, labels: i.labels, props: i.props, ifNotExists: true }); else if (i.kind === 'vector') this.createVectorIndex({ name: i.name, label: i.label, prop: i.prop, dims: i.dims, similarity: i.similarity, ifNotExists: true }); else this.createIndex({ label: i.label, prop: i.prop, unique: !!i.unique, name: i.name, ifNotExists: true }); } catch (e) { /* skip definitions the data violates */ } }
  indexLookup(label, prop, value) { const idx = this.indexes.get(this.indexKey(label, prop)); if (!idx) return null; return idx.map.get(keyOf(value)) || new Set(); }
  _ixAdd(idx, id, v) { if (v === undefined || v === null) return; const k = keyOf(v); let set = idx.map.get(k); if (!set) { set = new Set(); idx.map.set(k, set); } if (idx.unique && set.size && !set.has(id)) throw new CypherError(`Node ${[...set][0]} already has ${idx.label}.${idx.prop} = ${JSON.stringify(v)} (uniqueness constraint ${idx.name})`); set.add(id); }
  _ixRemove(idx, id, v) { if (v === undefined || v === null) return; const set = idx.map.get(keyOf(v)); if (set) { set.delete(id); if (!set.size) idx.map.delete(keyOf(v)); } }
  _ixNode(node, add) { for (const l of node.labels) for (const idx of this.indexesByLabel.get(l) || []) add ? this._ixAdd(idx, node.id, node.props[idx.prop]) : this._ixRemove(idx, node.id, node.props[idx.prop]); }
  _ixCheckNode(labels, props, excludeId) { for (const l of labels) for (const idx of this.indexesByLabel.get(l) || []) { if (!idx.unique) continue; const v = props[idx.prop]; if (v === undefined || v === null) continue; const set = idx.map.get(keyOf(v)); if (set && [...set].some(x => x !== excludeId)) throw new CypherError(`Node ${[...set][0]} already has ${l}.${idx.prop} = ${JSON.stringify(v)} (uniqueness constraint ${idx.name})`); } }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const fn of this.listeners) { try { fn(ev); } catch (e) { /* listener errors never break the store */ } } }
  begin(label) { if (this.tx) return false; this.tx = { label: label || 'transaction', entries: [] }; return true; }
  commit() {
    const tx = this.tx; this.tx = null; if (!tx || !tx.entries.length) return 0;
    tx.t = Date.now(); this.undoStack.push(tx); if (this.undoStack.length > this.maxUndo) this.undoStack.shift();
    this.redoStack.length = 0; this.version++; this.emit({ type: 'commit', label: tx.label, changes: tx.entries.length });
    return tx.entries.length;
  }
  rollback() { const tx = this.tx; this.tx = null; this.mutations++; if (!tx) return; for (let i = tx.entries.length - 1; i >= 0; i--) this._inverse(tx.entries[i]); }
  _rec(e) { this.mutations++; if (this.tx) this.tx.entries.push(e); }
  _idx(map, k) { let s = map.get(k); if (!s) { s = new Set(); map.set(k, s); } return s; }
  _addNodeRaw(id, labels, props) {
    const n = { __type: 'node', id, labels: new Set(labels), props: { ...props } };
    this.nodes.set(id, n); this.out.set(id, new Set()); this.inc.set(id, new Set());
    for (const l of n.labels) this._idx(this.labelIndex, l).add(id);
    if (this.indexes.size) this._ixNode(n, true);
    if (id >= this.nextId) this.nextId = id + 1; return n;
  }
  _removeNodeRaw(id) { const n = this.nodes.get(id); if (!n) return; if (this.indexes.size) this._ixNode(n, false); for (const l of n.labels) { const s = this.labelIndex.get(l); if (s) s.delete(id); } this.nodes.delete(id); this.out.delete(id); this.inc.delete(id); n.deleted = true; }
  _addRelRaw(id, type, start, end, props) {
    const r = { __type: 'rel', id, type, start, end, props: { ...props } };
    this.rels.set(id, r); this.out.get(start).add(id); this.inc.get(end).add(id); this._idx(this.typeIndex, type).add(id);
    if (id >= this.nextId) this.nextId = id + 1; return r;
  }
  _removeRelRaw(id) { const r = this.rels.get(id); if (!r) return; const o = this.out.get(r.start); if (o) o.delete(id); const i = this.inc.get(r.end); if (i) i.delete(id); const t = this.typeIndex.get(r.type); if (t) t.delete(id); this.rels.delete(id); r.deleted = true; }
  createNode(labels = [], props = {}) { props = { ...props }; for (const k of Object.keys(props)) { const v = checkPropValue(props[k], k); if (v === null) delete props[k]; else props[k] = v; } if (this.indexes.size) this._ixCheckNode(labels, props, -1); const id = this.nextId++; const n = this._addNodeRaw(id, labels, props); this._rec({ op: 'createNode', id, labels: [...n.labels], props: { ...n.props } }); return n; }
  createRel(type, start, end, props = {}) { props = { ...props };
    if (!this.nodes.has(start) || !this.nodes.has(end)) throw new CypherError(`Cannot create relationship: node ${!this.nodes.has(start) ? start : end} does not exist`);
    for (const k of Object.keys(props)) { const v = checkPropValue(props[k], k); if (v === null) delete props[k]; else props[k] = v; }
    const id = this.nextId++; const r = this._addRelRaw(id, type, start, end, props); this._rec({ op: 'createRel', id, type, start, end, props: { ...props } }); return r;
  }
  deleteNode(id, detach) {
    const n = this.nodes.get(id); if (!n) return -1;
    const relIds = new Set([...this.out.get(id), ...this.inc.get(id)]);
    if (relIds.size && !detach) throw new CypherError(`Cannot delete node ${id} because it still has ${relIds.size} relationship(s). Use DETACH DELETE.`);
    for (const rid of relIds) this.deleteRel(rid);
    this._rec({ op: 'deleteNode', id, labels: [...n.labels], props: { ...n.props } }); this._removeNodeRaw(id); return relIds.size;
  }
  deleteRel(id) { const r = this.rels.get(id); if (!r) return false; this._rec({ op: 'deleteRel', id, type: r.type, start: r.start, end: r.end, props: { ...r.props } }); this._removeRelRaw(id); return true; }
  setProp(ent, key, value) {
    const old = ent.props[key] === undefined ? null : ent.props[key]; const nv = checkPropValue(value, key);
    if (deepEq(old, nv)) return false;
    this._applyProp(ent, key, old, nv);
    this._rec({ op: 'setProp', kind: ent.__type, id: ent.id, key, old, value: nv }); return true;
  }
  _applyProp(ent, key, old, nv) {
    if (ent.__type === 'node' && this.indexes.size) { for (const l of ent.labels) for (const idx of this.indexesByLabel.get(l) || []) if (idx.prop === key) { this._ixCheckNode([l], { [key]: nv }, ent.id); } for (const l of ent.labels) for (const idx of this.indexesByLabel.get(l) || []) if (idx.prop === key) { this._ixRemove(idx, ent.id, old); this._ixAdd(idx, ent.id, nv); } }
    if (nv === null) delete ent.props[key]; else ent.props[key] = nv;
  }
  _applyLabel(n, label, add) {
    if (add) { if (this.indexes.size) this._ixCheckNode([label], n.props, n.id); n.labels.add(label); this._idx(this.labelIndex, label).add(n.id); for (const idx of this.indexesByLabel.get(label) || []) this._ixAdd(idx, n.id, n.props[idx.prop]); }
    else { n.labels.delete(label); const s = this.labelIndex.get(label); if (s) s.delete(n.id); for (const idx of this.indexesByLabel.get(label) || []) this._ixRemove(idx, n.id, n.props[idx.prop]); }
  }
  addLabel(n, label) { if (n.labels.has(label)) return false; this._applyLabel(n, label, true); this._rec({ op: 'addLabel', id: n.id, label }); return true; }
  removeLabel(n, label) { if (!n.labels.has(label)) return false; this._applyLabel(n, label, false); this._rec({ op: 'removeLabel', id: n.id, label }); return true; }
  _ent(e) { return e.kind === 'node' ? this.nodes.get(e.id) : this.rels.get(e.id); }
  _forward(e) {
    switch (e.op) {
      case 'createNode': this._addNodeRaw(e.id, e.labels, e.props); break;
      case 'createRel': this._addRelRaw(e.id, e.type, e.start, e.end, e.props); break;
      case 'deleteNode': this._removeNodeRaw(e.id); break;
      case 'deleteRel': this._removeRelRaw(e.id); break;
      case 'setProp': { const x = this._ent(e); if (x) this._applyProp(x, e.key, e.old, e.value); break; }
      case 'addLabel': { const n = this.nodes.get(e.id); if (n && !n.labels.has(e.label)) this._applyLabel(n, e.label, true); break; }
      case 'removeLabel': { const n = this.nodes.get(e.id); if (n && n.labels.has(e.label)) this._applyLabel(n, e.label, false); break; }
      case 'schema': this._schemaApply(e.def, e.action === 'create'); break;
    }
  }
  _inverse(e) {
    switch (e.op) {
      case 'createNode': this._removeNodeRaw(e.id); break;
      case 'createRel': this._removeRelRaw(e.id); break;
      case 'deleteNode': this._addNodeRaw(e.id, e.labels, e.props); break;
      case 'deleteRel': this._addRelRaw(e.id, e.type, e.start, e.end, e.props); break;
      case 'setProp': { const x = this._ent(e); if (x) this._applyProp(x, e.key, e.value, e.old); break; }
      case 'addLabel': { const n = this.nodes.get(e.id); if (n && n.labels.has(e.label)) this._applyLabel(n, e.label, false); break; }
      case 'removeLabel': { const n = this.nodes.get(e.id); if (n && !n.labels.has(e.label)) this._applyLabel(n, e.label, true); break; }
      case 'schema': this._schemaApply(e.def, e.action !== 'create'); break;
    }
  }
  undo() { const tx = this.undoStack.pop(); if (!tx) return null; for (let i = tx.entries.length - 1; i >= 0; i--) this._inverse(tx.entries[i]); this.redoStack.push(tx); this.version++; this.emit({ type: 'undo', label: tx.label, changes: tx.entries.length }); return tx.label; }
  redo() { const tx = this.redoStack.pop(); if (!tx) return null; for (const e of tx.entries) this._forward(e); this.undoStack.push(tx); this.version++; this.emit({ type: 'redo', label: tx.label, changes: tx.entries.length }); return tx.label; }
  clear() { const own = this.begin('clear'); for (const id of [...this.rels.keys()]) this.deleteRel(id); for (const id of [...this.nodes.keys()]) this.deleteNode(id, true); if (own) this.commit(); }
  degree(id) { return (this.out.get(id)?.size || 0) + (this.inc.get(id)?.size || 0); }
  *adjacent(node, direction) {
    const id = node.id;
    if (direction === 'out' || direction === 'both') for (const rid of this.out.get(id) || []) { const r = this.rels.get(rid); yield [r, this.nodes.get(r.end)]; }
    if (direction === 'in' || direction === 'both') for (const rid of this.inc.get(id) || []) { if (direction === 'both' && this.rels.get(rid).start === id) continue; const r = this.rels.get(rid); yield [r, this.nodes.get(r.start)]; }
  }
  toJSON() {
    return { format: 'graphwright/1', nodes: [...this.nodes.values()].map(n => ({ id: n.id, labels: [...n.labels], props: n.props })), rels: [...this.rels.values()].map(r => ({ id: r.id, type: r.type, start: r.start, end: r.end, props: r.props })), indexes: [...this.indexes.values()].map(i => ({ name: i.name, label: i.label, prop: i.prop, unique: i.unique })).concat([...this.fulltext.values()].map(f => ({ kind: 'fulltext', name: f.name, labels: f.labels, props: f.props })), [...this.vectors.values()].map(v => ({ kind: 'vector', name: v.name, label: v.label, prop: v.prop, dims: v.dims, similarity: v.similarity }))) };
  }
  load(json, { merge = false } = {}) {
    if (!json || !isList(json.nodes)) throw new CypherError('Import expects {nodes:[{id,labels,props}], rels:[{id,type,start,end,props}]}');
    const rels = isList(json.rels) ? json.rels : (isList(json.relationships) ? json.relationships : []);
    const rep = { badNodes: 0, dupNodes: 0, badRels: 0, danglingRels: 0, dupRels: 0, droppedProps: 0 };
    const clean = p => { const o = {}; if (!p || typeof p !== 'object' || Array.isArray(p)) return o; for (const k of Object.keys(p)) { try { const v = checkPropValue(p[k], k); if (v !== null) o[k] = v; } catch (e) { rep.droppedProps++; } } return o; };
    const labelsOf = n => (isList(n.labels) ? n.labels : []).filter(l => typeof l === 'string' && l);
    const warnings = () => [
      rep.danglingRels && `${rep.danglingRels} relationship(s) skipped because an endpoint node is missing`,
      rep.dupNodes && `${rep.dupNodes} node(s) skipped because their id repeats an earlier node`,
      rep.dupRels && `${rep.dupRels} relationship(s) skipped because their id repeats an earlier one`,
      rep.badNodes && `${rep.badNodes} entr(ies) in nodes skipped because they are not node objects`,
      rep.badRels && `${rep.badRels} relationship(s) skipped because they have no type`,
      rep.droppedProps && `${rep.droppedProps} property value(s) dropped (maps, mixed-type lists and the key __proto__ cannot be stored)`].filter(Boolean);
    const numericIds = json.nodes.every(n => n && n.id != null && String(n.id).trim() !== '' && Number.isInteger(Number(n.id)) && Number(n.id) >= 0);
    if (!merge && !numericIds) { this._reset(); this.undoStack.length = 0; this.redoStack.length = 0; const r = this.load(json, { merge: true }); this.undoStack.length = 0; this.redoStack.length = 0; this.version++; this.emit({ type: 'load', changes: r.nodes + r.rels }); return r; }
    if (!merge) {
      this._reset(); this.undoStack.length = 0; this.redoStack.length = 0; let nc = 0, rc = 0;
      for (const n of json.nodes) { const id = Number(n.id); if (this.nodes.has(id)) { rep.dupNodes++; continue; } this._addNodeRaw(id, labelsOf(n), clean(n.props || n.properties)); nc++; }
      for (const r of rels) {
        if (!r || typeof r.type !== 'string' || !r.type) { rep.badRels++; continue; }
        const s = Number(r.start), e = Number(r.end); if (!this.nodes.has(s) || !this.nodes.has(e)) { rep.danglingRels++; continue; }
        let id = Number(r.id); if (!Number.isInteger(id) || id < 0) id = this.rels.size ? Math.max(...this.rels.keys()) + 1 : 0; if (this.rels.has(id)) { rep.dupRels++; continue; }
        this._addRelRaw(id, r.type, s, e, clean(r.props || r.properties)); rc++;
      }
      for (const i of json.indexes || []) this._loadIndex(i);
      this.version++; this.emit({ type: 'load', changes: nc + rc });
      return { nodes: nc, rels: rc, warnings: warnings() };
    }
    const own = this.begin('import'); const idMap = new Map();
    try {
      let nc = 0, rc = 0;
      for (const n of json.nodes) { if (!n || typeof n !== 'object') { rep.badNodes++; continue; } const key = String(n.id); if (n.id != null && idMap.has(key)) { rep.dupNodes++; continue; } const created = this.createNode(labelsOf(n), clean(n.props || n.properties)); if (n.id != null) idMap.set(key, created.id); nc++; }
      for (const r of rels) { if (!r || typeof r.type !== 'string' || !r.type) { rep.badRels++; continue; } const s = idMap.get(String(r.start)), e = idMap.get(String(r.end)); if (s == null || e == null) { rep.danglingRels++; continue; } this.createRel(r.type, s, e, clean(r.props || r.properties)); rc++; }
      if (own) this.commit(); for (const i of json.indexes || []) this._loadIndex(i); return { nodes: nc, rels: rc, warnings: warnings() };
    } catch (e) { if (own) this.rollback(); throw e; }
  }
}

// ---------------------------------------------------------------- lexer
const KW = new Set('MATCH OPTIONAL WHERE RETURN WITH UNWIND AS ORDER BY SKIP LIMIT CREATE MERGE SET REMOVE DELETE DETACH DISTINCT AND OR XOR NOT IN IS NULL TRUE FALSE STARTS ENDS CONTAINS CASE WHEN THEN ELSE END ASC ASCENDING DESC DESCENDING ON UNION ALL CALL YIELD EXPLAIN EXISTS FOREACH SHOW DROP USING'.split(' '));
const CLAUSE_KW = new Set('MATCH OPTIONAL WHERE RETURN WITH UNWIND CREATE MERGE SET REMOVE DELETE DETACH CALL FOREACH SHOW DROP UNION'.split(' '));
const PUNCT2 = ['<=', '>=', '<>', '->', '<-', '..', '+=', '=~', '!='];
function tokenize(src) {
  const toks = []; let i = 0; const n = src.length; const isD = c => c >= '0' && c <= '9'; const isW = c => /[A-Za-z0-9_]/.test(c);
  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const j = src.indexOf('*/', i + 2); i = j < 0 ? n : j + 2; continue; }
    const start = i;
    if (c === '&') { toks.push({ type: 'punct', value: '&', pos: start }); i++; continue; }
    if (c === '0' && /[xXoO]/.test(src[i + 1] || '') && /[0-9a-fA-F]/.test(src[i + 2] || '')) { const hex = /[xX]/.test(src[i + 1]); let j = i + 2; while (j < n && (hex ? /[0-9a-fA-F]/ : /[0-7]/).test(src[j])) j++; toks.push({ type: 'num', value: parseInt(src.slice(i + 2, j), hex ? 16 : 8), pos: start }); i = j; continue; }
    if (c === '`') { let j = i + 1, s = ''; for (;;) { const k = src.indexOf('`', j); if (k < 0) throw new CypherError('Unterminated backtick-quoted name', { pos: i }); s += src.slice(j, k); if (src[k + 1] === '`') { s += '`'; j = k + 2; continue; } j = k + 1; break; } toks.push({ type: 'ident', value: s, pos: start, quoted: true }); i = j; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1, s = '';
      while (j < n && src[j] !== c) { if (src[j] === '\\') { const e = src[j + 1]; if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(j + 2, j + 6))) { s += String.fromCharCode(parseInt(src.slice(j + 2, j + 6), 16)); j += 6; continue; } s += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e === 'b' ? '\b' : e === 'f' ? '\f' : e === undefined ? '' : e; j += 2; } else { s += src[j]; j++; } }
      if (j >= n) throw new CypherError('Unterminated string literal', { pos: i });
      toks.push({ type: 'str', value: s, pos: start }); i = j + 1; continue;
    }
    if (isD(c)) {
      let j = i; while (j < n && isD(src[j])) j++;
      if (src[j] === '.' && isD(src[j + 1] || '')) { j++; while (j < n && isD(src[j])) j++; }
      if ((src[j] === 'e' || src[j] === 'E') && /[0-9+-]/.test(src[j + 1] || '')) { j += 2; while (j < n && isD(src[j])) j++; }
      toks.push({ type: 'num', value: Number(src.slice(i, j)), pos: start }); i = j; continue;
    }
    if (c === '$') { let j = i + 1; while (j < n && isW(src[j])) j++; if (j === i + 1) throw new CypherError('Expected parameter name after $', { pos: i }); toks.push({ type: 'param', value: src.slice(i + 1, j), pos: start }); i = j; continue; }
    if (/[A-Za-z_]/.test(c)) {
      let j = i; while (j < n && isW(src[j])) j++;
      const w = src.slice(i, j), up = w.toUpperCase(); const prev = toks[toks.length - 1];
      const afterDotOrColon = prev && prev.type === 'punct' && (prev.value === '.' || prev.value === ':');
      const after = src.slice(start + w.length).match(/^\s*(\S)/); const nextCh = after ? after[1] : '';
      const asName = KW.has(up) && ((src[start + w.length] === '.' && src[start + w.length + 1] !== '.') || (!['TRUE', 'FALSE', 'NULL'].includes(up) && prev && prev.type === 'punct' && (prev.value === '(' || prev.value === '[') && [':', ')', '{', ']'].includes(nextCh)));
      if (asName) toks.push({ type: 'ident', value: w, pos: start });
      else if (KW.has(up) && !afterDotOrColon) toks.push({ type: 'kw', value: up, raw: w, pos: start }); else toks.push(KW.has(up) ? { type: 'ident', value: w, pos: start, kw: up, raw: w } : { type: 'ident', value: w, pos: start });
      i = j; continue;
    }
    const two = src.slice(i, i + 2);
    if (PUNCT2.includes(two)) { toks.push({ type: 'punct', value: two, pos: start }); i += 2; continue; }
    if ('()[]{},:;.-<>=+*/%^|!'.includes(c)) { toks.push({ type: 'punct', value: c, pos: start }); i++; continue; }
    throw new CypherError(`Unexpected character '${c}'`, { pos: i });
  }
  toks.push({ type: 'eof', value: '', pos: n }); return toks;
}
function splitStatements(text) {
  const out = []; let cur = '', q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { cur += c; if (c === '\\' && q !== '`') { cur += text[++i] || ''; } else if (c === q) q = null; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; cur += '\n'; continue; }
    if (c === "'" || c === '"' || c === '`') { q = c; cur += c; continue; }
    if (c === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim()); return out;
}

// ---------------------------------------------------------------- parser
const QUANT = new Set(['all', 'any', 'none', 'single']);
class Parser {
  constructor(src) { this.src = src; this.toks = tokenize(src); this.i = 0; }
  peek(o = 0) { return this.toks[Math.min(this.i + o, this.toks.length - 1)]; }
  next() { return this.toks[this.i++]; }
  isKw(v, o = 0) { const t = this.peek(o); return t.type === 'kw' && t.value === v; }
  isP(v, o = 0) { const t = this.peek(o); return t.type === 'punct' && t.value === v; }
  acceptKw(v) { if (this.isKw(v)) { this.i++; return true; } return false; }
  acceptP(v) { if (this.isP(v)) { this.i++; return true; } return false; }
  expectKw(v) { if (!this.acceptKw(v)) this.fail(`Expected ${v}`, [v]); }
  expectP(v) { if (!this.acceptP(v)) this.fail(`Expected '${v}'`, [v]); }
  fail(msg, expected) { const t = this.peek(); const found = t.type === 'eof' ? 'end of input' : `'${t.raw || t.value}'`; throw new CypherError(`${msg} but found ${found} at position ${t.pos}`, { pos: t.pos, expected }); }
  name() { const t = this.peek(); if (t.type === 'ident' || t.type === 'kw') { this.i++; return t.type === 'kw' ? (t.raw || t.value) : t.value; } if (t.type === 'str') { this.i++; return t.value; } this.fail('Expected a name'); }
  ident() { const t = this.peek(); if (t.type === 'ident') { this.i++; return t.value; } this.fail('Expected an identifier'); }
  isWord(w, o = 0) { const t = this.peek(o); return (t.type === 'ident' || t.type === 'kw') && (t.raw || t.value).toLowerCase() === w; }
  acceptWord(w) { if (this.isWord(w)) { this.i++; return true; } return false; }
  expectWord(w) { if (!this.acceptWord(w)) this.fail(`Expected ${w.toUpperCase()}`, [w.toUpperCase()]); }

  parseQuery() {
    const explain = this.acceptKw('EXPLAIN'); const profile = !explain && this.isWord('profile') && this.peek(1).type === 'kw' ? (this.next(), true) : false;
    const first = this.parseClauses(); const parts = [first], alls = [];
    while (this.acceptKw('UNION')) { alls.push(this.acceptKw('ALL')); parts.push(this.parseClauses()); }
    if (this.isP(';')) { this.next(); if (this.peek().type !== 'eof') this.fail('Only one statement per query; use io_run_script for several'); }
    if (this.peek().type !== 'eof') this.fail('Unexpected input after the query');
    return { clauses: first, union: parts.length > 1 ? { parts, alls } : null, explain, profile };
  }
  parseClauses(stop) {
    const clauses = []; const startPos = this.peek().pos;
    while (this.peek().type !== 'eof' && !this.isP(';') && !this.isKw('UNION') && !(stop && this.isP(stop))) { const st = this.peek().pos; const c = this.parseClause(); c.text = this.src.slice(st, this.peek().pos).trim(); clauses.push(c); }
    if (!clauses.length) throw new CypherError('Empty query', { pos: startPos }); return clauses;
  }
  parseSchemaCreate() {
    let what = this.name().toLowerCase(); let kind = 'range';
    if (['fulltext', 'vector', 'range', 'text', 'point', 'lookup'].includes(what)) { kind = what === 'text' || what === 'point' ? 'range' : what; this.expectWord('index'); what = 'index'; }
    let name = null;
    if ((this.peek().type === 'ident' || this.peek().type === 'str') && !this.isWord('if') && !this.isWord('for')) name = this.next().value;
    let ifNotExists = false; if (this.acceptWord('if')) { this.expectKw('NOT'); this.expectWord('exists'); ifNotExists = true; }
    if (kind === 'lookup') { while (this.peek().type !== 'eof' && !this.isP(';')) this.next(); return { type: 'SCHEMA', op: 'noop', note: 'Label and relationship-type lookups are always indexed here, so CREATE LOOKUP INDEX has no effect' }; }
    const composite = () => { if (this.isP(',')) throw new CypherError('Composite indexes and constraints are not supported; create one per property', { pos: this.peek().pos }); };
    let options = null; const readOptions = () => { if (this.acceptWord('options')) options = this.parseMapLiteral(); };
    if (kind === 'range' && what === 'index' && this.acceptKw('ON')) { this.expectP(':'); const label = this.name(); this.expectP('('); const prop = this.name(); composite(); this.expectP(')'); return { type: 'SCHEMA', op: 'create', what, kind, label, prop, unique: false, name, ifNotExists }; }
    this.expectWord('for'); this.expectP('(');
    if (this.isP(')')) throw new CypherError('Indexes on relationships are not supported yet; index node properties instead', { pos: this.peek().pos });
    if (this.peek().type === 'ident') this.next(); this.expectP(':'); const labels = [this.name()];
    while (this.acceptP('|')) { this.acceptP(':'); labels.push(this.name()); }
    this.expectP(')');
    if (labels.length > 1 && kind !== 'fulltext') throw new CypherError('Only full-text indexes can cover several labels', { pos: this.peek().pos });
    const label = labels[0];
    if (kind === 'fulltext') { this.expectKw('ON'); this.expectWord('each'); this.expectP('['); const props = []; do { this.name(); this.expectP('.'); props.push(this.name()); } while (this.acceptP(',')); this.expectP(']'); readOptions(); return { type: 'SCHEMA', op: 'create', what, kind, labels, props, name, ifNotExists }; }
    if (what === 'index') { this.expectKw('ON'); const paren = this.acceptP('('); this.name(); this.expectP('.'); const prop = this.name(); composite(); if (paren) this.expectP(')'); readOptions(); return { type: 'SCHEMA', op: 'create', what, kind, label, prop, unique: false, name, ifNotExists, options }; }
    this.expectWord('require'); const paren = this.acceptP('('); this.name(); this.expectP('.'); const prop = this.name(); composite(); if (paren) this.expectP(')'); this.expectKw('IS');
    if (this.acceptWord('unique')) { readOptions(); return { type: 'SCHEMA', op: 'create', what: 'constraint', kind: 'range', label, prop, unique: true, name, ifNotExists }; }
    const pos = this.peek().pos; if (this.acceptKw('NOT')) { this.expectKw('NULL'); throw new CypherError('Only uniqueness constraints are supported (REQUIRE n.prop IS UNIQUE)', { pos }); }
    this.fail('Expected IS UNIQUE', ['UNIQUE']);
  }
  parseClause() {
    const t = this.peek();
    if (t.type === 'ident' && t.value.toLowerCase() === 'load' && this.isWord('csv', 1)) throw new CypherError('LOAD CSV is not available here: a browser page has no file system to read from', { pos: t.pos, hint: 'Use io_import_csv (Data tab, CSV import), or send the rows as a parameter: UNWIND $rows AS row MERGE (n:Label {id: row.id}) SET n += row' });
    if (t.type !== 'kw') this.fail('Expected a clause such as MATCH, CREATE or RETURN', ['MATCH', 'OPTIONAL MATCH', 'CREATE', 'MERGE', 'WITH', 'RETURN', 'UNWIND', 'SET', 'DELETE', 'REMOVE', 'CALL', 'FOREACH']);
    switch (t.value) {
      case 'SHOW': { this.next(); let filter = null; for (const k of ['fulltext', 'vector', 'range', 'text', 'point', 'lookup', 'all', 'unique']) if (this.isWord(k) && ['indexes', 'index', 'constraints', 'constraint', 'procedures', 'procedure', 'functions', 'function'].some(w => this.isWord(w, 1))) { filter = k; this.next(); break; } let what; if (this.acceptWord('indexes') || this.acceptWord('index')) what = 'indexes'; else if (this.acceptWord('constraints') || this.acceptWord('constraint')) what = 'constraints'; else if (this.acceptWord('procedures') || this.acceptWord('procedure')) what = 'procedures'; else if (this.acceptWord('functions') || this.acceptWord('function')) what = 'functions'; else this.fail('Expected INDEXES, CONSTRAINTS, PROCEDURES or FUNCTIONS after SHOW', ['INDEXES', 'CONSTRAINTS', 'PROCEDURES', 'FUNCTIONS']);
        let yields = null, where = null; if (this.acceptKw('YIELD')) { if (this.acceptP('*')) yields = '*'; else { yields = []; do { const name = this.name(); yields.push({ name, alias: this.acceptKw('AS') ? this.name() : name }); } while (this.acceptP(',')); } }
        if (this.acceptKw('WHERE')) where = this.parseExpr(); return { type: 'SCHEMA', op: 'show', what, filter, yields, where }; }
      case 'DROP': { this.next(); let what; if (this.acceptWord('index')) what = 'index'; else if (this.acceptWord('constraint')) what = 'constraint'; else this.fail('Expected INDEX or CONSTRAINT after DROP', ['INDEX', 'CONSTRAINT']); const name = this.name(); let ifExists = false; if (this.acceptWord('if')) { this.expectWord('exists'); ifExists = true; } return { type: 'SCHEMA', op: 'drop', what, name, ifExists }; }
      case 'FOREACH': { this.next(); this.expectP('('); const variable = this.ident(); this.expectKw('IN'); const list = this.parseExpr(); this.expectP('|'); const clauses = this.parseClauses(')'); this.expectP(')'); return { type: 'FOREACH', variable, list, clauses }; }
      case 'OPTIONAL': this.next(); this.expectKw('MATCH'); return this.parseMatch(true);
      case 'MATCH': this.next(); return this.parseMatch(false);
      case 'UNWIND': { this.next(); const expr = this.parseExpr(); this.expectKw('AS'); const alias = this.name(); return { type: 'UNWIND', expr, alias }; }
      case 'WITH': { this.next(); const c = this.parseProjection('WITH'); if (this.acceptKw('WHERE')) c.where = this.parseExpr(); return c; }
      case 'RETURN': { this.next(); return this.parseProjection('RETURN'); }
      case 'CREATE': { this.next(); if (this.isWord('index') || this.isWord('constraint') || (['fulltext', 'vector', 'range', 'text', 'point', 'lookup'].some(w => this.isWord(w)) && this.isWord('index', 1))) return this.parseSchemaCreate(); return { type: 'CREATE', patterns: this.parsePatterns() }; }
      case 'MERGE': {
        this.next(); const path = this.parsePath(); const onCreate = [], onMatch = [];
        while (this.isKw('ON')) { this.next(); if (this.acceptKw('CREATE')) { this.expectKw('SET'); onCreate.push(...this.parseSetItems()); } else if (this.acceptKw('MATCH')) { this.expectKw('SET'); onMatch.push(...this.parseSetItems()); } else this.fail('Expected CREATE or MATCH after ON', ['CREATE', 'MATCH']); }
        return { type: 'MERGE', path, onCreate, onMatch };
      }
      case 'SET': this.next(); return { type: 'SET', items: this.parseSetItems() };
      case 'REMOVE': this.next(); return { type: 'REMOVE', items: this.parseRemoveItems() };
      case 'DETACH': this.next(); this.expectKw('DELETE'); return { type: 'DELETE', detach: true, exprs: this.parseExprList() };
      case 'DELETE': this.next(); return { type: 'DELETE', detach: false, exprs: this.parseExprList() };
      case 'CALL': { this.next(); if (this.acceptP('{')) { const clauses = this.parseClauses('}'); this.expectP('}'); if (this.acceptKw('IN')) { this.expectWord('transactions'); if (this.acceptWord('of')) { this.next(); this.expectWord('rows'); } } return { type: 'CALLSUB', clauses }; } return this.parseCall(); }
      default: this.fail(`Unexpected ${t.value} here`);
    }
  }
  parseMatch(optional) { const patterns = this.parsePatterns(); while (this.acceptKw('USING')) { while (this.peek().type !== 'eof' && !(this.peek().type === 'kw' && (this.peek().value === 'WHERE' || CLAUSE_KW.has(this.peek().value)))) this.next(); } let where = null; if (this.acceptKw('WHERE')) where = this.parseExpr(); return { type: 'MATCH', optional, patterns, where }; }
  parsePatterns() { const ps = [this.parsePath()]; while (this.acceptP(',')) ps.push(this.parsePath()); return ps; }
  parsePath() {
    let variable = null;
    if (this.peek().type === 'ident' && this.isP('=', 1)) { variable = this.next().value; this.next(); }
    if (this.peek().type === 'ident' && /^(shortestPath|allShortestPaths)$/i.test(this.peek().value) && this.isP('(', 1)) {
      const fn = this.next().value; this.next(); const inner = this.parsePath(); this.expectP(')');
      inner.variable = variable; inner.shortest = fn.toLowerCase() === 'allshortestpaths' ? 'all' : 'one'; return inner;
    }
    const elements = [this.parseNodePattern()];
    while (this.isP('-') || this.isP('<-')) { elements.push(this.parseRelPattern()); elements.push(this.parseNodePattern()); }
    return { variable, elements, shortest: null };
  }
  parseNodePattern() {
    const pos = this.peek().pos; this.expectP('('); let variable = null;
    if (this.peek().type === 'ident') variable = this.next().value;
    let labels = [], labelExpr = null, labelText = null;
    if (this.acceptP(':')) { const le = this.parseLabelExpr(false); const flat = flatLabels(le); if (flat) labels = flat; else { labelExpr = le; labels = mandatoryLabels(le); labelText = labelExprText(le); } }
    let props = null; if (this.isP('{')) props = this.parseMapLiteral(); else if (this.peek().type === 'param') props = { t: 'param', name: this.next().value };
    this.expectP(')'); return { kind: 'node', variable, labels, labelExpr, labelText, props, pos };
  }
  parseLabelExpr(inExpr) {
    const atom = () => { if (this.acceptP('%')) return { op: 'any' }; if (this.acceptP('(')) { const x = or(); this.expectP(')'); return x; } return { op: 'label', name: this.name() }; };
    const not = () => this.acceptP('!') ? { op: 'not', e: not() } : atom();
    const startsLabel = k => { const t = this.peek(k); return t.type === 'ident' || t.type === 'kw' || (t.type === 'punct' && ['!', '(', '%'].includes(t.value)); };
    const and = () => { let l = not(); while (this.isP('&') || (this.isP(':') && startsLabel(1))) { this.next(); l = { op: 'and', l, r: not() }; } return l; };
    const orAhead = () => { if (!inExpr) return true; const t1 = this.peek(1), t2 = this.peek(2); if (t1.type === 'punct' && ['!', '(', '%', ':'].includes(t1.value)) return true; if (t1.type !== 'ident' && t1.type !== 'kw') return false; return !(t2.type === 'punct' && ['.', '(', '[', ']', '{'].includes(t2.value)); };
    const or = () => { let l = and(); while (this.isP('|') && orAhead()) { this.next(); this.acceptP(':'); l = { op: 'or', l, r: and() }; } return l; };
    return or();
  }
  parseRelPattern() {
    const pos = this.peek().pos; let leftArrow = false;
    if (this.acceptP('<-')) leftArrow = true; else this.expectP('-');
    let variable = null, types = [], props = null, varLength = false, minHops = 1, maxHops = 1;
    if (this.acceptP('[')) {
      if (this.peek().type === 'ident') variable = this.next().value;
      if (this.acceptP(':')) { types.push(this.name()); while (this.acceptP('|')) { this.acceptP(':'); types.push(this.name()); } }
      if (this.acceptP('*')) {
        varLength = true; minHops = 1; maxHops = Infinity;
        if (this.peek().type === 'num') { minHops = this.next().value; maxHops = minHops; }
        if (this.acceptP('..')) maxHops = this.peek().type === 'num' ? this.next().value : Infinity;
      }
      if (this.isP('{')) props = this.parseMapLiteral(); else if (this.peek().type === 'param') props = { t: 'param', name: this.next().value };
      this.expectP(']');
    }
    let direction;
    if (leftArrow) { this.expectP('-'); direction = 'in'; }
    else if (this.acceptP('->')) direction = 'out';
    else if (this.acceptP('-')) direction = 'both';
    else this.fail("Expected '->' or '-' to close the relationship pattern", ['->', '-']);
    return { kind: 'rel', variable, types, props, direction, varLength, minHops, maxHops, pos };
  }
  parseProjection(type) {
    const distinct = this.acceptKw('DISTINCT'); const items = [];
    if (this.acceptP('*')) items.push({ star: true }); else items.push(this.parseProjItem());
    while (this.acceptP(',')) items.push(this.parseProjItem());
    let orderBy = null, skip = null, limit = null;
    if (this.acceptKw('ORDER')) {
      this.expectKw('BY'); orderBy = [];
      do { const start = this.peek().pos; const expr = this.parseExpr(); const text = this.src.slice(start, this.peek().pos).trim(); let desc = false; if (this.acceptKw('DESC') || this.acceptKw('DESCENDING')) desc = true; else if (this.acceptKw('ASC') || this.acceptKw('ASCENDING')) desc = false; orderBy.push({ expr, desc, text }); } while (this.acceptP(','));
    }
    if (this.acceptKw('SKIP')) skip = this.parseExpr();
    if (this.acceptKw('LIMIT')) limit = this.parseExpr();
    return { type, distinct, items, orderBy, skip, limit, where: null };
  }
  parseProjItem() {
    const start = this.peek().pos; const expr = this.parseExpr(); const text = this.src.slice(start, this.peek().pos).trim();
    let alias = null; if (this.acceptKw('AS')) alias = this.name();
    return { expr, alias: alias || (expr.t === 'var' ? expr.name : text), text };
  }
  parseSetItems() { const items = []; do { items.push(this.parseSetItem()); } while (this.acceptP(',')); return items; }
  parseSetItem() {
    const t = this.peek(); if (t.type !== 'ident') this.fail('Expected a variable in SET');
    if (this.isP(':', 1)) { const v = this.next().value; const labels = []; while (this.acceptP(':')) labels.push(this.name()); return { kind: 'labels', variable: v, labels }; }
    if (this.isP('.', 1)) { const target = this.parsePostfix(); if (target.t !== 'prop') this.fail('Expected a property target in SET'); this.expectP('='); return { kind: 'prop', target, value: this.parseExpr() }; }
    const v = this.next().value;
    if (this.acceptP('+=')) return { kind: 'map', variable: v, value: this.parseExpr(), replace: false };
    if (this.acceptP('=')) return { kind: 'map', variable: v, value: this.parseExpr(), replace: true };
    this.fail("Expected '=', '+=', '.property' or ':Label' in SET", ['=', '+=', '.', ':']);
  }
  parseRemoveItems() {
    const items = [];
    do {
      const t = this.peek(); if (t.type !== 'ident') this.fail('Expected a variable in REMOVE');
      if (this.isP(':', 1)) { const v = this.next().value; const labels = []; while (this.acceptP(':')) labels.push(this.name()); items.push({ kind: 'labels', variable: v, labels }); }
      else { const target = this.parsePostfix(); if (target.t !== 'prop') this.fail('Expected a property in REMOVE'); items.push({ kind: 'prop', target }); }
    } while (this.acceptP(','));
    return items;
  }
  parseExprList() { const l = [this.parseExpr()]; while (this.acceptP(',')) l.push(this.parseExpr()); return l; }
  parseCall() {
    let name = this.name(); while (this.acceptP('.')) name += '.' + this.name();
    this.expectP('('); const args = []; if (!this.isP(')')) { do { args.push(this.parseExpr()); } while (this.acceptP(',')); } this.expectP(')');
    let yields = null;
    if (this.acceptKw('YIELD')) { yields = []; do { const field = this.name(); let alias = field; if (this.acceptKw('AS')) alias = this.name(); yields.push({ field, alias }); } while (this.acceptP(',')); }
    let where = null; if (this.acceptKw('WHERE')) where = this.parseExpr();
    return { type: 'CALL', name, args, yields, where };
  }
  // expressions
  parseExpr() { return this.parseOr(); }
  parseOr() { let l = this.parseXor(); while (this.acceptKw('OR')) l = { t: 'bin', op: 'OR', l, r: this.parseXor() }; return l; }
  parseXor() { let l = this.parseAnd(); while (this.acceptKw('XOR')) l = { t: 'bin', op: 'XOR', l, r: this.parseAnd() }; return l; }
  parseAnd() { let l = this.parseNot(); while (this.acceptKw('AND')) l = { t: 'bin', op: 'AND', l, r: this.parseNot() }; return l; }
  parseNot() { if (this.acceptKw('NOT')) return { t: 'un', op: 'NOT', e: this.parseNot() }; return this.parseComparison(); }
  parseComparison() {
    let l = this.parseAdd();
    for (;;) {
      const t = this.peek();
      if (t.type === 'punct' && ['=', '<>', '!=', '<', '>', '<=', '>='].includes(t.value)) { this.next(); l = { t: 'bin', op: t.value === '!=' ? '<>' : t.value, l, r: this.parseAdd() }; continue; }
      if (t.type === 'punct' && t.value === '=~') { this.next(); l = { t: 'regex', l, r: this.parseAdd() }; continue; }
      if (this.isKw('IN')) { this.next(); l = { t: 'in', l, r: this.parseAdd() }; continue; }
      if (this.isKw('STARTS')) { this.next(); this.expectKw('WITH'); l = { t: 'strop', op: 'STARTS', l, r: this.parseAdd() }; continue; }
      if (this.isKw('ENDS')) { this.next(); this.expectKw('WITH'); l = { t: 'strop', op: 'ENDS', l, r: this.parseAdd() }; continue; }
      if (this.isKw('CONTAINS')) { this.next(); l = { t: 'strop', op: 'CONTAINS', l, r: this.parseAdd() }; continue; }
      if (this.isKw('IS')) { this.next(); const not = this.acceptKw('NOT'); this.expectKw('NULL'); l = { t: 'isnull', e: l, not }; continue; }
      break;
    }
    return l;
  }
  parseAdd() { let l = this.parseMul(); for (;;) { if (this.isP('+')) { this.next(); l = { t: 'bin', op: '+', l, r: this.parseMul() }; } else if (this.isP('-')) { this.next(); l = { t: 'bin', op: '-', l, r: this.parseMul() }; } else return l; } }
  parseMul() { let l = this.parsePow(); for (;;) { const t = this.peek(); if (t.type === 'punct' && (t.value === '*' || t.value === '/' || t.value === '%')) { this.next(); l = { t: 'bin', op: t.value, l, r: this.parsePow() }; } else return l; } }
  parsePow() { const l = this.parseUnary(); if (this.isP('^')) { this.next(); return { t: 'bin', op: '^', l, r: this.parsePow() }; } return l; }
  parseUnary() { if (this.isP('-')) { this.next(); return { t: 'un', op: '-', e: this.parseUnary() }; } if (this.isP('+')) { this.next(); return this.parseUnary(); } return this.parsePostfix(); }
  parsePostfix() {
    let e = this.parseAtom();
    for (;;) {
      if (this.isP('.')) { this.next(); e = { t: 'prop', obj: e, key: this.name() }; continue; }
      if (this.isP('[')) {
        this.next();
        if (this.acceptP('..')) { const to = this.isP(']') ? null : this.parseExpr(); this.expectP(']'); e = { t: 'slice', obj: e, from: null, to }; continue; }
        const idx = this.parseExpr();
        if (this.acceptP('..')) { const to = this.isP(']') ? null : this.parseExpr(); this.expectP(']'); e = { t: 'slice', obj: e, from: idx, to }; continue; }
        this.expectP(']'); e = { t: 'idx', obj: e, index: idx }; continue;
      }
      if (this.isP(':') && e.t === 'var' && (this.peek(1).type === 'ident' || this.peek(1).type === 'kw' || this.isP('!', 1) || this.isP('(', 1) || this.isP('%', 1))) { this.next(); const le = this.parseLabelExpr(true); const flat = flatLabels(le); e = flat ? { t: 'haslabels', e, labels: flat } : { t: 'haslabels', e, labels: [], expr: le }; continue; }
      return e;
    }
  }
  parseAtom() {
    const t = this.peek();
    if (t.type === 'num' || t.type === 'str') { this.next(); return { t: 'lit', v: t.value }; }
    if (t.type === 'param') { this.next(); return { t: 'param', name: t.value }; }
    if (t.type === 'kw') {
      if (t.value === 'TRUE') { this.next(); return { t: 'lit', v: true }; }
      if (t.value === 'FALSE') { this.next(); return { t: 'lit', v: false }; }
      if (t.value === 'NULL') { this.next(); return { t: 'lit', v: null }; }
      if (t.value === 'CASE') return this.parseCase();
      if (t.value === 'EXISTS') { this.next(); if (this.isP('{')) return this.parseSubquery('exists'); this.expectP('('); const pat = this.tryPattern(); const e = pat ? { t: 'pattern', path: pat } : this.parseExpr(); this.expectP(')'); return { t: 'exists', e }; }
      if (t.value === 'ALL' && this.isP('(', 1)) { this.next(); return this.parseQuantifier('all'); }
      throw new CypherError(`Unexpected ${t.raw || t.value} in expression`, { pos: t.pos, hint: (t.raw || t.value) + ' is a keyword; to use it as a name, wrap it in backticks' });
    }
    if (t.type === 'punct') {
      if (t.value === '(') { const pat = this.tryPattern(); if (pat) return { t: 'pattern', path: pat }; this.next(); const e = this.parseExpr(); this.expectP(')'); return e; }
      if (t.value === '[') return this.parseListOrComprehension();
      if (t.value === '{') return this.parseMapLiteral();
      this.fail('Unexpected token in expression');
    }
    if (t.type === 'ident') {
      if (this.isP('{', 1) && t.value.toLowerCase() === 'count') { this.next(); return this.parseSubquery('count'); }
      if (this.isP('{', 1) && t.value.toLowerCase() === 'collect') { this.next(); return this.parseSubquery('collect'); }
      if (this.isP('.', 1)) { let j = 1; while (this.isP('.', j) && (this.peek(j + 1).type === 'ident' || this.peek(j + 1).type === 'kw')) j += 2; if (j > 1 && this.isP('(', j)) { let name = this.next().value; while (this.acceptP('.')) name += '.' + this.name(); this.expectP('('); const distinct = this.acceptKw('DISTINCT'); const args = []; if (!this.isP(')')) { do { args.push(this.parseExpr()); } while (this.acceptP(',')); } this.expectP(')'); return { t: 'call', name, args, distinct }; } }
      if (this.isP('(', 1)) {
        const name = this.next().value; if (QUANT.has(name.toLowerCase())) return this.parseQuantifier(name.toLowerCase());
        if (name.toLowerCase() === 'reduce') { this.expectP('('); const acc = this.ident(); this.expectP('='); const init = this.parseExpr(); this.expectP(','); const variable = this.ident(); this.expectKw('IN'); const list = this.parseExpr(); this.expectP('|'); const expr = this.parseExpr(); this.expectP(')'); return { t: 'reduce', acc, init, variable, list, expr }; }
        this.next(); const distinct = this.acceptKw('DISTINCT'); const args = [];
        if (this.acceptP('*')) { this.expectP(')'); return { t: 'call', name, args: [], star: true }; }
        if (!this.isP(')')) { do { args.push(this.parseExpr()); } while (this.acceptP(',')); }
        this.expectP(')'); return { t: 'call', name, args, distinct };
      }
      if (this.isP('{', 1)) { this.next(); return this.parseMapProjection({ t: 'var', name: t.value }); }
      this.next(); return { t: 'var', name: t.value };
    }
    this.fail('Expected an expression');
  }
  parseSubquery(kind) {
    this.expectP('{'); let clauses;
    if (this.peek().type === 'kw' && CLAUSE_KW.has(this.peek().value)) clauses = this.parseClauses('}');
    else { const patterns = this.parsePatterns(); let where = null; if (this.acceptKw('WHERE')) where = this.parseExpr(); clauses = [{ type: 'MATCH', optional: false, patterns, where }]; }
    this.expectP('}'); return { t: 'subq', kind, clauses };
  }
  parseQuantifier(q) { this.expectP('('); const variable = this.ident(); this.expectKw('IN'); const list = this.parseExpr(); let where = null; if (this.acceptKw('WHERE')) where = this.parseExpr(); this.expectP(')'); return { t: 'quant', q, variable, list, where }; }
  tryPattern() { const save = this.i; try { const p = this.parsePath(); if (p.elements.length > 1 || p.shortest) return p; } catch (e) { /* not a pattern */ } this.i = save; return null; }
  parseCase() {
    this.expectKw('CASE'); let expr = null; if (!this.isKw('WHEN')) expr = this.parseExpr(); const whens = [];
    while (this.acceptKw('WHEN')) { const cond = this.parseExpr(); this.expectKw('THEN'); whens.push([cond, this.parseExpr()]); }
    let els = null; if (this.acceptKw('ELSE')) els = this.parseExpr(); this.expectKw('END');
    return { t: 'case', expr, whens, else: els };
  }
  parseListOrComprehension() {
    this.expectP('['); if (this.acceptP(']')) return { t: 'list', items: [] };
    if (this.isP('(')) { const path = this.tryPattern(); if (path) { let where = null; if (this.acceptKw('WHERE')) where = this.parseExpr(); this.expectP('|'); const map = this.parseExpr(); this.expectP(']'); return { t: 'patcomp', path, where, map }; } }
    if (this.peek().type === 'ident' && this.isKw('IN', 1)) { const variable = this.next().value; this.next(); const list = this.parseExpr(); let where = null, map = null; if (this.acceptKw('WHERE')) where = this.parseExpr(); if (this.acceptP('|')) map = this.parseExpr(); this.expectP(']'); return { t: 'listcomp', variable, list, where, map }; }
    const items = [this.parseExpr()]; while (this.acceptP(',')) items.push(this.parseExpr()); this.expectP(']'); return { t: 'list', items };
  }
  parseMapProjection(base) {
    this.expectP('{'); const items = [];
    if (!this.isP('}')) do {
      if (this.acceptP('.')) { if (this.acceptP('*')) items.push({ k: 'all' }); else items.push({ k: 'prop', key: this.name() }); }
      else { const key = this.name(); if (this.acceptP(':')) { this.kwBack(); items.push({ k: 'expr', key, e: this.parseExpr() }); } else items.push({ k: 'expr', key, e: { t: 'var', name: key } }); }
    } while (this.acceptP(','));
    this.expectP('}'); return { t: 'mapproj', base, items };
  }
  kwBack() { const t = this.peek(); if (t.type === 'ident' && t.kw) { t.type = 'kw'; t.value = t.kw; } }
  parseMapLiteral() { this.expectP('{'); const entries = []; if (!this.isP('}')) { do { const k = this.name(); this.expectP(':'); this.kwBack(); entries.push([k, this.parseExpr()]); } while (this.acceptP(',')); } this.expectP('}'); return { t: 'map', entries }; }
}
const parse = src => new Parser(src).parseQuery();

// ---------------------------------------------------------------- values
const USED = Symbol('usedRels'), SRC = Symbol('sourceRow');
const NOOP = () => {};
const VARLEN_MAX_DEPTH = 2500;
const tooDeep = () => new CypherError(`A variable-length pattern went deeper than ${VARLEN_MAX_DEPTH.toLocaleString('en-US')} hops`, { code: 'too_deep', hint: 'Give it an upper bound such as [:NEXT*..500], or use shortestPath() when one path is enough' });
function checkRows(n, ctx) { if (ctx && ctx.maxRows && n > ctx.maxRows) throw new CypherError(`Query stopped: more than ${ctx.maxRows.toLocaleString('en-US')} intermediate rows`, { code: 'too_many_rows', hint: 'Add LIMIT, aggregate earlier with WITH, or connect unconnected patterns (cartesian products)' }); }
function eq(a, b) {
  if (a == null || b == null) return null;
  if (isNode(a) || isRel(a) || isNode(b) || isRel(b)) return (isNode(a) && isNode(b) || isRel(a) && isRel(b)) ? a.id === b.id : false;
  if (isList(a) && isList(b)) { if (a.length !== b.length) return false; let res = true; for (let i = 0; i < a.length; i++) { const r = eq(a[i], b[i]); if (r === false) return false; if (r === null) res = null; } return res; }
  if (isList(a) || isList(b)) return false;
  if (typeof a === 'object' && typeof b === 'object') { if (isPath(a) || isPath(b)) return isPath(a) && isPath(b) && a.rels.length === b.rels.length && a.rels.every((r, i) => r.id === b.rels[i].id) && a.nodes[0].id === b.nodes[0].id; const ka = Object.keys(a), kb = Object.keys(b); if (ka.length !== kb.length) return false; let res = true; for (const k of ka) { if (!(k in b)) return false; const r = eq(a[k], b[k]); if (r === false) return false; if (r === null) res = null; } return res; }
  if (typeof a !== typeof b) return false;
  return a === b;
}
function cmp(a, b) { if (typeof a === 'string' && typeof b === 'string' && a.length > 15 && b.length > 15 && a.charCodeAt(10) === 84 && b.charCodeAt(10) === 84) { const x = dtInstant(a), y = dtInstant(b); if (x !== null && y !== null) return x < y ? -1 : x > y ? 1 : 0; }
  if (a == null || b == null) return null;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  if (isList(a) && isList(b)) { for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = cmp(a[i], b[i]); if (c === null) return null; if (c !== 0) return c; } return a.length - b.length; }
  return null;
}
const typeRank = v => v == null ? 9 : isMap(v) ? 5 : isNode(v) ? 6 : isRel(v) ? 7 : isPath(v) ? 8 : isList(v) ? 4 : typeof v === 'boolean' ? 3 : typeof v === 'string' ? 2 : 1;
function orderCmp(a, b) { const ra = typeRank(a), rb = typeRank(b); if (ra !== rb) return ra - rb; const c = cmp(a, b); if (c !== null) return c; if (isNode(a) || isRel(a)) return a.id - b.id; return 0; }
function keyOf(v) {
  if (v == null) return 'null'; if (isNode(v)) return 'n' + v.id; if (isRel(v)) return 'r' + v.id; if (isPath(v)) return 'p' + v.rels.map(r => r.id).join(',') + '|' + v.nodes.map(n => n.id).join(',');
  if (isList(v)) return '[' + v.map(keyOf).join(',') + ']'; if (typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + keyOf(v[k])).join(',') + '}';
  return typeof v + ':' + JSON.stringify(v);
}
function toPlain(v) {
  if (v == null) return null; if (isNode(v)) return { _type: 'node', id: v.id, labels: [...v.labels], props: { ...v.props } };
  if (isRel(v)) return { _type: 'rel', id: v.id, type: v.type, start: v.start, end: v.end, props: { ...v.props } };
  if (isPath(v)) return { _type: 'path', nodes: v.nodes.map(toPlain), rels: v.rels.map(toPlain) };
  if (isList(v)) return v.map(toPlain); if (typeof v === 'object') { const o = {}; for (const k in v) o[k] = toPlain(v[k]); return o; }
  return v;
}
const truthy = v => v === true;
function logic(op, a, b) {
  if (op === 'AND') { if (a === false || b === false) return false; if (a == null || b == null) return null; return true; }
  if (op === 'OR') { if (a === true || b === true) return true; if (a == null || b == null) return null; return false; }
  if (a == null || b == null) return null; return a !== b;
}
function arith(op, a, b) {
  if (a == null || b == null) return null;
  if (typeof a === 'string' || typeof b === 'string') { const tr = temporalArith(op, a, b); if (tr !== undefined) return tr; }
  if (op === '+') { if (typeof a === 'number' && typeof b === 'number') return a + b; if (typeof a === 'string' || typeof b === 'string') { if (typeof a === 'object' || typeof b === 'object') throw new CypherError('Cannot concatenate a string with a ' + typeName(typeof a === 'object' ? a : b)); return String(a) + String(b); } if (isList(a) && isList(b)) return a.concat(b); if (isList(a)) return a.concat([b]); if (isList(b)) return [a].concat(b); }
  if (typeof a !== 'number' || typeof b !== 'number') throw new CypherError(`Cannot apply ${op} to ${typeName(a)} and ${typeName(b)}`);
  switch (op) { case '-': return a - b; case '*': return a * b; case '/': if (b === 0) throw new CypherError('Division by zero'); return a / b; case '%': if (b === 0) throw new CypherError('Division by zero'); return a % b; case '^': return Math.pow(a, b); }
}
const s = (v, f) => v == null ? null : f(String(v));
const num = (v, f) => v == null ? null : typeof v === 'number' ? f(v) : (() => { throw new CypherError(`Expected a number but got ${typeName(v)}`); })();
const FUNCS = {
  id: ([v]) => isNode(v) || isRel(v) ? v.id : null,
  elementid: ([v]) => isNode(v) || isRel(v) ? String(v.id) : null,
  labels: ([v]) => isNode(v) ? [...v.labels] : null,
  type: ([v]) => isRel(v) ? v.type : null,
  keys: ([v]) => isNode(v) || isRel(v) ? Object.keys(v.props) : isMap(v) ? Object.keys(v) : null,
  properties: ([v]) => isNode(v) || isRel(v) ? { ...v.props } : isMap(v) ? v : null,
  startnode: ([v], ctx) => isRel(v) ? ctx.store.nodes.get(v.start) : null,
  endnode: ([v], ctx) => isRel(v) ? ctx.store.nodes.get(v.end) : null,
  nodes: ([p]) => isPath(p) ? p.nodes : null,
  relationships: ([p]) => isPath(p) ? p.rels : null,
  length: ([v]) => isPath(v) ? v.rels.length : isList(v) ? v.length : typeof v === 'string' ? v.length : null,
  size: ([v]) => isList(v) ? v.length : typeof v === 'string' ? v.length : isPath(v) ? v.rels.length : isMap(v) ? Object.keys(v).length : null,
  head: ([v]) => isList(v) ? (v.length ? v[0] : null) : null,
  last: ([v]) => isList(v) ? (v.length ? v[v.length - 1] : null) : null,
  tail: ([v]) => isList(v) ? v.slice(1) : null,
  reverse: ([v]) => isList(v) ? v.slice().reverse() : typeof v === 'string' ? [...v].reverse().join('') : null,
  range: ([a, b, st]) => { const step = st == null ? 1 : st; if (step === 0) throw new CypherError('range() step cannot be 0'); if (a == null || b == null) return null; if ((b - a) / step > 1e7) throw new CypherError('range() would create more than 10,000,000 elements'); const out = []; if (step > 0) for (let i = a; i <= b; i += step) out.push(i); else for (let i = a; i >= b; i += step) out.push(i); return out; },
  coalesce: args => { for (const a of args) if (a != null) return a; return null; },
  tostring: ([v]) => v == null ? null : typeof v === 'object' ? JSON.stringify(toPlain(v)) : String(v),
  tointeger: ([v]) => { if (v == null) return null; const n = typeof v === 'string' ? parseFloat(v) : Number(v); return Number.isFinite(n) ? Math.trunc(n) : null; },
  tofloat: ([v]) => { if (v == null) return null; const n = Number(v); return Number.isFinite(n) ? n : null; },
  toboolean: ([v]) => v == null ? null : typeof v === 'boolean' ? v : /^true$/i.test(String(v)) ? true : /^false$/i.test(String(v)) ? false : null,
  toupper: ([v]) => s(v, x => x.toUpperCase()), tolower: ([v]) => s(v, x => x.toLowerCase()),
  trim: ([v]) => s(v, x => x.trim()), ltrim: ([v]) => s(v, x => x.replace(/^\s+/, '')), rtrim: ([v]) => s(v, x => x.replace(/\s+$/, '')),
  split: ([v, d]) => v == null || d == null ? null : String(v).split(String(d)),
  substring: ([v, a, l]) => v == null ? null : l == null ? String(v).slice(a) : String(v).slice(a, a + l),
  replace: ([v, a, b]) => v == null || a == null || b == null ? null : String(v).split(String(a)).join(String(b)),
  left: ([v, n]) => s(v, x => x.slice(0, n)), right: ([v, n]) => s(v, x => x.slice(Math.max(0, x.length - n))),
  abs: ([v]) => num(v, Math.abs), round: ([v, p]) => num(v, x => { const m = Math.pow(10, p || 0); return Math.round(x * m) / m; }), floor: ([v]) => num(v, Math.floor), ceil: ([v]) => num(v, Math.ceil), sqrt: ([v]) => num(v, Math.sqrt), sign: ([v]) => num(v, Math.sign),
  exp: ([v]) => num(v, Math.exp), log: ([v]) => num(v, Math.log), log10: ([v]) => num(v, Math.log10), sin: ([v]) => num(v, Math.sin), cos: ([v]) => num(v, Math.cos), tan: ([v]) => num(v, Math.tan),
  pi: () => Math.PI, e: () => Math.E, rand: () => Math.random(), timestamp: () => Date.now(),
  degree: ([v], ctx) => isNode(v) ? ctx.store.degree(v.id) : null,
  exists: ([v]) => v != null,
  'vector.similarity.cosine': ([a, b]) => vecSim('cosine', a, b),
  'vector.similarity.euclidean': ([a, b]) => vecSim('euclidean', a, b),
  'apoc.text.join': ([l, sep]) => isList(l) ? l.filter(x => x != null).join(sep == null ? '' : String(sep)) : null,
  'apoc.text.levenshteindistance': ([a, b]) => a == null || b == null ? null : levenshtein(String(a), String(b)),
  'apoc.text.capitalize': ([v]) => s(v, x => x.charAt(0).toUpperCase() + x.slice(1)),
  'apoc.text.clean': ([v]) => v == null ? null : FT_NORM(v).replace(/[^\p{L}\p{N}]+/gu, ''),
  'apoc.coll.sum': ([l]) => isList(l) ? l.reduce((a, b) => a + (typeof b === 'number' ? b : 0), 0) : null,
  'apoc.coll.avg': ([l]) => { if (!isList(l)) return null; const n = l.filter(x => typeof x === 'number'); return n.length ? n.reduce((a, b) => a + b, 0) / n.length : null; },
  'apoc.coll.max': ([l]) => isList(l) ? l.reduce((m, x) => x != null && (m == null || orderCmp(x, m) > 0) ? x : m, null) : null,
  'apoc.coll.min': ([l]) => isList(l) ? l.reduce((m, x) => x != null && (m == null || orderCmp(x, m) < 0) ? x : m, null) : null,
  'apoc.coll.toset': ([l]) => isList(l) ? distinctVals(l) : null,
  'apoc.coll.flatten': ([l]) => isList(l) ? l.flat() : null,
  'apoc.coll.sort': ([l]) => isList(l) ? l.slice().sort(orderCmp) : null,
  'apoc.map.merge': ([a, b]) => ({ ...(a || {}), ...(b || {}) }),
  'apoc.convert.tojson': ([v]) => JSON.stringify(toPlain(v)),
  point: ([m]) => m,
  localtime: args => (args.length && args[0] == null ? null : tMake(args[0], 'localtime')),
  duration: ([v]) => { if (v == null) return null; const d = durParse(v); if (!d) throw new CypherError(`Cannot parse duration ${JSON.stringify(v)}`, { hint: "Use duration({days: 1, hours: 2}) or an ISO-8601 string such as 'P1DT2H'" }); return durFormat(d); },
  'duration.between': ([a, b]) => a == null || b == null ? null : durFormat(tBetween(a, b)),
  'duration.inmonths': ([a, b]) => a == null || b == null ? null : durFormat(tBetween(a, b, 'months')),
  'duration.indays': ([a, b]) => a == null || b == null ? null : durFormat(tBetween(a, b, 'days')),
  'duration.inseconds': ([a, b]) => a == null || b == null ? null : durFormat(tBetween(a, b, 'seconds')),
  'date.truncate': ([u, v]) => v == null ? null : tTruncate(u, v, 'date'),
  'datetime.truncate': ([u, v]) => v == null ? null : tTruncate(u, v, 'datetime'),
  'localdatetime.truncate': ([u, v]) => v == null ? null : tTruncate(u, v, 'localdatetime'),
  'date.realtime': ([v]) => tMake(v, 'date'), 'date.statement': ([v]) => tMake(v, 'date'), 'date.transaction': ([v]) => tMake(v, 'date'),
  'datetime.realtime': ([v]) => tMake(v, 'datetime'), 'datetime.statement': ([v]) => tMake(v, 'datetime'), 'datetime.transaction': ([v]) => tMake(v, 'datetime'),
  date: args => (args.length && args[0] == null ? null : tMake(args[0], 'date')),
  datetime: args => (args.length && args[0] == null ? null : tMake(args[0], 'datetime')),
  localdatetime: args => (args.length && args[0] == null ? null : tMake(args[0], 'localdatetime')),
  time: args => (args.length && args[0] == null ? null : tMake(args[0], 'time')),
  randomuuid: () => (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }),
  isempty: ([v]) => v == null ? null : isList(v) ? v.length === 0 : typeof v === 'string' ? v.length === 0 : isMap(v) ? Object.keys(v).length === 0 : null,
  char_length: ([v]) => v == null ? null : String(v).length,
  tostringornull: ([v]) => v == null ? null : typeof v === 'object' ? null : String(v),
  tointegerornull: ([v]) => { if (v == null || typeof v === 'object') return null; const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : null; },
  tofloatornull: ([v]) => { if (v == null || typeof v === 'object') return null; const n = Number(v); return Number.isFinite(n) ? n : null; },
  tobooleanornull: ([v]) => v == null ? null : typeof v === 'boolean' ? v : /^true$/i.test(String(v)) ? true : /^false$/i.test(String(v)) ? false : null,
  distance: ([a, b]) => a && b ? Math.hypot((a.x || 0) - (b.x || 0), (a.y || 0) - (b.y || 0), (a.z || 0) - (b.z || 0)) : null,
};
function distinctVals(vals) { const seen = new Set(); return vals.filter(v => { const k = keyOf(v); if (seen.has(k)) return false; seen.add(k); return true; }); }
const AGG = {
  count: (e, rows, ctx) => { if (e.star) return rows.length; let vals = rows.map(r => evalExpr(e.args[0], r, ctx)).filter(v => v != null); if (e.distinct) vals = distinctVals(vals); return vals.length; },
  sum: (e, rows, ctx) => { let vals = rows.map(r => evalExpr(e.args[0], r, ctx)).filter(v => v != null); if (e.distinct) vals = distinctVals(vals); return vals.reduce((a, b) => a + b, 0); },
  avg: (e, rows, ctx) => { let vals = rows.map(r => evalExpr(e.args[0], r, ctx)).filter(v => v != null); if (e.distinct) vals = distinctVals(vals); return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null; },
  min: (e, rows, ctx) => { let best = null; for (const r of rows) { const v = evalExpr(e.args[0], r, ctx); if (v == null) continue; if (best === null || orderCmp(v, best) < 0) best = v; } return best; },
  max: (e, rows, ctx) => { let best = null; for (const r of rows) { const v = evalExpr(e.args[0], r, ctx); if (v == null) continue; if (best === null || orderCmp(v, best) > 0) best = v; } return best; },
  collect: (e, rows, ctx) => { let vals = rows.map(r => evalExpr(e.args[0], r, ctx)).filter(v => v != null); if (e.distinct) vals = distinctVals(vals); return vals; },
  percentiledisc: (e, rows, ctx) => { const vals = rows.map(r => evalExpr(e.args[0], r, ctx)).filter(v => typeof v === 'number').sort((a, b) => a - b); if (!vals.length) return null; const p = evalExpr(e.args[1], rows[0] || {}, ctx); return vals[Math.min(vals.length - 1, Math.max(0, Math.ceil(p * vals.length) - 1))]; },
  percentilecont: (e, rows, ctx) => { const vals = rows.map(r => evalExpr(e.args[0], r, ctx)).filter(v => typeof v === 'number').sort((a, b) => a - b); if (!vals.length) return null; const p = evalExpr(e.args[1], rows[0] || {}, ctx); const pos = p * (vals.length - 1), lo = Math.floor(pos), hi = Math.ceil(pos); return vals[lo] + (vals[hi] - vals[lo]) * (pos - lo); },
  stdevp: (e, rows, ctx) => { const vals = rows.map(r => evalExpr(e.args[0], r, ctx)).filter(v => typeof v === 'number'); if (!vals.length) return 0; const m = vals.reduce((a, b) => a + b, 0) / vals.length; return Math.sqrt(vals.reduce((a, b) => a + (b - m) * (b - m), 0) / vals.length); },
  stdev: (e, rows, ctx) => { const vals = rows.map(r => evalExpr(e.args[0], r, ctx)).filter(v => typeof v === 'number'); if (vals.length < 2) return 0; const m = vals.reduce((a, b) => a + b, 0) / vals.length; return Math.sqrt(vals.reduce((a, b) => a + (b - m) * (b - m), 0) / (vals.length - 1)); },
};
function hasAgg(e) {
  if (!e || typeof e !== 'object') return false;
  if (e.t === 'call' && AGG[e.name.toLowerCase()]) return true;
  for (const k in e) { const v = e[k]; if (k === 't') continue; if (isList(v)) { if (v.some(x => hasAgg(x) || (isList(x) && x.some(hasAgg)))) return true; } else if (v && typeof v === 'object' && hasAgg(v)) return true; }
  return false;
}
function evalExpr(e, row, ctx) {
  switch (e.t) {
    case 'lit': return e.v;
    case 'param': { const p = ctx.params || {}; if (!(e.name in p)) throw new CypherError(`Expected parameter $${e.name}`, { hint: 'Pass it in the params object' }); return p[e.name]; }
    case 'var': { if (!(e.name in row)) { const names = Object.keys(row); throw new CypherError(`Variable \`${e.name}\` not defined`, { hint: suggest(e.name, names) ? `Did you mean \`${suggest(e.name, names)}\`?` : (names.length ? `Defined: ${names.join(', ')}` : 'No variables are bound here') }); } return row[e.name]; }
    case 'prop': { const o = evalExpr(e.obj, row, ctx); if (o == null) return null; if (isNode(o) || isRel(o)) { const v = o.props[e.key]; return v === undefined ? null : v; } if (isMap(o)) { const v = o[e.key]; return v === undefined ? null : v; } if (typeof o === 'string') { const tv = temporalProp(o, e.key); if (tv !== undefined) return tv; } throw new CypherError(`Cannot read property .${e.key} of a ${typeName(o)}`); }
    case 'idx': { const o = evalExpr(e.obj, row, ctx), i = evalExpr(e.index, row, ctx); if (o == null || i == null) return null; if (isList(o)) { const j = i < 0 ? o.length + i : i; return j >= 0 && j < o.length ? o[j] : null; } if (isMap(o)) { const v = o[i]; return v === undefined ? null : v; } if (isNode(o) || isRel(o)) { const v = o.props[i]; return v === undefined ? null : v; } throw new CypherError(`Cannot index a ${typeName(o)}`); }
    case 'slice': { const o = evalExpr(e.obj, row, ctx); if (o == null) return null; if (!isList(o)) throw new CypherError('Slices need a list'); const f = e.from ? evalExpr(e.from, row, ctx) : 0, t = e.to ? evalExpr(e.to, row, ctx) : o.length; return o.slice(f, t); }
    case 'bin': {
      if (e.op === 'AND' || e.op === 'OR' || e.op === 'XOR') { const a = evalExpr(e.l, row, ctx); if (e.op === 'AND' && a === false) return false; if (e.op === 'OR' && a === true) return true; return logic(e.op, a, evalExpr(e.r, row, ctx)); }
      const a = evalExpr(e.l, row, ctx), b = evalExpr(e.r, row, ctx);
      switch (e.op) {
        case '=': return eq(a, b); case '<>': { const r = eq(a, b); return r === null ? null : !r; }
        case '<': { const c = cmp(a, b); return c === null ? null : c < 0; } case '>': { const c = cmp(a, b); return c === null ? null : c > 0; }
        case '<=': { const c = cmp(a, b); return c === null ? null : c <= 0; } case '>=': { const c = cmp(a, b); return c === null ? null : c >= 0; }
        default: return arith(e.op, a, b);
      }
    }
    case 'un': { const v = evalExpr(e.e, row, ctx); if (e.op === 'NOT') return v == null ? null : !v; return num(v, x => -x); }
    case 'in': { const v = evalExpr(e.l, row, ctx), l = evalExpr(e.r, row, ctx); if (l == null) return null; if (!isList(l)) throw new CypherError('IN expects a list on the right'); let res = false; for (const x of l) { const r = eq(v, x); if (r === true) return true; if (r === null) res = null; } return res; }
    case 'strop': { const a = evalExpr(e.l, row, ctx), b = evalExpr(e.r, row, ctx); if (a == null || b == null) return null; if (typeof a !== 'string' || typeof b !== 'string') return null; return e.op === 'STARTS' ? a.startsWith(b) : e.op === 'ENDS' ? a.endsWith(b) : a.includes(b); }
    case 'regex': { const a = evalExpr(e.l, row, ctx), b = evalExpr(e.r, row, ctx); if (a == null || b == null) return null; return javaRegex(String(b)).test(String(a)); }
    case 'isnull': { const v = evalExpr(e.e, row, ctx); return e.not ? v != null : v == null; }
    case 'haslabels': { const v = evalExpr(e.e, row, ctx); if (v == null) return null; const set = isNode(v) ? v.labels : isRel(v) ? new Set([v.type]) : null; if (!set) throw new CypherError('Label checks need a node or relationship'); return e.expr ? labelMatch(e.expr, set) : e.labels.every(l => set.has(l)); }
    case 'list': return e.items.map(x => evalExpr(x, row, ctx));
    case 'map': { const o = {}; for (const [k, x] of e.entries) { const v = evalExpr(x, row, ctx); if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); else o[k] = v; } return o; }
    case 'case': {
      if (e.expr) { const v = evalExpr(e.expr, row, ctx); for (const [c, r] of e.whens) if (eq(v, evalExpr(c, row, ctx)) === true) return evalExpr(r, row, ctx); }
      else for (const [c, r] of e.whens) if (truthy(evalExpr(c, row, ctx))) return evalExpr(r, row, ctx);
      return e.else ? evalExpr(e.else, row, ctx) : null;
    }
    case 'listcomp': { const l = evalExpr(e.list, row, ctx); if (l == null) return null; if (!isList(l)) throw new CypherError('List comprehension needs a list'); const out = []; for (const x of l) { if (ctx.tick) ctx.tick(); const r2 = { ...row, [e.variable]: x }; if (e.where && !truthy(evalExpr(e.where, r2, ctx))) continue; out.push(e.map ? evalExpr(e.map, r2, ctx) : x); } return out; }
    case 'quant': { const l = evalExpr(e.list, row, ctx); if (l == null) return null; const res = l.map(x => evalExpr(e.where, { ...row, [e.variable]: x }, ctx)); const t = res.filter(truthy).length; if (e.q === 'all') return t === l.length; if (e.q === 'any') return t > 0; if (e.q === 'none') return t === 0; return t === 1; }
    case 'pattern': return matchPath(e.path, row, ctx, new Set()).length > 0;
    case 'patcomp': { const out = []; for (const m of matchPath(e.path, row, ctx, new Set())) { if (e.where && !truthy(evalExpr(e.where, m, ctx))) continue; out.push(evalExpr(e.map, m, ctx)); } return out; }
    case 'subq': { const saved = ctx.eqHints; ctx.eqHints = null; try { const r = execClauses(e.clauses, [row], ctx); if (e.kind === 'collect') { if (!r.returns || r.columns.length !== 1) throw new CypherError('COLLECT { } must end with a RETURN of exactly one column'); return r.rows.map(x => x[r.columns[0]]); } return e.kind === 'exists' ? r.rows.length > 0 : r.rows.length; } finally { ctx.eqHints = saved; } }
    case 'reduce': { const l = evalExpr(e.list, row, ctx); if (l == null) return null; if (!isList(l)) throw new CypherError('reduce() needs a list'); let acc = evalExpr(e.init, row, ctx); for (const x of l) acc = evalExpr(e.expr, { ...row, [e.acc]: acc, [e.variable]: x }, ctx); return acc; }
    case 'exists': { if (e.e.t === 'pattern') return matchPath(e.e.path, row, ctx, new Set()).length > 0; return evalExpr(e.e, row, ctx) != null; }
    case 'call': {
      if (e.args.length === 1 && e.args[0].t === 'pattern' && e.name.toLowerCase() === 'size') return matchPath(e.args[0].path, row, ctx, new Set()).length;
      const name = e.name.toLowerCase();
      if (AGG[name]) { if (!ctx.aggRows) throw new CypherError(`Aggregation ${e.name}() is only allowed in RETURN or WITH`); return AGG[name](e, ctx.aggRows, { ...ctx, aggRows: null }); }
      const f = FUNCS[name]; if (!f) { const near = suggest(name, Object.keys(FUNCS).concat(Object.keys(AGG))); throw new CypherError(`Unknown function ${e.name}()`, { hint: near ? `Did you mean ${near}()?` : undefined }); }
      return f(e.args.map(a => evalExpr(a, row, ctx)), ctx);
    }
    case 'mapproj': { const bv = evalExpr(e.base, row, ctx); if (bv == null) return null; const src = isNode(bv) || isRel(bv) ? bv.props : isMap(bv) ? bv : null; if (!src) throw new CypherError(`A map projection needs a node, relationship or map, not a ${typeName(bv)}`); const o = {}; for (const it of e.items) { if (it.k === 'all') Object.assign(o, src); else if (it.k === 'prop') o[it.key] = src[it.key] === undefined ? null : src[it.key]; else o[it.key] = evalExpr(it.e, row, ctx); } return o; }
    default: throw new CypherError('Unsupported expression ' + e.t);
  }
}

// ---------------------------------------------------------------- pattern matching
function propsMatch(ent, propsExpr, row, ctx) { if (!propsExpr) return true; const m = evalExpr(propsExpr, row, ctx); for (const k in m) { const v = ent.props[k]; if (eq(v === undefined ? null : v, m[k]) !== true) return false; } return true; }
function matchPath(path, row, ctx, used) {
  const store = ctx.store, els = path.elements, out = [];
  if (path.shortest) return matchShortest(path, row, ctx);
  const tick = ctx.tick || NOOP;
  const nodeOk = (np, node, b) => !!node && !node.deleted && np.labels.every(l => node.labels.has(l)) && (!np.labelExpr || labelMatch(np.labelExpr, node.labels)) && propsMatch(node, np.props, b, ctx);
  const relOk = (rp, rel, b) => (!rp.types.length || rp.types.includes(rel.type)) && propsMatch(rel, rp.props, b, ctx);
  const bindNode = (np, node, b) => { if (!np.variable) return b; const nb = { ...b }; nb[np.variable] = node; return nb; };
  const boundNodeOk = (np, node, b) => !np.variable || b[np.variable] === undefined || (isNode(b[np.variable]) && b[np.variable].id === node.id);
  function candidates(np, b) {
    if (np.variable && b[np.variable] !== undefined) { const v = b[np.variable]; if (v === null) return []; if (!isNode(v)) throw new CypherError(`Variable \`${np.variable}\` is bound to a ${typeName(v)}, but the pattern uses it as a node`); return [v]; }
    if (np.labels.length && store.indexes.size) { const seek = indexSeek(np, b, ctx); if (seek) return seek; }
    let best = null; for (const l of np.labels) { const set = store.labelIndex.get(l); if (!set || !set.size) return []; if (!best || set.size < best.size) best = set; }
    if (!best && np.labelExpr) { const ors = orLabelList(np.labelExpr); if (ors) { const ids = new Set(); for (const l of ors) for (const id of store.labelIndex.get(l) || []) ids.add(id); return [...ids].map(id => store.nodes.get(id)); } }
    return best ? [...best].map(id => store.nodes.get(id)) : [...store.nodes.values()];
  }
  function finish(b, nodes, rels, usedLocal) { const nb = { ...b }; if (path.variable) nb[path.variable] = { __type: 'path', nodes, rels }; nb[USED] = usedLocal; out.push(nb); if (ctx.maxRows && out.length > ctx.maxRows) checkRows(out.length, ctx); }
  function stepRel(i, b, cur, nodes, rels, usedLocal) {
    if (i >= els.length) { finish(b, nodes, rels, usedLocal); return; }
    const rp = els[i], np = els[i + 1];
    if (rp.varLength) {
      const maxH = rp.maxHops === Infinity ? ctx.maxVarLength : rp.maxHops;
      const walk = (node, depth, relList, nodeList, usedSet, b2) => {
        if (depth >= rp.minHops && boundNodeOk(np, node, b2) && nodeOk(np, node, b2)) {
          let b3 = b2; if (rp.variable) { b3 = { ...b3 }; b3[rp.variable] = relList; } b3 = bindNode(np, node, b3);
          stepRel(i + 2, b3, node, nodes.concat(nodeList, [node]), rels.concat(relList), usedSet);
        }
        if (depth >= maxH) return;
        if (depth >= VARLEN_MAX_DEPTH) throw tooDeep();
        for (const [rel, other] of store.adjacent(node, rp.direction)) {
          tick(); if (usedSet.has(rel.id) || !relOk(rp, rel, b2)) continue;
          const u2 = new Set(usedSet); u2.add(rel.id);
          walk(other, depth + 1, relList.concat([rel]), depth === 0 ? [] : nodeList.concat([node]), u2, b2);
        }
      };
      walk(cur, 0, [], [], usedLocal, b); return;
    }
    for (const [rel, other] of store.adjacent(cur, rp.direction)) {
      tick(); if (usedLocal.has(rel.id)) continue;
      if (rp.variable && b[rp.variable] !== undefined) { const bv = b[rp.variable]; if (!isRel(bv) || bv.id !== rel.id) continue; }
      if (!relOk(rp, rel, b) || !boundNodeOk(np, other, b) || !nodeOk(np, other, b)) continue;
      let b2 = b; if (rp.variable) { b2 = { ...b2 }; b2[rp.variable] = rel; } b2 = bindNode(np, other, b2);
      const u2 = new Set(usedLocal); u2.add(rel.id);
      stepRel(i + 2, b2, other, nodes.concat([other]), rels.concat([rel]), u2);
    }
  }
  const np0 = els[0];
  for (const node of candidates(np0, row)) { tick(); if (!nodeOk(np0, node, row)) continue; stepRel(1, bindNode(np0, node, row), node, [node], [], used); }
  return out;
}
function refsVar(e, name) { if (!e || typeof e !== 'object') return false; if (e.t === 'var' && e.name === name) return true; for (const k in e) { const v = e[k]; if (k === 't') continue; if (isList(v)) { if (v.some(x => refsVar(x, name) || (isList(x) && x.some(y => refsVar(y, name))))) return true; } else if (v && typeof v === 'object' && refsVar(v, name)) return true; } return false; }
function extractEq(where) {
  const hints = new Map(); const add = (name, key, ex) => { if (!hints.has(name)) hints.set(name, []); hints.get(name).push([key, ex]); };
  const walk = e => { if (!e) return; if (e.t === 'bin' && e.op === 'AND') { walk(e.l); walk(e.r); return; } if (e.t === 'bin' && e.op === '=') { if (e.l.t === 'prop' && e.l.obj.t === 'var' && !refsVar(e.r, e.l.obj.name)) add(e.l.obj.name, e.l.key, e.r); else if (e.r.t === 'prop' && e.r.obj.t === 'var' && !refsVar(e.l, e.r.obj.name)) add(e.r.obj.name, e.r.key, e.l); } };
  walk(where); return hints.size ? hints : null;
}
function indexCandidates(np, ctx) {
  const eqs = []; if (np.props && np.props.entries) for (const [k, ex] of np.props.entries) eqs.push([k, ex]); else if (np.props && np.props.t === 'param') for (const k of Object.keys((ctx.params || {})[np.props.name] || {})) eqs.push([k, { t: 'prop', obj: np.props, key: k }]); const hints = ctx.eqHints && np.variable && ctx.eqHints.get(np.variable); if (hints) eqs.push(...hints);
  for (const l of np.labels) for (const [k, ex] of eqs) { const idx = ctx.store.indexes.get(ctx.store.indexKey(l, k)); if (idx) return { idx, ex }; }
  return null;
}
function indexSeek(np, b, ctx) {
  const c = indexCandidates(np, ctx); if (!c) return null; let v; try { v = evalExpr(c.ex, b, ctx); } catch (e) { return null; }
  if (v == null) return []; const set = c.idx.map.get(keyOf(v)); return set ? [...set].map(id => ctx.store.nodes.get(id)) : [];
}
function matchShortest(path, row, ctx) {
  const store = ctx.store, els = path.elements;
  if (els.length !== 3) throw new CypherError('shortestPath() takes a single relationship pattern: shortestPath((a)-[*..n]-(b))');
  const [na, rp, nb] = els; const a = na.variable ? row[na.variable] : undefined, b = nb.variable ? row[nb.variable] : undefined;
  if (!isNode(a) || !isNode(b)) {
    if (a === null || b === null) return [];
    const ends = np => { const v = np.variable ? row[np.variable] : undefined; if (isNode(v)) return [v]; if (v != null) throw new CypherError(`Variable \`${np.variable}\` is not a node`); const tmp = { ...np, variable: np.variable || '__end' }; return matchPath({ elements: [tmp] }, row, ctx, new Set()).map(r => r[tmp.variable]); };
    const As = ends(na), Bs = ends(nb); if (As.length * Bs.length > 10000) throw new CypherError(`shortestPath() would have to search ${As.length} x ${Bs.length} pairs of end nodes`, { hint: 'Narrow the end nodes with labels and properties, or MATCH them first' });
    const va = na.variable || '__spA', vb = nb.variable || '__spB'; const inner = { ...path, elements: [{ ...na, variable: va }, rp, { ...nb, variable: vb }] }; const out = [];
    for (const x of As) for (const y of Bs) for (const r of matchShortest(inner, { ...row, [va]: x, [vb]: y }, ctx)) { if (!na.variable) delete r[va]; if (!nb.variable) delete r[vb]; out.push(r); }
    return out;
  }
  const maxH = rp.varLength ? Math.min(rp.maxHops, ctx.maxVarLength, store.rels.size + 1) : 1; const minH = rp.varLength ? rp.minHops : 1;
  const relOk = rel => !rp.types.length || rp.types.includes(rel.type);
  const results = [];
  if (a.id === b.id && minH === 0) results.push({ __type: 'path', nodes: [a], rels: [] });
  else {
    const parents = new Map([[a.id, []]]); let frontier = [a]; let depth = 0, found = false;
    while (frontier.length && depth < maxH && !found) {
      const next = []; depth++;
      for (const n of frontier) for (const [rel, other] of store.adjacent(n, rp.direction)) {
        if (ctx.tick) ctx.tick(); if (!relOk(rel)) continue;
        if (!parents.has(other.id)) { parents.set(other.id, [[n.id, rel]]); next.push(other); if (other.id === b.id) found = true; }
        else if (path.shortest === 'all' && other.id === b.id && next.some(x => x.id === b.id)) parents.get(other.id).push([n.id, rel]);
      }
      frontier = next;
    }
    if (found && depth >= minH) {
      const build = (id) => { if (id === a.id) return [{ nodes: [a], rels: [] }]; const out = []; for (const [pid, rel] of parents.get(id)) for (const sub of build(pid)) out.push({ nodes: sub.nodes.concat([store.nodes.get(id)]), rels: sub.rels.concat([rel]) }); return path.shortest === 'all' ? out : out.slice(0, 1); };
      for (const p of build(b.id)) results.push({ __type: 'path', nodes: p.nodes, rels: p.rels });
    }
  }
  return results.map(p => { const nb = { ...row, [USED]: new Set() }; if (path.variable) nb[path.variable] = p; if (rp.variable) nb[rp.variable] = p.rels; return nb; });
}

// ---------------------------------------------------------------- clause execution
function createPath(path, b, ctx) {
  const store = ctx.store, els = path.elements, nodes = [], rels = [];
  const resolveNode = np => {
    if (np.variable && b[np.variable] !== undefined) { const v = b[np.variable]; if (!isNode(v)) throw new CypherError(`Variable \`${np.variable}\` is a ${typeName(v)}, not a node`); return v; }
    if (np.labelExpr) throw new CypherError('Label expressions such as :A|B only work when matching; CREATE and MERGE need plain labels like :A:B', { pos: np.pos }); const props = np.props ? evalExpr(np.props, b, ctx) : {}; if (!isMap(props)) throw new CypherError('Node properties must be a map');
    const n = store.createNode(np.labels, { ...props }); ctx.stats.nodesCreated++; ctx.stats.labelsAdded += np.labels.length; ctx.stats.propertiesSet += Object.keys(props).length;
    if (np.variable) b[np.variable] = n; return n;
  };
  let prev = resolveNode(els[0]); nodes.push(prev);
  for (let i = 1; i < els.length; i += 2) {
    const rp = els[i]; const next = resolveNode(els[i + 1]);
    let rel;
    if (rp.variable && b[rp.variable] !== undefined) rel = b[rp.variable];
    else {
      if (rp.types.length !== 1) throw new CypherError('Creating a relationship needs exactly one type, like -[:KNOWS]->');
      if (rp.direction === 'both') throw new CypherError('Creating a relationship needs a direction: -> or <-');
      if (rp.varLength) throw new CypherError('Cannot create variable-length relationships');
      const props = rp.props ? evalExpr(rp.props, b, ctx) : {};
      const [st, en] = rp.direction === 'out' ? [prev, next] : [next, prev];
      rel = store.createRel(rp.types[0], st.id, en.id, { ...props }); ctx.stats.relationshipsCreated++; ctx.stats.propertiesSet += Object.keys(props).length;
      if (rp.variable) b[rp.variable] = rel;
    }
    rels.push(rel); nodes.push(next); prev = next;
  }
  if (path.variable) b[path.variable] = { __type: 'path', nodes, rels };
  return b;
}
function applySets(items, row, ctx) {
  const store = ctx.store;
  for (const it of items) {
    if (it.kind === 'labels') { const v = row[it.variable]; if (v == null) continue; if (!isNode(v)) throw new CypherError('Labels can only be set on nodes'); for (const l of it.labels) if (store.addLabel(v, l)) ctx.stats.labelsAdded++; }
    else if (it.kind === 'prop') { const ent = evalExpr(it.target.obj, row, ctx); if (ent == null) continue; if (!isNode(ent) && !isRel(ent)) throw new CypherError('SET target must be a node or relationship'); if (store.setProp(ent, it.target.key, evalExpr(it.value, row, ctx))) ctx.stats.propertiesSet++; }
    else { const ent = row[it.variable]; if (ent == null) continue; if (!isNode(ent) && !isRel(ent)) throw new CypherError('SET target must be a node or relationship'); const m = evalExpr(it.value, row, ctx); const src = isNode(m) || isRel(m) ? m.props : m; if (!isMap(src)) throw new CypherError('SET with = or += needs a map'); if (it.replace) for (const k of Object.keys(ent.props)) if (!(k in src)) { store.setProp(ent, k, null); ctx.stats.propertiesSet++; } for (const k in src) if (store.setProp(ent, k, src[k])) ctx.stats.propertiesSet++; }
  }
}
function execMatch(clause, rows, ctx) {
  const out = []; const savedHints = ctx.eqHints; ctx.eqHints = clause.where && ctx.store.indexes.size ? extractEq(clause.where) : null;
  try {
  for (const row of rows) {
    let ms = [row];
    for (const path of clause.patterns) { const next = []; for (const m of ms) { for (const x of matchPath(path, m, ctx, m[USED] || new Set())) next.push(x); if (ctx.maxRows && next.length > ctx.maxRows) checkRows(next.length, ctx); } ms = next; }
    if (clause.where) ms = ms.filter(m => truthy(evalExpr(clause.where, m, ctx)));
    if (ms.length) { for (const m of ms) { delete m[USED]; out.push(m); } if (ctx.maxRows && out.length > ctx.maxRows) checkRows(out.length, ctx); }
    else if (clause.optional) { const nr = { ...row }; delete nr[USED]; for (const path of clause.patterns) { if (path.variable && !(path.variable in nr)) nr[path.variable] = null; for (const el of path.elements) if (el.variable && !(el.variable in nr)) nr[el.variable] = null; } out.push(nr); }
  }
  } finally { ctx.eqHints = savedHints; }
  return out;
}
function execSchema(clause, ctx) {
  const store = ctx.store; const none = { rows: [], columns: [], returns: false };
  if (clause.op === 'noop') { ctx.warnings.push(clause.note); return none; }
  if (clause.op === 'create') {
    if (clause.kind === 'fulltext') store.createFulltext({ name: clause.name, labels: clause.labels, props: clause.props, ifNotExists: clause.ifNotExists });
    else if (clause.kind === 'vector') { const opt = clause.options ? evalExpr(clause.options, {}, ctx) : {}; const cfg = (opt && opt.indexConfig) || opt || {}; store.createVectorIndex({ name: clause.name, label: clause.label, prop: clause.prop, dims: cfg['vector.dimensions'] || null, similarity: cfg['vector.similarity_function'] || 'cosine', ifNotExists: clause.ifNotExists }); }
    else store.createIndex({ label: clause.label, prop: clause.prop, unique: clause.unique, name: clause.name, ifNotExists: clause.ifNotExists });
    ctx.stats.indexesAdded = (ctx.stats.indexesAdded || 0) + 1; return none;
  }
  if (clause.op === 'drop') { if (store.dropIndex(clause.name, clause.ifExists)) ctx.stats.indexesRemoved = (ctx.stats.indexesRemoved || 0) + 1; return none; }
  let rows, columns;
  if (clause.what === 'procedures') { columns = ['name', 'description', 'mode']; rows = Object.keys(PROCS).sort().map(k => ({ name: CANON[k] || k, description: PROC_DOCS[k] || '', mode: 'READ' })); }
  else if (clause.what === 'functions') { columns = ['name', 'category', 'description', 'aggregating']; rows = [...new Set([...Object.keys(FUNCS), ...Object.keys(AGG)])].sort().map(k => ({ name: CANON[k] || k, category: AGG[k] ? 'Aggregating' : k.includes('.') ? k.split('.')[0] : 'Scalar', description: '', aggregating: !!AGG[k] })); }
  else {
    let list = store.listIndexes();
    if (clause.what === 'constraints') list = list.filter(i => i.unique);
    if (clause.filter && clause.filter !== 'all') list = list.filter(i => clause.filter === 'unique' ? i.unique : clause.filter === 'range' ? (i.type === 'RANGE' || i.type === 'UNIQUENESS') : i.type === clause.filter.toUpperCase());
    columns = ['name', 'type', 'entityType', 'labelsOrTypes', 'properties', 'uniqueness', 'entries'];
    rows = list.map(i => ({ name: i.name, type: i.type, entityType: 'NODE', labelsOrTypes: i.labels || [i.label], properties: i.properties || [i.property], uniqueness: i.unique ? 'UNIQUE' : 'NONUNIQUE', entries: i.entries }));
  }
  if (clause.yields && clause.yields !== '*') { for (const y of clause.yields) if (!columns.includes(y.name)) throw new CypherError(`SHOW ${clause.what.toUpperCase()} has no column ${y.name}`, { hint: 'Columns: ' + columns.join(', ') }); rows = rows.map(r => Object.fromEntries(clause.yields.map(y => [y.alias, r[y.name] === undefined ? null : r[y.name]]))); columns = clause.yields.map(y => y.alias); }
  if (clause.where) rows = rows.filter(r => evalExpr(clause.where, r, ctx) === true);
  return { rows, columns, returns: true };
}
function execProjection(clause, rows, ctx) {
  const items = [];
  for (const it of clause.items) { if (it.star) { const keys = new Set(); for (const r of rows) for (const k of Object.keys(r)) keys.add(k); for (const k of [...keys].sort()) items.push({ expr: { t: 'var', name: k }, alias: k, text: k }); } else items.push(it); }
  const agg = items.map(it => hasAgg(it.expr)); const anyAgg = agg.some(Boolean); let projected;
  if (anyAgg) {
    const groups = new Map();
    for (const row of rows) { const keyVals = items.map((it, i) => agg[i] ? undefined : evalExpr(it.expr, row, ctx)); const key = keyOf(keyVals.filter((_, i) => !agg[i])); let g = groups.get(key); if (!g) { g = { keyVals, rows: [] }; groups.set(key, g); } g.rows.push(row); }
    if (!groups.size && agg.every(Boolean)) groups.set('', { keyVals: [], rows: [] });
    projected = [];
    for (const g of groups.values()) { const o = {}; items.forEach((it, i) => { o[it.alias] = agg[i] ? evalExpr(it.expr, g.rows[0] || {}, { ...ctx, aggRows: g.rows }) : g.keyVals[i]; }); o[SRC] = g.rows[0] || {}; projected.push(o); }
  } else projected = rows.map(row => { const o = {}; for (const it of items) o[it.alias] = evalExpr(it.expr, row, ctx); o[SRC] = row; return o; });
  if (clause.distinct) { const seen = new Set(); projected = projected.filter(r => { const k = keyOf(items.map(it => r[it.alias])); if (seen.has(k)) return false; seen.add(k); return true; }); }
  if (clause.orderBy) {
    const val = (o, r) => { if (hasAgg(o.expr)) { const it = items.find(x => x.text === o.text || x.alias === o.text); if (!it) throw new CypherError(`ORDER BY ${o.text} must also appear in ${clause.type}`); return r[it.alias]; } if (o.expr.t === 'var' && o.expr.name in r) return r[o.expr.name]; return evalExpr(o.expr, { ...r[SRC], ...r }, ctx); };
    const keyed = projected.map(r => ({ r, k: clause.orderBy.map(o => val(o, r)) }));
    keyed.sort((a, b) => { for (let i = 0; i < clause.orderBy.length; i++) { const c = orderCmp(a.k[i], b.k[i]); if (c !== 0) return clause.orderBy[i].desc ? -c : c; } return 0; });
    projected = keyed.map(x => x.r);
  }
  if (clause.skip) projected = projected.slice(Math.max(0, evalExpr(clause.skip, {}, ctx) | 0));
  if (clause.limit) projected = projected.slice(0, Math.max(0, evalExpr(clause.limit, {}, ctx) | 0));
  for (const r of projected) delete r[SRC];
  if (clause.where) projected = projected.filter(r => truthy(evalExpr(clause.where, r, ctx)));
  return { rows: projected, columns: items.map(it => it.alias) };
}
function execDelete(clause, rows, ctx) {
  const store = ctx.store;
  const del = x => { if (x == null) return; if (isNode(x)) { if (store.nodes.has(x.id)) { const n = store.deleteNode(x.id, clause.detach); ctx.stats.nodesDeleted++; ctx.stats.relationshipsDeleted += n; } } else if (isRel(x)) { if (store.rels.has(x.id) && store.deleteRel(x.id)) ctx.stats.relationshipsDeleted++; } else if (isPath(x)) { x.rels.forEach(del); x.nodes.forEach(del); } else if (isList(x)) x.forEach(del); else throw new CypherError(`DELETE expects nodes, relationships or paths, not ${typeName(x)}`); };
  for (const row of rows) for (const e of clause.exprs) del(evalExpr(e, row, ctx));
  return rows;
}
function execCall(clause, rows, ctx) {
  const key = clause.name.toLowerCase(); const proc = PROCS[key];
  if (!proc) { const near = suggest(key, Object.keys(PROCS)); throw new CypherError(`Unknown procedure ${clause.name}`, { hint: near ? `Did you mean ${near}?` : 'Available: ' + Object.keys(PROCS).join(', ') }); }
  const out = [];
  for (const row of rows) {
    const args = clause.args.map(a => evalExpr(a, row, ctx)); const results = proc(ctx.store, args, ctx);
    for (const res of results) {
      const nr = { ...row };
      if (clause.yields) for (const y of clause.yields) { if (!(y.field in res)) throw new CypherError(`${clause.name} does not yield '${y.field}'`, { hint: 'Yields: ' + Object.keys(res).join(', ') }); nr[y.alias] = res[y.field]; }
      else Object.assign(nr, res);
      if (!clause.where || truthy(evalExpr(clause.where, nr, ctx))) out.push(nr);
    }
  }
  return { rows: out, columns: clause.yields ? clause.yields.map(y => y.alias) : (out[0] ? Object.keys(out[0]) : []) };
}
const newStats = () => ({ nodesCreated: 0, nodesDeleted: 0, relationshipsCreated: 0, relationshipsDeleted: 0, propertiesSet: 0, labelsAdded: 0 });

// ---------------------------------------------------------------- lint + explain
function lint(ast, store) {
  const warnings = []; const labels = [...store.labelIndex.keys()].filter(l => store.labelIndex.get(l).size), types = [...store.typeIndex.keys()].filter(t => store.typeIndex.get(t).size);
  let propKeys; if (store._pk && store._pk.version === store.version) propKeys = store._pk.keys; else { propKeys = new Set(); for (const n of store.nodes.values()) for (const k in n.props) propKeys.add(k); for (const r of store.rels.values()) for (const k in r.props) propKeys.add(k); store._pk = { version: store.version, keys: propKeys }; }
  const seen = new Set(); const warn = m => { if (!seen.has(m)) { seen.add(m); warnings.push(m); } };
  let curEnts = new Set();
  const walkExpr = e => { if (!e || typeof e !== 'object') return; if (e.t === 'prop' && propKeys.size && !propKeys.has(e.key) && e.obj && e.obj.t === 'var' && curEnts.has(e.obj.name)) { const near = suggest(e.key, [...propKeys]); warn(`Property '${e.key}' does not exist on any node or relationship${near ? `; did you mean '${near}'?` : ''}`); } for (const k in e) { const v = e[k]; if (k === 't') continue; if (isList(v)) v.forEach(x => isList(x) ? x.forEach(walkExpr) : walkExpr(x)); else if (v && typeof v === 'object') walkExpr(v); } };
  const estNode = np => { if (np.labels.length && np.props && np.props.entries && np.props.entries.some(([k]) => np.labels.some(l => store.indexes.has(store.indexKey(l, k))))) return 1; let c = np.labels.length ? Math.min(...np.labels.map(l => (store.labelIndex.get(l) || new Set()).size)) : store.nodes.size; if (np.props) c = Math.max(1, Math.ceil(c / 10)); return c; };
  const cartesian = (c, scope) => {
    const pats = c.patterns.map(p => ({ p, vars: new Set([p.variable, ...p.elements.map(e => e.variable)].filter(Boolean)) }));
    const parent = pats.map((_, i) => i); const find = i => parent[i] === i ? i : (parent[i] = find(parent[i]));
    for (let i = 0; i < pats.length; i++) for (let j = i + 1; j < pats.length; j++) if ([...pats[i].vars].some(v => pats[j].vars.has(v))) parent[find(i)] = find(j);
    const comps = new Map(); pats.forEach((x, i) => { const r = find(i); if (!comps.has(r)) comps.set(r, []); comps.get(r).push(x); });
    const free = [...comps.values()].filter(list => !list.some(x => [...x.vars].some(v => scope.has(v)))); if (free.length < 2) return;
    const product = free.reduce((acc, list) => acc * Math.min(...list.flatMap(x => x.p.elements.filter(e => e.kind === 'node').map(estNode))), 1);
    if (product > 10000) warn(`This MATCH joins ${free.length} unconnected patterns, a cartesian product of roughly ${Math.round(product).toLocaleString('en-US')} rows. Connect them with a relationship, or MATCH one side first and pass it on with WITH.`);
  };
  const nextScope = (c, scope) => {
    const out = new Set(scope);
    if (c.type === 'MATCH' || c.type === 'CREATE') { for (const p of c.patterns) { if (p.variable) out.add(p.variable); for (const e of p.elements) if (e.variable) out.add(e.variable); } }
    else if (c.type === 'MERGE') { if (c.path.variable) out.add(c.path.variable); for (const e of c.path.elements) if (e.variable) out.add(e.variable); }
    else if (c.type === 'WITH' || c.type === 'RETURN') { const n = new Set(); for (const it of c.items) { if (it.star) scope.forEach(v => n.add(v)); else n.add(it.alias); } return n; }
    else if (c.type === 'UNWIND') out.add(c.alias);
    else if (c.type === 'CALL' && c.yields) c.yields.forEach(y => out.add(y.alias));
    else if (c.type === 'CALLSUB') { const last = c.clauses[c.clauses.length - 1]; if (last && last.type === 'RETURN') last.items.forEach(it => { if (!it.star) out.add(it.alias); }); }
    return out;
  };
  const lintClauses = (clauses, outer, outerEnts) => { let scope = new Set(outer || []); let ents = new Set(outerEnts || []); for (const c of clauses) {
    if (c.type === 'MATCH' && c.patterns.length > 1) cartesian(c, scope);
    const paths = c.type === 'MATCH' ? c.patterns : c.type === 'MERGE' ? [c.path] : [];
    for (const p of paths) for (const el of p.elements) {
      if (el.kind === 'node') for (const l of el.labels) if (!labels.includes(l)) { const near = suggest(l, labels); warn(`Label :${l} does not exist${near ? `; did you mean :${near}?` : ''}`); }
      if (el.kind === 'rel') for (const t of el.types) if (!types.includes(t)) { const near = suggest(t, types); warn(`Relationship type :${t} does not exist${near ? `; did you mean :${near}?` : ''}`); }
    }
    if (c.type === 'MATCH' || c.type === 'MERGE' || c.type === 'CREATE') for (const p of (c.type === 'MERGE' ? [c.path] : c.patterns)) for (const el of p.elements) if (el.variable) ents.add(el.variable);
    curEnts = ents; if (c.where) walkExpr(c.where); if (c.items) for (const it of c.items) if (!it.star) walkExpr(it.expr);
    if (c.clauses) lintClauses(c.clauses, c.type === 'FOREACH' ? [...scope, c.variable] : scope, ents);
    scope = nextScope(c, scope);
    if (c.type === 'WITH' || c.type === 'RETURN') { const n = new Set(); for (const it of c.items) { if (it.star) ents.forEach(v => n.add(v)); else if (it.expr && it.expr.t === 'var' && ents.has(it.expr.name)) n.add(it.alias); } ents = n; }
  } };
  lintClauses(ast.clauses); if (ast.union) ast.union.parts.slice(1).forEach(part => lintClauses(part));
  return warnings;
}
function explainPlan(ast, store) {
  const steps = []; const bound = new Set();
  const desc = np => (np.labelText ? ':' + np.labelText : np.labels.length ? ':' + np.labels.join(':') : '') + (np.props ? (np.props.entries ? ' {' + np.props.entries.map(e => e[0]).join(', ') + '}' : ' $' + np.props.name) : '');
  const planClauses = (clauses, indent) => { for (const c of clauses) {
    const push = t => steps.push(indent + t);
    if (c.type === 'MATCH' || c.type === 'MERGE') {
      const hints = c.where && store.indexes.size ? extractEq(c.where) : null;
      for (const p of c.type === 'MERGE' ? [c.path] : c.patterns) {
        const els = p.elements; const n0 = els[0]; const seek = n0.labels.length && store.indexes.size ? indexCandidates(n0, { store, eqHints: hints }) : null;
        if (n0.variable && bound.has(n0.variable)) push(`${c.type === 'MERGE' ? 'Merge' : 'Match'} from bound ${n0.variable}`);
        else if (seek) push(`NodeIndexSeek (${n0.variable || ''}${desc(n0)}) using ${seek.idx.unique ? 'unique ' : ''}index :${seek.idx.label}(${seek.idx.prop})`);
        else if (n0.labels.length) { const l = n0.labels.slice().sort((a, b) => (store.labelIndex.get(a)?.size || 0) - (store.labelIndex.get(b)?.size || 0))[0]; push(`NodeByLabelScan (${n0.variable || ''}${desc(n0)}) using :${l} (${store.labelIndex.get(l)?.size || 0} nodes)`); }
        else if (n0.labelExpr && orLabelList(n0.labelExpr)) { const ls = orLabelList(n0.labelExpr); push(`NodeByLabelScan (${n0.variable || ''}${desc(n0)}) using the union of ${ls.map(l => ':' + l).join(', ')} (${ls.reduce((t, l) => t + (store.labelIndex.get(l)?.size || 0), 0)} nodes)`); }
        else push(`AllNodesScan (${n0.variable || ''}${n0.labelExpr ? desc(n0) : ''}) (${store.nodes.size} nodes)`);
        if (n0.variable) bound.add(n0.variable);
        for (let i = 1; i < els.length; i += 2) { const r = els[i], n = els[i + 1]; push(`Expand ${r.direction === 'out' ? '-->' : r.direction === 'in' ? '<--' : '--'} ${r.types.length ? ':' + r.types.join('|') : 'any type'}${r.varLength ? ` *${r.minHops}..${r.maxHops === Infinity ? '' : r.maxHops}` : ''} to (${n.variable || ''}${desc(n)})${n.variable && bound.has(n.variable) ? ' [join on bound ' + n.variable + ']' : ''}`); if (n.variable) bound.add(n.variable); if (r.variable) bound.add(r.variable); }
        if (p.shortest) push('ShortestPath (bidirectional BFS)');
      }
      if (c.where) push('Filter (WHERE)'); if (c.optional) steps[steps.length - 1] += ' [optional]';
      if (c.type === 'MERGE') push('MergeCreate (if no match)');
    } else if (c.type === 'RETURN' || c.type === 'WITH') { const agg = c.items.some(it => !it.star && hasAgg(it.expr)); push(`${agg ? 'EagerAggregation' : 'Projection'} ${c.items.map(it => it.star ? '*' : it.alias).join(', ')}${c.distinct ? ' [distinct]' : ''}`); if (c.orderBy) push('Sort ' + c.orderBy.map(o => o.text + (o.desc ? ' desc' : '')).join(', ')); if (c.skip) push('Skip'); if (c.limit) push('Limit'); if (c.where) push('Filter (WITH ... WHERE)'); for (const it of c.items) if (!it.star) bound.add(it.alias); }
    else if (c.type === 'CREATE') push(`Create ${c.patterns.map(p => p.elements.filter(e => e.kind === 'node').length + ' node(s), ' + p.elements.filter(e => e.kind === 'rel').length + ' rel(s)').join('; ')}`);
    else if (c.type === 'UNWIND') { push(`Unwind as ${c.alias}`); bound.add(c.alias); }
    else if (c.type === 'CALL') { push(`ProcedureCall ${c.name}`); if (c.yields) c.yields.forEach(y => bound.add(y.alias)); }
    else if (c.type === 'CALLSUB') { push('Apply (CALL subquery)'); planClauses(c.clauses, indent + '  '); }
    else if (c.type === 'FOREACH') { push(`Foreach ${c.variable}`); bound.add(c.variable); planClauses(c.clauses, indent + '  '); }
    else if (c.type === 'SCHEMA') push(c.op === 'noop' ? 'NoOp' : c.op === 'show' ? `Show ${c.what}` : `${c.op === 'create' ? 'Create' : 'Drop'} ${c.what}${c.label ? ` :${c.label}(${c.prop})` : c.name ? ' ' + c.name : ''}`);
    else push(c.type + (c.detach ? ' (detach)' : ''));
  } };
  planClauses(ast.clauses, '');
  if (ast.union) ast.union.parts.slice(1).forEach((part, i) => { steps.push(`Union${ast.union.alls[i] ? ' all' : ' (distinct)'}`); planClauses(part, '  '); });
  return steps;
}

// ---------------------------------------------------------------- run
function runQuery(store, src, params = {}, opts = {}) {
  const t0 = now(); const ast = parse(src);
  const timeoutMs = Math.max(20, Math.min(600000, Number(opts.timeoutMs) || store.queryTimeoutMs || 10000));
  const ctx = { store, params: params || {}, stats: newStats(), maxVarLength: opts.maxVarLength || Infinity, warnings: [], deadline: t0 + timeoutMs, timeoutMs, maxRows: opts.maxRows || store.maxRows || 1000000, work: 0, profile: ast.profile ? [] : null };
  ctx.tick = () => { if ((++ctx.work & 1023) === 0 && now() > ctx.deadline) throw new CypherError(`Query stopped: it ran longer than the ${Math.round(ctx.timeoutMs / 100) / 10} s time limit`, { code: 'timeout', hint: 'Narrow the pattern with labels, indexed properties or LIMIT, give variable-length patterns an upper bound (*..5), and avoid unconnected patterns (cartesian products). query_run accepts timeoutMs when a query really needs longer.' }); };
  const warnings = lint(ast, store);
  if (ast.explain) return { columns: ['step'], rows: explainPlan(ast, store).map(s => [s]), plan: explainPlan(ast, store), stats: ctx.stats, ms: now() - t0, warnings };
  let rows = [{}], columns = [], returns = false;
  const own = store.begin(opts.label || src.replace(/\s+/g, ' ').slice(0, 80));
  try {
    if (ast.union) {
      const results = ast.union.parts.map((part, i) => execClauses(part, [{}], ctx, `[part ${i + 1}] `)); columns = results[0].columns;
      for (const r of results) if (!r.returns || r.columns.join('\u0001') !== columns.join('\u0001')) throw new CypherError('All parts of a UNION must RETURN the same column names');
      rows = results.flatMap(r => r.rows); returns = true;
      if (ast.union.alls.some(a => !a)) { const seen = new Set(); rows = rows.filter(r => { const k = keyOf(columns.map(c => r[c])); if (seen.has(k)) return false; seen.add(k); return true; }); }
    } else { const r = execClauses(ast.clauses, rows, ctx, true); rows = r.rows; columns = r.columns; returns = r.returns; }
    if (own) store.commit();
  } catch (e) { if (own) store.rollback(); if (e instanceof RangeError && /call stack/i.test(e.message)) throw tooDeep(); throw e; }
  return { columns: returns ? columns : [], rows: returns ? rows.map(r => columns.map(c => toPlain(r[c]))) : [], stats: ctx.stats, ms: Math.round((now() - t0) * 100) / 100, warnings: warnings.concat(ctx.warnings), ...(ctx.profile ? { profile: ctx.profile } : {}) };
}
function execClauses(clauses, rows, ctx, top) {
  const store = ctx.store; let columns = [], returns = false;
  for (const clause of clauses) {
    returns = false; const tc = top && ctx.profile ? now() : 0;
    switch (clause.type) {
      case 'MATCH': rows = execMatch(clause, rows, ctx); break;
      case 'UNWIND': { const out = []; for (const row of rows) { const v = evalExpr(clause.expr, row, ctx); if (v == null) continue; for (const x of (isList(v) ? v : [v])) out.push({ ...row, [clause.alias]: x }); if (ctx.maxRows && out.length > ctx.maxRows) checkRows(out.length, ctx); if (ctx.tick) ctx.tick(); } rows = out; break; }
      case 'RETURN': case 'WITH': { const r = execProjection(clause, rows, ctx); rows = r.rows; columns = r.columns; returns = clause.type === 'RETURN'; break; }
      case 'CREATE': rows = rows.map(row => { const b = { ...row }; for (const p of clause.patterns) createPath(p, b, ctx); return b; }); break;
      case 'MERGE': { const out = []; for (const row of rows) { const found = matchPath(clause.path, row, ctx, new Set()); if (found.length) for (const f of found) { delete f[USED]; applySets(clause.onMatch, f, ctx); out.push(f); } else { const b = createPath(clause.path, { ...row }, ctx); applySets(clause.onCreate, b, ctx); out.push(b); } } rows = out; break; }
      case 'SET': for (const row of rows) applySets(clause.items, row, ctx); break;
      case 'REMOVE': for (const row of rows) for (const it of clause.items) { if (it.kind === 'labels') { const v = row[it.variable]; if (v == null) continue; if (!isNode(v)) throw new CypherError('Labels can only be removed from nodes'); for (const l of it.labels) store.removeLabel(v, l); } else { const ent = evalExpr(it.target.obj, row, ctx); if (ent == null) continue; if (!isNode(ent) && !isRel(ent)) throw new CypherError('REMOVE target must be a node or relationship'); if (store.setProp(ent, it.target.key, null)) ctx.stats.propertiesSet++; } } break;
      case 'DELETE': rows = execDelete(clause, rows, ctx); break;
      case 'CALL': { const r = execCall(clause, rows, ctx); rows = r.rows; columns = r.columns; returns = true; break; }
      case 'CALLSUB': { const out = []; for (const row of rows) { const r = execClauses(clause.clauses, [row], ctx); if (r.returns) for (const sr of r.rows) { const nr = { ...row }; for (const c of r.columns) nr[c] = sr[c]; out.push(nr); } else out.push(row); } rows = out; break; }
      case 'FOREACH': for (const row of rows) { const list = evalExpr(clause.list, row, ctx); if (list == null) continue; if (!isList(list)) throw new CypherError('FOREACH needs a list'); for (const x of list) execClauses(clause.clauses, [{ ...row, [clause.variable]: x }], ctx); } break;
      case 'SCHEMA': { const r = execSchema(clause, ctx); rows = r.rows; columns = r.columns; returns = r.returns; break; }
      default: throw new CypherError('Unsupported clause ' + clause.type);
    }
    if (top && ctx.profile) ctx.profile.push({ step: (typeof top === 'string' ? top : '') + String(clause.text || clause.type).replace(/\s+/g, ' ').slice(0, 140), rows: rows.length, ms: Math.round((now() - tc) * 100) / 100 });
  }
  return { rows, columns, returns };
}
function isWriteClauses(clauses) { return clauses.some(c => ['CREATE', 'MERGE', 'SET', 'REMOVE', 'DELETE', 'FOREACH'].includes(c.type) || (c.type === 'SCHEMA' && c.op !== 'show') || (c.type === 'CALLSUB' && isWriteClauses(c.clauses))); }
function isWriteQuery(ast) { return isWriteClauses(ast.clauses) || !!(ast.union && ast.union.parts.some(isWriteClauses)); }
function runScript(store, text, params = {}) {
  const stmts = splitStatements(text); const results = []; const own = store.begin('script');
  try { for (const s of stmts) results.push({ statement: s, ...runQuery(store, s, params) }); if (own) store.commit(); }
  catch (e) { if (own) store.rollback(); e.statement = stmts[results.length]; throw e; }
  return results;
}

// ---------------------------------------------------------------- schema
function describeSchema(store, { samples = 3 } = {}) {
  const labels = {};
  for (const [label, set] of store.labelIndex) {
    if (!set.size) continue; const props = {};
    for (const id of set) { const n = store.nodes.get(id); for (const k in n.props) { const v = n.props[k]; const p = props[k] || (props[k] = { type: typeName(v), count: 0, samples: [] }); p.count++; if (p.samples.length < samples && !p.samples.some(x => deepEq(x, v))) p.samples.push(v); } }
    labels[label] = { count: set.size, properties: props };
  }
  const relationshipTypes = {};
  for (const [type, set] of store.typeIndex) {
    if (!set.size) continue; const patterns = {}, props = {};
    for (const id of set) { const r = store.rels.get(id); const st = store.nodes.get(r.start), en = store.nodes.get(r.end); const key = `(:${[...st.labels].join(':') || '?'})-[:${type}]->(:${[...en.labels].join(':') || '?'})`; patterns[key] = (patterns[key] || 0) + 1; for (const k in r.props) { const v = r.props[k]; const p = props[k] || (props[k] = { type: typeName(v), count: 0, samples: [] }); p.count++; if (p.samples.length < samples && !p.samples.some(x => deepEq(x, v))) p.samples.push(v); } }
    relationshipTypes[type] = { count: set.size, patterns, properties: props };
  }
  return { nodes: store.nodes.size, relationships: store.rels.size, labels, relationshipTypes, indexes: store.listIndexes() };
}
function schemaText(schema) {
  const lines = [`Graph: ${schema.nodes} nodes, ${schema.relationships} relationships.`];
  for (const [l, info] of Object.entries(schema.labels)) lines.push(`(:${l}) x${info.count} {${Object.entries(info.properties).map(([k, p]) => `${k}: ${p.type}${p.samples.length ? ' e.g. ' + JSON.stringify(p.samples[0]) : ''}`).join(', ')}}`);
  for (const [t, info] of Object.entries(schema.relationshipTypes)) lines.push(`[:${t}] x${info.count}: ${Object.entries(info.patterns).map(([p, c]) => `${p} x${c}`).join('; ')}${Object.keys(info.properties).length ? ' {' + Object.keys(info.properties).join(', ') + '}' : ''}`);
  if (schema.indexes && schema.indexes.length) lines.push('Indexes: ' + schema.indexes.map(i => i.type === 'FULLTEXT' ? `full-text ${i.name} on :${i.label}(${i.property})` : i.type === 'VECTOR' ? `vector ${i.name} on :${i.label}(${i.property})` : `:${i.label}(${i.property})${i.unique ? ' unique' : ''}`).join(', '));
  return lines.join('\n');
}

// ---------------------------------------------------------------- algorithms
function pagerank(store, { iterations = 20, damping = 0.85 } = {}) {
  const ids = [...store.nodes.keys()]; const n = ids.length; if (!n) return new Map();
  let pr = new Map(ids.map(id => [id, 1 / n]));
  for (let it = 0; it < iterations; it++) {
    const next = new Map(ids.map(id => [id, (1 - damping) / n])); let dangling = 0;
    for (const id of ids) { const outs = store.out.get(id); const share = pr.get(id); if (!outs.size) { dangling += share; continue; } const each = damping * share / outs.size; for (const rid of outs) { const r = store.rels.get(rid); next.set(r.end, next.get(r.end) + each); } }
    if (dangling) for (const id of ids) next.set(id, next.get(id) + damping * dangling / n);
    pr = next;
  }
  return pr;
}
function components(store) {
  const comp = new Map(); let c = 0;
  for (const id of store.nodes.keys()) {
    if (comp.has(id)) continue; const stack = [id]; comp.set(id, c);
    while (stack.length) { const cur = stack.pop(); for (const [, other] of store.adjacent(store.nodes.get(cur), 'both')) if (!comp.has(other.id)) { comp.set(other.id, c); stack.push(other.id); } }
    c++;
  }
  return comp;
}
function betweenness(store, ctx) {
  // Brandes over a typed-array adjacency (CSR); successors are found by distance, so no predecessor lists.
  const ids = [...store.nodes.keys()], n = ids.length, index = new Map(ids.map((id, i) => [id, i]));
  const off = new Int32Array(n + 1), lists = new Array(n); let total = 0;
  for (let i = 0; i < n; i++) { const node = store.nodes.get(ids[i]); const l = []; for (const [, w] of store.adjacent(node, 'both')) if (w.id !== node.id) l.push(index.get(w.id)); lists[i] = l; total += l.length; off[i + 1] = total; }
  const adj = new Int32Array(total); for (let i = 0; i < n; i++) adj.set(lists[i], off[i]);
  let sources = [...Array(n).keys()], scale = 1; const budget = 6e7, perSource = n + total;
  if (n * perSource > budget) { const k = Math.min(n, Math.max(32, Math.floor(budget / Math.max(1, perSource)))); const rnd = mulberry32(42); for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [sources[i], sources[j]] = [sources[j], sources[i]]; } sources = sources.slice(0, k); scale = n / k; if (ctx && ctx.warnings) ctx.warnings.push(`Betweenness was estimated from ${k} of ${n} source nodes; the exact algorithm is O(nodes x relationships), too slow for this graph`); }
  const bc = new Float64Array(n), dist = new Int32Array(n).fill(-1), sigma = new Float64Array(n), delta = new Float64Array(n), order = new Int32Array(n); const tick = (ctx && ctx.tick) || NOOP;
  for (const src of sources) {
    dist[src] = 0; sigma[src] = 1; let head = 0, tail = 0; order[tail++] = src;
    while (head < tail) { const v = order[head++]; const dv = dist[v] + 1; tick(); for (let k = off[v], e = off[v + 1]; k < e; k++) { const w = adj[k]; if (dist[w] < 0) { dist[w] = dv; order[tail++] = w; } if (dist[w] === dv) sigma[w] += sigma[v]; } }
    for (let i = tail - 1; i > 0; i--) { const v = order[i], dv = dist[v] + 1; let acc = 0; for (let k = off[v], e = off[v + 1]; k < e; k++) { const w = adj[k]; if (dist[w] === dv) acc += sigma[v] / sigma[w] * (1 + delta[w]); } delta[v] = acc; bc[v] += acc; }
    for (let i = 0; i < tail; i++) { const v = order[i]; dist[v] = -1; sigma[v] = 0; delta[v] = 0; }
  }
  return new Map(ids.map((id, i) => [id, bc[i] * scale / 2]));
}
function communities(store, { resolution = 1, passes = 12, seed = 1 } = {}) {
  // Louvain: local moving + aggregation, repeated until modularity stops improving.
  const ids = [...store.nodes.keys()]; const n = ids.length; if (!n) return new Map(); const idx = new Map(ids.map((id, i) => [id, i]));
  let adj = Array.from({ length: n }, () => new Map());
  for (const r of store.rels.values()) { const a = idx.get(r.start), b = idx.get(r.end); if (a === undefined || b === undefined) continue; if (a === b) { adj[a].set(a, (adj[a].get(a) || 0) + 2); continue; } adj[a].set(b, (adj[a].get(b) || 0) + 1); adj[b].set(a, (adj[b].get(a) || 0) + 1); }
  let mapping = Int32Array.from({ length: n }, (_, i) => i); const rnd = mulberry32(seed);
  for (let pass = 0; pass < passes; pass++) {
    const N = adj.length; const k = new Float64Array(N); let m2 = 0; for (let i = 0; i < N; i++) { let s = 0; for (const w of adj[i].values()) s += w; k[i] = s; m2 += s; }
    if (!m2) break;
    const comm = Int32Array.from({ length: N }, (_, i) => i); const tot = Float64Array.from(k); let improved = false, moved = true, rounds = 0;
    while (moved && rounds++ < 50) {
      moved = false; const order = Array.from({ length: N }, (_, i) => i); for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      for (const i of order) {
        const ci = comm[i]; const links = new Map(); for (const [j, w] of adj[i]) if (j !== i) links.set(comm[j], (links.get(comm[j]) || 0) + w);
        tot[ci] -= k[i]; let best = ci, bestGain = (links.get(ci) || 0) - resolution * tot[ci] * k[i] / m2;
        for (const [c, w] of links) { const gain = w - resolution * tot[c] * k[i] / m2; if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && c < best)) { bestGain = gain; best = c; } }
        tot[best] += k[i]; if (best !== ci) { comm[i] = best; moved = true; improved = true; }
      }
    }
    if (!improved) break;
    const renum = new Map(); for (let i = 0; i < N; i++) if (!renum.has(comm[i])) renum.set(comm[i], renum.size);
    for (let i = 0; i < n; i++) mapping[i] = renum.get(comm[mapping[i]]);
    const K = renum.size; if (K === N) break;
    const next = Array.from({ length: K }, () => new Map());
    for (let i = 0; i < N; i++) { const ci = renum.get(comm[i]); for (const [j, w] of adj[i]) { const cj = renum.get(comm[j]); next[ci].set(cj, (next[ci].get(cj) || 0) + w); } }
    adj = next;
  }
  const sizes = new Map(); for (let i = 0; i < n; i++) sizes.set(mapping[i], (sizes.get(mapping[i]) || 0) + 1);
  const rank = new Map([...sizes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([c], i) => [c, i]));
  const out = new Map(); for (let i = 0; i < n; i++) out.set(ids[i], rank.get(mapping[i])); return out;
}
function dijkstra(store, startId, endId, weightProp, direction = 'both') {
  const dist = new Map([[startId, 0]]); const prev = new Map(); const done = new Set(); const heap = [[0, startId]];
  const weightOf = r => { if (!weightProp) return 1; const w = r.props[weightProp]; return typeof w === 'number' && w >= 0 ? w : 1; };
  while (heap.length) {
    const [d, id] = heapPop(heap); if (done.has(id)) continue; done.add(id); if (id === endId) break;
    for (const [rel, other] of store.adjacent(store.nodes.get(id), direction)) { const nd = d + weightOf(rel); if (nd < (dist.has(other.id) ? dist.get(other.id) : Infinity)) { dist.set(other.id, nd); prev.set(other.id, [id, rel]); heapPush(heap, [nd, other.id]); } }
  }
  if (!dist.has(endId)) return null;
  const nodes = [store.nodes.get(endId)], rels = []; let cur = endId; while (cur !== startId) { const [p, rel] = prev.get(cur); rels.unshift(rel); nodes.unshift(store.nodes.get(p)); cur = p; }
  return { path: { __type: 'path', nodes, rels }, cost: dist.get(endId) };
}
// ---------------------------------------------------------------- full-text and vector search
const FT_NORM = x => String(x).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const ftTokens = x => FT_NORM(x).match(/[\p{L}\p{N}]+/gu) || [];
const EMPTY_SET = new Set();
function defaultFulltext(store) { if (!store._ftDefault) store._ftDefault = { name: '(names and titles)', labels: null, props: ['name', 'title', 'label', 'description'], cache: null }; return store._ftDefault; }
function ftIndex(store, def) {
  const key = store.version + ':' + store.mutations; if (def.cache && def.cache.key === key) return def.cache;
  const docs = new Map(), postings = new Map(); let total = 0;
  const addDoc = n => {
    if (!n || docs.has(n.id)) return; const toks = [];
    for (const p of def.props) { const v = n.props[p]; if (v == null) continue; for (const x of (isList(v) ? v : [v])) for (const t of ftTokens(x)) toks.push(t); }
    if (!toks.length) return; const tf = new Map(); for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    docs.set(n.id, { len: toks.length, tf }); total += toks.length; for (const t of tf.keys()) { let set = postings.get(t); if (!set) { set = new Set(); postings.set(t, set); } set.add(n.id); }
  };
  if (def.labels) { for (const l of def.labels) for (const id of store.labelIndex.get(l) || []) addDoc(store.nodes.get(id)); } else for (const n of store.nodes.values()) addDoc(n);
  def.cache = { key, docs, postings, terms: [...postings.keys()], avgLen: docs.size ? total / docs.size : 1 };
  return def.cache;
}
function ftParse(q) {
  const out = []; const re = /([+-]?)(?:"([^"]*)"|(\S+))/g; let m, nextMod = null, andPending = false;
  while ((m = re.exec(String(q)))) {
    let mod = m[1] || nextMod || ''; nextMod = null;
    if (m[3] && !m[1]) { if (m[3] === 'AND') { if (out.length && out[out.length - 1].mod === '') out[out.length - 1].mod = '+'; andPending = true; continue; } if (m[3] === 'OR') continue; if (m[3] === 'NOT') { nextMod = '-'; continue; } }
    if (andPending && mod === '') mod = '+'; andPending = false;
    if (m[2] !== undefined) { const words = ftTokens(m[2]); if (words.length) out.push({ mod, kind: 'phrase', words }); continue; }
    let raw = m[3], kind = 'term', fuzzy = null;
    if (raw.endsWith('*')) { kind = 'prefix'; raw = raw.replace(/\*+$/, ''); }
    else { const fm = /~(\d)?$/.exec(raw); if (fm) { kind = 'fuzzy'; fuzzy = fm[1] != null ? Number(fm[1]) : null; raw = raw.slice(0, fm.index); } }
    const colon = raw.indexOf(':'); if (colon > 0) raw = raw.slice(colon + 1);
    const words = ftTokens(raw); if (!words.length) continue;
    if (words.length > 1) { out.push({ mod, kind: 'phrase', words }); continue; }
    out.push({ mod, kind, word: words[0], fuzzy });
  }
  return out;
}
function ftSearch(store, def, query, limit = Infinity, skip = 0) {
  const idx = ftIndex(store, def); const clauses = ftParse(query);
  if (!clauses.length) throw new CypherError('The full-text query has no searchable words', { hint: 'Examples: graph*, "exact words", +must -mustnot, fuzzy~' });
  const N = Math.max(1, idx.docs.size), k1 = 1.2, b = 0.75;
  const idf = t => { const df = (idx.postings.get(t) || EMPTY_SET).size; return Math.log(1 + (N - df + 0.5) / (df + 0.5)); };
  const bm = (d, t) => { const f = d.tf.get(t) || 0; return f ? idf(t) * f * (k1 + 1) / (f + k1 * (1 - b + b * d.len / idx.avgLen)) : 0; };
  const expand = c => {
    if (c.kind === 'prefix') return idx.terms.filter(t => t.startsWith(c.word)).map(t => [t, t === c.word ? 1 : 0.85]);
    if (c.kind === 'fuzzy') { const maxD = c.fuzzy != null ? c.fuzzy : (c.word.length <= 4 ? 1 : 2); return idx.terms.filter(t => Math.abs(t.length - c.word.length) <= maxD && levenshtein(t, c.word) <= maxD).map(t => [t, t === c.word ? 1 : 0.7]); }
    return idx.postings.has(c.word) ? [[c.word, 1]] : [];
  };
  const scores = new Map(), excluded = new Set(); let required = null, positive = false;
  for (const c of clauses) {
    const matched = new Map();
    if (c.kind === 'phrase') { let ids = null; for (const w of c.words) { const p = idx.postings.get(w) || EMPTY_SET; ids = ids ? new Set([...ids].filter(x => p.has(x))) : new Set(p); } for (const id of ids || []) { const d = idx.docs.get(id); matched.set(id, 1.5 * c.words.reduce((acc, w) => acc + bm(d, w), 0)); } }
    else for (const [t, wgt] of expand(c)) for (const id of idx.postings.get(t)) matched.set(id, (matched.get(id) || 0) + wgt * bm(idx.docs.get(id), t));
    if (c.mod === '-') { for (const id of matched.keys()) excluded.add(id); continue; }
    positive = true; for (const [id, sc] of matched) scores.set(id, (scores.get(id) || 0) + sc);
    if (c.mod === '+') required = required ? new Set([...required].filter(x => matched.has(x))) : new Set(matched.keys());
  }
  if (!positive) return [];
  const hits = [...scores].filter(([id]) => !excluded.has(id) && (!required || required.has(id))).map(([id, score]) => ({ id, score: Math.round(score * 10000) / 10000 }));
  hits.sort((a, b) => b.score - a.score || a.id - b.id); return hits.slice(skip, skip + limit);
}
function vecSim(kind, a, b) {
  if (a == null || b == null) return null; if (!isList(a) || !isList(b)) throw new CypherError('Vector similarity needs two lists of numbers');
  if (a.length !== b.length) throw new CypherError(`Vectors have different dimensions (${a.length} and ${b.length})`);
  if (kind === 'euclidean') { let d = 0; for (let i = 0; i < a.length; i++) { const x = a[i] - b[i]; d += x * x; } return 1 / (1 + d); }
  let dot = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } if (!na || !nb) return null; return (1 + dot / Math.sqrt(na * nb)) / 2;
}
function vecQuery(store, def, k, vector) {
  if (!isList(vector) || !vector.length || vector.some(x => typeof x !== 'number')) throw new CypherError('The query vector must be a list of numbers');
  if (def.dims && vector.length !== def.dims) throw new CypherError(`Index ${def.name} expects ${def.dims}-dimensional vectors but the query has ${vector.length}`);
  const hits = []; for (const id of store.labelIndex.get(def.label) || []) { const v = store.nodes.get(id).props[def.prop]; if (!isList(v) || v.length !== vector.length) continue; const sc = vecSim(def.similarity, vector, v); if (sc != null) hits.push({ id, score: sc }); }
  hits.sort((a, b) => b.score - a.score || a.id - b.id); return hits.slice(0, k);
}
function heapPush(h, item) { h.push(item); let i = h.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (h[p][0] <= h[i][0]) break; [h[p], h[i]] = [h[i], h[p]]; i = p; } }
function heapPop(h) { const top = h[0]; const last = h.pop(); if (h.length) { h[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < h.length && h[l][0] < h[m][0]) m = l; if (r < h.length && h[r][0] < h[m][0]) m = r; if (m === i) break; [h[m], h[i]] = [h[i], h[m]]; i = m; } } return top; }
// ---------------------------------------------------------------- label expressions (:A|B, :A&B, :!A, :%)
function flatLabels(x) { if (x.op === 'label') return [x.name]; if (x.op === 'and') { const l = flatLabels(x.l), r = flatLabels(x.r); return l && r ? l.concat(r) : null; } return null; }
function mandatoryLabels(x) { if (x.op === 'label') return [x.name]; if (x.op === 'and') return mandatoryLabels(x.l).concat(mandatoryLabels(x.r)); return []; }
function orLabelList(x) { if (x.op === 'label') return [x.name]; if (x.op === 'or') { const l = orLabelList(x.l), r = orLabelList(x.r); return l && r ? l.concat(r) : null; } return null; }
function labelMatch(x, set) { switch (x.op) { case 'label': return set.has(x.name); case 'and': return labelMatch(x.l, set) && labelMatch(x.r, set); case 'or': return labelMatch(x.l, set) || labelMatch(x.r, set); case 'not': return !labelMatch(x.e, set); case 'any': return set.size > 0; } return false; }
function labelExprText(x) { switch (x.op) { case 'label': return x.name; case 'and': return `${labelExprText(x.l)}&${labelExprText(x.r)}`; case 'or': return `(${labelExprText(x.l)}|${labelExprText(x.r)})`; case 'not': return '!' + labelExprText(x.e); case 'any': return '%'; } return ''; }
// ---------------------------------------------------------------- Java-style regular expressions
const REGEX_CACHE = new Map();
function javaRegex(src) {
  let re = REGEX_CACHE.get(src); if (re) return re;
  let flags = '', body = src; const m = /^\(\?([imsux]+)\)/.exec(body);
  if (m) { body = body.slice(m[0].length); for (const f of new Set(m[1])) { if ('ims'.includes(f)) flags += f; else if (f === 'x') body = body.replace(/\\#/g, '\u0000').replace(/#[^\n]*/g, '').replace(/\s+/g, '').replace(/\u0000/g, '\\#'); } }
  if (/\\p\{/.test(body)) flags += 'u';
  try { re = new RegExp('^(?:' + body + ')$', flags); } catch (x) { throw new CypherError('Invalid regular expression: ' + String(x.message).replace(/^Invalid regular expression: /, ''), { hint: 'Cypher regexes use Java syntax; inline flags such as (?i) are supported at the start of the pattern' }); }
  if (REGEX_CACHE.size > 500) REGEX_CACHE.clear(); REGEX_CACHE.set(src, re); return re;
}
// ---------------------------------------------------------------- temporal values
// Dates, times and durations are ISO-8601 strings, the form Neo4j's HTTP API returns. These helpers give
// them Neo4j's component access (d.year), arithmetic with durations, truncation and duration.between.
const RX_DATE = /^(-?\d{4,})-(\d{2})-(\d{2})$/;
const RX_DT = /^(-?\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?(?:\[([^\]]+)\])?$/;
const RX_TIME = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/;
const RX_DUR = /^P(?!$)(?:(-?\d+(?:\.\d+)?)Y)?(?:(-?\d+(?:\.\d+)?)M)?(?:(-?\d+(?:\.\d+)?)W)?(?:(-?\d+(?:\.\d+)?)D)?(?:T(?=-?\d)(?:(-?\d+(?:\.\d+)?)H)?(?:(-?\d+(?:\.\d+)?)M)?(?:(-?\d+(?:\.\d+)?)S)?)?$/;
const tPad = (v, w = 2) => String(Math.abs(v)).padStart(w, '0');
const offMinutes = z => z === 'Z' ? 0 : (z[0] === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(-2)));
const fmtOff = m => m === 0 ? 'Z' : (m < 0 ? '-' : '+') + tPad(Math.floor(Math.abs(m) / 60)) + ':' + tPad(Math.abs(m) % 60);
function utcMs(y, mo, d, h = 0, mi = 0, sec = 0, ms = 0) { const dt = new Date(Date.UTC(2000, 0, 1, h, mi, sec, ms)); dt.setUTCFullYear(y, mo - 1, d); return dt.getTime(); }
function daysInMonth(y, mo) { const dt = new Date(0); dt.setUTCFullYear(y, mo, 0); return dt.getUTCDate(); }
function tParse(v) {
  if (typeof v !== 'string' || v.length < 5) return null; let m, t = null;
  if ((m = RX_DATE.exec(v))) t = { kind: 'date', y: +m[1], mo: +m[2], d: +m[3], h: 0, mi: 0, sec: 0, ns: 0, off: null, zone: null };
  else if ((m = RX_DT.exec(v))) t = { kind: m[8] ? 'datetime' : 'localdatetime', y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], sec: +(m[6] || 0), ns: m[7] ? Number(m[7].padEnd(9, '0')) : 0, off: m[8] ? offMinutes(m[8]) : null, zone: m[9] || null };
  else if ((m = RX_TIME.exec(v))) t = { kind: m[5] ? 'time' : 'localtime', y: 1970, mo: 1, d: 1, h: +m[1], mi: +m[2], sec: +(m[3] || 0), ns: m[4] ? Number(m[4].padEnd(9, '0')) : 0, off: m[5] ? offMinutes(m[5]) : null, zone: null };
  if (!t || t.mo < 1 || t.mo > 12 || t.d < 1 || t.d > daysInMonth(t.y, t.mo) || t.h > 23 || t.mi > 59 || t.sec > 59) return null;
  return t;
}
function tFormat(t) {
  const date = `${t.y < 0 ? '-' : ''}${tPad(t.y, 4)}-${tPad(t.mo)}-${tPad(t.d)}`; if (t.kind === 'date') return date;
  const time = `${tPad(t.h)}:${tPad(t.mi)}:${tPad(t.sec)}.${String(Math.floor(t.ns / 1e6)).padStart(3, '0')}`;
  const zone = t.off == null ? '' : fmtOff(t.off) + (t.zone ? `[${t.zone}]` : '');
  if (t.kind === 'time') return time + zone; if (t.kind === 'localtime') return time;
  return `${date}T${time}` + (t.kind === 'datetime' ? zone : '');
}
const tLocalMs = t => utcMs(t.y, t.mo, t.d, t.h, t.mi, t.sec, Math.floor(t.ns / 1e6));
function tFromLocalMs(ms, like) { const dt = new Date(ms); return { ...like, y: dt.getUTCFullYear(), mo: dt.getUTCMonth() + 1, d: dt.getUTCDate(), h: dt.getUTCHours(), mi: dt.getUTCMinutes(), sec: dt.getUTCSeconds(), ns: dt.getUTCMilliseconds() * 1e6 }; }
function tFromMap(v, kind) {
  const zoned = kind === 'datetime' || kind === 'time';
  if (v.epochMillis != null || v.epochSeconds != null) { const ms = v.epochMillis != null ? Number(v.epochMillis) : Number(v.epochSeconds) * 1000 + Number(v.nanosecond || 0) / 1e6; if (!Number.isFinite(ms)) throw new CypherError('epochMillis and epochSeconds must be numbers'); return tFromLocalMs(ms, { kind, off: zoned ? 0 : null, zone: null }); }
  let off = zoned ? 0 : null;
  if (v.timezone != null) { const z = String(v.timezone); if (!/^(Z|[+-]\d{2}:?\d{2})$/.test(z)) throw new CypherError(`Named time zones such as ${JSON.stringify(z)} are not supported; use an offset like '+01:00'`); if (zoned) off = offMinutes(z); }
  const t = { kind, y: Number(v.year ?? 1970), mo: Number(v.month ?? 1), d: Number(v.day ?? 1), h: Number(v.hour || 0), mi: Number(v.minute || 0), sec: Number(v.second || 0), ns: Number(v.millisecond || 0) * 1e6 + Number(v.microsecond || 0) * 1e3 + Number(v.nanosecond || 0), off, zone: null };
  if (!tParse(tFormat(t))) throw new CypherError(`Invalid ${kind}: ${JSON.stringify(v)}`); return t;
}
function tMake(v, kind) {
  const zoned = kind === 'datetime' || kind === 'time', needsDate = kind === 'date' || kind === 'datetime' || kind === 'localdatetime';
  if (v == null) return tFormat(tFromLocalMs(Date.now(), { kind, off: zoned ? 0 : null, zone: null }));
  if (isMap(v)) { const keys = Object.keys(v); if (keys.length === 1 && ['date', 'datetime', 'time'].includes(keys[0])) return tMake(v[keys[0]], kind); return tFormat(tFromMap(v, kind)); }
  const str = String(v); let t = tParse(str);
  if (!t) { if (RX_DATE.test(str) || RX_DT.test(str) || RX_TIME.test(str)) throw new CypherError(`Invalid ${kind} ${JSON.stringify(str)}`); const d = new Date(str); if (Number.isNaN(d.getTime())) throw new CypherError(`Cannot parse ${kind} ${JSON.stringify(str)}`, { hint: "Use ISO-8601, e.g. '2024-01-15' or '2024-01-15T10:30:00Z'" }); t = tFromLocalMs(d.getTime(), { kind: 'datetime', off: 0, zone: null }); }
  if (needsDate && (t.kind === 'time' || t.kind === 'localtime')) throw new CypherError(`A ${kind} needs a date part: ${JSON.stringify(str)}`);
  const off = zoned ? (t.off == null ? 0 : t.off) : null;
  return tFormat({ ...t, kind, off, zone: off == null ? null : t.zone });
}
function durParse(v) {
  if (isMap(v)) {
    const n = k => (v[k] == null ? 0 : Number(v[k])); let months = n('years') * 12 + n('quarters') * 3 + n('months'); let days = n('weeks') * 7 + n('days'); let seconds = n('hours') * 3600 + n('minutes') * 60 + n('seconds') + n('milliseconds') / 1e3 + n('microseconds') / 1e6 + n('nanoseconds') / 1e9;
    if (![months, days, seconds].every(Number.isFinite)) throw new CypherError('Duration components must be numbers');
    const wm = Math.trunc(months); days += (months - wm) * 30.436875; const wd = Math.trunc(days); seconds += (days - wd) * 86400; return { months: wm, days: wd, seconds: Math.round(seconds * 1e3) / 1e3 };
  }
  if (typeof v === 'string') { const neg = v[0] === '-'; const m = RX_DUR.exec(neg ? v.slice(1) : v); if (!m) return null; const f = i => Number(m[i] || 0); const d = durParse({ years: f(1), months: f(2), weeks: f(3), days: f(4), hours: f(5), minutes: f(6), seconds: f(7) }); return neg ? durScale(d, -1) : d; }
  return null;
}
function durFormat(d) {
  const y = Math.trunc(d.months / 12), mo = d.months - y * 12, h = Math.trunc(d.seconds / 3600), mi = Math.trunc((d.seconds - h * 3600) / 60), sec = Math.round((d.seconds - h * 3600 - mi * 60) * 1e3) / 1e3;
  let out = 'P' + (y ? y + 'Y' : '') + (mo ? mo + 'M' : '') + (d.days ? d.days + 'D' : ''); if (h || mi || sec) out += 'T' + (h ? h + 'H' : '') + (mi ? mi + 'M' : '') + (sec ? sec + 'S' : '');
  return out === 'P' ? 'PT0S' : out;
}
function durScale(a, f) { return durParse({ months: a.months * f, days: a.days * f, seconds: a.seconds * f }); }
const durAdd = (a, b, sign) => ({ months: a.months + sign * b.months, days: a.days + sign * b.days, seconds: Math.round((a.seconds + sign * b.seconds) * 1e3) / 1e3 });
const isDurStr = v => typeof v === 'string' && v.length > 2 && (v[0] === 'P' || (v[0] === '-' && v[1] === 'P')) && durParse(v) !== null;
function tAdd(t, dur, sign) {
  let { y, mo, d } = t; const months = sign * dur.months;
  if (months) { const total = y * 12 + (mo - 1) + months; y = Math.floor(total / 12); mo = total - y * 12 + 1; d = Math.min(d, daysInMonth(y, mo)); }
  let ms = utcMs(y, mo, d, t.h, t.mi, t.sec, Math.floor(t.ns / 1e6)) + sign * dur.days * 86400000;
  ms += t.kind === 'date' ? Math.trunc(sign * dur.seconds / 86400) * 86400000 : Math.round(sign * dur.seconds * 1000);
  const r = tFromLocalMs(ms, t); if (t.kind === 'time' || t.kind === 'localtime') { r.y = 1970; r.mo = 1; r.d = 1; } return r;
}
function temporalArith(op, a, b) {
  const da = isDurStr(a), db = isDurStr(b); if (!da && !db) return undefined;
  if (op === '+' || op === '-') {
    const sign = op === '+' ? 1 : -1;
    if (da && db) return durFormat(durAdd(durParse(a), durParse(b), sign));
    if (db && typeof a === 'string') { const t = tParse(a); if (t) return tFormat(tAdd(t, durParse(b), sign)); }
    if (da && op === '+' && typeof b === 'string') { const t = tParse(b); if (t) return tFormat(tAdd(t, durParse(a), 1)); }
    return undefined;
  }
  if ((op === '*' || op === '/') && da && typeof b === 'number') { if (op === '/' && b === 0) throw new CypherError('Division by zero'); return durFormat(durScale(durParse(a), op === '*' ? b : 1 / b)); }
  if (op === '*' && db && typeof a === 'number') return durFormat(durScale(durParse(b), a));
  return undefined;
}
const tDow = t => { const w = new Date(utcMs(t.y, t.mo, t.d)).getUTCDay(); return w === 0 ? 7 : w; };
const tOrdinal = t => Math.round((utcMs(t.y, t.mo, t.d) - utcMs(t.y, 1, 1)) / 86400000) + 1;
function tIsoWeek(t) { const thursday = utcMs(t.y, t.mo, t.d) + (4 - tDow(t)) * 86400000; const ty = new Date(thursday).getUTCFullYear(); return { year: ty, week: Math.floor((thursday - utcMs(ty, 1, 1)) / 86400000 / 7) + 1 }; }
function temporalProp(v, key) {
  const k = String(key).toLowerCase();
  if (v[0] === 'P' || (v[0] === '-' && v[1] === 'P')) {
    const d = durParse(v); if (!d) return undefined; const ms = d.seconds * 1000;
    const c = { years: Math.trunc(d.months / 12), quarters: Math.trunc(d.months / 3), months: d.months, weeks: Math.trunc(d.days / 7), days: d.days, hours: Math.trunc(d.seconds / 3600), minutes: Math.trunc(d.seconds / 60), seconds: Math.trunc(d.seconds), milliseconds: Math.trunc(ms), microseconds: Math.trunc(ms * 1e3), nanoseconds: Math.trunc(ms * 1e6), quartersofyear: Math.trunc(d.months / 3) % 4, monthsofquarter: d.months % 3, monthsofyear: d.months % 12, daysofweek: d.days % 7, minutesofhour: Math.trunc(d.seconds / 60) % 60, secondsofminute: Math.trunc(d.seconds) % 60, millisecondsofsecond: Math.trunc(ms) % 1000, microsecondsofsecond: Math.trunc(ms * 1e3) % 1000000, nanosecondsofsecond: Math.trunc(ms * 1e6) % 1000000000 };
    return Object.prototype.hasOwnProperty.call(c, k) ? c[k] : undefined;
  }
  const t = tParse(v); if (!t) return undefined;
  if (t.kind === 'date' || t.kind === 'datetime' || t.kind === 'localdatetime') switch (k) { case 'year': return t.y; case 'month': return t.mo; case 'day': return t.d; case 'quarter': return Math.ceil(t.mo / 3); case 'ordinalday': return tOrdinal(t); case 'dayofweek': case 'weekday': return tDow(t); case 'week': return tIsoWeek(t).week; case 'weekyear': return tIsoWeek(t).year; case 'dayofquarter': return tOrdinal(t) - tOrdinal({ y: t.y, mo: Math.floor((t.mo - 1) / 3) * 3 + 1, d: 1 }) + 1; }
  if (t.kind !== 'date') switch (k) { case 'hour': return t.h; case 'minute': return t.mi; case 'second': return t.sec; case 'millisecond': return Math.floor(t.ns / 1e6); case 'microsecond': return Math.floor(t.ns / 1e3); case 'nanosecond': return t.ns; }
  if (t.off != null) switch (k) { case 'timezone': return t.zone || fmtOff(t.off); case 'offset': return fmtOff(t.off); case 'offsetminutes': return t.off; case 'offsetseconds': return t.off * 60; }
  if (t.kind === 'datetime' && (k === 'epochmillis' || k === 'epochseconds')) { const e = tLocalMs(t) - t.off * 60000; return k === 'epochmillis' ? e : Math.floor(e / 1000); }
  return undefined;
}
function tTruncate(unit, v, kind) {
  const t = tParse(String(v)); if (!t) throw new CypherError(`Cannot truncate ${JSON.stringify(v)}: not a date, time or datetime`);
  let { y, mo, d, h, mi, sec, ns } = t; const day0 = () => { h = 0; mi = 0; sec = 0; ns = 0; }; const setDay = ms => { const x = new Date(ms); y = x.getUTCFullYear(); mo = x.getUTCMonth() + 1; d = x.getUTCDate(); };
  switch (String(unit).toLowerCase()) {
    case 'millennium': y = Math.floor(y / 1000) * 1000; mo = 1; d = 1; day0(); break; case 'century': y = Math.floor(y / 100) * 100; mo = 1; d = 1; day0(); break; case 'decade': y = Math.floor(y / 10) * 10; mo = 1; d = 1; day0(); break;
    case 'year': mo = 1; d = 1; day0(); break; case 'quarter': mo = Math.floor((mo - 1) / 3) * 3 + 1; d = 1; day0(); break; case 'month': d = 1; day0(); break;
    case 'weekyear': { const wy = tIsoWeek(t).year; const jan4 = { y: wy, mo: 1, d: 4 }; setDay(utcMs(wy, 1, 4) - (tDow(jan4) - 1) * 86400000); day0(); break; }
    case 'week': setDay(utcMs(y, mo, d) - (tDow(t) - 1) * 86400000); day0(); break;
    case 'day': day0(); break; case 'hour': mi = 0; sec = 0; ns = 0; break; case 'minute': sec = 0; ns = 0; break; case 'second': ns = 0; break; case 'millisecond': ns = Math.floor(ns / 1e6) * 1e6; break;
    default: throw new CypherError(`Unknown truncation unit ${JSON.stringify(unit)}`, { hint: 'Use millennium, century, decade, year, weekYear, quarter, month, week, day, hour, minute, second or millisecond' });
  }
  const off = kind === 'datetime' ? (t.off == null ? 0 : t.off) : null;
  return tFormat({ ...t, kind, y, mo, d, h, mi, sec, ns, off, zone: off == null ? null : t.zone });
}
function tBetween(a, b, mode) {
  const ta = tParse(String(a)), tb = tParse(String(b)); if (!ta || !tb) throw new CypherError('duration.between() needs two dates, times or datetimes');
  const inst = t => tLocalMs(t) - (t.off || 0) * 60000; const A = inst(ta), B = inst(tb);
  if (mode === 'seconds') return { months: 0, days: 0, seconds: (B - A) / 1000 };
  if (mode === 'days') return { months: 0, days: Math.trunc((B - A) / 86400000), seconds: 0 };
  const base = tFromLocalMs(A, { kind: 'localdatetime', off: null, zone: null }); const at = m => tLocalMs(tAdd(base, { months: m, days: 0, seconds: 0 }, 1));
  const ub = tFromLocalMs(B, base); let months = (ub.y - base.y) * 12 + (ub.mo - base.mo);
  if (B >= A) { while (months > 0 && at(months) > B) months--; } else { while (months < 0 && at(months) < B) months++; }
  if (mode === 'months') return { months, days: 0, seconds: 0 };
  const rest = B - at(months); const days = Math.trunc(rest / 86400000); return { months, days, seconds: (rest - days * 86400000) / 1000 };
}
const DT_CACHE = new Map();
function dtInstant(v) { let r = DT_CACHE.get(v); if (r !== undefined) return r; const t = tParse(v); r = t && (t.kind === 'datetime' || t.kind === 'localdatetime') ? tLocalMs(t) - (t.off || 0) * 60000 : null; if (DT_CACHE.size > 20000) DT_CACHE.clear(); DT_CACHE.set(v, r); return r; }
// ---------------------------------------------------------------- schema procedure, SHOW PROCEDURES / FUNCTIONS
function schemaVisualization(store) {
  const idx = store.listIndexes(); const nodes = [...store.labelIndex.entries()].filter(([, set]) => set.size).map(([name, set]) => ({ name, count: set.size, indexes: idx.filter(i => !i.unique && (i.labels || [i.label]).includes(name)).map(i => i.property), constraints: idx.filter(i => i.unique && i.label === name).map(i => `${i.property} IS UNIQUE`) }));
  const seen = new Map(); for (const r of store.rels.values()) { const a = store.nodes.get(r.start), b = store.nodes.get(r.end); if (!a || !b) continue; for (const sl of a.labels) for (const el of b.labels) { const key = sl + '\u0000' + r.type + '\u0000' + el; const e = seen.get(key); if (e) e.count++; else seen.set(key, { type: r.type, start: sl, end: el, count: 1 }); } }
  return { nodes, relationships: [...seen.values()] };
}
const CANON = Object.fromEntries('toInteger toFloat toString toBoolean toLower toUpper lTrim rTrim startNode endNode elementId randomUUID percentileDisc percentileCont stDev stDevP toIntegerOrNull toFloatOrNull toStringOrNull toBooleanOrNull valueType db.relationshipTypes db.propertyKeys db.index.fulltext.queryNodes db.index.vector.queryNodes apoc.text.levenshteinDistance apoc.coll.toSet apoc.convert.toJson duration.inMonths duration.inDays duration.inSeconds'.split(' ').map(x => [x.toLowerCase(), x]));
const PROC_DOCS = { 'db.labels': 'Every node label', 'db.relationshiptypes': 'Every relationship type', 'db.propertykeys': 'Every property key', 'db.schema.visualization': 'Labels, with the relationship types between them', 'db.index.fulltext.querynodes': 'Search a full-text index with a Lucene-style query', 'db.index.vector.querynodes': 'Nearest neighbours in a vector index', 'algo.pagerank': 'PageRank score per node', 'algo.degree': 'Degree per node', 'algo.components': 'Connected component per node', 'algo.betweenness': 'Betweenness centrality per node (sampled on large graphs)', 'algo.communities': 'Louvain communities', 'algo.louvain': 'Louvain communities', 'algo.dijkstra': 'Weighted shortest path between two nodes' };
const PROCS = {
  'db.labels': store => [...store.labelIndex.entries()].filter(([, s]) => s.size).map(([label, s]) => ({ label, count: s.size })),
  'db.relationshiptypes': store => [...store.typeIndex.entries()].filter(([, s]) => s.size).map(([relationshipType, s]) => ({ relationshipType, count: s.size })),
  'db.propertykeys': store => { const keys = new Set(); for (const n of store.nodes.values()) for (const k in n.props) keys.add(k); for (const r of store.rels.values()) for (const k in r.props) keys.add(k); return [...keys].sort().map(propertyKey => ({ propertyKey })); },
  'db.schema': store => [{ schema: describeSchema(store) }],
  'algo.pagerank': (store, [iterations, damping]) => [...pagerank(store, { iterations: iterations || 20, damping: damping || 0.85 }).entries()].sort((a, b) => b[1] - a[1]).map(([id, score]) => ({ node: store.nodes.get(id), score: Math.round(score * 1e6) / 1e6 })),
  'algo.degree': store => [...store.nodes.values()].map(n => ({ node: n, degree: store.degree(n.id), outDegree: store.out.get(n.id).size, inDegree: store.inc.get(n.id).size })).sort((a, b) => b.degree - a.degree),
  'algo.components': store => { const comp = components(store); return [...comp.entries()].map(([id, component]) => ({ node: store.nodes.get(id), component })); },
  'algo.communities': (store, [resolution]) => { const comm = communities(store, { resolution: resolution || 1 }); return [...comm.entries()].map(([id, community]) => ({ node: store.nodes.get(id), community })); },
  'algo.dijkstra': (store, [a, b, weightProperty, direction]) => { if (!isNode(a) || !isNode(b)) throw new CypherError('algo.dijkstra(startNode, endNode, weightProperty) needs two bound nodes'); const r = dijkstra(store, a.id, b.id, weightProperty || null, direction || 'both'); return r ? [{ path: r.path, cost: r.cost }] : []; },
  'db.schema.visualization': store => [schemaVisualization(store)],
  'db.index.fulltext.querynodes': (store, [name, query, options]) => { const def = store.fulltext.get(name); if (!def) { const names = [...store.fulltext.keys()]; const near = suggest(String(name), names); throw new CypherError(`No full-text index named ${JSON.stringify(name)}`, { hint: near ? `Did you mean "${near}"?` : (names.length ? 'Full-text indexes: ' + names.join(', ') : 'Create one with CREATE FULLTEXT INDEX name FOR (n:Label) ON EACH [n.prop]') }); } return ftSearch(store, def, String(query == null ? '' : query), options && options.limit ? Number(options.limit) : Infinity, options && options.skip ? Number(options.skip) : 0).map(h => ({ node: store.nodes.get(h.id), score: h.score })); },
  'db.index.vector.querynodes': (store, [name, k, vector]) => { const def = store.vectors.get(name); if (!def) { const names = [...store.vectors.keys()]; const near = suggest(String(name), names); throw new CypherError(`No vector index named ${JSON.stringify(name)}`, { hint: near ? `Did you mean "${near}"?` : 'Create one with CREATE VECTOR INDEX name FOR (n:Label) ON (n.embedding)' }); } return vecQuery(store, def, Number(k) || 10, vector).map(h => ({ node: store.nodes.get(h.id), score: h.score })); },
  'algo.betweenness': (store, args, ctx) => [...betweenness(store, ctx).entries()].sort((a, b) => b[1] - a[1]).map(([id, score]) => ({ node: store.nodes.get(id), score: Math.round(score * 1000) / 1000 })),
};

// ---------------------------------------------------------------- demo data
function loadDemo(store) {
  const rnd = mulberry32(7); const pick = a => a[Math.floor(rnd() * a.length)]; const shuffle = a => { const b = a.slice(); for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  const own = store.begin('load demo');
  const cities = [['Lisbon', 'Portugal', 545923], ['Kyoto', 'Japan', 1463723], ['Montréal', 'Canada', 1762949], ['Nairobi', 'Kenya', 4397073], ['Tallinn', 'Estonia', 437619], ['Valparaíso', 'Chile', 296655]].map(([name, country, population]) => store.createNode(['City'], { name, country, population }));
  const companies = [['Helix Robotics', 'robotics', 2016], ['Northwind Labs', 'biotech', 2011], ['Quill & Compass', 'publishing', 1998], ['Orbital Atlas', 'aerospace', 2019], ['Marrow Analytics', 'data', 2014]].map(([name, industry, founded]) => store.createNode(['Company'], { name, industry, founded }));
  companies.forEach((c, i) => store.createRel('LOCATED_IN', c.id, cities[i % cities.length].id, {}));
  const techs = [['Rust', 'language'], ['WebGPU', 'graphics'], ['Cypher', 'query'], ['Kubernetes', 'infrastructure'], ['PyTorch', 'ml'], ['PostgreSQL', 'database'], ['WebAssembly', 'runtime'], ['Zig', 'language'], ['Elixir', 'language'], ['Julia', 'language']].map(([name, category]) => store.createNode(['Technology'], { name, category }));
  const first = ['Amara', 'Bastien', 'Chiara', 'Dmitri', 'Esperanza', 'Farid', 'Greta', 'Hiroshi', 'Ines', 'Jonas', 'Kalinda', 'Leon', 'Maren', 'Nikolai', 'Odalys', 'Priya', 'Quentin', 'Rosalind', 'Sven', 'Tomas', 'Ulla', 'Viktor', 'Wren', 'Ximena'];
  const last = ['Okafor', 'Lindqvist', 'Moreau', 'Tanaka', 'Silva', 'Haddad', 'Novak', 'Reyes', 'Bergström', 'Kowalski', 'Achebe', 'Duarte'];
  const roles = ['engineer', 'researcher', 'designer', 'product manager', 'data scientist', 'founder'];
  const people = first.map((f, i) => store.createNode(['Person'], { name: `${f} ${last[(i * 7) % last.length]}`, role: pick(roles), years: 1 + Math.floor(rnd() * 20), remote: rnd() < 0.4 }));
  people.forEach((p, i) => { store.createRel('WORKS_AT', p.id, companies[i % companies.length].id, { since: 2012 + Math.floor(rnd() * 12) }); store.createRel('LIVES_IN', p.id, cities[Math.floor(rnd() * cities.length)].id, {}); });
  for (const p of people) for (const q of shuffle(people).slice(0, 2)) if (q !== p) store.createRel('KNOWS', p.id, q.id, { strength: Math.round(rnd() * 10) / 10 });
  for (let i = 0; i < 6; i++) { const m = people[i], s = people[people.length - 1 - i]; store.createRel('MENTORS', m.id, s.id, {}); }
  const projects = [['Lantern', 'on hold'], ['Cartographer', 'active'], ['Sandpiper', 'active'], ['Deepwell', 'shipped'], ['Meridian', 'active'], ['Ember', 'planned'], ['Tidewater', 'shipped'], ['Aurora', 'active']].map(([name, status], i) => { const pr = store.createNode(['Project'], { name, status, budget: (1 + Math.floor(rnd() * 40)) * 25000 }); const co = companies[i % companies.length]; store.createRel('OWNED_BY', pr.id, co.id, {}); const team = shuffle(people.filter((_, j) => j % companies.length === i % companies.length)); store.createRel('LEADS', team[0].id, pr.id, {}); for (const t of team.slice(1, 4)) store.createRel('CONTRIBUTES_TO', t.id, pr.id, { hours: 5 + Math.floor(rnd() * 30) }); for (const t of shuffle(techs).slice(0, 3)) store.createRel('USES', pr.id, t.id, {}); return pr; });
  for (const p of people) for (const t of shuffle(techs).slice(0, 1 + Math.floor(rnd() * 2))) store.createRel('SKILLED_IN', p.id, t.id, { level: pick(['beginner', 'intermediate', 'expert']) });
  if (own) store.commit();
  for (const [label, unique] of [['Person', false], ['City', true], ['Company', true], ['Project', true], ['Technology', true]]) store.createIndex({ label, prop: 'name', unique, ifNotExists: true });
  store.createFulltext({ name: 'entityNames', labels: ['Person', 'Company', 'City', 'Project', 'Technology'], props: ['name'], ifNotExists: true });
  return { nodes: store.nodes.size, rels: store.rels.size, projects: projects.length };
}

// ---------------------------------------------------------------- command bus
let seq = 0;
const normName = n => String(n || '').replace(/[.\s-]+/g, '_');
function summarize(v) { try { const s = JSON.stringify(v); return s.length > 140 ? s.slice(0, 137) + '...' : s; } catch (e) { return String(v); } }
class CommandBus {
  constructor() { this.commands = new Map(); this.log = []; this.maxLog = 500; this.listeners = new Set(); this.policy = { writes: 'auto' }; this.confirm = null; }
  register(def) { const name = normName(def.name); if (!def.run) throw new Error('command needs run()'); this.commands.set(name, { category: 'misc', mutates: false, ...def, name }); return this; }
  has(name) { return this.commands.has(normName(name)); }
  list() { return [...this.commands.values()].map(({ name, description, params, mutates, category }) => ({ name, description, params, mutates: typeof mutates === 'function' ? 'depends' : mutates, category })); }
  manifest(format = 'mcp', names) {
    let cmds = [...this.commands.values()]; if (names) cmds = names.map(n => this.commands.get(normName(n))).filter(Boolean);
    return cmds.map(c => { const schema = { type: 'object', properties: (c.params && c.params.properties) || {}, required: (c.params && c.params.required) || [] }; if (format === 'anthropic') return { name: c.name, description: c.description, input_schema: schema }; if (format === 'openai') return { type: 'function', function: { name: c.name, description: c.description, parameters: schema } }; return { name: c.name, description: c.description, inputSchema: schema }; });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  async dispatch(name, args, meta = {}) {
    const key = normName(name); const c = this.commands.get(key); const t0 = now();
    const entry = { id: ++seq, name: key, args: args || {}, source: meta.source || 'user', t: Date.now() };
    if (!c) { const near = suggest(key, [...this.commands.keys()]); entry.ok = false; entry.error = `Unknown command ${key}`; entry.hint = near ? `Did you mean ${near}?` : undefined; this._log(entry); return { ok: false, error: entry.error, hint: entry.hint }; }
    let mutates = false; try { mutates = typeof c.mutates === 'function' ? !!c.mutates(args || {}) : !!c.mutates; } catch (e) { mutates = false; }
    if (mutates && (meta.source === 'agent' || meta.source === 'mcp')) {
      if (this.policy.writes === 'deny') { entry.ok = false; entry.error = 'The agent is in read-only mode; changes to the graph are not allowed'; this._log(entry); return { ok: false, error: entry.error, hint: 'Ask the user to allow changes, or do read-only work' }; }
      if (this.policy.writes === 'confirm' && this.confirm) { let ok = false; try { ok = await this.confirm(key, args || {}); } catch (e) { ok = false; } if (!ok) { entry.ok = false; entry.error = 'The user declined this change'; this._log(entry); return { ok: false, error: entry.error, hint: 'Do not retry the same change; ask the user what they want instead' }; } }
    }
    try { const result = await c.run(args || {}, meta); entry.ms = Math.round((now() - t0) * 100) / 100; entry.ok = true; entry.summary = summarize(result); this._log(entry); return { ok: true, result, ms: entry.ms }; }
    catch (e) { entry.ms = Math.round((now() - t0) * 100) / 100; entry.ok = false; entry.error = e.message; if (e.toJSON) entry.detail = e.toJSON(); this._log(entry); const out = { ok: false, error: e.message }; if (e.toJSON) Object.assign(out, e.toJSON()); return out; }
  }
  _log(entry) { this.log.push(entry); if (this.log.length > this.maxLog) this.log.shift(); for (const fn of this.listeners) { try { fn(entry); } catch (e) { /* ignore */ } } }
}
const P = (props, required) => ({ type: 'object', properties: props, required: required || [] });
const S = (type, description, extra) => ({ type, description, ...(extra || {}) });
function registerEngineCommands(bus, store) {
  bus.register({ name: 'query_run', category: 'query', description: 'Run a Cypher query against the graph. Returns {columns, rows, stats, warnings}. Rows contain plain values; nodes look like {_type:"node", id, labels, props}. Use LIMIT to keep results small. Prefix with EXPLAIN for the plan or PROFILE for per-clause row counts and timings. Queries stop after timeoutMs (default 10 s).', params: P({ cypher: S('string', 'The Cypher statement'), params: S('object', 'Parameters referenced as $name'), limit: S('integer', 'Truncate returned rows to this many (default 200)'), timeoutMs: S('integer', 'Time limit in milliseconds (default 10000, max 600000)') }, ['cypher']), mutates: ({ cypher }) => isWriteQuery(parse(String(cypher || ''))),
    run: ({ cypher, params, limit, timeoutMs }) => { const r = runQuery(store, String(cypher), params || {}, { timeoutMs }); const cap = limit == null ? 200 : Math.max(0, limit | 0); const total = r.rows.length; if (total > cap) { r.rows = r.rows.slice(0, cap); r.truncated = true; r.totalRows = total; } return r; } });
  bus.register({ name: 'query_validate', category: 'query', description: 'Parse a Cypher statement without running it. Returns {ok:true, warnings} or a structured error with position and expected tokens.', params: P({ cypher: S('string') }, ['cypher']),
    run: ({ cypher }) => { const ast = parse(String(cypher)); return { ok: true, clauses: ast.clauses.map(c => c.type), warnings: lint(ast, store) }; } });
  bus.register({ name: 'query_explain', category: 'query', description: 'Show the execution plan for a Cypher statement as a list of steps, without running it.', params: P({ cypher: S('string') }, ['cypher']),
    run: ({ cypher }) => ({ plan: explainPlan(parse(String(cypher)), store) }) });
  bus.register({ name: 'schema_describe', category: 'schema', description: 'Describe the graph schema: labels with counts and property types, relationship types with their (start)-[type]->(end) patterns. Call this before writing queries.', params: P({ format: S('string', '"json" (default) or "text" for a compact prompt-friendly summary', { enum: ['json', 'text'] }) }),
    run: ({ format }) => { const sch = describeSchema(store); return format === 'text' ? { text: schemaText(sch) } : sch; } });
  bus.register({ name: 'graph_stats', category: 'schema', description: 'Counts of nodes and relationships, label and type histograms, undo depth.', params: P({}),
    run: () => ({ nodes: store.nodes.size, relationships: store.rels.size, labels: Object.fromEntries([...store.labelIndex].map(([k, v]) => [k, v.size]).filter(x => x[1])), relationshipTypes: Object.fromEntries([...store.typeIndex].map(([k, v]) => [k, v.size]).filter(x => x[1])), undoDepth: store.undoStack.length, redoDepth: store.redoStack.length, version: store.version }) });
  bus.register({ name: 'graph_get', category: 'graph', description: 'Get one node by id, with its relationships (types, direction, other node id and name).', params: P({ id: S('integer') }, ['id']),
    run: ({ id }) => { const n = store.nodes.get(Number(id)); if (!n) throw new CypherError(`Node ${id} does not exist`); const rels = []; for (const rid of store.out.get(n.id)) { const r = store.rels.get(rid); const o = store.nodes.get(r.end); rels.push({ id: r.id, type: r.type, direction: 'out', other: { id: o.id, labels: [...o.labels], name: o.props.name ?? null } }); } for (const rid of store.inc.get(n.id)) { const r = store.rels.get(rid); const o = store.nodes.get(r.start); rels.push({ id: r.id, type: r.type, direction: 'in', other: { id: o.id, labels: [...o.labels], name: o.props.name ?? null } }); } return { ...toPlain(n), relationships: rels }; } });
  bus.register({ name: 'graph_create_node', category: 'graph', mutates: true, description: 'Create a node with labels and properties. Returns the node.', params: P({ labels: S('array', 'Labels', { items: { type: 'string' } }), props: S('object', 'Properties (primitives or lists of primitives)') }),
    run: ({ labels, props }) => { const own = store.begin('create node'); try { const n = store.createNode(labels || [], { ...(props || {}) }); if (own) store.commit(); return toPlain(n); } catch (e) { if (own) store.rollback(); throw e; } } });
  bus.register({ name: 'graph_create_rel', category: 'graph', mutates: true, description: 'Create a directed relationship from node `from` to node `to` with a type and optional properties.', params: P({ from: S('integer'), to: S('integer'), type: S('string'), props: S('object') }, ['from', 'to', 'type']),
    run: ({ from, to, type, props }) => { const own = store.begin('create rel'); try { const r = store.createRel(String(type), Number(from), Number(to), { ...(props || {}) }); if (own) store.commit(); return toPlain(r); } catch (e) { if (own) store.rollback(); throw e; } } });
  bus.register({ name: 'graph_set', category: 'graph', mutates: true, description: 'Set (merge) properties on a node or relationship by id; a null value removes the property. Optionally add or remove labels on a node.', params: P({ id: S('integer'), kind: S('string', '"node" (default) or "rel"', { enum: ['node', 'rel'] }), props: S('object'), addLabels: S('array', undefined, { items: { type: 'string' } }), removeLabels: S('array', undefined, { items: { type: 'string' } }) }, ['id']),
    run: ({ id, kind, props, addLabels, removeLabels }) => { const ent = kind === 'rel' ? store.rels.get(Number(id)) : store.nodes.get(Number(id)); if (!ent) throw new CypherError(`${kind === 'rel' ? 'Relationship' : 'Node'} ${id} does not exist`); const own = store.begin('set properties'); try { for (const k in props || {}) store.setProp(ent, k, props[k]); for (const l of addLabels || []) store.addLabel(ent, l); for (const l of removeLabels || []) store.removeLabel(ent, l); if (own) store.commit(); return toPlain(ent); } catch (e) { if (own) store.rollback(); throw e; } } });
  bus.register({ name: 'graph_delete', category: 'graph', mutates: true, description: 'Delete nodes (with detach=true their relationships too) and/or relationships by id.', params: P({ nodeIds: S('array', undefined, { items: { type: 'integer' } }), relIds: S('array', undefined, { items: { type: 'integer' } }), detach: S('boolean', 'Also delete relationships of the nodes (default true)') }),
    run: ({ nodeIds, relIds, detach }) => { const own = store.begin('delete'); try { let rels = 0, nodes = 0; for (const id of relIds || []) if (store.deleteRel(Number(id))) rels++; for (const id of nodeIds || []) { const n = store.deleteNode(Number(id), detach !== false); if (n >= 0) { nodes++; rels += n; } } if (own) store.commit(); return { nodesDeleted: nodes, relationshipsDeleted: rels }; } catch (e) { if (own) store.rollback(); throw e; } } });
  bus.register({ name: 'graph_neighbors', category: 'graph', description: 'Nodes within `depth` hops of a node (default 1), as compact {id, labels, name} entries plus connecting relationships.', params: P({ id: S('integer'), depth: S('integer'), limit: S('integer') }, ['id']),
    run: ({ id, depth, limit }) => { const start = store.nodes.get(Number(id)); if (!start) throw new CypherError(`Node ${id} does not exist`); const d = Math.min(Math.max(1, depth || 1), 6), cap = limit || 300; const seen = new Map([[start.id, 0]]); let frontier = [start]; const rels = new Set(); for (let h = 1; h <= d && seen.size < cap; h++) { const next = []; for (const n of frontier) for (const [rel, other] of store.adjacent(n, 'both')) { rels.add(rel); if (!seen.has(other.id)) { seen.set(other.id, h); next.push(other); if (seen.size >= cap) break; } } frontier = next; } return { nodes: [...seen].map(([nid, hops]) => { const n = store.nodes.get(nid); return { id: nid, labels: [...n.labels], name: n.props.name ?? null, hops }; }), relationships: [...rels].filter(r => seen.has(r.start) && seen.has(r.end)).map(r => ({ id: r.id, type: r.type, start: r.start, end: r.end })) }; } });
  bus.register({ name: 'graph_undo', category: 'graph', mutates: true, description: 'Undo the most recent write transaction (queries, creates, sets, deletes, imports).', params: P({}), run: () => { const label = store.undo(); return { undone: label, remaining: store.undoStack.length }; } });
  bus.register({ name: 'graph_redo', category: 'graph', mutates: true, description: 'Redo the most recently undone transaction.', params: P({}), run: () => { const label = store.redo(); return { redone: label, remaining: store.redoStack.length }; } });
  bus.register({ name: 'graph_clear', category: 'graph', mutates: true, description: 'Delete every node and relationship (undoable).', params: P({ confirm: S('boolean', 'Must be true') }, ['confirm']), run: ({ confirm }) => { if (confirm !== true) throw new CypherError('Pass confirm:true to clear the graph'); const n = store.nodes.size, r = store.rels.size; store.clear(); return { nodesDeleted: n, relationshipsDeleted: r }; } });
  bus.register({ name: 'io_export', category: 'io', description: 'Export the whole graph as JSON ({nodes, rels, indexes}) or as a Cypher script (batched UNWIND statements plus index and constraint definitions) that runs in Neo4j 5 and in Graphwright.', params: P({ format: S('string', '"json" (default) or "cypher"', { enum: ['json', 'cypher'] }) }),
    run: ({ format }) => format === 'cypher' ? { cypher: exportCypher(store) } : store.toJSON() });
  bus.register({ name: 'io_import', category: 'io', mutates: true, description: 'Import a JSON graph ({nodes:[{id,labels,props}], rels:[{id,type,start,end,props}]}). merge=true adds to the existing graph with new ids; otherwise replaces it.', params: P({ data: S('object'), merge: S('boolean') }, ['data']),
    run: ({ data, merge }) => store.load(typeof data === 'string' ? JSON.parse(data) : data, { merge: !!merge }) });
  bus.register({ name: 'io_run_script', category: 'io', mutates: true, description: 'Run several Cypher statements separated by semicolons in one transaction (all or nothing). Returns per-statement stats.', params: P({ script: S('string'), params: S('object') }, ['script']),
    run: ({ script, params }) => runScript(store, String(script), params || {}).map(r => ({ statement: r.statement.slice(0, 80), rows: r.rows.length, stats: r.stats })) });
  bus.register({ name: 'search_fulltext', category: 'query', description: 'Fuzzy full-text search for nodes. Without `index` it searches every full-text index plus the name/title of every node. Lucene-style query: words (any may match), +required, -excluded, prefix*, fuzzy~, "all of these words", AND/OR/NOT. Case and accents are ignored. Use it to find nodes when you do not know the exact spelling, then work with the returned ids.', params: P({ query: S('string'), index: S('string', 'A full-text index name (optional)'), limit: S('integer', 'Default 20') }, ['query']),
    run: ({ query, index, limit }) => {
      const cap = Math.max(1, Math.min(500, limit || 20)); let defs;
      if (index) { const d = store.fulltext.get(index); if (!d) { const names = [...store.fulltext.keys()]; throw new CypherError(`No full-text index named ${JSON.stringify(index)}`, { hint: names.length ? 'Full-text indexes: ' + names.join(', ') : 'Omit index to search names and titles' }); } defs = [d]; }
      else defs = [...store.fulltext.values(), defaultFulltext(store)];
      const best = new Map(); for (const d of defs) for (const h of ftSearch(store, d, String(query), cap * 2)) if (!best.has(h.id) || best.get(h.id) < h.score) best.set(h.id, h.score);
      const hits = [...best].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, cap).map(([id, score]) => { const n = store.nodes.get(id); return { id, name: n.props.name ?? n.props.title ?? null, labels: [...n.labels], score }; });
      return { index: index || 'all', hits };
    } });
  bus.register({ name: 'io_import_csv', category: 'io', mutates: true, description: 'Import CSV text (first row = header; numbers and booleans are converted). mode "nodes": one node per row with `label`, columns become properties; with idProperty an existing node with the same value is updated instead of duplicated. mode "rels": one relationship of `type` per row from the node where from.label.from.property = row[from.column] to the node where to.label.to.property = row[to.column]; the other columns become relationship properties.', params: P({ csv: S('string'), mode: S('string', undefined, { enum: ['nodes', 'rels'] }), label: S('string', 'Node label (nodes mode)'), idProperty: S('string', 'Column/property that identifies a node (nodes mode, optional)'), type: S('string', 'Relationship type (rels mode)'), from: S('object', '{label, property, column}'), to: S('object', '{label, property, column}'), delimiter: S('string', 'Auto-detected when omitted') }, ['csv', 'mode']),
    run: a => importCSV(store, a) });
  bus.register({ name: 'io_load_demo', category: 'io', mutates: true, description: 'Load the built-in demo graph (people, companies, cities, projects, technologies), replacing the current graph.', params: P({}),
    run: () => { store.load({ nodes: [], rels: [] }); return loadDemo(store); } });
  bus.register({ name: 'algo_pagerank', category: 'algo', description: 'PageRank over the directed graph. Returns the top nodes with scores; with writeProperty the score is also stored on every node.', params: P({ iterations: S('integer'), damping: S('number'), top: S('integer'), writeProperty: S('string', 'Property name to store the score in (optional)') }), mutates: true,
    run: ({ iterations, damping, top, writeProperty }) => { const pr = pagerank(store, { iterations: iterations || 20, damping: damping || 0.85 }); if (writeProperty) { const own = store.begin('pagerank'); for (const [id, sc] of pr) store.setProp(store.nodes.get(id), String(writeProperty), Math.round(sc * 1e6) / 1e6); if (own) store.commit(); } return { top: [...pr.entries()].sort((a, b) => b[1] - a[1]).slice(0, top || 20).map(([id, score]) => { const n = store.nodes.get(id); return { id, name: n.props.name ?? null, labels: [...n.labels], score: Math.round(score * 1e6) / 1e6 }; }) }; } });
  bus.register({ name: 'algo_degree', category: 'algo', description: 'Degree centrality: the most connected nodes.', params: P({ top: S('integer') }),
    run: ({ top }) => ({ top: [...store.nodes.values()].map(n => ({ id: n.id, name: n.props.name ?? null, labels: [...n.labels], degree: store.degree(n.id) })).sort((a, b) => b.degree - a.degree).slice(0, top || 20) }) });
  bus.register({ name: 'algo_communities', category: 'algo', mutates: true, description: 'Community detection (Louvain modularity). Returns community count and sizes with sample members; with writeProperty the community id (0 = largest) is stored on every node so it can be used in queries or for colouring (style_color_by). resolution > 1 gives more, smaller communities.', params: P({ resolution: S('number'), writeProperty: S('string', 'Property to store the community id in (optional)'), top: S('integer') }),
    run: ({ resolution, writeProperty, top }) => { const comm = communities(store, { resolution: resolution || 1 }); if (writeProperty) { const own = store.begin('communities'); try { for (const [id, c] of comm) store.setProp(store.nodes.get(id), String(writeProperty), c); if (own) store.commit(); } catch (e) { if (own) store.rollback(); throw e; } } const groups = new Map(); for (const [id, c] of comm) { if (!groups.has(c)) groups.set(c, []); groups.get(c).push(id); } const list = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, top || 10).map(([c, ids]) => ({ community: c, size: ids.length, sample: ids.slice(0, 5).map(id => { const n = store.nodes.get(id); return n.props.name ?? `#${id}`; }) })); return { count: groups.size, communities: list, writeProperty: writeProperty || null }; } });
  bus.register({ name: 'algo_shortest_path', category: 'algo', description: 'Shortest path between two node ids, optionally weighted by a numeric relationship property (Dijkstra). Returns the node/relationship sequence and total cost.', params: P({ from: S('integer'), to: S('integer'), weightProperty: S('string'), direction: S('string', undefined, { enum: ['both', 'out', 'in'] }) }, ['from', 'to']),
    run: ({ from, to, weightProperty, direction }) => { if (!store.nodes.has(Number(from)) || !store.nodes.has(Number(to))) throw new CypherError('Both node ids must exist'); const r = dijkstra(store, Number(from), Number(to), weightProperty || null, direction || 'both'); if (!r) return { found: false }; return { found: true, cost: r.cost, hops: r.path.rels.length, nodes: r.path.nodes.map(n => ({ id: n.id, name: n.props.name ?? null, labels: [...n.labels] })), relationships: r.path.rels.map(x => ({ id: x.id, type: x.type, start: x.start, end: x.end })) }; } });
  bus.register({ name: 'graph_history', category: 'graph', description: 'Recent write transactions (newest last) with their labels and change counts, plus how many can be undone or redone.', params: P({ limit: S('integer') }),
    run: ({ limit }) => ({ undoable: store.undoStack.length, redoable: store.redoStack.length, transactions: store.undoStack.slice(-(limit || 20)).map(tx => ({ label: tx.label, changes: tx.entries.length, at: tx.t ? new Date(tx.t).toISOString() : null })) }) });
  bus.register({ name: 'io_generate', category: 'io', mutates: true, description: 'Generate a synthetic graph for load testing: `nodes` nodes over a few labels, joined by preferential-attachment relationships (about `degree` per node, default 3). Replaces the current graph unless merge=true. Up to 100000 nodes.', params: P({ nodes: S('integer'), degree: S('number'), seed: S('integer'), merge: S('boolean') }, ['nodes']),
    run: ({ nodes, degree, seed, merge }) => { if (!merge) store.load({ nodes: [], rels: [] }); return generateGraph(store, { nodes: Number(nodes), degree: degree || 3, seed: seed || 1 }); } });
  bus.register({ name: 'algo_components', category: 'algo', description: 'Weakly connected components: how many islands the graph has and their sizes.', params: P({}),
    run: () => { const comp = components(store); const sizes = {}; for (const c of comp.values()) sizes[c] = (sizes[c] || 0) + 1; return { count: Object.keys(sizes).length, sizes: Object.values(sizes).sort((a, b) => b - a) }; } });
}
function generateGraph(store, { nodes = 1000, degree = 3, seed = 1 } = {}) {
  if (!(nodes > 0) || nodes > 100000) throw new CypherError('nodes must be between 1 and 100000');
  const rnd = mulberry32(seed >>> 0); const own = store.begin('generate graph');
  const labels = ['Person', 'Person', 'Person', 'Company', 'City', 'Project', 'Technology']; const syl = ['ka', 'lo', 'mi', 'ra', 'ten', 'vo', 'sa', 'li', 'dor', 'ne', 'qu', 'ith', 'an', 'zel', 'or', 'ba'];
  const name = () => { let s = ''; const k = 2 + Math.floor(rnd() * 2); for (let i = 0; i < k; i++) s += syl[Math.floor(rnd() * syl.length)]; return s[0].toUpperCase() + s.slice(1); };
  const typeFor = (a, b) => a === 'Person' && b === 'Person' ? 'KNOWS' : a === 'Person' && b === 'Company' ? 'WORKS_AT' : a === 'Person' && b === 'City' ? 'LIVES_IN' : a === 'Project' ? (b === 'Technology' ? 'USES' : 'OWNED_BY') : a === 'Person' && b === 'Project' ? 'CONTRIBUTES_TO' : a === 'Company' && b === 'City' ? 'LOCATED_IN' : 'RELATED_TO';
  try {
    const created = []; const pool = []; let rels = 0;
    for (let i = 0; i < nodes; i++) {
      const label = labels[Math.floor(rnd() * labels.length)]; const n = store.createNode([label], { name: name() + (label === 'Person' ? ' ' + name() : ''), score: Math.round(rnd() * 1000) / 10, group: Math.floor(rnd() * 12) });
      const targets = Math.min(created.length, Math.max(0, Math.round(degree * (0.5 + rnd()))));
      const chosen = new Set();
      for (let k = 0; k < targets; k++) { const t = pool.length && rnd() < 0.8 ? pool[Math.floor(rnd() * pool.length)] : created[Math.floor(rnd() * created.length)]; if (chosen.has(t.id)) continue; chosen.add(t.id); store.createRel(typeFor([...n.labels][0], [...t.labels][0]), n.id, t.id, { weight: Math.round(rnd() * 100) / 10 }); rels++; pool.push(t); }
      created.push(n); pool.push(n);
    }
    if (own) store.commit(); return { nodes: created.length, relationships: rels, seed };
  } catch (e) { if (own) store.rollback(); throw e; }
}
function parseCSV(text, delimiter) {
  text = String(text).replace(/^\uFEFF/, ''); if (!delimiter) { const head = text.split(/\r?\n/)[0] || ''; delimiter = [',', ';', '\t', '|'].map(d => [d, head.split(d).length]).sort((a, b) => b[1] - a[1])[0][0]; }
  const rows = []; let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) { const c = text[i]; if (q) { if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c; } else if (c === '"') q = true; else if (c === delimiter) { row.push(field); field = ''; } else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; } else if (c !== '\r') field += c; }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(x => x !== ''));
}
const coerceCSV = v => { const t = v.trim(); if (t === '') return null; if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(t) && t.length < 17) return Number(t); if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true'; return v; };
function importCSV(store, { csv, mode, label, idProperty, type, from, to, delimiter }) {
  const rows = parseCSV(csv, delimiter); if (rows.length < 2) throw new CypherError('CSV needs a header row and at least one data row');
  const header = rows[0].map(h => h.trim()); const data = rows.slice(1);
  const lookup = (lab, prop) => { const idx = store.indexes.get(store.indexKey(lab, prop)); if (idx) return v => { const set = idx.map.get(keyOf(v)); return set && set.size ? store.nodes.get([...set][0]) : null; }; const map = new Map(); for (const id of store.labelIndex.get(lab) || []) { const n = store.nodes.get(id); if (n.props[prop] !== undefined && !map.has(keyOf(n.props[prop]))) map.set(keyOf(n.props[prop]), n); } return v => map.get(keyOf(v)) || null; };
  const own = store.begin('import csv');
  try {
    if (mode === 'nodes') {
      if (!label) throw new CypherError('label is required in nodes mode'); const find = idProperty ? lookup(label, idProperty) : null; let created = 0, updated = 0;
      for (const r of data) { const props = {}; header.forEach((h, i) => { if (!h) return; const v = coerceCSV(r[i] === undefined ? '' : r[i]); if (v !== null) props[h] = v; }); const existing = find && props[idProperty] != null ? find(props[idProperty]) : null; if (existing) { for (const k in props) store.setProp(existing, k, props[k]); updated++; } else { store.createNode([label], props); created++; } }
      if (own) store.commit(); return { rows: data.length, nodesCreated: created, nodesUpdated: updated, columns: header };
    }
    if (mode !== 'rels') throw new CypherError('mode must be "nodes" or "rels"');
    if (!type || !from || !to || !from.column || !to.column) throw new CypherError('rels mode needs type, from:{label, property, column} and to:{label, property, column}');
    const fi = header.indexOf(from.column), ti = header.indexOf(to.column); if (fi < 0 || ti < 0) throw new CypherError(`Columns ${from.column} / ${to.column} not found in header: ${header.join(', ')}`);
    const findA = lookup(from.label, from.property || from.column), findB = lookup(to.label, to.property || to.column); let created = 0, skipped = 0; const missing = [];
    for (const r of data) { const a = findA(coerceCSV(r[fi] || '')), b = findB(coerceCSV(r[ti] || '')); if (!a || !b) { skipped++; if (missing.length < 5) missing.push(`${r[fi]} -> ${r[ti]}`); continue; } const props = {}; header.forEach((h, i) => { if (!h || i === fi || i === ti) return; const v = coerceCSV(r[i] === undefined ? '' : r[i]); if (v !== null) props[h] = v; }); store.createRel(type, a.id, b.id, props); created++; }
    if (own) store.commit(); return { rows: data.length, relationshipsCreated: created, skipped, missingEndpoints: missing };
  } catch (e) { if (own) store.rollback(); throw e; }
}
function registerCheckpointCommands(bus, store, storage) {
  const INDEX = 'checkpoints'; const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  const list = async () => { const l = await storage.get(INDEX); return Array.isArray(l) ? l : []; };
  const save = async name => { const nm = String(name || '').trim().slice(0, 80) || `checkpoint ${stamp()}`; const data = store.toJSON(); await storage.set('checkpoint:' + nm, data); const l = (await list()).filter(c => c.name !== nm); l.push({ name: nm, t: new Date().toISOString(), nodes: data.nodes.length, relationships: data.rels.length }); while (l.length > 20) { const old = l.shift(); await storage.del('checkpoint:' + old.name); } await storage.set(INDEX, l); return { saved: nm, nodes: data.nodes.length, relationships: data.rels.length, checkpoints: l.length }; };
  const missing = async name => { const names = (await list()).map(c => c.name); const near = suggest(String(name), names); return new CypherError(`No checkpoint named ${JSON.stringify(name)}`, { hint: near ? `Did you mean "${near}"?` : (names.length ? 'Saved checkpoints: ' + names.slice(-5).join(', ') : 'No checkpoints have been saved yet') }); };
  bus.register({ name: 'db_checkpoint_save', category: 'io', description: 'Save a named checkpoint of the whole graph (data and index definitions): in browser storage in the app, on disk in the proxy. Call it before large or risky changes; db_checkpoint_restore brings it back. The 20 most recent are kept.', params: P({ name: S('string', 'Optional; defaults to a timestamp') }), run: ({ name }) => save(name) });
  bus.register({ name: 'db_checkpoint_list', category: 'io', description: 'List saved checkpoints, newest first, with node and relationship counts.', params: P({}), run: async () => ({ checkpoints: (await list()).slice().reverse() }) });
  bus.register({ name: 'db_checkpoint_restore', category: 'io', mutates: true, description: 'Replace the graph with a saved checkpoint. The current graph is saved first as "before restore <time>", and the undo history is cleared.', params: P({ name: S('string') }, ['name']),
    run: async ({ name }) => { const data = await storage.get('checkpoint:' + name); if (!data) throw await missing(name); const backup = await save(`before restore ${stamp()}`); const r = store.load(data); return { restored: name, nodes: r.nodes, relationships: r.rels, backup: backup.saved }; } });
  bus.register({ name: 'db_checkpoint_delete', category: 'io', mutates: true, description: 'Delete a saved checkpoint.', params: P({ name: S('string') }, ['name']),
    run: async ({ name }) => { const l = await list(); if (!l.some(c => c.name === name)) throw await missing(name); await storage.del('checkpoint:' + name); await storage.set(INDEX, l.filter(c => c.name !== name)); return { deleted: name, remaining: l.length - 1 }; } });
}
const cypherName = x => '`' + String(x).replace(/`/g, '``') + '`';
function cypherLit(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v).replace('e+', 'e') : `toFloat('${Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity'}')`;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return '[' + v.map(cypherLit).join(', ') + ']';
  if (typeof v === 'object') return '{' + Object.keys(v).map(k => cypherName(k) + ': ' + cypherLit(v[k])).join(', ') + '}';
  return JSON.stringify(String(v));
}
function exportCypher(store, opts = {}) {
  const batch = Math.max(1, opts.batch || 500); const nodes = [...store.nodes.values()], rels = [...store.rels.values()];
  let key = '__gw_id'; while (nodes.some(n => Object.prototype.hasOwnProperty.call(n.props, key))) key += '_';
  let tmp = '__GW_Import'; while (store.labelIndex.has(tmp)) tmp += '_';
  const L = cypherName(tmp), K = cypherName(key);
  const out = [`// Graphwright export: ${nodes.length} nodes, ${rels.length} relationships. Runs in Neo4j 5 (cypher-shell or Browser) and in Graphwright.`];
  if (nodes.length) out.push(`CREATE CONSTRAINT graphwright_import IF NOT EXISTS FOR (n:${L}) REQUIRE n.${K} IS UNIQUE;`);
  const groups = new Map(); for (const n of nodes) { const labs = [...n.labels].sort(); const g = JSON.stringify(labs); if (!groups.has(g)) groups.set(g, { labs, items: [] }); groups.get(g).items.push(n); }
  for (const { labs, items } of groups.values()) for (let i = 0; i < items.length; i += batch) out.push(`UNWIND [${items.slice(i, i + batch).map(n => `{id: ${n.id}, props: ${cypherLit(n.props)}}`).join(', ')}] AS row CREATE (n:${L}${labs.map(l => ':' + cypherName(l)).join('')}) SET n = row.props, n.${K} = row.id;`);
  const byType = new Map(); for (const r of rels) { if (!byType.has(r.type)) byType.set(r.type, []); byType.get(r.type).push(r); }
  for (const [type, items] of byType) for (let i = 0; i < items.length; i += batch) out.push(`UNWIND [${items.slice(i, i + batch).map(r => `{s: ${r.start}, e: ${r.end}, props: ${cypherLit(r.props)}}`).join(', ')}] AS row MATCH (a:${L} {${K}: row.s}), (b:${L} {${K}: row.e}) CREATE (a)-[r:${cypherName(type)}]->(b) SET r = row.props;`);
  if (nodes.length) out.push(`MATCH (n:${L}) REMOVE n:${L}, n.${K};`, 'DROP CONSTRAINT graphwright_import IF EXISTS;');
  for (const i of store.indexes.values()) out.push(i.unique ? `CREATE CONSTRAINT ${cypherName(i.name)} IF NOT EXISTS FOR (n:${cypherName(i.label)}) REQUIRE n.${cypherName(i.prop)} IS UNIQUE;` : `CREATE INDEX ${cypherName(i.name)} IF NOT EXISTS FOR (n:${cypherName(i.label)}) ON (n.${cypherName(i.prop)});`);
  for (const f of store.fulltext.values()) out.push(`CREATE FULLTEXT INDEX ${cypherName(f.name)} IF NOT EXISTS FOR (n:${f.labels.map(cypherName).join('|')}) ON EACH [${f.props.map(x => 'n.' + cypherName(x)).join(', ')}];`);
  for (const v of store.vectors.values()) { const cfg = [v.dims ? `\`vector.dimensions\`: ${v.dims}` : null, `\`vector.similarity_function\`: '${v.similarity || 'cosine'}'`].filter(Boolean).join(', '); out.push(`CREATE VECTOR INDEX ${cypherName(v.name)} IF NOT EXISTS FOR (n:${cypherName(v.label)}) ON (n.${cypherName(v.prop)}) OPTIONS {indexConfig: {${cfg}}};`); }
  return out.join('\n') + '\n';
}

function createEngine(opts = {}) {
  const store = opts.store || new GraphStore(); const bus = new CommandBus(); registerEngineCommands(bus, store);
  return { store, bus, run: (cypher, params) => runQuery(store, cypher, params), script: text => runScript(store, text), schema: () => describeSchema(store), schemaText: () => schemaText(describeSchema(store)), loadDemo: () => loadDemo(store), parse, explain: c => explainPlan(parse(c), store) };
}
return { GraphStore, CommandBus, CypherError, tokenize, parse, runQuery, runScript, splitStatements, describeSchema, schemaText, explainPlan, lint, pagerank, components, betweenness, loadDemo, exportCypher, createEngine, registerEngineCommands, toPlain, mulberry32, suggest, isNode, isRel, isPath, isWriteQuery, parseCSV, importCSV, communities, dijkstra, generateGraph, registerCheckpointCommands, ftSearch, ftParse, vecSim };
});
