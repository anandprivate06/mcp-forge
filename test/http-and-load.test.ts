import { request } from 'node:http';
import { describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadSpec, parseSpecText } from '../src/load.js';
import { buildModel } from '../src/model.js';
import { ForgeRuntime, startHttp } from '../src/runtime/server.js';
import { manifestFor, startMock, text } from './helpers.js';

describe('streamable HTTP transport', () => {
  it('serves tools over HTTP to the SDK client', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const mock = await startMock();
    const runtime = new ForgeRuntime(manifest, { PETSTORE_BASE_URL: mock.url });
    const handle = await startHttp(runtime, 0);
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

  it('rejects non-local Host headers and unknown paths', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const handle = await startHttp(new ForgeRuntime(manifest, {}), 0);
    try {
      // fetch() cannot override Host, so use node:http directly (simulates DNS rebinding).
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          handle.url,
          { method: 'POST', headers: { host: 'evil.example.com', 'content-type': 'application/json', accept: 'application/json, text/event-stream' } },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
      });
      expect(status).toBe(403);
      const missing = await fetch(handle.url.replace('/mcp', '/other'));
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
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
