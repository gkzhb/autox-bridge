import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMcpHttp } from '../dist/mcp.js';
import { buildProgram } from '../dist/cli.js';
import { fixture, device } from './helpers.js';

const bin = fileURLToPath(new URL('../bin/autox-bridge.js', import.meta.url));
const expectedTools = [
  'status', 'devices', 'connect', 'disconnect', 'shutdown', 'run', 'rerun', 'save', 'eval', 'stop', 'stop_all',
  'run_project', 'save_project', 'new_project', 'raw', 'bytes', 'logs', 'events',
  'adb_list', 'adb_connect', 'adb_track', 'adb_untrack',
  'scripts_list', 'scripts_show', 'scripts_validate', 'scripts_run', 'scripts_rerun', 'scripts_stop',
].map(name => `autox_${name}`).sort();

async function setup(t, options = {}) {
  const server = await startMcpHttp({ port: 0, ...options });
  t.after(() => server.stop());
  const client = new Client({ name: 'autox-integration-test', version: '1.0.0' });
  t.after(() => client.close());
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: options.mcpToken ? { headers: { authorization: `Bearer ${options.mcpToken}` } } : undefined,
  });
  await client.connect(transport); // actual initialize + notifications/initialized over a real HTTP port
  return { server, client, transport, call: (name, args = {}) => client.callTool({ name: `autox_${name}`, arguments: args }) };
}
const value = response => {
  assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
  return response.structuredContent.result;
};
async function temp(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'autox-mcp-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}
async function fakeUpstream(t) {
  const actions = [];
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/status') return res.end(JSON.stringify({ started: true, devices: 0 }));
    if (req.url === '/v1/devices') return res.end('[]');
    if (req.url.startsWith('/v1/events')) return res.end('[]');
    const action = JSON.parse(Buffer.concat(chunks).toString());
    actions.push(action);
    if (action.action === 'run' && action.id === 'partial') return res.end(JSON.stringify({ ok: false, results: [{ status: 'sent', deviceId: 'a' }, { status: 'error', deviceId: 'b', error: 'send failed' }] }));
    if (action.action === 'stop' && action.id === 'upstream-error') { res.statusCode = 409; return res.end(JSON.stringify({ error: 'No AutoX devices connected' })); }
    res.end(JSON.stringify({ ok: true, results: [{ deviceId: 'fake', status: 'sent', messageId: 'mock' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { actions, requests, url: `http://127.0.0.1:${server.address().port}` };
}

test('official HTTP initialize, tool inventory, CLI command coverage and annotations', { timeout: 20000 }, async t => {
  const { client, transport, call } = await setup(t);
  assert.equal(client.getServerVersion().name, 'autox-bridge');
  assert.equal(transport.sessionId, undefined);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), expectedTools);
  assert.equal(tools.find(tool => tool.name === 'autox_devices').annotations.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'autox_stop_all').annotations.destructiveHint, true);
  assert.equal(tools.find(tool => tool.name === 'autox_run').inputSchema.additionalProperties, false);
  const program = buildProgram();
  const names = program.commands.map(command => command.name()).sort();
  assert.deepEqual(names, ['adb', 'bytes', 'connect', 'devices', 'disconnect', 'eval', 'events', 'logs', 'mcp', 'new-project', 'raw', 'rerun', 'run', 'run-project', 'save', 'save-project', 'scripts', 'serve', 'shutdown', 'status', 'stop', 'stop-all', 'x'].sort());
  assert.deepEqual(program.commands.find(command => command.name() === 'scripts').commands.map(command => command.name()).sort(), ['list', 'rerun', 'run', 'show', 'stop', 'validate']);
  assert.deepEqual(program.commands.find(command => command.name() === 'adb').commands.map(command => command.name()).sort(), ['connect', 'list', 'track', 'untrack']);
  const unknown = await client.callTool({ name: 'nonexistent', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.equal((await call('devices', { unexpected: true })).isError, true);
});

test('all device/API mappings use shared BridgeClient, validate inputs and preserve partial/error semantics', { timeout: 30000 }, async t => {
  const upstream = await fakeUpstream(t);
  const { call } = await setup(t, { url: upstream.url, token: 'upstream-test-token' });
  const folder = await temp(t);
  const file = path.join(folder, 'sample.js');
  await fs.writeFile(file, 'console.log("mock-only");');
  assert.equal(value(await call('status')).started, true);
  assert.deepEqual(value(await call('devices')), []);
  const invoke = async (tool, args, expected) => {
    const response = await call(tool, args);
    assert.notEqual(response.isError, true, JSON.stringify(response));
    assert.deepEqual(upstream.actions.at(-1), expected);
  };
  const target = { device: 'fake-device', all: false };
  await invoke('connect', { url: 'ws://127.0.0.1:12345/' }, { action: 'connect', url: 'ws://127.0.0.1:12345/' });
  for (const operation of ['run', 'rerun', 'save']) {
    await invoke(operation, { file, device: target.device }, { action: operation, id: file, name: file, script: 'console.log("mock-only");', ...target });
    await invoke(operation, { script: '', id: 'inline', name: 'custom', all: true }, { action: operation, id: 'inline', name: 'custom', script: '', all: true });
  }
  await invoke('eval', { script: 'mock()', device: target.device }, { action: 'run', id: 'autox-cli-eval.js', name: 'autox-cli-eval.js', script: 'mock()', ...target });
  await invoke('stop', { id: file }, { action: 'stop', id: file, all: false });
  await invoke('stop', { id: 'literal-id', exact: true }, { action: 'stop', id: 'literal-id', all: false });
  for (const operation of ['run', 'save']) {
    await invoke(`${operation}_project`, { folder, full: true, referenceFiles: true, ...target }, { action: `${operation}_project`, folder, full: true, referenceFiles: true, ...target });
  }
  await invoke('raw', { message: { type: 'test', extension: 123 }, ...target }, { action: 'raw', message: { type: 'test', extension: 123 }, ...target });
  await invoke('bytes', { command: 'test', file, data: { id: 'zip' }, ...target }, { action: 'bytes', command: 'test', base64: Buffer.from('console.log("mock-only");').toString('base64'), data: { id: 'zip' }, ...target });
  for (const [tool, action] of [['stop_all', 'stopAll'], ['disconnect', 'disconnect'], ['adb_list', 'adb-list'], ['adb_track', 'adb-track'], ['adb_untrack', 'adb-untrack'], ['shutdown', 'shutdown']]) {
    await invoke(tool, {}, { action, ...(['stopAll', 'disconnect'].includes(action) ? { all: false } : {}) });
  }
  await invoke('adb_connect', { serial: 'mock-serial' }, { action: 'adb-connect', serial: 'mock-serial' });
  assert.deepEqual(value(await call('logs', { since: 3, device: 'fake' })), []);
  assert.equal(upstream.requests.at(-1).url, '/v1/events?since=3&device=fake&type=log');
  await call('events');
  assert.equal(upstream.requests.at(-1).url, '/v1/events?since=0');
  assert.ok(upstream.requests.every(req => req.authorization === 'Bearer upstream-test-token'));
  const before = upstream.actions.length;
  for (const [tool, args] of [
    ['run', { script: 'x' }], ['run', { file, script: 'x', id: 'x' }], ['run', { file: 'relative.js' }],
    ['eval', { script: 'x', all: 'true' }], ['eval', { script: 'x', all: true, device: 'fake' }],
    ['logs', { since: -1 }], ['events', { follow: true }], ['connect', { url: 'http://example.com' }],
    ['raw', { message: {} }], ['bytes', { file, command: '', data: [] }], ['stop', { id: '' }],
    ['run_project', { folder: 'relative' }], ['adb_connect', { serial: '' }],
  ]) assert.equal((await call(tool, args)).isError, true, `${tool}: ${JSON.stringify(args)}`);
  assert.equal(upstream.actions.length, before);
  const partial = await call('run', { script: 'mock', id: 'partial', all: true });
  assert.equal(partial.isError, true);
  assert.equal(value(partial).results[0].status, 'sent'); // never convert sent into execution success
  const failed = await call('stop', { id: 'upstream-error', exact: true });
  assert.equal(failed.isError, true);
  assert.equal(value(failed).status, 409);
  const offline = await setup(t, { url: 'http://127.0.0.1:1', timeout: 100 });
  assert.equal((await offline.call('status')).isError, true);
  const oversized = path.join(folder, 'big.js');
  await fs.writeFile(oversized, Buffer.alloc(4 * 1024 * 1024 + 1));
  assert.equal((await call('run', { file: oversized })).isError, true);
  assert.equal((await call('bytes', { file: folder, command: 'test' })).isError, true);
});

test('MCP roundtrip through real bridge HTTP and mock Android WebSocket, selection, events and project bytes', { timeout: 30000 }, async t => {
  const { bridge, url } = await fixture(t, { token: 'bridge-test-token' });
  const first = await device(t, bridge, { name: 'Same' });
  const second = await device(t, bridge, { name: 'Same' });
  const { call } = await setup(t, { url, token: 'bridge-test-token' });
  assert.equal(value(await call('devices')).length, 2);
  assert.equal((await call('eval', { script: 'mock-only' })).isError, true);
  assert.equal((await call('eval', { script: 'mock-only', device: 'Same' })).isError, true);
  assert.equal((await call('eval', { script: 'mock-only', device: 'missing' })).isError, true);
  const response = await call('eval', { script: 'console.log("mock-only")', id: 'mcp-id', device: first.id });
  assert.equal(value(response).results[0].status, 'sent');
  assert.deepEqual((await first.next()).data, { command: 'run', id: 'mcp-id', name: 'mcp-id', script: 'console.log("mock-only")' });
  await call('save', { script: 'mock', id: 'all-mock', all: true });
  assert.equal((await first.next()).data.id, 'all-mock');
  assert.equal((await second.next()).data.id, 'all-mock');
  bridge.publish('log', { deviceId: first.id, data: { log: 'mock evidence only' } });
  const logs = value(await call('logs', { device: first.id }));
  assert.equal(logs.at(-1).data.log, 'mock evidence only');
  assert.deepEqual(value(await call('logs', { since: logs.at(-1).sequence })), []);
  const folder = path.join(await temp(t), 'project');
  assert.notEqual((await call('new_project', { folder, name: 'Mock' })).isError, true);
  const original = await fs.readFile(path.join(folder, 'main.js'), 'utf8');
  assert.equal((await call('new_project', { folder })).isError, true);
  assert.equal(await fs.readFile(path.join(folder, 'main.js'), 'utf8'), original);
  const transfer = await call('save_project', { folder, device: first.id });
  assert.equal(value(transfer).results[0].status, 'sent');
  assert.ok(Buffer.isBuffer(await first.next()));
  assert.equal((await first.next()).data.command, 'save_project');
});

test('named-script tools share offline registry, input validation and stable identities with CLI', { timeout: 20000 }, async t => {
  const config = await temp(t);
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = config;
  t.after(() => { if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous; });
  const scriptFolder = path.join(config, 'autox/scripts/demo');
  await fs.mkdir(scriptFolder, { recursive: true });
  await fs.writeFile(path.join(scriptFolder, 'script.json'), JSON.stringify({ schemaVersion: 1, name: 'demo', description: 'Mock script', runtime: 'autox', entry: 'main.js', parameters: { message: { type: 'string', required: true } } }));
  await fs.writeFile(path.join(scriptFolder, 'main.js'), 'var input = __AUTOX_INPUT__;\nconsole.log(input.message);');
  const upstream = await fakeUpstream(t);
  const { call } = await setup(t, { url: upstream.url });
  assert.equal(value(await call('scripts_list', { query: 'MOCK' })).scripts[0].name, 'demo');
  const shown = value(await call('scripts_show', { name: 'demo' }));
  assert.equal(value(await call('scripts_validate')).ok, true);
  for (const operation of ['run', 'rerun']) {
    const response = await call(`scripts_${operation}`, { name: 'demo', input: { message: '";notHostCode()//' }, device: 'mock' });
    assert.notEqual(response.isError, true);
    assert.equal(upstream.actions.at(-1).id, shown.id);
    assert.equal(upstream.actions.at(-1).action, operation);
    assert.match(upstream.actions.at(-1).script, /JSON.parse/);
    assert.doesNotMatch(upstream.actions.at(-1).script, /__AUTOX_INPUT__/);
  }
  await call('scripts_stop', { name: 'demo' });
  assert.deepEqual(upstream.actions.at(-1), { action: 'stop', id: shown.id, all: false });
  const before = upstream.actions.length;
  for (const input of [{}, { message: 1 }, { message: 'x', unknown: true }]) assert.equal((await call('scripts_run', { name: 'demo', input })).isError, true);
  assert.equal((await call('scripts_show', { name: 'missing' })).isError, true);
  assert.equal(upstream.actions.length, before);
  await fs.writeFile(path.join(scriptFolder, 'main.js'), 'var wrong = __AUTOX_INPUT__;');
  assert.equal((await call('scripts_validate')).isError, true);
});

function request(url, { method = 'POST', headers = {}, body = '{}' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), accept: 'application/json, text/event-stream', ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', error => reject(new Error(`${method} ${url} headers=${JSON.stringify(headers)} bytes=${Buffer.byteLength(body)}: ${error.message}`, { cause: error })));
    req.end(body);
  });
}

test('HTTP security, protocol validation, bounded bodies and stop frees port without stopping bridge', { timeout: 30000 }, async t => {
  for (const host of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '192.168.1.1']) await assert.rejects(startMcpHttp({ host, port: 0 }), /MCP bearer token/);
  for (const host of ['localhost', 'fe80::1%wlan0']) await assert.rejects(startMcpHttp({ host, port: 0, mcpToken: 'test' }), /numeric IP/);
  for (const mcpToken of [' ', '\t', ' token', 'token ', 'a\nb', '中文']) await assert.rejects(startMcpHttp({ port: 0, mcpToken }), /token/);
  for (const port of [-1, 65536, 1.5]) await assert.rejects(startMcpHttp({ port }), /port/);
  await assert.rejects(startMcpHttp({ timeout: 0 }), /timeout/);
  const upstream = await fakeUpstream(t);
  const { server, call } = await setup(t, { url: upstream.url, mcpToken: 'mcp-only-secret' });
  assert.equal(value(await call('status')).started, true);
  assert.equal(upstream.requests.at(-1).authorization, undefined); // MCP token never forwarded to bridge
  const headers = { authorization: 'Bearer mcp-only-secret' };
  assert.equal((await request(server.url)).status, 401);
  assert.equal((await request(server.url, { headers: { ...headers, origin: 'null' } })).status, 403);
  assert.equal((await request(server.url, { headers: { ...headers, origin: 'https://evil.test' } })).status, 403);
  assert.equal((await request(server.url, { headers: { ...headers, host: 'evil.test' } })).status, 403);
  assert.equal((await request(server.url + '/wrong', { headers })).status, 404);
  for (const method of ['GET', 'DELETE', 'OPTIONS']) assert.equal((await request(server.url, { method, headers })).status, 405);
  assert.equal((await request(server.url, { headers: { ...headers, 'content-type': 'text/plain' } })).status, 415);
  const invalid = await request(server.url, { headers, body: '{' });
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.body).error.code, -32700);
  assert.equal((await request(server.url, { headers, body: JSON.stringify({ bogus: true }) })).status, 400);
  assert.equal((await request(server.url, { headers: { ...headers, accept: 'text/plain' } })).status, 406);
  assert.equal((await request(server.url, { headers, body: ' '.repeat(8 * 1024 * 1024 + 1) })).status, 413);
  const unsupported = await request(server.url, { headers: { ...headers, 'mcp-protocol-version': '1900-01-01' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  assert.equal(unsupported.status, 400);
  await assert.rejects(startMcpHttp({ port: Number(new URL(server.url).port) }), /EADDRINUSE/);
  await Promise.all([server.stop(), server.stop()]);
  await assert.rejects(fetch(server.url));
  assert.equal(upstream.actions.length, 0);
  const replacement = await startMcpHttp({ port: Number(new URL(server.url).port) });
  t.after(() => replacement.stop());
  // A client disappearing halfway through a JSON body must not leak a request/transport.
  const abandoned = http.request(replacement.url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': 100 } });
  abandoned.on('error', () => {});
  abandoned.write('{');
  await once(abandoned, 'socket');
  abandoned.destroy();
  await replacement.stop();
});

test('wildcard MCP uses independent token, numeric IP Host and real standard HTTP client', { timeout: 20000 }, async t => {
  const upstream = await fakeUpstream(t);
  // The upstream token must never authorize non-loopback MCP on its own.
  await assert.rejects(startMcpHttp({ host: '0.0.0.0', port: 0, token: 'bridge-only' }), /MCP bearer token/);
  const { server, client, call } = await setup(t, { host: '0.0.0.0', url: upstream.url, token: 'bridge-only', mcpToken: 'wildcard-mcp-test' });
  assert.equal(new URL(server.url).hostname, '127.0.0.1');
  assert.equal(client.getServerVersion().name, 'autox-bridge');
  assert.equal((await client.listTools()).tools.length, expectedTools.length);
  assert.equal(value(await call('status')).started, true);
  assert.equal(upstream.requests.at(-1).authorization, 'Bearer bridge-only');
  const headers = { authorization: 'Bearer wildcard-mcp-test' };
  assert.equal((await request(server.url)).status, 401);
  assert.equal((await request(server.url, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await request(server.url, { headers: { authorization: 'Bearer bridge-only' } })).status, 401);
  for (const host of ['evil.test', 'localhost', `127.1:${new URL(server.url).port}`, `127.0.0.1:${Number(new URL(server.url).port) + 1}`, 'user@127.0.0.1:9319', '127.0.0.1:9319/path', '[::1]:9319', '0.0.0.0:9319']) {
    assert.equal((await request(server.url, { headers: { ...headers, host } })).status, 403, host);
  }
  assert.equal((await request(server.url, { headers: { ...headers, origin: 'null' } })).status, 403);
  assert.equal((await request(server.url, { headers: { ...headers, origin: 'https://example.com' } })).status, 403);
  // A real secondary numeric Host with an official client proves wildcard is not tied to bind Host.
  const numericClient = new Client({ name: 'numeric-host-test', version: '1' });
  t.after(() => numericClient.close());
  await numericClient.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { ...headers, host: `192.0.2.23:${new URL(server.url).port}` } },
  }));
  assert.equal((await numericClient.listTools()).tools.length, expectedTools.length);
  assert.equal(value(await numericClient.callTool({ name: 'autox_devices', arguments: {} })).length, 0);
  assert.equal(upstream.actions.length, 0);
});

test('IPv6 wildcard uses bracketed numeric Hosts and rejects IPv4/DNS authorities', { timeout: 15000 }, async t => {
  let server;
  try { server = await startMcpHttp({ host: '::', port: 0, mcpToken: 'ipv6-test' }); }
  catch (error) { if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) { t.skip(`IPv6 not available: ${error.code}`); return; } throw error; }
  t.after(() => server.stop());
  const headers = { authorization: 'Bearer ipv6-test' };
  assert.equal(new URL(server.url).hostname, '[::1]');
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal((await request(server.url, { headers, body })).status, 200);
  assert.equal((await request(server.url, { headers: { ...headers, host: `[2001:db8::1]:${new URL(server.url).port}` }, body })).status, 200);
  for (const host of [`localhost:${new URL(server.url).port}`, `127.0.0.1:${new URL(server.url).port}`, `::1:${new URL(server.url).port}`, `[::]:${new URL(server.url).port}`, `[0:0:0:0:0:0:0:0]:${new URL(server.url).port}`]) {
    assert.equal((await request(server.url, { headers: { ...headers, host }, body })).status, 403);
  }
});

test('mcp CLI starts on ephemeral HTTP, SIGTERM cleans up only itself, help redacts token', { timeout: 30000 }, async t => {
  const upstream = await fakeUpstream(t);
  const child = spawn(process.execPath, [bin, '--url', upstream.url, '--json', 'mcp', '--port', '0'], { env: { ...process.env, AUTOX_MCP_TOKEN: 'cli-test-secret' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const output = await new Promise((resolve, reject) => {
    let pending = '';
    child.stdout.on('data', chunk => { pending += chunk; if (pending.includes('\n')) resolve(JSON.parse(pending.split('\n')[0])); });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`CLI exited ${code}: ${stderr}`)));
  });
  assert.equal(output.transport, 'streamable-http');
  const client = new Client({ name: 'cli-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(output.url), { requestInit: { headers: { authorization: 'Bearer cli-test-secret' } } }));
  await client.listTools();
  await client.close();
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  await assert.rejects(fetch(output.url));
  assert.equal(upstream.actions.length, 0);
  const program = buildProgram();
  const help = program.commands.find(command => command.name() === 'mcp').helpInformation();
  assert.match(help, /mcp-token/);
  assert.doesNotMatch(help, /cli-test-secret/);
});
