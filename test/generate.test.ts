import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { generateProject } from '../src/generate.js';
import { main } from '../src/cli.js';
import { fixture, manifestFor, startMock, text } from './helpers.js';

// Generated projects live inside the repo so Node resolves the SDK from our node_modules.
const TMP = fileURLToPath(new URL('./.tmp/', import.meta.url));
const ROOT = fileURLToPath(new URL('../', import.meta.url));

beforeAll(async () => {
  await rm(TMP, { recursive: true, force: true });
  await mkdir(TMP, { recursive: true });
});
afterAll(async () => {
  await rm(TMP, { recursive: true, force: true });
});

function sink(): { write(s: string): boolean; data: string } {
  return {
    data: '',
    write(s: string) {
      this.data += s;
      return true;
    },
  };
}

function baseEnv(extra: Record<string, string>): Record<string, string> {
  return { PATH: process.env['PATH'] ?? '', ...extra };
}

describe('generateProject', () => {
  it('writes a complete standalone project', async () => {
    const { manifest, warnings } = await manifestFor('petstore.yaml');
    const out = join(TMP, 'petstore');
    const files = await generateProject(manifest, { outDir: out, warnings, specSource: 'petstore.yaml' });
    expect(files.sort()).toEqual(
      ['.env.example', '.gitignore', 'README.md', 'mcp-config.example.json', 'package.json', 'src/index.js', 'src/runtime.js', 'test/server.test.js', 'tools.json'].sort(),
    );
    const pkg = JSON.parse(await readFile(join(out, 'package.json'), 'utf8'));
    expect(pkg).toMatchObject({
      name: 'petstore-mcp',
      type: 'module',
      bin: { 'petstore-mcp': './src/index.js' },
      dependencies: { '@modelcontextprotocol/server': '^2.4.0' },
      engines: { node: '>=20' },
    });
    expect(JSON.parse(await readFile(join(out, 'tools.json'), 'utf8'))).toEqual(manifest);

    const env = await readFile(join(out, '.env.example'), 'utf8');
    expect(env).toContain('PETSTORE_BASE_URL=https://petstore.example.com/v1');
    expect(env).toMatch(/^PETSTORE_API_KEY=$/m);
    expect(env).toContain('PETSTORE_TIMEOUT_MS=30000');

    const config = JSON.parse(await readFile(join(out, 'mcp-config.example.json'), 'utf8'));
    expect(config.mcpServers['petstore-mcp']).toEqual({
      command: 'node',
      args: [join(out, 'src', 'index.js')],
      env: { PETSTORE_BASE_URL: 'https://petstore.example.com/v1', PETSTORE_API_KEY: '<your PETSTORE_API_KEY>' },
    });

    const readme = await readFile(join(out, 'README.md'), 'utf8');
    expect(readme).toContain('"mcpServers"');
    expect(readme).toContain('claude mcp add petstore-mcp');
    expect(readme).toContain('| `getPet` | GET `/pets/{petId}` | Get a pet by id |');

    const runtime = await readFile(join(out, 'src', 'runtime.js'), 'utf8');
    expect(runtime).not.toMatch(/from '\.\.?\//); // self-contained: no relative imports
    expect(runtime).not.toContain('sourceMappingURL');
  });

  it('refuses to overwrite a non-empty directory without --force', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const out = join(TMP, 'occupied');
    await mkdir(out, { recursive: true });
    await writeFile(join(out, 'keep.txt'), 'x');
    await expect(generateProject(manifest, { outDir: out })).rejects.toThrow(/not empty/);
    await expect(generateProject(manifest, { outDir: out, force: true })).resolves.toContain('tools.json');
    expect(existsSync(join(out, 'keep.txt'))).toBe(true);
  });

  it('runs a generated server over stdio against a mock API', async () => {
    const { manifest } = await manifestFor('petstore.yaml');
    const out = join(TMP, 'stdio');
    await generateProject(manifest, { outDir: out });
    const mock = await startMock();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(out, 'src', 'index.js')],
      env: baseEnv({ PETSTORE_BASE_URL: `${mock.url}/v1`, PETSTORE_API_KEY: 'stdio-key' }),
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '0.0.0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(7);
      const res = await client.callTool({ name: 'getPet', arguments: { petId: 7 } });
      expect(text(res)).toContain('HTTP 200');
      expect(mock.requests[0]).toMatchObject({ method: 'GET', url: '/v1/pets/7' });
      expect(mock.requests[0]?.headers['x-api-key']).toBe('stdio-key');
    } finally {
      await client.close();
      await mock.close();
    }
  });

  for (const spec of ['petstore.yaml', 'edge-cases.yaml', 'swagger2.json']) {
    it(`generated project tests pass (${spec})`, async () => {
      const { manifest, warnings } = await manifestFor(spec);
      const out = join(TMP, `gen-${spec.replace(/\W/g, '-')}`);
      await generateProject(manifest, { outDir: out, warnings });
      const r = spawnSync(process.execPath, ['--test', 'test/server.test.js'], { cwd: out, encoding: 'utf8', timeout: 60_000 });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/# pass 3/);
    });
  }
});

describe('CLI', () => {
  it('prints version and help', async () => {
    const out = sink();
    expect(await main(['--version'], out, sink())).toBe(0);
    expect(out.data.trim()).toBe('0.1.0');
    const help = sink();
    expect(await main(['--help'], help, sink())).toBe(0);
    expect(help.data).toContain('mcp-forge generate <spec> -o <dir>');
  });

  it('rejects unknown commands, missing args and bad flags', async () => {
    expect(await main(['frobnicate', 'x'], sink(), sink())).toBe(1);
    expect(await main(['generate'], sink(), sink())).toBe(1);
    expect(await main(['generate', fixture('petstore.yaml')], sink(), sink())).toBe(1);
    expect(await main(['inspect', fixture('petstore.yaml'), '--max-tools', '0'], sink(), sink())).toBe(1);
    await expect(main(['inspect', fixture('petstore.yaml'), '--bogus'], sink(), sink())).rejects.toThrow(/Unknown option/);
  });

  it('inspects a spec with filters', async () => {
    const out = sink();
    const err = sink();
    expect(await main(['inspect', fixture('petstore.yaml'), '--read-only', '--max-tools', '2'], out, err)).toBe(0);
    expect(out.data).toContain('Petstore 1.0.0: 3 tools');
    expect(out.data).toMatch(/getPet\s+GET\s+\/pets\/\{petId\}/);
    expect(out.data).toContain('POST /pets (read-only mode)');
    expect(err.data).toContain('warning: 3 tools generated (more than 2)');

    const json = sink();
    expect(await main(['inspect', fixture('swagger2.json'), '--json', '--include-tags', 'items'], json, sink())).toBe(0);
    expect(JSON.parse(json.data).tools.map((t: { name: string }) => t.name)).toEqual(['listItems', 'createItem']);
  });

  it('generates a project', async () => {
    const out = sink();
    const dir = join(TMP, 'cli-gen');
    expect(await main(['generate', fixture('swagger2.json'), '-o', dir, '--exclude-ops', 'upload*'], out, sink())).toBe(0);
    expect(out.data).toContain('Generated 2 tools');
    const m = JSON.parse(await readFile(join(dir, 'tools.json'), 'utf8'));
    expect(m.tools.map((t: { name: string }) => t.name)).toEqual(['listItems', 'createItem']);
  });

  it('refuses a non-loopback HTTP bind without --allow-remote', async () => {
    await expect(main(['serve', fixture('petstore.yaml'), '--http', '0', '--host', '0.0.0.0'], sink(), sink())).rejects.toThrow(
      /--allow-remote/,
    );
  });

  it('serves a spec directly over stdio (mcp-forge serve)', async () => {
    const mock = await startMock();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(ROOT, 'dist', 'cli.js'), 'serve', fixture('edge-cases.yaml'), '--base-url', `${mock.url}/api`, '--read-only'],
      env: baseEnv({ EDGE_CASE_API_OAUTH_TOKEN: 'oauth-tok' }),
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '0.0.0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['getAnimal', 'getAnimal_2', 'externalRef']);
      const res = await client.callTool({ name: 'getAnimal', arguments: { id: 'cat-1', tags: ['a', 'b'] } });
      expect(text(res)).toContain('HTTP 200');
      expect(mock.requests[0]?.url).toBe('/api/animals/cat-1?tags=a%2Cb');
      expect(mock.requests[0]?.headers['authorization']).toBe('Bearer oauth-tok');
    } finally {
      await client.close();
      await mock.close();
    }
  });
});
