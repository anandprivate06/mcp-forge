import { afterEach, describe, expect, it } from 'vitest';
import {
  buildRequest,
  RateLimiter,
  resolveConfig,
  validateArgs,
  type Manifest,
  type ToolDefinition,
} from '../src/runtime/server.js';
import { connect, manifestFor, startMock, text, type Mock } from './helpers.js';

let mock: Mock | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

function findTool(m: Manifest, name: string): ToolDefinition {
  const t = m.tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

describe('validateArgs', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: {
      id: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string' } },
      mode: { enum: ['a', 'b'] },
      n: { type: ['number', 'null'] },
    },
  };
  it('accepts valid input', () => {
    expect(validateArgs(schema, { id: 1, tags: ['x'], mode: 'a', n: null })).toEqual([]);
    expect(validateArgs(schema, { id: 1, n: 1.5 })).toEqual([]);
  });
  it('reports missing, wrong-typed, unknown and out-of-enum values', () => {
    const errs = validateArgs(schema, { tags: [1], mode: 'c', extra: true });
    expect(errs).toEqual([
      'arguments.id: is required',
      'arguments.tags[0]: expected string, got integer',
      'arguments.mode: must be one of ["a","b"]',
      'arguments.extra: unknown property',
    ]);
    expect(validateArgs(schema, { id: 1.5 })).toEqual(['arguments.id: expected integer, got number']);
  });
});

describe('RateLimiter', () => {
  it('allows a burst then refills over time', () => {
    let now = 0;
    const rl = new RateLimiter(2, () => now);
    expect(rl.take()).toBe(0);
    expect(rl.take()).toBe(0);
    expect(rl.take()).toBe(30_000);
    now = 30_000;
    expect(rl.take()).toBe(0);
  });
});

describe('resolveConfig', () => {
  it('reads env, applies defaults and rejects bad values', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const c = resolveConfig(manifest, { PETSTORE_API_KEY: 'k', PETSTORE_TIMEOUT_MS: '500' });
    expect(c.baseUrl.href).toBe('https://petstore.example.com/v1');
    expect(c.timeoutMs).toBe(500);
    expect(c.maxResponseBytes).toBe(100_000);
    expect(c.credentials).toEqual({ PETSTORE_API_KEY: 'k' });
    expect(() => resolveConfig(manifest, { PETSTORE_RATE_LIMIT_PER_MINUTE: 'lots' })).toThrow(/positive number/);
    expect(() => resolveConfig(manifest, { PETSTORE_BASE_URL: 'ftp://x' })).toThrow(/http or https/);
    expect(() => resolveConfig(manifest, { PETSTORE_BASE_URL: 'https://u:p@x.example' })).toThrow(/credentials/);
  });
  it('requires a base URL when the spec has none', async () => {
    const { manifest } = await manifestFor('edge-cases.yaml');
    expect(() => resolveConfig(manifest, {})).toThrow(/EDGE_CASE_API_BASE_URL/);
  });
});

describe('buildRequest', () => {
  it('serialises path, query styles, headers, cookies and JSON-content params', async () => {
    const { manifest } = await manifestFor('edge-cases.yaml');
    const config = resolveConfig(manifest, { EDGE_CASE_API_BASE_URL: 'https://api.example.com/base/', EDGE_CASE_API_OAUTH_TOKEN: 't0k' });
    const { url, init } = buildRequest(
      findTool(manifest, 'getAnimal'),
      {
        id: 'a b/c',
        query_id: 'q',
        'X-Request-ID': 'req-1',
        SESSION_HINT: 'h',
        filter: { color: 'red', size: 'L' },
        tags: ['x', 'y'],
        where: { age: 3 },
      },
      manifest,
      config,
    );
    expect(url.pathname).toBe('/base/animals/a%20b%2Fc');
    expect([...url.searchParams]).toEqual([
      ['id', 'q'],
      ['filter[color]', 'red'],
      ['filter[size]', 'L'],
      ['tags', 'x,y'],
      ['where', '{"age":3}'],
    ]);
    expect(init.headers.get('x-request-id')).toBe('req-1');
    expect(init.headers.get('cookie')).toBe('SESSION_HINT=h');
    expect(init.headers.get('authorization')).toBe('Bearer t0k');
    expect(init.method).toBe('GET');
  });

  it('serialises Swagger collection formats', async () => {
    const { manifest } = await manifestFor('swagger2.json');
    const config = resolveConfig(manifest, {});
    const { url } = buildRequest(findTool(manifest, 'listItems'), { ids: [1, 2], sort: ['a', 'b'] }, manifest, config);
    expect(url.search).toBe('?ids=1&ids=2&sort=a%7Cb');
  });

  it('refuses path traversal and header injection', async () => {
    const { manifest } = await manifestFor('edge-cases.yaml');
    const config = resolveConfig(manifest, { EDGE_CASE_API_BASE_URL: 'https://api.example.com' });
    const t = findTool(manifest, 'getAnimal');
    expect(() => buildRequest(t, { id: '..' }, manifest, config)).toThrow(/must not be/);
    expect(() => buildRequest(t, { id: 'x', 'X-Request-ID': 'a\r\nX-Evil: 1' }, manifest, config)).toThrow(/invalid characters/);
    expect(() => buildRequest(t, {}, manifest, config)).toThrow(/Missing required path parameter "id"/);
  });

  it('chooses the first fully configured auth alternative', async () => {
    const { manifest } = await manifestFor('edge-cases.yaml');
    const t = findTool(manifest, 'create_animal_v2');
    const onlyBasic = resolveConfig(manifest, {
      EDGE_CASE_API_BASE_URL: 'https://api.example.com',
      EDGE_CASE_API_BASIC_AUTH_USERNAME: 'u',
      EDGE_CASE_API_BASIC_AUTH_PASSWORD: 'p',
    });
    const r1 = buildRequest(t, { body: { kind: 'cat', meows: true } }, manifest, onlyBasic);
    expect(r1.init.headers.get('authorization')).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
    expect(r1.init.headers.get('content-type')).toBe('application/vnd.api+json');
    expect(r1.init.body).toBe('{"kind":"cat","meows":true}');

    const none = resolveConfig(manifest, { EDGE_CASE_API_BASE_URL: 'https://api.example.com', EDGE_CASE_API_BASIC_AUTH_USERNAME: 'u' });
    expect(buildRequest(t, {}, manifest, none).init.headers.has('authorization')).toBe(false);
  });

  it('sends apiKey in query and cookie and form-encodes bodies', async () => {
    const sw = await manifestFor('swagger2.json');
    const swConfig = resolveConfig(sw.manifest, { LEGACY_STORE_KEY: 'sekret' });
    expect(buildRequest(findTool(sw.manifest, 'listItems'), {}, sw.manifest, swConfig).url.searchParams.get('api_key')).toBe('sekret');

    const edge = await manifestFor('edge-cases.yaml');
    const formTool = edge.manifest.tools.find((x) => x.http.path === '/forms') as ToolDefinition;
    const cfg = resolveConfig(edge.manifest, { EDGE_CASE_API_BASE_URL: 'https://api.example.com', EDGE_CASE_API_SESSION_COOKIE: 'abc' });
    const { init } = buildRequest(formTool, { body: { name: 'A B', age: 3 } }, edge.manifest, cfg);
    expect(init.body).toBe('name=A+B&age=3');
    expect(init.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(init.headers.get('cookie')).toBe('SESSION=abc');
  });
});

describe('MCP server end to end (in-memory client, local mock API)', () => {
  it('lists tools with schemas and annotations', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const c = await connect(manifest, { PETSTORE_BASE_URL: 'http://127.0.0.1:9' });
    try {
      const { tools } = await c.client.listTools();
      expect(tools.map((t) => t.name)).toEqual(manifest.tools.map((t) => t.name));
      const get = tools.find((t) => t.name === 'getPet');
      expect(get?.inputSchema).toEqual(findTool(manifest, 'getPet').inputSchema);
      expect(get?.annotations?.readOnlyHint).toBe(true);
      expect(get?.title).toBe('Get a pet by id');
    } finally {
      await c.close();
    }
  });

  it('works with the 2026-07-28 protocol era too', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    mock = await startMock();
    const c = await connect(manifest, { PETSTORE_BASE_URL: `${mock.url}/v1` }, {}, true);
    try {
      const { tools } = await c.client.listTools();
      expect(tools).toHaveLength(7);
      const res = await c.client.callTool({ name: 'getInventory', arguments: {} });
      expect(text(res)).toContain('HTTP 200');
    } finally {
      await c.close();
    }
  });

  it('calls the API with path params, query, auth header and JSON body', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    mock = await startMock();
    const c = await connect(manifest, { PETSTORE_BASE_URL: `${mock.url}/v1`, PETSTORE_API_KEY: 'secret-key-123' });
    try {
      const list = await c.client.callTool({ name: 'listPets', arguments: { limit: 5, status: ['available', 'sold'] } });
      expect(list.isError).toBeFalsy();
      expect(text(list)).toContain('HTTP 200 OK');
      expect(text(list)).toContain('"ok": true');
      expect(mock.requests[0]).toMatchObject({ method: 'GET', url: '/v1/pets?limit=5&status=available&status=sold' });
      expect(mock.requests[0]?.headers['x-api-key']).toBe('secret-key-123');

      const created = await c.client.callTool({ name: 'createPet', arguments: { body: { name: 'Rex', tag: null } } });
      expect(created.isError).toBeFalsy();
      expect(mock.requests[1]).toMatchObject({ method: 'POST', url: '/v1/pets', body: '{"name":"Rex","tag":null}' });
      expect(mock.requests[1]?.headers['content-type']).toBe('application/json');

      await c.client.callTool({ name: 'deletePet', arguments: { petId: 42 } });
      expect(mock.requests[2]).toMatchObject({ method: 'DELETE', url: '/v1/pets/42' });

      // security: [] on this operation, so no key is sent
      await c.client.callTool({ name: 'getInventory', arguments: {} });
      expect(mock.requests[3]?.headers['x-api-key']).toBeUndefined();

      // the secret never appears in tool output
      expect(text(list)).not.toContain('secret-key-123');
    } finally {
      await c.close();
    }
  });

  it('returns validation errors without calling the API', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    mock = await startMock();
    const c = await connect(manifest, { PETSTORE_BASE_URL: mock.url });
    try {
      const res = await c.client.callTool({ name: 'getPet', arguments: { petId: 'abc', nope: 1 } });
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/petId: expected integer, got string/);
      expect(text(res)).toMatch(/nope: unknown property/);
      const missing = await c.client.callTool({ name: 'createPet', arguments: {} });
      expect(text(missing)).toMatch(/body: is required/);
      const unknown = await c.client.callTool({ name: 'noSuchTool', arguments: {} });
      expect(unknown.isError).toBe(true);
      expect(mock.requests).toHaveLength(0);
    } finally {
      await c.close();
    }
  });

  it('marks HTTP errors as tool errors and keeps the body', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    mock = await startMock((_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    });
    const c = await connect(manifest, { PETSTORE_BASE_URL: mock.url });
    try {
      const res = await c.client.callTool({ name: 'getPet', arguments: { petId: 1 } });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain('HTTP 404 Not Found');
      expect(text(res)).toContain('"error": "not found"');
    } finally {
      await c.close();
    }
  });

  it('truncates large responses with a notice', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    mock = await startMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(5000));
    });
    const c = await connect(manifest, { PETSTORE_BASE_URL: mock.url, PETSTORE_MAX_RESPONSE_BYTES: '1000' });
    try {
      const res = await c.client.callTool({ name: 'getInventory', arguments: {} });
      const t = text(res);
      expect(t).toContain('x'.repeat(1000));
      expect(t).not.toContain('x'.repeat(1001));
      expect(t).toContain('response truncated at 1000 bytes');
    } finally {
      await c.close();
    }
  });

  it('times out slow upstream calls', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    mock = await startMock(() => {
      /* never respond */
    });
    const c = await connect(manifest, { PETSTORE_BASE_URL: mock.url, PETSTORE_TIMEOUT_MS: '200' });
    try {
      const res = await c.client.callTool({ name: 'getInventory', arguments: {} });
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/timed out after 200ms/);
    } finally {
      await c.close();
    }
  });

  it('rate limits upstream calls', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    mock = await startMock();
    const c = await connect(manifest, { PETSTORE_BASE_URL: mock.url, PETSTORE_RATE_LIMIT_PER_MINUTE: '2' });
    try {
      for (let i = 0; i < 2; i++) expect((await c.client.callTool({ name: 'getInventory', arguments: {} })).isError).toBeFalsy();
      const third = await c.client.callTool({ name: 'getInventory', arguments: {} });
      expect(third.isError).toBe(true);
      expect(text(third)).toMatch(/Rate limit reached \(2 requests\/minute\)/);
      expect(mock.requests).toHaveLength(2);
    } finally {
      await c.close();
    }
  });

  it('follows same-origin redirects but refuses redirects off the allowlist', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    mock = await startMock((req, res) => {
      if (req.url === '/v1/store/inventory') {
        res.writeHead(302, { location: '/v1/pets' });
        res.end();
      } else if (req.url === '/v1/pets') {
        res.writeHead(302, { location: 'https://evil.example.com/steal' });
        res.end();
      } else {
        res.writeHead(500).end();
      }
    });
    const c = await connect(manifest, { PETSTORE_BASE_URL: `${mock.url}/v1` });
    try {
      const res = await c.client.callTool({ name: 'getInventory', arguments: {} });
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/redirected outside the allowlisted base URL/);
      expect(mock.requests.map((r) => r.url)).toEqual(['/v1/store/inventory', '/v1/pets']);
    } finally {
      await c.close();
    }
  });

  it('reports network failures without leaking the URL', async () => {
    const sw = await manifestFor('swagger2.json');
    // Port 9 (discard) on localhost is closed in test environments: connection refused.
    const c = await connect(sw.manifest, { LEGACY_STORE_BASE_URL: 'http://127.0.0.1:9/api', LEGACY_STORE_KEY: 'topsecret' });
    try {
      const res = await c.client.callTool({ name: 'listItems', arguments: {} });
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/Request failed for GET \/items/);
      expect(text(res)).not.toContain('topsecret');
    } finally {
      await c.close();
    }
  });
});
