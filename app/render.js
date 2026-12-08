/* Graphwright renderer. Browser only. WebGPU preferred, WebGL2 fallback, same interface. */
window.GW = window.GW || {};
(function (GW) {
'use strict';

// ---------------------------------------------------------------- math (column-major mat4)
const M4 = {
  multiply(a, b) { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o; },
  perspective(fovy, aspect, near, far, zo) { const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far); const o = new Float32Array(16); o[0] = f / aspect; o[5] = f; o[11] = -1; if (zo) { o[10] = far * nf; o[14] = far * near * nf; } else { o[10] = (far + near) * nf; o[14] = 2 * far * near * nf; } return o; },
  ortho(l, r, b, t, near, far, zo) { const o = new Float32Array(16); const lr = 1 / (l - r), bt = 1 / (b - t), nf = 1 / (near - far); o[0] = -2 * lr; o[5] = -2 * bt; o[12] = (l + r) * lr; o[13] = (t + b) * bt; o[15] = 1; if (zo) { o[10] = nf; o[14] = near * nf; } else { o[10] = 2 * nf; o[14] = (far + near) * nf; } return o; },
  lookAt(eye, target, up) {
    let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2]; let l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
    let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx; l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
    const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    const o = new Float32Array(16); o[0] = xx; o[1] = yx; o[2] = zx; o[4] = xy; o[5] = yy; o[6] = zy; o[8] = xz; o[9] = yz; o[10] = zz;
    o[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]); o[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]); o[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]); o[15] = 1; return o;
  },
  invert(m) {
    const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06; if (!det) return null; det = 1 / det;
    const o = new Float32Array(16);
    o[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det; o[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det; o[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det; o[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
    o[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det; o[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det; o[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det; o[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
    o[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det; o[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det; o[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det; o[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
    o[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det; o[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det; o[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det; o[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det; return o;
  },
  transform(m, x, y, z) { return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14], m[3] * x + m[7] * y + m[11] * z + m[15]]; },
  transformDir(m, x, y, z) { return [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z]; },
};

// ---------------------------------------------------------------- camera
class Camera {
  constructor() { this.mode = '3d'; this.target = [0, 0, 0]; this.theta = 0.55; this.phi = 0.32; this.dist = 900; this.center = [0, 0]; this.zoom = 1; this.fov = 50 * Math.PI / 180; this.w = 1; this.h = 1; }
  eye() { const cp = Math.cos(this.phi); return [this.target[0] + this.dist * cp * Math.sin(this.theta), this.target[1] + this.dist * Math.sin(this.phi), this.target[2] + this.dist * cp * Math.cos(this.theta)]; }
  view() { if (this.mode === '2d') return M4.lookAt([this.center[0], this.center[1], 2000], [this.center[0], this.center[1], 0], [0, 1, 0]); return M4.lookAt(this.eye(), this.target, [0, 1, 0]); }
  proj(zo) { if (this.mode === '2d') { const hw = this.w / 2 / this.zoom, hh = this.h / 2 / this.zoom; return M4.ortho(-hw, hw, -hh, hh, 1, 6000, zo); } return M4.perspective(this.fov, this.w / Math.max(1, this.h), 1, 100000, zo); }
  viewProj(zo) { return M4.multiply(this.proj(zo), this.view()); }
  worldPerPixel(viewZ) { return this.mode === '2d' ? 1 / this.zoom : 2 * Math.abs(viewZ) * Math.tan(this.fov / 2) / this.h; }
  serialize() { return this.mode === '2d' ? { mode: '2d', center: [...this.center], zoom: this.zoom } : { mode: '3d', target: [...this.target], theta: this.theta, phi: this.phi, distance: this.dist }; }
  fit(bounds, pad = 1.15) {
    if (!bounds) return; const cx = (bounds.min[0] + bounds.max[0]) / 2, cy = (bounds.min[1] + bounds.max[1]) / 2, cz = (bounds.min[2] + bounds.max[2]) / 2;
    const r = Math.max(10, Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]) / 2) * pad;
    if (this.mode === '2d') { this.center = [cx, cy]; const ext = Math.max(bounds.max[0] - bounds.min[0], (bounds.max[1] - bounds.min[1]) * this.w / this.h, 20) * pad; this.zoom = this.w / ext; }
    else { this.target = [cx, cy, cz]; this.dist = r / Math.sin(Math.min(this.fov, this.fov * this.w / this.h) / 2); }
  }
}

// ---------------------------------------------------------------- scene buffers
const NODE_STRIDE = 9, EDGE_STRIDE = 7, ARROW_STRIDE = 11;
class Scene {
  constructor() { this.ids = []; this.index = new Map(); this.n = 0; this.m = 0; this.pos = new Float32Array(0); this.vel = new Float32Array(0); this.size = new Float32Array(0); this.color = new Float32Array(0); this.flag = new Float32Array(0); this.names = []; this.labelOf = []; this.degree = new Int32Array(0); this.edges = []; this.inst = new Float32Array(0); this.edgeVerts = new Float32Array(0); this.arrowInst = new Float32Array(0); this.posMap = new Map(); this.fixed = new Set(); this.rnd = GraphEngine.mulberry32(11); this.dirty = true; this.version = 0; }
  rebuild(store, visibleNodeIds, visibleRelIds, style) {
    const ids = visibleNodeIds ? [...visibleNodeIds].filter(id => store.nodes.has(id)) : [...store.nodes.keys()];
    this.ids = ids; this.n = ids.length; this.index = new Map(ids.map((id, i) => [id, i]));
    this.pos = new Float32Array(this.n * 3); this.vel = new Float32Array(this.n * 3); this.size = new Float32Array(this.n); this.color = new Float32Array(this.n * 4); this.flag = new Float32Array(this.n); this.degree = new Int32Array(this.n); this.names = new Array(this.n); this.labelOf = new Array(this.n);
    const spread = 40 + 12 * Math.sqrt(this.n);
    for (let i = 0; i < this.n; i++) {
      const id = ids[i]; let p = this.posMap.get(id);
      if (!p) {
        p = new Float32Array([(this.rnd() - 0.5) * spread, (this.rnd() - 0.5) * spread, (this.rnd() - 0.5) * spread * (style.dims === 2 ? 0 : 1)]);
        for (const [, other] of store.adjacent(store.nodes.get(id), 'both')) { const q = this.posMap.get(other.id); if (q) { p[0] = q[0] + (this.rnd() - 0.5) * 30; p[1] = q[1] + (this.rnd() - 0.5) * 30; p[2] = style.dims === 2 ? 0 : q[2] + (this.rnd() - 0.5) * 30; break; } }
        this.posMap.set(id, p);
      }
      this.pos[i * 3] = p[0]; this.pos[i * 3 + 1] = p[1]; this.pos[i * 3 + 2] = p[2];
      const node = store.nodes.get(id); this.degree[i] = store.degree(id); this.names[i] = style.nameOf(node); this.labelOf[i] = [...node.labels][0] || '';
    }
    this.edges = [];
    const relIter = visibleRelIds ? [...visibleRelIds].map(id => store.rels.get(id)).filter(Boolean) : store.rels.values();
    for (const r of relIter) { const a = this.index.get(r.start), b = this.index.get(r.end); if (a === undefined || b === undefined) continue; this.edges.push({ id: r.id, a, b, type: r.type }); }
    this.m = this.edges.length; this.inst = new Float32Array(this.n * NODE_STRIDE); this.edgeVerts = new Float32Array(this.m * 2 * EDGE_STRIDE); this.arrowInst = new Float32Array(this.m * ARROW_STRIDE);
    this.restyle(store, style); this.dirty = true;
  }
  restyle(store, style) {
    for (let i = 0; i < this.n; i++) { const node = store.nodes.get(this.ids[i]); const [r, g, b] = style.colorOf(node, this.labelOf[i]); this.color[i * 4] = r; this.color[i * 4 + 1] = g; this.color[i * 4 + 2] = b; this.color[i * 4 + 3] = 1; this.size[i] = style.sizeOf(node, this.degree[i]); }
    this.dirty = true;
  }
  setSelection(selected, hovered) {
    for (let i = 0; i < this.n; i++) this.flag[i] = selected.has(this.ids[i]) ? 1 : 0;
    if (hovered >= 0 && hovered < this.n) this.flag[hovered] = Math.max(this.flag[hovered], 0.6);
    this.dirty = true;
  }
  bounds(indices) { if (!this.n) return null; const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]; const list = indices || null; const count = list ? list.length : this.n; if (!count) return null; for (let k = 0; k < count; k++) { const i = list ? list[k] : k; for (let d = 0; d < 3; d++) { const v = this.pos[i * 3 + d]; if (v < min[d]) min[d] = v; if (v > max[d]) max[d] = v; } } return { min, max }; }
  savePositions() { for (let i = 0; i < this.n; i++) { const p = this.posMap.get(this.ids[i]); p[0] = this.pos[i * 3]; p[1] = this.pos[i * 3 + 1]; p[2] = this.pos[i * 3 + 2]; } }
  writeBuffers(edgeStyle, selected) {
    const inst = this.inst, pos = this.pos;
    for (let i = 0; i < this.n; i++) { const o = i * NODE_STRIDE; inst[o] = pos[i * 3]; inst[o + 1] = pos[i * 3 + 1]; inst[o + 2] = pos[i * 3 + 2]; inst[o + 3] = this.size[i]; inst[o + 4] = this.color[i * 4]; inst[o + 5] = this.color[i * 4 + 1]; inst[o + 6] = this.color[i * 4 + 2]; inst[o + 7] = this.color[i * 4 + 3]; inst[o + 8] = this.flag[i]; }
    const ev = this.edgeVerts; const [br, bg, bb, ba] = edgeStyle.base, [hr, hg, hb, ha] = edgeStyle.hi; const hasSel = selected && selected.size;
    for (let k = 0; k < this.m; k++) {
      const e = this.edges[k]; const hi = hasSel && (this.flag[e.a] === 1 || this.flag[e.b] === 1 || selected.has(-e.id - 1));
      const a = e.a * 3, b = e.b * 3, o = k * 2 * EDGE_STRIDE;
      ev[o] = pos[a]; ev[o + 1] = pos[a + 1]; ev[o + 2] = pos[a + 2]; ev[o + 7] = pos[b]; ev[o + 8] = pos[b + 1]; ev[o + 9] = pos[b + 2];
      const r = hi ? hr : br, g = hi ? hg : bg, bl = hi ? hb : bb, al = hi ? ha : (hasSel ? ba * 0.45 : ba);
      ev[o + 3] = r; ev[o + 4] = g; ev[o + 5] = bl; ev[o + 6] = al; ev[o + 10] = r; ev[o + 11] = g; ev[o + 12] = bl; ev[o + 13] = al;
      const q = k * ARROW_STRIDE, ar = this.arrowInst; ar[q] = pos[a]; ar[q + 1] = pos[a + 1]; ar[q + 2] = pos[a + 2]; ar[q + 3] = pos[b]; ar[q + 4] = pos[b + 1]; ar[q + 5] = pos[b + 2]; ar[q + 6] = r; ar[q + 7] = g; ar[q + 8] = bl; ar[q + 9] = Math.min(1, al + 0.35); ar[q + 10] = this.size[e.b];
    }
    this.dirty = false; this.version++;
  }
}

// ---------------------------------------------------------------- shaders
const GLSL_NODE_VS = `#version 300 es
precision highp float;
uniform mat4 uView, uProj;
layout(location=0) in vec3 iPos; layout(location=1) in float iSize; layout(location=2) in vec4 iCol; layout(location=3) in float iFlag;
out vec2 vUv; out vec4 vCol; out float vFlag;
const vec2 C[4] = vec2[4](vec2(-1.,-1.), vec2(1.,-1.), vec2(-1.,1.), vec2(1.,1.));
void main(){ vec2 c = C[gl_VertexID]; vec4 vp = uView * vec4(iPos, 1.0); vp.xy += c * iSize; gl_Position = uProj * vp; vUv = c; vCol = iCol; vFlag = iFlag; }`;
const GLSL_NODE_FS = `#version 300 es
precision highp float;
in vec2 vUv; in vec4 vCol; in float vFlag; uniform vec3 uLight; uniform vec4 uHi; out vec4 o;
void main(){ float d = length(vUv); if (d > 1.0) discard; vec3 n = vec3(vUv, sqrt(max(0.0, 1.0 - d*d))); vec3 L = normalize(uLight);
  float l = 0.42 + 0.58 * max(dot(n, L), 0.0); vec3 c = vCol.rgb * l + vec3(0.10) * pow(max(dot(n, normalize(L + vec3(0.,0.,1.))), 0.0), 28.0);
  if (vFlag > 0.9 && d > 0.74) c = uHi.rgb; else if (vFlag > 0.5 && d > 0.84) c = mix(c, uHi.rgb, 0.6);
  float a = vCol.a * (1.0 - smoothstep(0.9, 1.0, d)); o = vec4(c * a, a); }`;
const GLSL_EDGE_VS = `#version 300 es
precision highp float;
uniform mat4 uView, uProj; layout(location=0) in vec3 iPos; layout(location=1) in vec4 iCol; out vec4 vCol;
void main(){ gl_Position = uProj * uView * vec4(iPos, 1.0); vCol = iCol; }`;
const GLSL_ARROW_VS = `#version 300 es
precision highp float;
uniform mat4 uView, uProj; uniform vec2 uViewport;
layout(location=0) in vec3 iA; layout(location=1) in vec3 iB; layout(location=2) in vec4 iCol; layout(location=3) in float iSize;
out vec4 vCol;
void main(){ vec4 ca = uProj * uView * vec4(iA, 1.0); vec4 cb = uProj * uView * vec4(iB, 1.0); vCol = iCol;
  if (ca.w <= 0.001 || cb.w <= 0.001) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
  vec2 hv = uViewport * 0.5; vec2 pa = ca.xy / ca.w * hv; vec2 pb = cb.xy / cb.w * hv;
  float rpx = iSize * uProj[1][1] * hv.y / cb.w; vec2 d = pb - pa; float len = length(d);
  if (len < rpx + 10.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
  vec2 dir = d / len; vec2 nrm = vec2(-dir.y, dir.x); vec2 tip = pb - dir * (rpx + 1.0); vec2 base = tip - dir * 9.0;
  vec2 p = gl_VertexID == 0 ? tip : (gl_VertexID == 1 ? base + nrm * 3.5 : base - nrm * 3.5);
  gl_Position = vec4(p / hv * cb.w, cb.z, cb.w); }`;
const GLSL_EDGE_FS = `#version 300 es
precision highp float; in vec4 vCol; out vec4 o; void main(){ o = vec4(vCol.rgb * vCol.a, vCol.a); }`;
const WGSL = `
struct U { view: mat4x4<f32>, proj: mat4x4<f32>, light: vec4<f32>, hi: vec4<f32> };
@group(0) @binding(0) var<uniform> u: U;
struct NodeOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32>, @location(1) col: vec4<f32>, @location(2) flag: f32 };
@vertex fn vsNode(@builtin(vertex_index) vi: u32, @location(0) ipos: vec3<f32>, @location(1) isize: f32, @location(2) icol: vec4<f32>, @location(3) iflag: f32) -> NodeOut {
  var corners = array<vec2<f32>, 4>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, 1.0));
  let c = corners[vi];
  var vp = u.view * vec4<f32>(ipos, 1.0);
  vp = vec4<f32>(vp.xy + c * isize, vp.z, vp.w);
  var o: NodeOut; o.pos = u.proj * vp; o.uv = c; o.col = icol; o.flag = iflag; return o;
}
@fragment fn fsNode(i: NodeOut) -> @location(0) vec4<f32> {
  let d = length(i.uv);
  if (d > 1.0) { discard; }
  let n = vec3<f32>(i.uv, sqrt(max(0.0, 1.0 - d * d)));
  let L = normalize(u.light.xyz);
  let l = 0.42 + 0.58 * max(dot(n, L), 0.0);
  var c = i.col.rgb * l + vec3<f32>(0.10) * pow(max(dot(n, normalize(L + vec3<f32>(0.0, 0.0, 1.0))), 0.0), 28.0);
  if (i.flag > 0.9 && d > 0.74) { c = u.hi.rgb; } else if (i.flag > 0.5 && d > 0.84) { c = mix(c, u.hi.rgb, 0.6); }
  let a = i.col.a * (1.0 - smoothstep(0.9, 1.0, d));
  return vec4<f32>(c * a, a);
}
struct EdgeOut { @builtin(position) pos: vec4<f32>, @location(0) col: vec4<f32> };
@vertex fn vsEdge(@location(0) p: vec3<f32>, @location(1) col: vec4<f32>) -> EdgeOut { var o: EdgeOut; o.pos = u.proj * u.view * vec4<f32>(p, 1.0); o.col = col; return o; }
@fragment fn fsEdge(i: EdgeOut) -> @location(0) vec4<f32> { return vec4<f32>(i.col.rgb * i.col.a, i.col.a); }
@vertex fn vsArrow(@builtin(vertex_index) vi: u32, @location(0) a: vec3<f32>, @location(1) b: vec3<f32>, @location(2) col: vec4<f32>, @location(3) tsize: f32) -> EdgeOut {
  var o: EdgeOut; o.col = col;
  let ca = u.proj * u.view * vec4<f32>(a, 1.0); let cb = u.proj * u.view * vec4<f32>(b, 1.0);
  if (ca.w <= 0.001 || cb.w <= 0.001) { o.pos = vec4<f32>(0.0, 0.0, 2.0, 1.0); return o; }
  let hv = vec2<f32>(u.light.w, u.hi.w) * 0.5; let pa = ca.xy / ca.w * hv; let pb = cb.xy / cb.w * hv;
  let rpx = tsize * u.proj[1][1] * hv.y / cb.w; let d = pb - pa; let len = length(d);
  if (len < rpx + 10.0) { o.pos = vec4<f32>(0.0, 0.0, 2.0, 1.0); return o; }
  let dir = d / len; let nrm = vec2<f32>(-dir.y, dir.x); let tip = pb - dir * (rpx + 1.0); let base = tip - dir * 9.0;
  var p = tip; if (vi == 1u) { p = base + nrm * 3.5; } else if (vi == 2u) { p = base - nrm * 3.5; }
  o.pos = vec4<f32>(p / hv * cb.w, cb.z, cb.w); return o;
}`;

// ---------------------------------------------------------------- WebGL2 backend
class GL2Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL2 is not available in this browser');
    this.kind = 'webgl2'; this.canvas = canvas; this.gl = gl;
    const compile = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader: ' + gl.getShaderInfoLog(s)); return s; };
    const link = (vs, fs) => { const p = gl.createProgram(); gl.attachShader(p, compile(gl.VERTEX_SHADER, vs)); gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Program: ' + gl.getProgramInfoLog(p)); return p; };
    this.nodeProg = link(GLSL_NODE_VS, GLSL_NODE_FS); this.edgeProg = link(GLSL_EDGE_VS, GLSL_EDGE_FS); this.arrowProg = link(GLSL_ARROW_VS, GLSL_EDGE_FS);
    this.au = { view: gl.getUniformLocation(this.arrowProg, 'uView'), proj: gl.getUniformLocation(this.arrowProg, 'uProj'), vp: gl.getUniformLocation(this.arrowProg, 'uViewport') };
    this.nu = { view: gl.getUniformLocation(this.nodeProg, 'uView'), proj: gl.getUniformLocation(this.nodeProg, 'uProj'), light: gl.getUniformLocation(this.nodeProg, 'uLight'), hi: gl.getUniformLocation(this.nodeProg, 'uHi') };
    this.eu = { view: gl.getUniformLocation(this.edgeProg, 'uView'), proj: gl.getUniformLocation(this.edgeProg, 'uProj') };
    this.nodeVao = gl.createVertexArray(); this.nodeBuf = gl.createBuffer(); gl.bindVertexArray(this.nodeVao); gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeBuf);
    const st = NODE_STRIDE * 4; [[0, 3, 0], [1, 1, 12], [2, 4, 16], [3, 1, 32]].forEach(([loc, size, off]) => { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, st, off); gl.vertexAttribDivisor(loc, 1); });
    this.edgeVao = gl.createVertexArray(); this.edgeBuf = gl.createBuffer(); gl.bindVertexArray(this.edgeVao); gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuf);
    const es = EDGE_STRIDE * 4; gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, es, 0); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, es, 12);
    this.arrowVao = gl.createVertexArray(); this.arrowBuf = gl.createBuffer(); gl.bindVertexArray(this.arrowVao); gl.bindBuffer(gl.ARRAY_BUFFER, this.arrowBuf);
    const as = ARROW_STRIDE * 4; [[0, 3, 0], [1, 3, 12], [2, 4, 24], [3, 1, 40]].forEach(([loc, size, off]) => { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, as, off); gl.vertexAttribDivisor(loc, 1); });
    gl.bindVertexArray(null);
  }
  resize(w, h) { this.canvas.width = w; this.canvas.height = h; this.gl.viewport(0, 0, w, h); }
  render(scene, cam, opts) {
    const up = this.sceneRef !== scene || this.ver !== scene.version; this.sceneRef = scene; this.ver = scene.version;
    const gl = this.gl; const [cr, cg, cb] = opts.clear;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height); gl.clearColor(cr, cg, cb, 1); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const view = cam.view(), proj = cam.proj(false);
    if (scene.m) { gl.useProgram(this.edgeProg); gl.uniformMatrix4fv(this.eu.view, false, view); gl.uniformMatrix4fv(this.eu.proj, false, proj); gl.bindVertexArray(this.edgeVao); if (up) { gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuf); gl.bufferData(gl.ARRAY_BUFFER, scene.edgeVerts, gl.DYNAMIC_DRAW); } gl.drawArrays(gl.LINES, 0, scene.m * 2); }
    if (scene.m && opts.arrows !== false) { gl.useProgram(this.arrowProg); gl.uniformMatrix4fv(this.au.view, false, view); gl.uniformMatrix4fv(this.au.proj, false, proj); gl.uniform2f(this.au.vp, cam.w, cam.h); gl.bindVertexArray(this.arrowVao); if (up) { gl.bindBuffer(gl.ARRAY_BUFFER, this.arrowBuf); gl.bufferData(gl.ARRAY_BUFFER, scene.arrowInst, gl.DYNAMIC_DRAW); } gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, scene.m); }
    if (scene.n) { gl.useProgram(this.nodeProg); gl.uniformMatrix4fv(this.nu.view, false, view); gl.uniformMatrix4fv(this.nu.proj, false, proj); gl.uniform3fv(this.nu.light, opts.light); gl.uniform4fv(this.nu.hi, opts.hi); gl.bindVertexArray(this.nodeVao); if (up) { gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeBuf); gl.bufferData(gl.ARRAY_BUFFER, scene.inst, gl.DYNAMIC_DRAW); } gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, scene.n); }
    gl.bindVertexArray(null);
  }
  destroy() { const ext = this.gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); }
}

// ---------------------------------------------------------------- WebGPU backend
class GPURenderer {
  static async create(canvas, opts = {}) {
    if (!navigator.gpu) throw new Error('WebGPU is not available in this browser');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); if (!adapter) throw new Error('No WebGPU adapter');
    const device = await adapter.requestDevice(); const ctx = canvas.getContext('webgpu'); if (!ctx) throw new Error('No WebGPU canvas context');
    const format = navigator.gpu.getPreferredCanvasFormat(); ctx.configure({ device, format, alphaMode: 'opaque' });
    const r = new GPURenderer(canvas, device, ctx, format, adapter);
    device.lost.then(info => { r.lost = true; if (!r.destroyed && opts.onLost) opts.onLost(info); });
    return r;
  }
  constructor(canvas, device, ctx, format, adapter) {
    this.kind = 'webgpu'; this.canvas = canvas; this.device = device; this.ctx = ctx; this.format = format; this.adapter = adapter; this.samples = 4; this.lost = false;
    const module = device.createShaderModule({ code: WGSL });
    this.ubuf = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const bgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
    this.bg = device.createBindGroup({ layout: bgl, entries: [{ binding: 0, resource: { buffer: this.ubuf } }] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    const blend = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } };
    const depthStencil = { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less-equal' };
    this.nodePipe = device.createRenderPipeline({ layout, vertex: { module, entryPoint: 'vsNode', buffers: [{ arrayStride: NODE_STRIDE * 4, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32' }, { shaderLocation: 2, offset: 16, format: 'float32x4' }, { shaderLocation: 3, offset: 32, format: 'float32' }] }] }, fragment: { module, entryPoint: 'fsNode', targets: [{ format, blend }] }, primitive: { topology: 'triangle-strip' }, depthStencil, multisample: { count: this.samples } });
    this.edgePipe = device.createRenderPipeline({ layout, vertex: { module, entryPoint: 'vsEdge', buffers: [{ arrayStride: EDGE_STRIDE * 4, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x4' }] }] }, fragment: { module, entryPoint: 'fsEdge', targets: [{ format, blend }] }, primitive: { topology: 'line-list' }, depthStencil, multisample: { count: this.samples } });
    this.arrowPipe = device.createRenderPipeline({ layout, vertex: { module, entryPoint: 'vsArrow', buffers: [{ arrayStride: ARROW_STRIDE * 4, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }, { shaderLocation: 2, offset: 24, format: 'float32x4' }, { shaderLocation: 3, offset: 40, format: 'float32' }] }] }, fragment: { module, entryPoint: 'fsEdge', targets: [{ format, blend }] }, primitive: { topology: 'triangle-list' }, depthStencil, multisample: { count: this.samples } });
    this.nodeBuf = null; this.nodeCap = 0; this.edgeBuf = null; this.edgeCap = 0; this.arrowBuf = null; this.arrowCap = 0; this.uarr = new Float32Array(40);
  }
  resize(w, h) {
    this.canvas.width = w; this.canvas.height = h;
    if (this.msaa) this.msaa.destroy(); if (this.depth) this.depth.destroy();
    this.msaa = this.device.createTexture({ size: [w, h], format: this.format, sampleCount: this.samples, usage: GPUTextureUsage.RENDER_ATTACHMENT });
    this.depth = this.device.createTexture({ size: [w, h], format: 'depth24plus', sampleCount: this.samples, usage: GPUTextureUsage.RENDER_ATTACHMENT });
    this.msaaView = this.msaa.createView(); this.depthView = this.depth.createView();
  }
  _ensure(which, bytes) {
    const capKey = which + 'Cap', bufKey = which + 'Buf'; if (bytes <= this[capKey]) return this[bufKey];
    const size = Math.max(256, Math.ceil(bytes * 1.5 / 256) * 256); const buf = this.device.createBuffer({ size, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    if (this[bufKey]) this[bufKey].destroy(); this[bufKey] = buf; this[capKey] = size; return buf;
  }
  render(scene, cam, opts) {
    if (this.lost) return; const dev = this.device;
    if (!this.msaaView || this.msaa.width !== this.canvas.width || this.msaa.height !== this.canvas.height) this.resize(this.canvas.width, this.canvas.height);
    const u = this.uarr; u.set(cam.view(), 0); u.set(cam.proj(true), 16); u.set(opts.light, 32); u[35] = cam.w; u.set(opts.hi, 36); u[39] = cam.h; dev.queue.writeBuffer(this.ubuf, 0, u);
    const up = this.sceneRef !== scene || this.ver !== scene.version; this.sceneRef = scene; this.ver = scene.version;
    let nodeBuf = this.nodeBuf, edgeBuf = this.edgeBuf, arrowBuf = this.arrowBuf;
    if (up && scene.n) { nodeBuf = this._ensure('node', scene.inst.byteLength); dev.queue.writeBuffer(nodeBuf, 0, scene.inst); }
    if (up && scene.m) { edgeBuf = this._ensure('edge', scene.edgeVerts.byteLength); dev.queue.writeBuffer(edgeBuf, 0, scene.edgeVerts); arrowBuf = this._ensure('arrow', scene.arrowInst.byteLength); dev.queue.writeBuffer(arrowBuf, 0, scene.arrowInst); }
    const enc = dev.createCommandEncoder(); const [r, g, b] = opts.clear;
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: this.msaaView, resolveTarget: this.ctx.getCurrentTexture().createView(), clearValue: { r, g, b, a: 1 }, loadOp: 'clear', storeOp: 'discard' }], depthStencilAttachment: { view: this.depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' } });
    if (scene.m) { pass.setPipeline(this.edgePipe); pass.setBindGroup(0, this.bg); pass.setVertexBuffer(0, edgeBuf); pass.draw(scene.m * 2); }
    if (scene.m && opts.arrows !== false) { pass.setPipeline(this.arrowPipe); pass.setBindGroup(0, this.bg); pass.setVertexBuffer(0, arrowBuf); pass.draw(3, scene.m); }
    if (scene.n) { pass.setPipeline(this.nodePipe); pass.setBindGroup(0, this.bg); pass.setVertexBuffer(0, nodeBuf); pass.draw(4, scene.n); }
    pass.end(); dev.queue.submit([enc.finish()]);
  }
  destroy() { this.destroyed = true; this.lost = true; try { this.ctx.unconfigure(); this.device.destroy(); } catch (e) { /* ignore */ } }
}

// ---------------------------------------------------------------- projection helpers
function projectAll(scene, cam) {
  const vp = cam.viewProj(false), proj = cam.proj(false); const w = cam.w, h = cam.h; const out = new Float32Array(scene.n * 4); const f = proj[5] * h / 2;
  for (let i = 0; i < scene.n; i++) {
    const p = M4.transform(vp, scene.pos[i * 3], scene.pos[i * 3 + 1], scene.pos[i * 3 + 2]); const o = i * 4;
    if (p[3] <= 0.001) { out[o + 3] = -1; continue; }
    out[o] = (p[0] / p[3] + 1) / 2 * w; out[o + 1] = (1 - p[1] / p[3]) / 2 * h; out[o + 2] = scene.size[i] * f / p[3]; out[o + 3] = p[3];
  }
  return out;
}
function pick(scene, cam, sx, sy) {
  const pr = projectAll(scene, cam); let best = -1, bestW = Infinity;
  for (let i = 0; i < scene.n; i++) { const o = i * 4; if (pr[o + 3] < 0) continue; const r = pr[o + 2] + 3; const dx = pr[o] - sx, dy = pr[o + 1] - sy; if (dx * dx + dy * dy <= r * r && pr[o + 3] < bestW) { best = i; bestW = pr[o + 3]; } }
  return best;
}

function pickEdge(scene, cam, sx, sy, tol = 6) {
  if (!scene.m) return -1; const pr = projectAll(scene, cam); let best = -1, bd = tol * tol;
  for (let k = 0; k < scene.m; k++) {
    const e = scene.edges[k]; const a = e.a * 4, b = e.b * 4; if (pr[a + 3] < 0 || pr[b + 3] < 0) continue;
    const ax = pr[a], ay = pr[a + 1], bx = pr[b], by = pr[b + 1]; const dx = bx - ax, dy = by - ay; const l2 = dx * dx + dy * dy; if (l2 < 1) continue;
    let t = ((sx - ax) * dx + (sy - ay) * dy) / l2; t = Math.max(0.1, Math.min(0.9, t)); const px = ax + t * dx - sx, py = ay + t * dy - sy; const d2 = px * px + py * py;
    if (d2 < bd) { bd = d2; best = k; }
  }
  return best;
}
// ---------------------------------------------------------------- labels overlay
function drawLabels(ctx, scene, cam, opts) {
  const w = cam.w, h = cam.h; ctx.clearRect(0, 0, w, h); if (!scene.n) return;
  const pr = projectAll(scene, cam); const cand = [];
  for (let i = 0; i < scene.n; i++) { const o = i * 4; if (pr[o + 3] < 0) continue; const x = pr[o], y = pr[o + 1], r = pr[o + 2]; if (x < -40 || y < -40 || x > w + 40 || y > h + 40) continue; const pri = (scene.flag[i] >= 1 ? 1e6 : scene.flag[i] > 0.5 ? 1e5 : 0) + r * 10 + scene.degree[i]; if (scene.flag[i] > 0.5 || r >= opts.minRadius) cand.push([pri, i, x, y, r]); }
  cand.sort((a, b) => b[0] - a[0]);
  ctx.font = `${opts.fontSize}px ${opts.font}`; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.lineJoin = 'round';
  const taken = []; let drawn = 0;
  for (const [, i, x, y, r] of cand) {
    if (drawn >= opts.max) break; const name = scene.names[i]; if (!name) continue; const tw = ctx.measureText(name).width; const ty = y + r + 3; const box = [x - tw / 2 - 2, ty - 1, x + tw / 2 + 2, ty + opts.fontSize + 2];
    if (scene.flag[i] < 0.5 && taken.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue; taken.push(box); drawn++;
    ctx.lineWidth = 3; ctx.strokeStyle = opts.halo; ctx.strokeText(name, x, ty); ctx.fillStyle = scene.flag[i] >= 1 ? opts.hiColor : opts.color; ctx.fillText(name, x, ty);
  }
  if (!opts.selection || !opts.selection.size) return;
  ctx.font = `${opts.fontSize - 1}px ${opts.monoFont || opts.font}`; ctx.textBaseline = 'middle'; let edgeLabels = 0;
  for (let k = 0; k < scene.m && edgeLabels < 80; k++) {
    const e = scene.edges[k]; const relSelected = opts.selection.has(-e.id - 1); if (!relSelected && !(scene.flag[e.a] >= 1 || scene.flag[e.b] >= 1)) continue;
    const a = e.a * 4, b = e.b * 4; if (pr[a + 3] < 0 || pr[b + 3] < 0) continue; const mx = (pr[a] + pr[b]) / 2, my = (pr[a + 1] + pr[b + 1]) / 2;
    if (mx < 0 || my < 0 || mx > w || my > h || Math.hypot(pr[a] - pr[b], pr[a + 1] - pr[b + 1]) < 46) continue;
    ctx.lineWidth = 3; ctx.strokeStyle = opts.halo; ctx.strokeText(e.type, mx, my); ctx.fillStyle = relSelected ? opts.hiColor : opts.color; ctx.fillText(e.type, mx, my); edgeLabels++;
  }
}

// ---------------------------------------------------------------- layouts
function buildOctree(pos, n) {
  let minx = Infinity, miny = Infinity, minz = Infinity, maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  for (let i = 0; i < n; i++) { const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; if (z < minz) minz = z; if (z > maxz) maxz = z; }
  const size = Math.max(maxx - minx, maxy - miny, maxz - minz, 1) * 1.001;
  const mk = (x, y, z, s) => ({ x, y, z, s, mass: 0, cx: 0, cy: 0, cz: 0, ch: null, i: -1 });
  const root = mk(minx, miny, minz, size);
  const insert = (node, i, depth) => {
    for (;;) {
      if (node.ch === null) {
        if (node.i === -1) { node.i = i; return; }
        if (depth > 24) { node.mass += 1; return; }
        const j = node.i; node.i = -1; node.ch = new Array(8).fill(null); insert(node, j, depth); // fallthrough to insert i
      }
      const hs = node.s / 2; const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2];
      const ox = px >= node.x + hs ? 1 : 0, oy = py >= node.y + hs ? 1 : 0, oz = pz >= node.z + hs ? 1 : 0; const k = ox + oy * 2 + oz * 4;
      if (!node.ch[k]) node.ch[k] = mk(node.x + ox * hs, node.y + oy * hs, node.z + oz * hs, hs);
      node = node.ch[k]; depth++;
    }
  };
  for (let i = 0; i < n; i++) insert(root, i, 0);
  const accumulate = node => {
    if (node.ch === null) { if (node.i >= 0) { const m = node.mass + 1; node.cx = pos[node.i * 3]; node.cy = pos[node.i * 3 + 1]; node.cz = pos[node.i * 3 + 2]; node.mass = m; } return; }
    let m = 0, cx = 0, cy = 0, cz = 0; for (const c of node.ch) if (c) { accumulate(c); m += c.mass; cx += c.cx * c.mass; cy += c.cy * c.mass; cz += c.cz * c.mass; }
    node.mass = m; if (m) { node.cx = cx / m; node.cy = cy / m; node.cz = cz / m; }
  };
  accumulate(root); return root;
}
class ForceLayout {
  constructor(scene, opts = {}) { this.scene = scene; this.dims = opts.dims || 3; this.alpha = 1; this.alphaMin = 0.001; this.alphaDecay = 1 - Math.pow(0.001, 1 / 300); this.velocityDecay = 0.4; this.strength = opts.strength || -160; this.linkDistance = opts.linkDistance || 55; this.gravity = opts.gravity == null ? 0.03 : opts.gravity; this.theta2 = 0.81; this.running = false; this.linkCounts = null; }
  start(alpha = 1) { this.alpha = alpha; this.running = true; this._prep(); }
  reheat(alpha = 0.3) { if (this.alpha < alpha) this.alpha = alpha; this.running = true; if (!this.linkCounts || this.linkCounts.length !== this.scene.n) this._prep(); }
  stop() { this.running = false; }
  _prep() { const s = this.scene; this.linkCounts = new Int32Array(s.n); for (const e of s.edges) { this.linkCounts[e.a]++; this.linkCounts[e.b]++; } }
  tick() {
    const s = this.scene, n = s.n, pos = s.pos, vel = s.vel; if (!n) { this.running = false; return; }
    this.alpha += (0 - this.alpha) * this.alphaDecay; const alpha = this.alpha; if (alpha < this.alphaMin) { this.running = false; return; }
    const tree = buildOctree(pos, n); const strength = this.strength, theta2 = this.theta2; const stack = [];
    for (let i = 0; i < n; i++) {
      const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2]; let fx = 0, fy = 0, fz = 0; stack.length = 0; stack.push(tree);
      while (stack.length) {
        const c = stack.pop(); if (!c.mass) continue;
        let dx = c.cx - px, dy = c.cy - py, dz = c.cz - pz; let l = dx * dx + dy * dy + dz * dz;
        if (c.ch !== null && c.s * c.s / l >= theta2) { for (const k of c.ch) if (k) stack.push(k); continue; }
        if (c.ch === null && c.i === i) continue;
        if (l < 1) { dx = (Math.random() - 0.5) * 1e-2; dy = (Math.random() - 0.5) * 1e-2; dz = this.dims === 3 ? (Math.random() - 0.5) * 1e-2 : 0; l = 1; }
        const w = strength * c.mass * alpha / l; fx += dx * w; fy += dy * w; if (this.dims === 3) fz += dz * w;
      }
      vel[i * 3] += fx; vel[i * 3 + 1] += fy; vel[i * 3 + 2] += fz;
    }
    const lc = this.linkCounts, ld = this.linkDistance;
    for (const e of s.edges) {
      const a = e.a * 3, b = e.b * 3; let dx = pos[b] + vel[b] - pos[a] - vel[a], dy = pos[b + 1] + vel[b + 1] - pos[a + 1] - vel[a + 1], dz = pos[b + 2] + vel[b + 2] - pos[a + 2] - vel[a + 2];
      let l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6; const st = 1 / Math.min(lc[e.a], lc[e.b]); l = (l - ld) / l * alpha * st; dx *= l; dy *= l; dz *= l;
      const bias = lc[e.a] / (lc[e.a] + lc[e.b]);
      vel[b] -= dx * bias; vel[b + 1] -= dy * bias; vel[b + 2] -= dz * bias; vel[a] += dx * (1 - bias); vel[a + 1] += dy * (1 - bias); vel[a + 2] += dz * (1 - bias);
    }
    const g = this.gravity * alpha, vd = 1 - this.velocityDecay, ids = s.ids, fixed = s.fixed;
    for (let i = 0; i < n; i++) {
      const o = i * 3; if (fixed.has(ids[i])) { vel[o] = vel[o + 1] = vel[o + 2] = 0; continue; }
      vel[o] -= pos[o] * g; vel[o + 1] -= pos[o + 1] * g; if (this.dims === 3) vel[o + 2] -= pos[o + 2] * g; else { vel[o + 2] = 0; pos[o + 2] = 0; }
      pos[o] += vel[o] *= vd; pos[o + 1] += vel[o + 1] *= vd; pos[o + 2] += vel[o + 2] *= vd;
    }
    s.dirty = true;
  }
}
function fibSphere(k, n, r) { const y = n > 1 ? 1 - (k / (n - 1)) * 2 : 0; const rad = Math.sqrt(1 - y * y); const th = k * 2.399963; return [Math.cos(th) * rad * r, y * r, Math.sin(th) * rad * r]; }
const instantLayouts = {
  grid(scene, { dims, spacing }) {
    const n = scene.n; if (dims === 2) { const cols = Math.ceil(Math.sqrt(n)); for (let i = 0; i < n; i++) { scene.pos[i * 3] = (i % cols - (cols - 1) / 2) * spacing; scene.pos[i * 3 + 1] = -(Math.floor(i / cols) - (Math.ceil(n / cols) - 1) / 2) * spacing; scene.pos[i * 3 + 2] = 0; } }
    else { const side = Math.ceil(Math.cbrt(n)); for (let i = 0; i < n; i++) { const x = i % side, y = Math.floor(i / side) % side, z = Math.floor(i / (side * side)); scene.pos[i * 3] = (x - (side - 1) / 2) * spacing; scene.pos[i * 3 + 1] = (y - (side - 1) / 2) * spacing; scene.pos[i * 3 + 2] = (z - (side - 1) / 2) * spacing; } }
  },
  circle(scene, { dims, spacing }) { const n = scene.n; const r = Math.max(spacing, n * spacing / (2 * Math.PI)); for (let i = 0; i < n; i++) { if (dims === 2) { const a = i / n * Math.PI * 2; scene.pos[i * 3] = Math.cos(a) * r; scene.pos[i * 3 + 1] = Math.sin(a) * r; scene.pos[i * 3 + 2] = 0; } else { const p = fibSphere(i, n, Math.max(spacing, Math.sqrt(n) * spacing * 0.6)); scene.pos[i * 3] = p[0]; scene.pos[i * 3 + 1] = p[1]; scene.pos[i * 3 + 2] = p[2]; } } },
  random(scene, { dims, spacing }) { const spread = spacing * Math.sqrt(scene.n) * 1.5; for (let i = 0; i < scene.n; i++) { scene.pos[i * 3] = (scene.rnd() - 0.5) * spread; scene.pos[i * 3 + 1] = (scene.rnd() - 0.5) * spread; scene.pos[i * 3 + 2] = dims === 2 ? 0 : (scene.rnd() - 0.5) * spread; } },
  radial(scene, { dims, spacing, root }) {
    const n = scene.n; const adj = Array.from({ length: n }, () => []); for (const e of scene.edges) { adj[e.a].push(e.b); adj[e.b].push(e.a); }
    let start = root != null && scene.index.has(root) ? scene.index.get(root) : 0; for (let i = 0; i < n; i++) if (root == null && scene.degree[i] > scene.degree[start]) start = i;
    const depth = new Int32Array(n).fill(-1); const order = []; const queue = [start]; depth[start] = 0;
    for (let q = 0; q < queue.length; q++) { const v = queue[q]; order.push(v); for (const w of adj[v]) if (depth[w] < 0) { depth[w] = depth[v] + 1; queue.push(w); } }
    let extra = 1; for (let i = 0; i < n; i++) if (depth[i] < 0) { depth[i] = 0; order.push(i); extra++; }
    const rings = new Map(); for (const v of order) { if (!rings.has(depth[v])) rings.set(depth[v], []); rings.get(depth[v]).push(v); }
    for (const [d, members] of rings) { const r = d * spacing * 1.8 + (d === 0 && members.length > 1 ? spacing : 0); members.forEach((v, k) => { if (dims === 2) { const a = k / members.length * Math.PI * 2; scene.pos[v * 3] = Math.cos(a) * r; scene.pos[v * 3 + 1] = Math.sin(a) * r; scene.pos[v * 3 + 2] = 0; } else { const p = fibSphere(k, members.length, r); scene.pos[v * 3] = p[0]; scene.pos[v * 3 + 1] = p[1]; scene.pos[v * 3 + 2] = p[2]; } }); }
  },
  layered(scene, { dims, spacing }) {
    const n = scene.n; const outs = Array.from({ length: n }, () => []), indeg = new Int32Array(n); for (const e of scene.edges) if (e.a !== e.b) { outs[e.a].push(e.b); indeg[e.b]++; }
    const layer = new Int32Array(n).fill(-1); const queue = []; const rem = Int32Array.from(indeg); for (let i = 0; i < n; i++) if (!rem[i]) { queue.push(i); layer[i] = 0; }
    for (let q = 0; q < queue.length; q++) { const v = queue[q]; for (const w of outs[v]) { layer[w] = Math.max(layer[w], layer[v] + 1); if (--rem[w] === 0) queue.push(w); } }
    for (let i = 0; i < n; i++) if (layer[i] < 0) { layer[i] = 0; }
    for (let pass = 0; pass < 3; pass++) for (let i = 0; i < n; i++) for (const w of outs[i]) if (layer[w] <= layer[i] && rem[w] > 0) layer[w] = layer[i] + 1;
    const groups = new Map(); for (let i = 0; i < n; i++) { if (!groups.has(layer[i])) groups.set(layer[i], []); groups.get(layer[i]).push(i); }
    const bary = new Float32Array(n); const ins = Array.from({ length: n }, () => []); for (const e of scene.edges) ins[e.b].push(e.a);
    const layers = [...groups.keys()].sort((a, b) => a - b); const xOf = new Float32Array(n);
    for (const L of layers) { const members = groups.get(L); if (L > 0) { for (const v of members) { const ps = ins[v].filter(p => layer[p] < L); bary[v] = ps.length ? ps.reduce((s, p) => s + xOf[p], 0) / ps.length : 0; } members.sort((a, b) => bary[a] - bary[b]); } members.forEach((v, k) => { xOf[v] = (k - (members.length - 1) / 2) * spacing; }); }
    for (let i = 0; i < n; i++) { scene.pos[i * 3] = xOf[i]; scene.pos[i * 3 + 1] = -(layer[i] - (layers.length - 1) / 2) * spacing * 1.6; scene.pos[i * 3 + 2] = dims === 2 ? 0 : (scene.rnd() - 0.5) * spacing * 0.5; }
  },
};

// ---------------------------------------------------------------- layout worker (same ForceLayout code, off the main thread)
function layoutWorkerSource() {
  return [buildOctree.toString(), ForceLayout.toString(), `
let layout = null, scene = null, timer = null;
const post = () => self.postMessage({ type: 'pos', pos: scene.pos, alpha: layout.alpha, running: layout.running });
const loop = () => { timer = null; if (!layout || !scene) return; if (!layout.running) { post(); return; } const t0 = Date.now(); do { layout.tick(); } while (layout.running && Date.now() - t0 < 12); post(); if (layout.running) timer = setTimeout(loop, 0); };
self.onmessage = e => { const m = e.data; switch (m.type) {
  case 'init': scene = { n: m.n, pos: m.pos, vel: new Float32Array(m.n * 3), edges: m.edges, ids: m.ids, fixed: new Set(m.fixed), dirty: false }; layout = new ForceLayout(scene, { dims: m.dims }); layout.start(m.alpha); if (!timer) loop(); break;
  case 'reheat': if (layout) { layout.reheat(m.alpha); if (!timer) loop(); } break;
  case 'stop': if (layout) layout.stop(); break;
  case 'fixed': if (scene) scene.fixed = new Set(m.ids); break;
  case 'move': if (scene && m.index < scene.n) { const o = m.index * 3; scene.pos[o] = m.x; scene.pos[o + 1] = m.y; scene.pos[o + 2] = m.z; scene.vel[o] = 0; scene.vel[o + 1] = 0; scene.vel[o + 2] = 0; } break;
  case 'pos': if (scene && m.pos.length === scene.pos.length) { scene.pos.set(m.pos); scene.vel.fill(0); } break;
  case 'dims': if (layout) { layout.dims = m.dims; if (m.dims === 2 && scene) for (let i = 0; i < scene.n; i++) scene.pos[i * 3 + 2] = 0; } break;
} };`].join('\n');
}
class LayoutWorker {
  constructor(handlers) {
    const blob = new Blob([layoutWorkerSource()], { type: 'text/javascript' }); this.url = URL.createObjectURL(blob);
    this.worker = new Worker(this.url); this.running = false; this.alpha = 0; this.failed = false;
    this.worker.onmessage = e => { const m = e.data; if (m && m.type === 'pos') { this.running = m.running; this.alpha = m.alpha; handlers.onPositions(m.pos, m.running); } };
    this.worker.onerror = e => { this.failed = true; handlers.onError(e); };
  }
  init(scene, dims, alpha) { this.running = true; this.worker.postMessage({ type: 'init', n: scene.n, pos: new Float32Array(scene.pos), edges: scene.edges.map(e => ({ a: e.a, b: e.b })), ids: scene.ids.slice(), fixed: [...scene.fixed], dims, alpha }); }
  reheat(alpha) { this.running = true; this.worker.postMessage({ type: 'reheat', alpha }); }
  stop() { this.running = false; this.worker.postMessage({ type: 'stop' }); }
  setFixed(ids) { this.worker.postMessage({ type: 'fixed', ids: [...ids] }); }
  move(index, x, y, z) { this.worker.postMessage({ type: 'move', index, x, y, z }); }
  setPositions(pos) { this.worker.postMessage({ type: 'pos', pos: new Float32Array(pos) }); }
  setDims(dims) { this.worker.postMessage({ type: 'dims', dims }); }
  terminate() { try { this.worker.terminate(); URL.revokeObjectURL(this.url); } catch (e) { /* ignore */ } }
}

Object.assign(GW, { M4, Camera, Scene, GL2Renderer, GPURenderer, ForceLayout, LayoutWorker, layoutWorkerSource, instantLayouts, projectAll, pick, pickEdge, drawLabels, NODE_STRIDE, EDGE_STRIDE, ARROW_STRIDE });
})(window.GW);
