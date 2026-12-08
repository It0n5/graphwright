#!/usr/bin/env node
/* Graphwright proxy. Node 22+, zero dependencies.
 *
 *   node proxy/server.js [--port 8787] [--host 127.0.0.1] [--root dist] [--data ./data] [--mcp]
 *                        [--token [secret]] [--allow-host name,...] [--allow-origin url,...] [--query-timeout ms] [--open]
 *   --open opens the app in the default browser once the server is listening (start.bat and npm start use it).
 *   Settings can also come from a .env file in the project folder (KEY=value lines; see .env.example).
 *   If another Graphwright already owns the port, a second launch opens that one instead, and an --mcp
 *   server forwards its commands to it, so MCP clients drive the app that is open in the browser.
 *
 * - Serves the built app (dist/index.html) so it can be opened at http://localhost:8787
 * - /api/llm/{anthropic,openai,ollama}: CORS proxy for the in-page agent (keys stay in env vars)
 * - /api/db/*: run Cypher and commands. If a browser tab is open, commands are forwarded to it over
 *   SSE (the tab is the live database, including the 2D/3D view); otherwise data commands run on a
 *   headless engine persisted to --data/graph.json
 * - --mcp: also speak Model Context Protocol (JSON-RPC over stdio) so Claude Desktop, Cursor etc. can
 *   drive the database and the view. Logs go to stderr in every mode.
 * - Security: only loopback Host headers are accepted (DNS-rebinding protection; widen with --allow-host),
 *   /api/* refuses cross-origin browser requests (widen with --allow-origin) and non-JSON POST bodies, and
 *   --token (or GRAPHWRIGHT_TOKEN; a bare --token generates one) requires a token: API clients send
 *   Authorization: Bearer <token>, the browser opens /?token=<token> once and gets a SameSite=Strict cookie.
 */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), readline = require('readline'), crypto = require('crypto');
const E = require(path.join(__dirname, '..', 'engine', 'engine.js'));
const VERSION = '0.2.0';

function parseArgs(argv) { const o = {}; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; o[k] = v; } } return o; }
const args = parseArgs(process.argv.slice(2));
if (args.help) { const src = fs.readFileSync(__filename, 'utf8').split('\n'); console.log(src.slice(1, src.indexOf(' */') + 1).join('\n')); process.exit(0); }
// Optional .env next to the project (KEY=value lines): API keys, token, port. Real environment variables win.
(() => {
  const file = path.join(__dirname, '..', '.env'); let text; try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return; }
  let n = 0; for (const raw of text.split(/\r?\n/)) { const line = raw.trim(); if (!line || line.startsWith('#')) continue; const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line); if (!m) continue; let v = m[2].trim(); if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1); else v = v.replace(/\s+#.*$/, ''); if (process.env[m[1]] === undefined) { process.env[m[1]] = v; n++; } }
  if (n) console.error(`loaded ${n} setting(s) from ${file}`);
})();
const PORT = Number(args.port || process.env.PORT || 8787), HOST = args.host || process.env.HOST || '127.0.0.1';
const ROOT = path.resolve(args.root || path.join(__dirname, '..', 'dist')), DATA = path.resolve(args.data || path.join(__dirname, '..', 'data'));
const MCP = !!args.mcp;
const csv = v => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', ...csv(args['allow-host'] || process.env.GRAPHWRIGHT_ALLOW_HOST).map(h => h.toLowerCase())]);
const ALLOWED_ORIGINS = new Set(csv(args['allow-origin'] || process.env.GRAPHWRIGHT_ALLOW_ORIGIN));
const TOKEN = typeof args.token === 'string' ? args.token : args.token === true ? crypto.randomBytes(18).toString('base64url') : (process.env.GRAPHWRIGHT_TOKEN || null);
let REMOTE = null; // MCP mode only: base URL of another Graphwright that already owns the port
const hostName = h => { h = String(h || '').toLowerCase(); return h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.replace(/:\d+$/, ''); };
const cookie = (req, name) => { for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { return null; } } } return null; };
const safeEq = (a, b) => { const x = Buffer.from(String(a == null ? '' : a)), y = Buffer.from(String(b == null ? '' : b)); return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y); };
function hasToken(req, url) {
  if (!TOKEN) return true; const auth = String(req.headers.authorization || '');
  return (/^Bearer\s+/i.test(auth) && safeEq(auth.replace(/^Bearer\s+/i, ''), TOKEN)) || safeEq(req.headers['x-graphwright-token'], TOKEN) || safeEq(cookie(req, 'gw_token'), TOKEN) || (req.method === 'GET' && safeEq(url.searchParams.get('token'), TOKEN));
}
function gate(req, url) {
  if (!ALLOWED_HOSTS.has(hostName(req.headers.host))) return [403, `Host ${JSON.stringify(String(req.headers.host || ''))} is not allowed (DNS-rebinding protection). Start the proxy with --allow-host to permit it.`];
  const api = url.pathname.startsWith('/api/');
  if (api) {
    const origin = req.headers.origin;
    if (origin) { let same = false; try { same = new URL(origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase(); } catch (e) { same = false; } if (!same && !ALLOWED_ORIGINS.has(origin)) return [403, `Cross-origin request from ${origin} refused. Use --allow-origin to permit a page served elsewhere.`]; }
    else if (req.headers['sec-fetch-site'] === 'cross-site') return [403, 'Cross-site request refused'];
    if (req.method === 'POST' && !/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return [415, 'POST bodies must be sent as application/json'];
  }
  if (!hasToken(req, url)) return [401, api ? 'Missing or wrong token: send Authorization: Bearer <token>' : 'This proxy needs a token: open /?token=<token> once (the token is printed in the proxy log).'];
  return null;
}
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);

// ---------------------------------------------------------------- headless engine with disk persistence
const engine = E.createEngine(); const { store, bus } = engine; const DB_FILE = path.join(DATA, 'graph.json');
function writeAtomic(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; const fd = fs.openSync(tmp, 'w'); try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } fs.renameSync(tmp, file); }
try { for (const f of fs.readdirSync(DATA)) if (/^graph\.json\.\d+\.tmp$/.test(f)) fs.unlinkSync(path.join(DATA, f)); } catch (e) { /* no data directory yet */ }
try { if (fs.existsSync(DB_FILE)) { const n = store.load(JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); log(`headless store loaded from ${DB_FILE} (${n.nodes} nodes, ${n.rels} rels)`); for (const w of n.warnings || []) log('load warning:', w); } }
catch (e) { const aside = `${DB_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`; try { fs.renameSync(DB_FILE, aside); log(`could not load ${DB_FILE} (${e.message}); moved it to ${aside} and started with an empty graph`); } catch (x) { log('could not load', DB_FILE, e.message); } }
let saveTimer = null, dirty = false;
function saveNow() { if (!dirty) return; dirty = false; clearTimeout(saveTimer); try { writeAtomic(DB_FILE, JSON.stringify(store.toJSON())); } catch (e) { dirty = true; log('save failed', e.message); } }
store.on(() => { dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 300); });
// SIGHUP arrives when the console window is closed (Windows) or the terminal goes away; SIGBREAK is Ctrl+Break on Windows.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) process.on(sig, () => { saveNow(); process.exit(0); });
store.queryTimeoutMs = Number(args['query-timeout'] || process.env.GRAPHWRIGHT_QUERY_TIMEOUT || 30000);
const CKPT_DIR = path.join(DATA, 'checkpoints'); const ckFile = k => path.join(CKPT_DIR, Buffer.from(String(k)).toString('base64url') + '.json');
E.registerCheckpointCommands(bus, store, {
  get: async k => { try { return JSON.parse(fs.readFileSync(ckFile(k), 'utf8')); } catch (e) { return null; } },
  set: async (k, v) => { writeAtomic(ckFile(k), JSON.stringify(v)); },
  del: async k => { try { fs.unlinkSync(ckFile(k)); } catch (e) { /* already gone */ } },
});

// ---------------------------------------------------------------- live tab bridge (SSE)
const tabs = new Set(); const pending = new Map(); let seq = 0; let tabManifest = null; const mcpNotify = [];
function sendToTab(name, args, timeoutMs = 60000) {
  const tab = [...tabs].pop(); if (!tab) return Promise.reject(new Error(`No browser tab is connected. Open http://${HOST}:${PORT} first.`));
  const id = ++seq; tab.write(`data: ${JSON.stringify({ type: 'command', id, name, args })}\n\n`);
  return new Promise((resolve, reject) => { const timer = setTimeout(() => { pending.delete(id); reject(new Error('The browser tab did not answer in time')); }, timeoutMs); pending.set(id, { resolve, timer }); });
}
async function remoteCall(pathName, body) { const res = await fetch(REMOTE + pathName, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(TOKEN ? { authorization: 'Bearer ' + TOKEN } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(70000) }); return res.json(); }
async function remoteTools() { try { return (await remoteCall('/api/db/manifest?format=mcp')).tools || manifest('mcp'); } catch (e) { return manifest('mcp'); } }
async function execute(name, cmdArgs, source) {
  if (REMOTE) {
    try { return await remoteCall('/api/db/command', { name, args: cmdArgs, source }); }
    catch (e) { log(`the Graphwright at ${REMOTE} stopped answering (${e.message}); taking over port ${PORT}`); REMOTE = null; try { store.load(JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (x) { /* keep what we have */ } server.listen(PORT, HOST); for (const f of mcpNotify) f(); }
  }
  if (tabs.size) { try { return await sendToTab(name, cmdArgs); } catch (e) { return { ok: false, error: e.message }; } }
  if (bus.has(name)) return bus.dispatch(name, cmdArgs, { source: source || 'http' });
  return { ok: false, error: `Command ${name} needs the browser view. Open http://${HOST}:${PORT} in a browser and try again.` };
}
function manifest(format) { if (tabs.size && tabManifest) { if (format === 'mcp') return tabManifest; return tabManifest.map(t => format === 'anthropic' ? { name: t.name, description: t.description, input_schema: t.inputSchema } : { type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }); } return bus.manifest(format); }
function tabsChanged() { for (const fn of mcpNotify) fn(); }

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8' };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
const readBody = req => new Promise((resolve, reject) => { const chunks = []; let size = 0; req.on('data', c => { size += c.length; if (size > 64 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } chunks.push(c); }); req.on('end', () => { const s = Buffer.concat(chunks).toString('utf8'); if (!s) return resolve({}); try { resolve(JSON.parse(s)); } catch (e) { reject(new Error('invalid JSON body')); } }); req.on('error', reject); });
const LLM = {
  anthropic: async body => { const key = process.env.ANTHROPIC_API_KEY; if (!key) throw new Error('ANTHROPIC_API_KEY is not set'); if (!body.model) body.model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5'; if (!body.max_tokens) body.max_tokens = 2048; return fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body) }); },
  openai: async body => { const key = process.env.OPENAI_API_KEY; const base = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'; if (!key && base.includes('openai.com')) throw new Error('OPENAI_API_KEY is not set'); if (!body.model) body.model = process.env.OPENAI_MODEL || 'gpt-4o-mini'; return fetch(base.replace(/\/$/, '') + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) }, body: JSON.stringify(body) }); },
  ollama: async body => { const base = process.env.OLLAMA_URL || 'http://localhost:11434'; if (!body.model) body.model = process.env.OLLAMA_MODEL || 'llama3.1'; if (body.stream === undefined) body.stream = false; return fetch(base.replace(/\/$/, '') + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); },
};
async function api(req, res, url) {
  const p = url.pathname;
  if (p === '/api/ping') return json(res, 200, { graphwright: true, version: VERSION, tabConnected: tabs.size > 0, headless: { nodes: store.nodes.size, rels: store.rels.size } });
  if (p === '/api/events' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }); res.write(': connected\n\n'); tabs.add(res); tabsChanged(); log('browser tab connected');
    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (e) { /* closing */ } }, 20000);
    req.on('close', () => { clearInterval(hb); tabs.delete(res); tabsChanged(); log('browser tab disconnected'); }); return;
  }
  if (p === '/api/bridge/result' && req.method === 'POST') { const body = await readBody(req); const w = pending.get(body.id); if (w) { clearTimeout(w.timer); pending.delete(body.id); delete body.id; w.resolve(body); } return json(res, 200, { ok: true }); }
  if (p === '/api/bridge/manifest' && req.method === 'POST') { const body = await readBody(req); if (Array.isArray(body.tools)) { tabManifest = body.tools; tabsChanged(); } return json(res, 200, { ok: true, tools: tabManifest ? tabManifest.length : 0 }); }
  if (p === '/api/db/manifest') return json(res, 200, { tools: manifest(url.searchParams.get('format') || 'mcp'), live: tabs.size > 0 });
  if (p === '/api/db/command' && req.method === 'POST') { const body = await readBody(req); if (!body.name) return json(res, 400, { ok: false, error: 'name is required' }); return json(res, 200, await execute(String(body.name), body.args || {}, body.source === 'mcp' ? 'mcp' : 'http')); }
  if (p === '/api/db/query' && req.method === 'POST') {
    const body = await readBody(req);
    if (Array.isArray(body.statements)) { const results = [], errors = []; for (const st of body.statements) { const r = await execute('query_run', { cypher: st.statement, params: st.parameters || {}, limit: 100000 }); if (r.ok) results.push({ columns: r.result.columns, data: r.result.rows.map(row => ({ row })), stats: r.result.stats }); else errors.push({ code: 'Neo.ClientError.Statement.SyntaxError', message: r.error }); } return json(res, 200, { results, errors }); }
    const r = await execute('query_run', { cypher: body.statement || body.cypher || body.query, params: body.parameters || body.params || {}, limit: body.limit || 100000 }); return json(res, r.ok ? 200 : 400, r.ok ? r.result : r);
  }
  if (p === '/api/db/export') { const r = await execute('io_export', { format: url.searchParams.get('format') || 'json' }); return json(res, r.ok ? 200 : 400, r.ok ? r.result : r); }
  if (p === '/api/db/import' && req.method === 'POST') { const body = await readBody(req); const r = await execute('io_import', { data: body.data || body, merge: !!body.merge }); return json(res, r.ok ? 200 : 400, r); }
  const llm = /^\/api\/llm\/(anthropic|openai|ollama)$/.exec(p);
  if (llm && req.method === 'POST') { try { const upstream = await LLM[llm[1]](await readBody(req)); const text = await upstream.text(); res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' }); res.end(text); } catch (e) { json(res, 502, { error: { message: e.message } }); } return; }
  json(res, 404, { error: 'unknown endpoint' });
}
function serveStatic(req, res, url) {
  let rel; try { rel = decodeURIComponent(url.pathname); } catch (e) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request: malformed URL'); }
  if (rel.includes('\0')) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
  let file = path.join(ROOT, rel); if (url.pathname.endsWith('/')) file = path.join(file, 'index.html');
  if (file !== ROOT && !file.startsWith(ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep)) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { if (!err && st.isDirectory()) return serveStatic(req, res, { pathname: url.pathname + '/' }); res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found: ' + url.pathname + (url.pathname === '/index.html' ? ' (run `node build.js` first)' : '')); }
    if (path.extname(file).toLowerCase() === '.html') {
      const html = fs.readFileSync(file, 'utf8').replace(/<head(\s[^>]*)?>/i, m => `${m}<meta name="graphwright-proxy" content="${VERSION}">`);
      const headers = { 'content-type': MIME['.html'] || 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
      if (TOKEN && url.searchParams && safeEq(url.searchParams.get('token'), TOKEN)) headers['set-cookie'] = `gw_token=${encodeURIComponent(TOKEN)}; HttpOnly; SameSite=Strict; Path=/`;
      res.writeHead(200, headers); return res.end(html);
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' }); fs.createReadStream(file).pipe(res);
  });
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost'); const origin = req.headers.origin; const corsOk = !!origin && ALLOWED_ORIGINS.has(origin);
  if (corsOk) { res.setHeader('access-control-allow-origin', origin); res.setHeader('vary', 'origin'); res.setHeader('access-control-allow-credentials', 'true'); res.setHeader('access-control-allow-headers', 'content-type, authorization, x-graphwright-token'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS'); }
  if (req.method === 'OPTIONS') { res.writeHead(corsOk && ALLOWED_HOSTS.has(hostName(req.headers.host)) ? 204 : 403); return res.end(); }
  const blocked = gate(req, url); if (blocked) { log(`refused ${req.method} ${url.pathname}: ${blocked[1]}`); return json(res, blocked[0], { error: blocked[1] }); }
  try { if (url.pathname.startsWith('/api/')) await api(req, res, url); else serveStatic(req, res, url); } catch (e) { log('error', e.message); if (!res.headersSent) json(res, 500, { error: e.message }); else res.end(); }
});
const pingHost = ['0.0.0.0', '::', 'localhost'].includes(HOST) ? '127.0.0.1' : HOST;
const localUrl = `http://${pingHost.includes(':') ? `[${pingHost}]` : pingHost}:${PORT}`;
const browserUrl = `${localUrl}/${TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : ''}`;
function openBrowser(url) {
  const { spawn } = require('child_process'); const say = () => log(`open ${url} in your browser`);
  const [cmd, argv, extra] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', `"${url}"`], { windowsVerbatimArguments: true }] : process.platform === 'darwin' ? ['open', [url], {}] : ['xdg-open', [url], {}];
  try { const child = spawn(cmd, argv, { ...extra, detached: true, stdio: 'ignore' }); child.on('error', say); child.unref(); } catch (e) { say(); }
}
function findRunning(cb) {
  let done = false; const finish = v => { if (!done) { done = true; cb(v); } };
  const req = http.get({ host: pingHost, port: PORT, path: '/api/ping', timeout: 2000, headers: TOKEN ? { authorization: 'Bearer ' + TOKEN } : {} }, res => { let b = ''; res.setEncoding('utf8'); res.on('data', d => { b += d; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* not ours */ } finish(!!j && (j.graphwright === true || (res.statusCode === 401 && /token/i.test(String(j.error || ''))))); }); });
  req.on('timeout', () => { req.destroy(); finish(false); }); req.on('error', () => finish(false));
}
server.on('error', e => {
  if (e.code !== 'EADDRINUSE') { log('could not start the server:', e.message); if (!MCP) process.exit(1); return; }
  findRunning(running => {
    if (MCP) {
      if (running) { REMOTE = localUrl; log(`port ${PORT} belongs to a running Graphwright; MCP commands go to it, and through it to its browser tab`); for (const f of mcpNotify) f(); }
      else log(`port ${PORT} is used by another program, so this MCP server runs without the browser bridge (use --port to pick another port)`);
      return;
    }
    if (running) { log(`Graphwright is already running at ${localUrl}/`); if (args.open) { openBrowser(browserUrl); log('opened it in your browser'); } process.exit(0); }
    log(`port ${PORT} is used by another program. Start Graphwright on another port, for example: start.bat --port 8788 (or: node proxy/server.js --port 8788)`); process.exit(1);
  });
});
server.listen(PORT, HOST, () => { if (args.open && !MCP) openBrowser(browserUrl); log(`graphwright proxy on http://${HOST}:${PORT}  root=${ROOT}  data=${DB_FILE}${MCP ? '  (MCP on stdio)' : ''}`);
  if (TOKEN) log(`token required: open http://${['0.0.0.0', '::'].includes(HOST) ? 'localhost' : HOST}:${PORT}/?token=${TOKEN} once in the browser; API clients send Authorization: Bearer <token>`);
  if (!['127.0.0.1', 'localhost', '::1'].includes(HOST)) log(TOKEN ? `accepting Host names: ${[...ALLOWED_HOSTS].join(', ')}` : 'warning: listening beyond this machine without --token, so anyone who can reach this port can read and change the graph'); if (!process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) log('tip: set ANTHROPIC_API_KEY to enable the in-page agent through /api/llm/anthropic'); });

// ---------------------------------------------------------------- MCP over stdio (JSON-RPC 2.0, newline delimited)
if (MCP) {
  const out = msg => process.stdout.write(JSON.stringify(msg) + '\n');
  const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
  mcpNotify.push(() => out({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async line => {
    line = line.trim(); if (!line) return; let msg; try { msg = JSON.parse(line); } catch (e) { return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    const { id, method, params } = msg; const reply = result => id !== undefined && out({ jsonrpc: '2.0', id, result }); const fail = (code, message) => id !== undefined && out({ jsonrpc: '2.0', id, error: { code, message } });
    try {
      switch (method) {
        case 'initialize': return reply({ protocolVersion: PROTOCOLS.includes(params && params.protocolVersion) ? params.protocolVersion : '2024-11-05', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'graphwright', version: VERSION }, instructions: 'Graphwright is a graph database with a 2D/3D view. Call schema_describe first, then query_run with Cypher. View commands (view_*, select_*, camera_*, layout_*, style_*) need a browser tab open at http://' + HOST + ':' + PORT + '; when one is connected every command runs in that tab.' });
        case 'notifications/initialized': case 'notifications/cancelled': return;
        case 'ping': return reply({});
        case 'tools/list': return reply({ tools: REMOTE ? await remoteTools() : manifest('mcp') });
        case 'tools/call': {
          const name = params && params.name; const r = await execute(String(name), (params && params.arguments) || {}, 'mcp');
          if (!r.ok) return reply({ content: [{ type: 'text', text: JSON.stringify({ error: r.error, hint: r.hint, pos: r.pos, expected: r.expected }) }], isError: true });
          const content = [];
          if (r.result && typeof r.result.dataUrl === 'string' && r.result.dataUrl.startsWith('data:image/')) { const m = /^data:(image\/\w+);base64,(.*)$/.exec(r.result.dataUrl); if (m) content.push({ type: 'image', mimeType: m[1], data: m[2] }); content.push({ type: 'text', text: JSON.stringify({ width: r.result.width, height: r.result.height }) }); }
          else content.push({ type: 'text', text: JSON.stringify(r.result) });
          return reply({ content, isError: false });
        }
        case 'resources/list': return reply({ resources: [] });
        case 'prompts/list': return reply({ prompts: [] });
        default: return fail(-32601, 'method not found: ' + method);
      }
    } catch (e) { fail(-32603, e.message); }
  });
  rl.on('close', () => { saveNow(); process.exit(0); });
}
