import { describe, expect, it } from 'vitest';
import { dedupe, envPrefixFor, operationName, sanitizeToolName, slugFor } from '../src/tools.js';
import type { Manifest, ToolDefinition } from '../src/runtime/server.js';
import { manifestFor } from './helpers.js';

const tool = (m: Manifest, name: string): ToolDefinition => {
  const t = m.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

describe('naming helpers', () => {
  it('sanitises tool names to [A-Za-z0-9_-] and 64 chars', () => {
    expect(sanitizeToolName('create animal (v2)')).toBe('create_animal_v2');
    expect(sanitizeToolName('pets.list')).toBe('pets_list');
    expect(sanitizeToolName('***')).toBe('operation');
    expect(sanitizeToolName('a'.repeat(100))).toHaveLength(64);
  });
  it('derives names from method and path when operationId is missing', () => {
    expect(operationName({ method: 'get', path: '/users/{id}/posts' })).toBe('get_users_id_posts');
  });
  it('dedupes with numeric suffixes within the length limit', () => {
    const taken = new Set<string>();
    expect(dedupe('x', taken)).toBe('x');
    expect(dedupe('x', taken)).toBe('x_2');
    expect(dedupe('x', taken)).toBe('x_3');
    const long = 'a'.repeat(64);
    expect(dedupe(long, taken)).toBe(long);
    expect(dedupe(long, taken)).toBe(`${'a'.repeat(62)}_2`);
  });
  it('derives env prefixes and slugs from the title', () => {
    expect(envPrefixFor('Swagger Petstore')).toBe('SWAGGER_PETSTORE');
    expect(envPrefixFor('myAPI v2')).toBe('MY_API_V2');
    expect(envPrefixFor('123 Go')).toBe('API_123_GO');
    expect(envPrefixFor('!!!')).toBe('API');
    expect(slugFor('Edge Case API!')).toBe('edge-case-api');
  });
});

describe('petstore (OpenAPI 3.0)', () => {
  it('creates one tool per operation with names from operationId', async () => {
    const { manifest, warnings } = await manifestFor('petstore.yaml');
    expect(manifest.tools.map((t) => t.name)).toEqual([
      'listPets',
      'createPet',
      'getPet',
      'updatePet',
      'deletePet',
      'getInventory',
      'placeOrder',
    ]);
    expect(manifest.baseUrl).toBe('https://petstore.example.com/v1');
    expect(manifest.envPrefix).toBe('PETSTORE');
    expect(manifest.name).toBe('petstore-mcp');
    expect(warnings).toEqual([]);
  });

  it('builds query parameter schemas', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const t = tool(manifest, 'listPets');
    expect(t.description).toBe('List pets\n\nReturns all pets, optionally filtered by status.\n\nHTTP: GET /pets');
    expect(t.title).toBe('List pets');
    expect(t.inputSchema).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', format: 'int32', minimum: 1, maximum: 100, description: 'How many items to return (query parameter)' },
        status: {
          type: 'array',
          items: { type: 'string', enum: ['available', 'pending', 'sold'] },
          description: '(query parameter)',
        },
      },
    });
    expect(t.annotations).toEqual({ title: 'List pets', readOnlyHint: true, idempotentHint: true, openWorldHint: true });
  });

  it('resolves path-level $ref parameters and allOf bodies (readOnly dropped)', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const get = tool(manifest, 'getPet');
    expect(get.inputSchema['required']).toEqual(['petId']);
    expect(get.http.params).toEqual([{ arg: 'petId', name: 'petId', in: 'path', required: true }]);

    const put = tool(manifest, 'updatePet');
    expect(put.inputSchema['properties']).toMatchObject({
      body: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', examples: ['Rex'] }, tag: { type: ['string', 'null'] } },
      },
    });
    expect(JSON.stringify(put.inputSchema)).not.toContain('"id"');
    expect(put.annotations.destructiveHint).toBe(true);
  });

  it('marks required request bodies', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const create = tool(manifest, 'createPet');
    expect(create.inputSchema['required']).toEqual(['body']);
    expect(create.http.body).toEqual({ arg: 'body', contentType: 'application/json', required: true });
    expect(create.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });

  it('maps security requirements and env vars', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    expect(manifest.securitySchemes).toEqual({
      api_key: { type: 'apiKey', in: 'header', name: 'X-API-Key', env: { value: 'PETSTORE_API_KEY' } },
    });
    expect(tool(manifest, 'listPets').http.security).toEqual([['api_key']]);
    expect(tool(manifest, 'getInventory').http.security).toEqual([]);
  });

  it('filters by tag, excluded operations (with globs) and read-only', async () => {
    const byTag = await manifestFor('petstore.yaml', { includeTags: ['STORE'] });
    expect(byTag.manifest.tools.map((t) => t.name)).toEqual(['getInventory', 'placeOrder']);
    expect(byTag.skipped).toHaveLength(5);

    const excluded = await manifestFor('petstore.yaml', { excludeOps: ['deletePet', '*Order'] });
    expect(excluded.manifest.tools.map((t) => t.name)).not.toContain('deletePet');
    expect(excluded.manifest.tools.map((t) => t.name)).not.toContain('placeOrder');
    expect(excluded.manifest.tools).toHaveLength(5);

    const ro = await manifestFor('petstore.yaml', { readOnly: true });
    expect(ro.manifest.tools.map((t) => t.name)).toEqual(['listPets', 'getPet', 'getInventory']);
  });

  it('warns when the tool count exceeds --max-tools', async () => {
    const { warnings } = await manifestFor('petstore.yaml', { maxTools: 3 });
    expect(warnings.join('\n')).toMatch(/7 tools generated \(more than 3\)/);
    const none = await manifestFor('petstore.yaml', { includeTags: ['nope'] });
    expect(none.warnings.join('\n')).toMatch(/No tools were generated/);
  });

  it('honours --name and --env-prefix', async () => {
    const { manifest } = await manifestFor('petstore.yaml', { name: 'pets', envPrefix: 'my-pets' });
    expect(manifest.name).toBe('pets');
    expect(manifest.envPrefix).toBe('MY_PETS');
    expect(manifest.securitySchemes['api_key']).toMatchObject({ env: { value: 'MY_PETS_API_KEY' } });
  });
});

describe('edge cases (OpenAPI 3.1)', () => {
  it('sanitises, dedupes and truncates names', async () => {
    const { manifest, warnings } = await manifestFor('edge-cases.yaml');
    const names = manifest.tools.map((t) => t.name);
    expect(names).toContain('create_animal_v2');
    expect(names).toContain('getAnimal');
    expect(names).toContain('getAnimal_2');
    expect(names).toContain('put_trees');
    for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(new Set(names).size).toBe(names.length);
    expect(warnings.join('\n')).toMatch(/"getAnimal" was duplicated/);
  });

  it('renames colliding parameters and records wire names', async () => {
    const { manifest } = await manifestFor('edge-cases.yaml');
    const t = tool(manifest, 'getAnimal');
    expect(Object.keys(t.inputSchema['properties'] as object)).toEqual([
      'id',
      'query_id',
      'X-Request-ID',
      'SESSION_HINT',
      'filter',
      'tags',
      'where',
    ]);
    expect(t.http.params.find((p) => p.arg === 'query_id')).toEqual({ arg: 'query_id', name: 'id', in: 'query', required: false });
    expect(t.http.params.find((p) => p.arg === 'filter')).toMatchObject({ style: 'deepObject', explode: true });
    expect(t.http.params.find((p) => p.arg === 'where')).toMatchObject({ json: true });
  });

  it('keeps oneOf bodies, cuts recursion and picks +json content types', async () => {
    const { manifest } = await manifestFor('edge-cases.yaml');
    const create = tool(manifest, 'create_animal_v2');
    expect(create.http.body?.contentType).toBe('application/vnd.api+json');
    const body = (create.inputSchema['properties'] as Record<string, Record<string, unknown>>)['body'];
    expect(body?.['oneOf']).toHaveLength(2);
    expect(create.http.security).toEqual([['bearerAuth'], ['basicAuth']]);

    const trees = tool(manifest, 'put_trees');
    expect(JSON.stringify(trees.inputSchema)).toContain('Recursive reference to Node');
    expect(trees.http.security).toEqual([]); // digest is unsupported, so the requirement is dropped
  });

  it('documents unsupported features as warnings', async () => {
    const { warnings, manifest } = await manifestFor('edge-cases.yaml');
    const all = warnings.join('\n');
    expect(all).toMatch(/oauth2.*access token/);
    expect(all).toMatch(/digest.*not supported/);
    expect(all).toMatch(/External \$ref/);
    expect(all).toMatch(/application\/octet-stream are not supported/);
    expect(all).toMatch(/relative; set EDGE_CASE_API_BASE_URL/);
    expect(manifest.baseUrl).toBe('');
    expect(tool(manifest, 'upload').description).toMatch(/^\[Deprecated\]/);
    expect(tool(manifest, 'upload').http.body).toBeUndefined();
  });

  it('maps every auth scheme type to env vars', async () => {
    const { manifest } = await manifestFor('edge-cases.yaml');
    expect(manifest.securitySchemes).toEqual({
      bearerAuth: { type: 'bearer', env: { token: 'EDGE_CASE_API_BEARER_AUTH_TOKEN' } },
      basicAuth: {
        type: 'basic',
        env: { username: 'EDGE_CASE_API_BASIC_AUTH_USERNAME', password: 'EDGE_CASE_API_BASIC_AUTH_PASSWORD' },
      },
      oauth: { type: 'bearer', env: { token: 'EDGE_CASE_API_OAUTH_TOKEN' } },
      sessionCookie: { type: 'apiKey', in: 'cookie', name: 'SESSION', env: { value: 'EDGE_CASE_API_SESSION_COOKIE' } },
    });
  });

  it('builds form-urlencoded bodies', async () => {
    const { manifest } = await manifestFor('edge-cases.yaml');
    const form = manifest.tools.find((t) => t.http.path === '/forms');
    expect(form?.name).toHaveLength(64);
    expect(form?.http.body?.contentType).toBe('application/x-www-form-urlencoded');
  });
});

describe('Swagger 2.0', () => {
  it('converts host/basePath, body and formData parameters', async () => {
    const { manifest, warnings } = await manifestFor('swagger2.json');
    expect(manifest.baseUrl).toBe('https://legacy.example.com/api');
    expect(manifest.tools.map((t) => t.name)).toEqual(['listItems', 'createItem', 'uploadPhoto']);

    const list = tool(manifest, 'listItems');
    expect(list.http.params.find((p) => p.name === 'ids')).toMatchObject({ style: 'form', explode: true });
    expect(list.http.params.find((p) => p.name === 'sort')).toMatchObject({ style: 'pipeDelimited', explode: false });
    expect((list.inputSchema['properties'] as Record<string, unknown>)['max']).toEqual({
      type: 'integer',
      exclusiveMaximum: 50,
      description: '(query parameter)',
    });

    const create = tool(manifest, 'createItem');
    expect(create.http.body).toEqual({ arg: 'body', contentType: 'application/json', required: true });
    expect((create.inputSchema['properties'] as Record<string, unknown>)['body']).toEqual({
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string' }, price: { type: 'number' } },
      description: '(request body, sent as application/json)',
    });
    expect(create.http.security).toEqual([['basic']]);

    const upload = tool(manifest, 'uploadPhoto');
    expect(upload.http.body?.contentType).toBe('multipart/form-data');
    expect(upload.inputSchema['required']).toEqual(['itemId', 'body']);
    expect(warnings.join('\n')).toMatch(/File upload/);

    expect(manifest.securitySchemes).toEqual({
      basic: { type: 'basic', env: { username: 'LEGACY_STORE_BASIC_USERNAME', password: 'LEGACY_STORE_BASIC_PASSWORD' } },
      key: { type: 'apiKey', in: 'query', name: 'api_key', env: { value: 'LEGACY_STORE_KEY' } },
    });
  });
});
