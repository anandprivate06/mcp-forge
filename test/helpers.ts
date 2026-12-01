import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { loadSpec } from '../src/load.js';
import { buildModel } from '../src/model.js';
import { buildManifest, type BuildOptions } from '../src/tools.js';
import { ForgeRuntime, connectInMemory, type Manifest, type RuntimeOverrides } from '../src/runtime/server.js';

export const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

export async function manifestFor(name: string, options: BuildOptions = {}) {
  const spec = await loadSpec(fixture(name));
  return buildManifest(buildModel(spec.doc, spec.sourceUrl), options);
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export type MockHandler = (req: RecordedRequest, res: ServerResponse) => void;

export interface Mock {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

const defaultHandler: MockHandler = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
};

/** A local HTTP server that records every request (no network access needed). */
export async function startMock(handler: MockHandler = defaultHandler): Promise<Mock> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rec = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export interface Connected {
  client: Client;
  runtime: ForgeRuntime;
  close(): Promise<void>;
}

/** Wire a runtime to an SDK client through the in-memory transport. */
export async function connect(
  manifest: Manifest,
  env: Record<string, string>,
  overrides: RuntimeOverrides = {},
  modern = false,
): Promise<Connected> {
  const runtime = new ForgeRuntime(manifest, env, overrides);
  const { clientTransport, close } = connectInMemory(runtime);
  const client = new Client(
    { name: 'mcp-forge-test', version: '0.0.0' },
    modern ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  );
  await client.connect(clientTransport);
  return {
    client,
    runtime,
    close: async () => {
      await client.close();
      await close();
    },
  };
}

export function text(res: unknown): string {
  const content = (res as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((c) => c.text ?? '').join('\n');
}
