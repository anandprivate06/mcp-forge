import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import type { Doc } from './schema.js';

export interface LoadedSpec {
  doc: Doc;
  /** Where the spec came from: an absolute URL or a file path. */
  source: string;
  /** Set when loaded over HTTP(S); used to resolve relative server URLs. */
  sourceUrl?: string;
}

export const MAX_SPEC_BYTES = 20 * 1024 * 1024;

export function parseSpecText(text: string, hint = ''): Doc {
  const trimmed = text.trimStart();
  let doc: unknown;
  if (hint.endsWith('.json') || trimmed.startsWith('{')) {
    try {
      doc = JSON.parse(text);
    } catch (e) {
      if (hint.endsWith('.json')) throw new Error(`Invalid JSON: ${(e as Error).message}`, { cause: e });
    }
  }
  if (doc === undefined) {
    try {
      doc = parseYaml(text, { maxAliasCount: 1000 });
    } catch (e) {
      throw new Error(`Could not parse spec as YAML or JSON: ${(e as Error).message}`, { cause: e });
    }
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) throw new Error('Spec must be a JSON/YAML object');
  const d = doc as Doc;
  const isOas3 = typeof d['openapi'] === 'string' && /^3\./.test(d['openapi']);
  const isSwagger2 = d['swagger'] === '2.0';
  if (!isOas3 && !isSwagger2) {
    throw new Error('Not an OpenAPI 3.x or Swagger 2.0 document (missing "openapi: 3.x" or "swagger: \'2.0\'")');
  }
  if (typeof d['paths'] !== 'object' || d['paths'] === null) throw new Error('Spec has no "paths" object');
  return d;
}

export async function loadSpec(location: string, fetchImpl: typeof fetch = fetch): Promise<LoadedSpec> {
  if (/^https?:\/\//i.test(location)) {
    const res = await fetchImpl(location, {
      headers: { accept: 'application/json, application/yaml, text/yaml, */*;q=0.5' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Fetching spec failed: HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX_SPEC_BYTES) throw new Error(`Spec is larger than ${MAX_SPEC_BYTES} bytes`);
    const text = await res.text();
    if (text.length > MAX_SPEC_BYTES) throw new Error(`Spec is larger than ${MAX_SPEC_BYTES} bytes`);
    return { doc: parseSpecText(text, new URL(location).pathname), source: location, sourceUrl: location };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location)) throw new Error('Only http(s) URLs and local files are supported');
  const text = await readFile(location, 'utf8');
  if (text.length > MAX_SPEC_BYTES) throw new Error(`Spec is larger than ${MAX_SPEC_BYTES} bytes`);
  return { doc: parseSpecText(text, location), source: location };
}
