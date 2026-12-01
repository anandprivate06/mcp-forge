import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadSpec, parseSpecText } from '../src/load.js';
import { buildModel } from '../src/model.js';
import { ForgeRuntime, httpOptionsFromEnv, startHttp } from '../src/runtime/server.js';
import { manifestFor, startMock, text } from './helpers.js';

describe('streamable HTTP transport', () => {
  it('serves tools over HTTP to the SDK client', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const mock = await startMock();
    const runtime = new ForgeRuntime(manifest, { PETSTORE_BASE_URL: mock.url });
    const handle = await startHttp(runtime, { port: 0 });
    const client = new Client({ name: 'http-test', version: '0.0.0' });
    try {
      expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(7);
      const res = await client.callTool({ name: 'getInventory', arguments: {} });
      expect(text(res)).toContain('HTTP 200');
      expect(mock.requests).toHaveLength(1);
    } finally {
      await client.close();
      await handle.close();
      await mock.close();
    }
  });

});

/** POST tools/list with raw headers (fetch() cannot override Host). Resolves to the HTTP status. */
function rawPost(url: string, headers: Record<string, string>): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  });
}

const TOKEN = 'a-test-token-of-sufficient-length';

describe('HTTP transport security', () => {
  async function runtime() {
    const { manifest } = await manifestFor('petstore.yaml');
    return new ForgeRuntime(manifest, {});
  }

  it('rejects a wrong Host header on every bind mode', async () => {
    const rt = await runtime();
    const modes = [
      { port: 0 },
      { port: 0, host: '127.0.0.1', allowedHosts: ['mcp.internal'] },
      { port: 0, host: '0.0.0.0', allowRemote: true, token: TOKEN },
    ];
    for (const opts of modes) {
      const h = await startHttp(rt, opts);
      try {
        const auth = { authorization: `Bearer ${TOKEN}` };
        expect(await rawPost(h.url, { host: 'evil.example.com', ...auth }), JSON.stringify(opts)).toBe(403);
        expect(await rawPost(h.url, { host: 'evil.example.com:1234', ...auth })).toBe(403);
        // A loopback Host is accepted (status depends only on the MCP exchange, not on the guard).
        expect(await rawPost(h.url, { host: 'localhost', ...auth })).not.toBe(403);
      } finally {
        await h.close();
      }
    }
  });

  it('accepts explicitly allowed hosts (case-insensitive) and rejects foreign Origins', async () => {
    const h = await startHttp(await runtime(), { port: 0, allowedHosts: ['MCP.Internal'] });
    try {
      expect(await rawPost(h.url, { host: 'mcp.internal:8080' })).not.toBe(403);
      expect(await rawPost(h.url, { host: 'localhost', origin: 'https://evil.example.com' })).toBe(403);
      expect(await rawPost(h.url, { host: 'localhost', origin: 'not a url' })).toBe(403);
      expect(await rawPost(h.url, { host: 'localhost', origin: 'http://localhost:5173' })).not.toBe(403);
    } finally {
      await h.close();
    }
  });

  it('refuses non-loopback binds without opt-in, and remote mode without a strong token', async () => {
    const rt = await runtime();
    await expect(startHttp(rt, { port: 0, host: '0.0.0.0' })).rejects.toThrow(/--allow-remote/);
    await expect(startHttp(rt, { port: 0, host: '0.0.0.0', allowRemote: true })).rejects.toThrow(/MCP_FORGE_HTTP_TOKEN/);
    await expect(startHttp(rt, { port: 0, host: '0.0.0.0', allowRemote: true, token: 'short' })).rejects.toThrow(/at least 16/);
  });

  it('requires the bearer token when configured (401 for missing or bad token)', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const mock = await startMock();
    const h = await startHttp(new ForgeRuntime(manifest, { PETSTORE_BASE_URL: mock.url }), {
      port: 0,
      host: '0.0.0.0',
      allowRemote: true,
      token: TOKEN,
    });
    try {
      expect(await rawPost(h.url, { host: 'localhost' })).toBe(401);
      expect(await rawPost(h.url, { host: 'localhost', authorization: 'Bearer wrong-token-wrong-token' })).toBe(401);
      expect(await rawPost(h.url, { host: 'localhost', authorization: TOKEN })).toBe(401);

      const client = new Client({ name: 'http-test', version: '0.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(h.url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }),
      );
      try {
        const res = await client.callTool({ name: 'getInventory', arguments: {} });
        expect(text(res)).toContain('HTTP 200');
      } finally {
        await client.close();
      }
    } finally {
      await h.close();
      await mock.close();
    }
  });

  it('reads token and allowed hosts from the environment', () => {
    expect(httpOptionsFromEnv({ MCP_FORGE_HTTP_TOKEN: TOKEN, MCP_FORGE_ALLOWED_HOSTS: 'a.internal, b.internal' })).toEqual({
      token: TOKEN,
      allowedHosts: ['a.internal', 'b.internal'],
    });
    expect(httpOptionsFromEnv({})).toEqual({ token: undefined, allowedHosts: undefined });
  });

  it('returns 404 for paths other than /mcp', async () => {
    const h = await startHttp(await runtime(), { port: 0 });
    try {
      expect((await fetch(h.url.replace('/mcp', '/other'))).status).toBe(404);
    } finally {
      await h.close();
    }
  });
});

describe('spec loading', () => {
  it('parses YAML and JSON and validates the document type', () => {
    expect(parseSpecText('{"openapi":"3.0.0","paths":{}}')['openapi']).toBe('3.0.0');
    expect(parseSpecText('swagger: "2.0"\npaths: {}\n')['swagger']).toBe('2.0');
    expect(() => parseSpecText('openapi: 2.0\npaths: {}')).toThrow(/Not an OpenAPI 3.x or Swagger 2.0/);
    expect(() => parseSpecText('openapi: 3.0.0\n')).toThrow(/no "paths"/);
    expect(() => parseSpecText('- a\n- b')).toThrow(/must be a JSON\/YAML object/);
    expect(() => parseSpecText('{bad', 'x.json')).toThrow(/Invalid JSON/);
  });

  it('loads a spec over HTTP and resolves relative server URLs against it', async () => {
    const yaml = 'openapi: 3.0.0\ninfo: {title: Remote, version: "1"}\nservers: [{url: /v2}]\npaths:\n  /a:\n    get: {operationId: a}\n';
    const mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/yaml' });
      res.end(yaml);
    });
    try {
      const spec = await loadSpec(`${mock.url}/specs/openapi.yaml`);
      expect(spec.sourceUrl).toBe(`${mock.url}/specs/openapi.yaml`);
      const model = buildModel(spec.doc, spec.sourceUrl);
      expect(model.baseUrl).toBe(`${mock.url}/v2`);
      expect(model.warnings).toEqual([]);
    } finally {
      await mock.close();
    }
  });

  it('reports HTTP failures and unsupported URL schemes', async () => {
    const mock = await startMock((_req, res) => res.writeHead(500).end());
    try {
      await expect(loadSpec(`${mock.url}/x.json`)).rejects.toThrow(/HTTP 500/);
    } finally {
      await mock.close();
    }
    await expect(loadSpec('ftp://example.com/spec.yaml')).rejects.toThrow(/Only http/);
  });
});
