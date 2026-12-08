'use strict';
// Starts real proxy processes and checks the security gate, static file containment and disk safety.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const SERVER = path.join(__dirname, '..', 'proxy', 'server.js');

function start(args) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 30000);
    const child = spawn(process.execPath, [SERVER, '--port', String(port), ...args], { env: { ...process.env, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GRAPHWRIGHT_TOKEN: '' }, stdio: ['pipe', 'ignore', 'pipe'] });
    let log = ''; const timer = setTimeout(() => reject(new Error('proxy did not start: ' + log)), 8000);
    child.stderr.on('data', d => { log += d; if (log.includes('graphwright proxy on')) { clearTimeout(timer); resolve({ child, port, log: () => log }); } });
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`proxy exited (${code}): ${log}`)); });
  });
}
function req(port, pathName, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: pathName, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => { let data = ''; res.setEncoding('utf8'); res.on('data', d => { data += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data })); });
    r.on('error', reject); if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body)); r.end();
  });
}
let tmp, srv; const auth = { authorization: 'Bearer tok' }; const jsonAuth = { ...auth, 'content-type': 'application/json' };
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-proxy-'));
  fs.mkdirSync(path.join(tmp, 'dist')); fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<!doctype html><html><head><title>t</title></head><body><header>x</header></body></html>');
  fs.mkdirSync(path.join(tmp, 'dist-secret')); fs.writeFileSync(path.join(tmp, 'dist-secret', 'secret.txt'), 'TOP SECRET');
  srv = await start(['--root', path.join(tmp, 'dist'), '--data', path.join(tmp, 'data'), '--token', 'tok']);
});
after(() => { if (srv) srv.child.kill('SIGTERM'); });

test('static files stay inside the web root', async () => {
  const sibling = await req(srv.port, '/..%2Fdist-secret%2Fsecret.txt', { headers: auth });
  assert.equal(sibling.status, 403); assert.ok(!sibling.body.includes('TOP SECRET'));
  assert.equal((await req(srv.port, '/..%2F..%2Fetc%2Fpasswd', { headers: auth })).status, 403);
  assert.equal((await req(srv.port, '/%E0%A4%A', { headers: auth })).status, 400, 'a malformed URL is a bad request, not a server error');
  const page = await req(srv.port, '/', { headers: auth }); assert.equal(page.status, 200);
  assert.equal((page.body.match(/graphwright-proxy/g) || []).length, 1); assert.ok(page.body.indexOf('graphwright-proxy') < page.body.indexOf('<header>'), 'the marker goes in <head>, not <header>');
});

test('the security gate', async () => {
  assert.equal((await req(srv.port, '/api/ping', { headers: { ...auth, host: 'evil.example' } })).status, 403, 'DNS rebinding');
  assert.equal((await req(srv.port, '/api/ping')).status, 401, 'token required');
  assert.equal((await req(srv.port, '/api/ping', { headers: { authorization: 'Bearer nope' } })).status, 401);
  const ok = await req(srv.port, '/api/ping', { headers: auth }); assert.equal(ok.status, 200); assert.equal(ok.headers['access-control-allow-origin'], undefined, 'no wildcard CORS');
  assert.equal((await req(srv.port, '/api/ping', { headers: { ...auth, origin: 'https://evil.example' } })).status, 403, 'cross-origin');
  assert.equal((await req(srv.port, '/api/db/query', { method: 'POST', headers: { ...auth, 'content-type': 'text/plain' }, body: '{"cypher":"RETURN 1"}' })).status, 415, 'no text/plain CSRF');
  const page = await req(srv.port, '/?token=tok'); assert.match(String(page.headers['set-cookie']), /gw_token=tok; HttpOnly; SameSite=Strict/);
  assert.equal((await req(srv.port, '/api/ping', { headers: { cookie: 'gw_token=tok' } })).status, 200);
});

test('saves are atomic and checkpoints land on disk', async () => {
  const load = await req(srv.port, '/api/db/command', { method: 'POST', headers: jsonAuth, body: { name: 'io_load_demo', args: {} } }); assert.equal(load.status, 200, load.body);
  const save = await req(srv.port, '/api/db/command', { method: 'POST', headers: jsonAuth, body: { name: 'db_checkpoint_save', args: { name: 'demo' } } }); assert.equal(JSON.parse(save.body).ok, true, save.body);
  await new Promise(r => setTimeout(r, 700));
  const dir = path.join(tmp, 'data'); const graph = JSON.parse(fs.readFileSync(path.join(dir, 'graph.json'), 'utf8'));
  assert.ok(graph.nodes.length > 40); assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), [], 'no temp files left behind');
  assert.equal(fs.readdirSync(path.join(dir, 'checkpoints')).length, 2, 'the checkpoint and its index');
});

test('an unreadable graph.json is set aside, not overwritten', async () => {
  const dir = path.join(tmp, 'data2'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'graph.json'), '{"nodes": [truncated');
  const second = await start(['--root', path.join(tmp, 'dist'), '--data', dir]);
  try { assert.ok(fs.readdirSync(dir).some(f => f.startsWith('graph.json.corrupt-'))); assert.match(second.log(), /moved it to/); }
  finally { second.child.kill('SIGTERM'); }
});

function run(args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [SERVER, ...args], { env: { ...process.env, GRAPHWRIGHT_TOKEN: '' }, stdio: ['pipe', 'ignore', 'pipe'] }); let log = '';
    child.stderr.on('data', d => { log += d; }); child.on('exit', code => resolve({ code, log }));
  });
}
test('a second launch reuses the running app, and a foreign program on the port is reported', async () => {
  const first = await start(['--root', path.join(tmp, 'dist'), '--data', path.join(tmp, 'data3')]);
  try {
    const again = await run(['--port', String(first.port), '--root', path.join(tmp, 'dist'), '--data', path.join(tmp, 'data3')]);
    assert.equal(again.code, 0, again.log); assert.match(again.log, /already running/);
  } finally { first.child.kill('SIGTERM'); }
  const other = http.createServer((q, s) => s.end('not graphwright')); await new Promise(r => other.listen(0, '127.0.0.1', r));
  try { const clash = await run(['--port', String(other.address().port), '--data', path.join(tmp, 'data4')]); assert.equal(clash.code, 1); assert.match(clash.log, /used by another program/); }
  finally { other.close(); }
});

test('an MCP server forwards to the running app and takes over when it stops', async () => {
  const dataDir = path.join(tmp, 'data5'); const app = await start(['--root', path.join(tmp, 'dist'), '--data', dataDir]);
  const mcp = spawn(process.execPath, [SERVER, '--mcp', '--port', String(app.port), '--root', path.join(tmp, 'dist'), '--data', dataDir], { env: { ...process.env, GRAPHWRIGHT_TOKEN: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', log = ''; const waiting = new Map();
  mcp.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; const m = JSON.parse(line); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } } });
  mcp.stderr.on('data', d => { log += d; });
  let nextId = 1; const call = (method, params) => new Promise((resolve, reject) => { const id = nextId++; const t = setTimeout(() => reject(new Error('no MCP reply to ' + method + ': ' + log)), 8000); waiting.set(id, m => { clearTimeout(t); resolve(m); }); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const tool = async (name, args) => JSON.parse((await call('tools/call', { name, arguments: args })).result.content[0].text);
  try {
    await call('initialize', { protocolVersion: '2025-06-18' });
    for (let i = 0; i < 40 && !/belongs to a running Graphwright/.test(log); i++) await new Promise(r => setTimeout(r, 50));
    assert.match(log, /belongs to a running Graphwright/);
    await tool('io_load_demo', {});
    const ping = JSON.parse((await req(app.port, '/api/ping')).body); assert.equal(ping.headless.nodes, 53, 'the command ran in the running app');
    app.child.kill('SIGTERM'); await new Promise(r => app.child.on('exit', r));
    const counted = await tool('query_run', { cypher: 'MATCH (n) RETURN count(n) AS n' }); assert.deepEqual(counted.rows, [[53]], 'the MCP server carried on with the saved graph');
    for (let i = 0; i < 40 && !/graphwright proxy on/.test(log); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(JSON.parse((await req(app.port, '/api/ping')).body).graphwright, true, 'and took over the port');
  } finally { mcp.kill('SIGTERM'); }
});
