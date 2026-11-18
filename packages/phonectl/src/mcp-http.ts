import http from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createPhoneMcp, type PhoneServices } from './mcp.js';

const MAX_BODY_BYTES = 1024 * 1024;
class HttpError extends Error { constructor(message: string, public status: number) { super(message); } }

export interface PhoneMcpHttpOptions {
  host?: string;
  port?: number;
  /** Independent PHONECTL_MCP_TOKEN; never read bridge or execution-backend tokens. Required off loopback. */
  mcpToken?: string;
}
export interface PhoneMcpHttpServer { url: string; stop(): Promise<void> }

/** Only canonical numeric IP authorities, never DNS names, credentials, paths or forwarded headers. */
function numericAuthority(value: string | undefined, port: number, family: number): boolean {
  if (!value) return false;
  const match = /^(?:\[([0-9a-fA-F:]+)\]|([0-9.]+)):(\d+)$/.exec(value);
  if (!match || match[3] !== String(port)) return false;
  const address = match[1] ?? match[2];
  if (isIP(address) !== family) return false;
  const canonical = family === 6 ? new URL(`http://[${address}]`).hostname : address;
  return canonical !== '0.0.0.0' && canonical !== '[::]';
}

/** Start an independent stateless MCP frontend. Non-loopback requires its own bearer token. */
export async function startPhoneMcpHttp({ host = '127.0.0.1', port = 9320, mcpToken = '' }: PhoneMcpHttpOptions = {}, business?: PhoneServices): Promise<PhoneMcpHttpServer> {
  const family = isIP(host);
  if (!family || host.includes('%')) throw new Error('MCP host must be a numeric IP address without a zone-id, not a hostname');
  const canonicalHost = family === 6 ? new URL(`http://[${host}]`).hostname : host;
  const loopback = canonicalHost === '127.0.0.1' || canonicalHost === '[::1]';
  const wildcard = canonicalHost === '0.0.0.0' || canonicalHost === '[::]';
  if (typeof mcpToken !== 'string' || (mcpToken !== '' && !/^[\x21-\x7e]+$/.test(mcpToken))) throw new Error('MCP token must contain non-whitespace printable ASCII only');
  if (!loopback && !mcpToken) throw new Error('Non-loopback MCP binding requires an independent MCP bearer token (PHONECTL_MCP_TOKEN)');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid MCP port');
  const services = business;
  const active = new Set<McpServer>();
  let stopping = false;
  let authority = '';
  let listenPort = port;
  const jsonError = (res: http.ServerResponse, status: number, message: string, code = -32000) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }));
  };
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'no-store');
    // Wildcard listeners accept only numeric IP Host authorities of the bound family.
    // DNS names (including localhost) cannot rebind; all browser Origins remain denied.
    const hostAllowed = wildcard ? numericAuthority(req.headers.host, listenPort, family) : req.headers.host === authority;
    if (req.headers.origin !== undefined || !hostAllowed) return jsonError(res, 403, 'Origin or Host rejected');
    if (mcpToken) {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${mcpToken}`);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        res.setHeader('www-authenticate', 'Bearer');
        return jsonError(res, 401, 'Unauthorized');
      }
    }
    if (stopping) return jsonError(res, 503, 'MCP server is stopping');
    if (req.url !== '/mcp') return jsonError(res, 404, 'Not found');
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return jsonError(res, 405, 'Stateless MCP supports POST only; no SSE subscription or session deletion');
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return jsonError(res, 415, 'Expected application/json');
    // Do not return early from an async iterator: it destroys IncomingMessage and
    // resets the socket before the client can receive the 413 response.
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', failed); req.off('close', closed); };
      const failed = (error: Error) => { cleanup(); reject(error); };
      const closed = () => { if (!req.complete) failed(new Error('Request aborted')); };
      const end = () => { cleanup(); resolve(Buffer.concat(chunks)); };
      const data = (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          cleanup(); req.resume(); reject(new HttpError('MCP request exceeds 1 MiB', 413));
        } else chunks.push(chunk);
      };
      req.on('data', data); req.once('end', end); req.once('error', failed); req.once('close', closed);
    });
    let body: unknown;
    try { body = JSON.parse(buffer.toString('utf8')); }
    catch { return jsonError(res, 400, 'Invalid JSON', -32700); }
    const server = createPhoneMcp(services);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    active.add(server);
    const cleanup = () => { active.delete(server); void server.close().catch(() => {}); };
    res.once('close', cleanup);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      jsonError(res, 500, 'Internal MCP transport error', -32603);
      cleanup();
    }
  };
  const httpServer = http.createServer((req, res) => {
    // Rejected/oversized bodies may still be draining when a peer disconnects.
    // Keep an error listener after body-parser cleanup to avoid uncaught stream errors.
    req.on('error', () => {});
    void handle(req, res).catch(error => {
      jsonError(res, error instanceof HttpError ? error.status : 400, error instanceof HttpError ? error.message : 'Invalid HTTP request');
    });
  });
  httpServer.requestTimeout = 30000;
  httpServer.headersTimeout = 10000;
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => { httpServer.off('listening', ready); reject(error); };
    const ready = () => { httpServer.off('error', failed); resolve(); };
    httpServer.once('error', failed); httpServer.once('listening', ready);
    httpServer.listen({ port, host, ...(family === 6 ? { ipv6Only: true } : {}) });
  });
  const address = httpServer.address() as AddressInfo;
  listenPort = address.port;
  authority = `${canonicalHost}:${address.port}`;
  // A wildcard is a bind address, not a client destination. Return a usable local URL.
  if (wildcard) authority = `${family === 6 ? '[::1]' : '127.0.0.1'}:${address.port}`;
  let stopPromise: Promise<void> | undefined;
  return { url: `http://${authority}/mcp`, stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopPromise = (async () => {
      const closed = new Promise<void>(resolve => httpServer.close(() => resolve()));
      await Promise.allSettled([...active].map(server => server.close()));
      httpServer.closeAllConnections();
      await closed;
    })();
    return stopPromise;
  } };
}
