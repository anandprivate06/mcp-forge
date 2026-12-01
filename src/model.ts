import type { JsonSchema, ParamLocation } from './runtime/server.js';
import { convertSchema, deref, Warnings, type Doc } from './schema.js';

export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

export interface NormParam {
  name: string;
  in: ParamLocation;
  required: boolean;
  description?: string;
  deprecated?: boolean;
  schema: JsonSchema;
  style?: string;
  explode?: boolean;
  json?: boolean;
}

export interface NormBody {
  contentType: string;
  required: boolean;
  description?: string;
  schema: JsonSchema;
}

export interface NormOperation {
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  description?: string;
  tags: string[];
  deprecated: boolean;
  parameters: NormParam[];
  body?: NormBody;
  /** OR of AND-lists of scheme names. */
  security: string[][];
}

export type NormScheme =
  | { type: 'apiKey'; in: 'header' | 'query' | 'cookie'; name: string; description?: string }
  | { type: 'bearer'; description?: string }
  | { type: 'basic'; description?: string };

export interface ApiModel {
  specVersion: '2.0' | '3.0' | '3.1';
  title: string;
  version: string;
  description?: string;
  baseUrl: string;
  securitySchemes: Record<string, NormScheme>;
  operations: NormOperation[];
  warnings: string[];
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

/** Choose the request content type mcp-forge knows how to send, in order of preference. */
export function pickContentType(types: string[]): string | undefined {
  return pickMedia(types)?.contentType;
}

/** Like pickContentType, but also returns the original key from the spec. */
export function pickMedia(types: string[]): { key: string; contentType: string } | undefined {
  const lower = types.map((t) => t.toLowerCase().split(';')[0]?.trim() ?? '');
  const pref = [
    (t: string) => t === 'application/json',
    (t: string) => t.endsWith('+json') || t.includes('/json'),
    (t: string) => t === 'application/x-www-form-urlencoded',
    (t: string) => t === 'multipart/form-data',
    (t: string) => t.startsWith('text/'),
    (t: string) => t === '*/*',
  ];
  for (const p of pref) {
    const i = lower.findIndex(p);
    if (i >= 0) {
      const t = lower[i] as string;
      return { key: types[i] as string, contentType: t === '*/*' ? 'application/json' : t };
    }
  }
  return undefined;
}

function normSecurity(raw: unknown): string[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(isObj).map((req) => Object.keys(req));
}

function convertSchemes(raw: unknown, swagger: boolean, warnings: Warnings): Record<string, NormScheme> {
  const out: Record<string, NormScheme> = {};
  if (!isObj(raw)) return out;
  for (const [name, s] of Object.entries(raw)) {
    if (!isObj(s)) continue;
    const description = str(s['description']);
    const type = String(s['type'] ?? '');
    if (type === 'apiKey') {
      const where = String(s['in'] ?? 'header');
      if (where !== 'header' && where !== 'query' && where !== 'cookie') {
        warnings.add(`Security scheme "${name}": apiKey in "${where}" is not supported`);
        continue;
      }
      out[name] = { type: 'apiKey', in: where, name: String(s['name'] ?? name), description };
    } else if (type === 'basic' && swagger) {
      out[name] = { type: 'basic', description };
    } else if (type === 'http') {
      const scheme = String(s['scheme'] ?? '').toLowerCase();
      if (scheme === 'bearer') out[name] = { type: 'bearer', description };
      else if (scheme === 'basic') out[name] = { type: 'basic', description };
      else warnings.add(`Security scheme "${name}": HTTP "${scheme}" auth is not supported`);
    } else if (type === 'oauth2' || type === 'openIdConnect') {
      warnings.add(
        `Security scheme "${name}" (${type}): no OAuth flow is run; supply an access token, sent as a Bearer token`,
      );
      out[name] = { type: 'bearer', description };
    } else {
      warnings.add(`Security scheme "${name}" of type "${type}" is not supported`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// OpenAPI 3.x
// ---------------------------------------------------------------------------

function serverUrl(doc: Doc, sourceUrl: string | undefined, warnings: Warnings): string {
  const servers = Array.isArray(doc['servers']) ? doc['servers'].filter(isObj) : [];
  const first = servers[0];
  if (!first || typeof first['url'] !== 'string') return sourceUrl ? new URL('/', sourceUrl).toString() : '';
  let url = first['url'];
  const vars = isObj(first['variables']) ? first['variables'] : {};
  url = url.replace(/\{([^}]+)\}/g, (_m, v: string) => {
    const def = isObj(vars[v]) ? vars[v]['default'] : undefined;
    if (def === undefined) warnings.add(`Server variable {${v}} has no default`);
    return def === undefined ? '' : String(def);
  });
  if (servers.length > 1) warnings.add(`Spec lists ${servers.length} servers; using the first (${url}). Override with <PREFIX>_BASE_URL`);
  if (/^https?:\/\//i.test(url)) return url;
  if (sourceUrl) return new URL(url, sourceUrl).toString();
  if (url) warnings.add(`Server URL "${url}" is relative; set <PREFIX>_BASE_URL at runtime`);
  return '';
}

function oas3Param(doc: Doc, p: Record<string, unknown>, warnings: Warnings): NormParam | undefined {
  const name = str(p['name']);
  const where = p['in'];
  if (!name || (where !== 'path' && where !== 'query' && where !== 'header' && where !== 'cookie')) return undefined;
  let schemaNode: unknown = p['schema'];
  let json = false;
  if (schemaNode === undefined && isObj(p['content'])) {
    const first = Object.values(p['content'])[0];
    schemaNode = isObj(first) ? first['schema'] : undefined;
    json = true;
  }
  const schema = convertSchema(doc, schemaNode ?? { type: 'string' }, warnings, { direction: 'request' });
  return {
    name,
    in: where,
    required: where === 'path' ? true : p['required'] === true,
    description: str(p['description']),
    deprecated: p['deprecated'] === true,
    schema,
    style: str(p['style']),
    explode: typeof p['explode'] === 'boolean' ? p['explode'] : undefined,
    json: json || undefined,
  };
}

function mergeParams(pathLevel: unknown, opLevel: unknown, doc: Doc, warnings: Warnings): Record<string, unknown>[] {
  const byKey = new Map<string, Record<string, unknown>>();
  for (const list of [pathLevel, opLevel]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const p = deref(doc, raw, warnings);
      if (!isObj(p)) continue;
      byKey.set(`${String(p['in'])}:${String(p['name'])}`, p);
    }
  }
  return [...byKey.values()];
}

function buildOas3(doc: Doc, sourceUrl: string | undefined, warnings: Warnings): ApiModel {
  const info = isObj(doc['info']) ? doc['info'] : {};
  const components = isObj(doc['components']) ? doc['components'] : {};
  const securitySchemes = convertSchemes(components['securitySchemes'], false, warnings);
  const globalSecurity = normSecurity(doc['security']) ?? [];
  const operations: NormOperation[] = [];
  const paths = isObj(doc['paths']) ? doc['paths'] : {};
  for (const [path, rawItem] of Object.entries(paths)) {
    const item = deref(doc, rawItem, warnings);
    if (!isObj(item)) continue;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      const params = mergeParams(item['parameters'], op['parameters'], doc, warnings)
        .map((p) => oas3Param(doc, p, warnings))
        .filter((p): p is NormParam => !!p);
      let body: NormBody | undefined;
      const rb = deref(doc, op['requestBody'], warnings);
      if (isObj(rb) && isObj(rb['content'])) {
        const picked = pickMedia(Object.keys(rb['content']));
        if (!picked) {
          warnings.add(`${method.toUpperCase()} ${path}: request content types ${Object.keys(rb['content']).join(', ')} are not supported; body omitted`);
        } else {
          const media = rb['content'][picked.key];
          const schemaNode = isObj(media) ? media['schema'] : undefined;
          body = {
            contentType: picked.contentType,
            required: rb['required'] === true,
            description: str(rb['description']),
            schema: convertSchema(doc, schemaNode ?? {}, warnings, { direction: 'request' }),
          };
        }
      }
      if (op['servers'] !== undefined || item['servers'] !== undefined) {
        warnings.add(`${method.toUpperCase()} ${path}: operation-level "servers" are ignored; the global base URL is used`);
      }
      operations.push({
        method,
        path,
        operationId: str(op['operationId']),
        summary: str(op['summary']),
        description: str(op['description']),
        tags: Array.isArray(op['tags']) ? op['tags'].map(String) : [],
        deprecated: op['deprecated'] === true,
        parameters: params,
        body,
        security: normSecurity(op['security']) ?? globalSecurity,
      });
    }
  }
  return {
    specVersion: String(doc['openapi']).startsWith('3.1') ? '3.1' : '3.0',
    title: str(info['title']) ?? 'API',
    version: str(info['version']) ?? '0.0.0',
    description: str(info['description']),
    baseUrl: serverUrl(doc, sourceUrl, warnings),
    securitySchemes,
    operations,
    warnings: warnings.list,
  };
}

// ---------------------------------------------------------------------------
// Swagger 2.0
// ---------------------------------------------------------------------------

const COLLECTION_STYLE: Record<string, { style: string; explode: boolean }> = {
  csv: { style: 'form', explode: false },
  ssv: { style: 'spaceDelimited', explode: false },
  pipes: { style: 'pipeDelimited', explode: false },
  multi: { style: 'form', explode: true },
};

function swaggerParamSchema(p: Record<string, unknown>): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  for (const k of [
    'type',
    'format',
    'items',
    'enum',
    'default',
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'minLength',
    'maxLength',
    'pattern',
    'minItems',
    'maxItems',
    'uniqueItems',
    'multipleOf',
  ]) {
    if (p[k] !== undefined) s[k] = p[k];
  }
  return s;
}

function buildSwagger2(doc: Doc, sourceUrl: string | undefined, warnings: Warnings): ApiModel {
  const info = isObj(doc['info']) ? doc['info'] : {};
  const securitySchemes = convertSchemes(doc['securityDefinitions'], true, warnings);
  const globalSecurity = normSecurity(doc['security']) ?? [];
  const globalConsumes = Array.isArray(doc['consumes']) ? doc['consumes'].map(String) : [];

  let baseUrl = '';
  const host = str(doc['host']);
  const basePath = str(doc['basePath']) ?? '';
  const schemes = Array.isArray(doc['schemes']) ? doc['schemes'].map(String) : [];
  const scheme = schemes.includes('https') ? 'https' : (schemes[0] ?? (sourceUrl ? new URL(sourceUrl).protocol.slice(0, -1) : 'https'));
  if (host) baseUrl = `${scheme}://${host}${basePath}`;
  else if (sourceUrl) baseUrl = new URL(basePath || '/', sourceUrl).toString();
  else warnings.add('Spec has no "host"; set <PREFIX>_BASE_URL at runtime');

  const operations: NormOperation[] = [];
  const paths = isObj(doc['paths']) ? doc['paths'] : {};
  for (const [path, rawItem] of Object.entries(paths)) {
    const item = deref(doc, rawItem, warnings);
    if (!isObj(item)) continue;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      const consumes = Array.isArray(op['consumes']) ? op['consumes'].map(String) : globalConsumes;
      const params: NormParam[] = [];
      let body: NormBody | undefined;
      const formFields: Record<string, unknown> = {};
      const formRequired: string[] = [];
      for (const p of mergeParams(item['parameters'], op['parameters'], doc, warnings)) {
        const name = str(p['name']);
        const where = p['in'];
        if (!name) continue;
        if (where === 'body') {
          body = {
            contentType: pickContentType(consumes.length ? consumes : ['application/json']) ?? 'application/json',
            required: p['required'] === true,
            description: str(p['description']),
            schema: convertSchema(doc, p['schema'] ?? {}, warnings, { direction: 'request' }),
          };
        } else if (where === 'formData') {
          const s = swaggerParamSchema(p);
          if (p['description'] !== undefined) s['description'] = p['description'];
          formFields[name] = s;
          if (p['required'] === true) formRequired.push(name);
        } else if (where === 'path' || where === 'query' || where === 'header') {
          const cf = COLLECTION_STYLE[String(p['collectionFormat'] ?? 'csv')];
          if (p['collectionFormat'] === 'tsv') warnings.add('collectionFormat "tsv" is sent as csv');
          const isArray = p['type'] === 'array';
          params.push({
            name,
            in: where,
            required: where === 'path' ? true : p['required'] === true,
            description: str(p['description']),
            schema: convertSchema(doc, swaggerParamSchema(p), warnings, { direction: 'request' }),
            style: isArray && where === 'query' ? cf?.style : undefined,
            explode: isArray && where === 'query' ? cf?.explode : undefined,
          });
        }
      }
      if (Object.keys(formFields).length) {
        const ct = consumes.map((c) => c.toLowerCase()).includes('multipart/form-data')
          ? 'multipart/form-data'
          : 'application/x-www-form-urlencoded';
        body = {
          contentType: ct,
          required: formRequired.length > 0,
          schema: convertSchema(
            doc,
            { type: 'object', properties: formFields, ...(formRequired.length ? { required: formRequired } : {}) },
            warnings,
            { direction: 'request' },
          ),
        };
      }
      operations.push({
        method,
        path,
        operationId: str(op['operationId']),
        summary: str(op['summary']),
        description: str(op['description']),
        tags: Array.isArray(op['tags']) ? op['tags'].map(String) : [],
        deprecated: op['deprecated'] === true,
        parameters: params,
        body,
        security: normSecurity(op['security']) ?? globalSecurity,
      });
    }
  }
  return {
    specVersion: '2.0',
    title: str(info['title']) ?? 'API',
    version: str(info['version']) ?? '0.0.0',
    description: str(info['description']),
    baseUrl,
    securitySchemes,
    operations,
    warnings: warnings.list,
  };
}

export function buildModel(doc: Doc, sourceUrl?: string): ApiModel {
  const warnings = new Warnings();
  return doc['swagger'] === '2.0' ? buildSwagger2(doc, sourceUrl, warnings) : buildOas3(doc, sourceUrl, warnings);
}
