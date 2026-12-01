import type { JsonSchema } from './runtime/server.js';

export type Doc = Record<string, unknown>;

/** Collects human-readable notes about spec features that were simplified or not supported. */
export class Warnings {
  private readonly seen = new Set<string>();
  readonly list: string[] = [];
  add(msg: string): void {
    if (this.seen.has(msg)) return;
    this.seen.add(msg);
    this.list.push(msg);
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Resolve a local JSON pointer ("#/components/schemas/Pet") against the document root. */
export function resolvePointer(doc: Doc, ref: string): unknown {
  if (!ref.startsWith('#')) return undefined;
  const parts = ref
    .slice(1)
    .split('/')
    .filter((p, i) => !(i === 0 && p === ''))
    .map((p) => decodeURIComponent(p).replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = doc;
  for (const p of parts) {
    if (!isObj(cur) && !Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
    if (cur === undefined) return undefined;
  }
  return cur;
}

/**
 * Follow `$ref` chains for non-schema objects (parameters, request bodies, responses).
 * Returns undefined (and records a warning) for external or broken refs.
 */
export function deref<T = Record<string, unknown>>(doc: Doc, node: unknown, warnings: Warnings): T | undefined {
  let cur = node;
  const seen = new Set<string>();
  while (isObj(cur) && typeof cur['$ref'] === 'string') {
    const ref = cur['$ref'];
    if (seen.has(ref)) {
      warnings.add(`Circular $ref ${ref} ignored`);
      return undefined;
    }
    seen.add(ref);
    if (!ref.startsWith('#')) {
      warnings.add(`External $ref "${ref}" is not supported (bundle the spec first, e.g. with redocly bundle)`);
      return undefined;
    }
    const next = resolvePointer(doc, ref);
    if (next === undefined) {
      warnings.add(`Unresolvable $ref "${ref}"`);
      return undefined;
    }
    cur = next;
  }
  return cur as T;
}

const PASSTHROUGH = [
  'type',
  'format',
  'title',
  'description',
  'default',
  'enum',
  'const',
  'multipleOf',
  'maximum',
  'minimum',
  'exclusiveMaximum',
  'exclusiveMinimum',
  'maxLength',
  'minLength',
  'pattern',
  'maxItems',
  'minItems',
  'uniqueItems',
  'maxProperties',
  'minProperties',
  'required',
  'examples',
  'deprecated',
  'contentMediaType',
  'contentEncoding',
] as const;

export interface ConvertOptions {
  /** 'request' drops readOnly properties; 'response' drops writeOnly ones. */
  direction: 'request' | 'response';
  maxDepth?: number;
}

interface Ctx {
  doc: Doc;
  warnings: Warnings;
  opts: ConvertOptions;
  stack: string[];
}

/**
 * Convert an OpenAPI 3.0/3.1 or Swagger 2.0 Schema Object to a self-contained JSON Schema
 * (draft 2020-12 compatible subset). All local $refs are inlined; recursive references are
 * cut at the point of recursion and replaced with a permissive schema plus a note.
 */
export function convertSchema(doc: Doc, schema: unknown, warnings: Warnings, opts: ConvertOptions): JsonSchema {
  return convert(schema, { doc, warnings, opts, stack: [] });
}

function convert(node: unknown, ctx: Ctx): JsonSchema {
  if (node === true || node === undefined) return {};
  if (node === false) return { not: {} };
  if (!isObj(node)) return {};
  if (ctx.stack.length > (ctx.opts.maxDepth ?? 32)) {
    ctx.warnings.add('Schema nesting deeper than 32 levels was truncated');
    return {};
  }

  if (typeof node['$ref'] === 'string') {
    const ref = node['$ref'];
    const name = ref.split('/').pop() ?? ref;
    if (ctx.stack.includes(ref)) {
      ctx.warnings.add(`Recursive schema ${name} is expanded once; deeper levels accept any value`);
      return { description: `Recursive reference to ${name} (not expanded).` };
    }
    if (!ref.startsWith('#')) {
      ctx.warnings.add(`External $ref "${ref}" is not supported (bundle the spec first, e.g. with redocly bundle)`);
      return { description: `Unresolved external reference ${ref}.` };
    }
    const target = resolvePointer(ctx.doc, ref);
    if (target === undefined) {
      ctx.warnings.add(`Unresolvable $ref "${ref}"`);
      return {};
    }
    const resolved = convert(target, { ...ctx, stack: [...ctx.stack, ref] });
    // OAS 3.1 allows siblings next to $ref; keep description/title/default overrides.
    for (const k of ['description', 'title', 'default'] as const) {
      if (node[k] !== undefined) resolved[k] = node[k];
    }
    return resolved;
  }

  const out: JsonSchema = {};
  for (const k of PASSTHROUGH) {
    if (node[k] !== undefined) out[k] = structuredClone(node[k]);
  }
  if (node['example'] !== undefined && out['examples'] === undefined) out['examples'] = [structuredClone(node['example'])];

  // OAS 3.0 / Swagger boolean exclusive bounds -> JSON Schema numeric form.
  if (typeof out['exclusiveMaximum'] === 'boolean') {
    if (out['exclusiveMaximum'] && typeof out['maximum'] === 'number') {
      out['exclusiveMaximum'] = out['maximum'];
      delete out['maximum'];
    } else delete out['exclusiveMaximum'];
  }
  if (typeof out['exclusiveMinimum'] === 'boolean') {
    if (out['exclusiveMinimum'] && typeof out['minimum'] === 'number') {
      out['exclusiveMinimum'] = out['minimum'];
      delete out['minimum'];
    } else delete out['exclusiveMinimum'];
  }

  // OAS 3.0 `nullable`.
  if (node['nullable'] === true) {
    if (typeof out['type'] === 'string') out['type'] = [out['type'], 'null'];
    else if (Array.isArray(out['type']) && !out['type'].includes('null')) out['type'] = [...out['type'], 'null'];
    if (Array.isArray(out['enum']) && !out['enum'].includes(null)) out['enum'] = [...out['enum'], null];
  }
  // Swagger 2 `type: file`.
  if (out['type'] === 'file') {
    ctx.warnings.add('File upload parameters are not supported; they are exposed as plain strings');
    out['type'] = 'string';
  }
  if (out['format'] === 'binary') {
    ctx.warnings.add('Binary (format: binary) fields are exposed as plain strings; file uploads are not supported');
  }

  if (isObj(node['properties'])) {
    const props: Record<string, JsonSchema> = {};
    const dropped: string[] = [];
    for (const [k, v] of Object.entries(node['properties'])) {
      const target = isObj(v) && typeof v['$ref'] === 'string' ? deref(ctx.doc, v, new Warnings()) : v;
      if (isObj(target)) {
        if (ctx.opts.direction === 'request' && target['readOnly'] === true) {
          dropped.push(k);
          continue;
        }
        if (ctx.opts.direction === 'response' && target['writeOnly'] === true) {
          dropped.push(k);
          continue;
        }
      }
      props[k] = convert(v, ctx);
    }
    out['properties'] = props;
    if (Array.isArray(out['required']) && dropped.length) {
      out['required'] = (out['required'] as string[]).filter((r) => !dropped.includes(r));
      if ((out['required'] as string[]).length === 0) delete out['required'];
    }
    if (out['type'] === undefined) out['type'] = 'object';
  }
  if (node['additionalProperties'] !== undefined) {
    out['additionalProperties'] =
      typeof node['additionalProperties'] === 'boolean' ? node['additionalProperties'] : convert(node['additionalProperties'], ctx);
  }
  if (node['items'] !== undefined) {
    out['items'] = Array.isArray(node['items'])
      ? { anyOf: node['items'].map((i) => convert(i, ctx)) }
      : convert(node['items'], ctx);
  }
  if (Array.isArray(node['prefixItems'])) out['prefixItems'] = node['prefixItems'].map((i) => convert(i, ctx));
  if (node['not'] !== undefined) out['not'] = convert(node['not'], ctx);

  for (const k of ['oneOf', 'anyOf'] as const) {
    if (Array.isArray(node[k])) out[k] = (node[k] as unknown[]).map((s) => convert(s, ctx));
  }
  if (isObj(node['discriminator'])) {
    const prop = node['discriminator']['propertyName'];
    if (typeof prop === 'string') {
      const note = `Variant is selected by the "${prop}" property.`;
      out['description'] = out['description'] ? `${String(out['description'])} ${note}` : note;
    }
  }

  if (Array.isArray(node['allOf'])) {
    const parts = node['allOf'].map((s) => convert(s, ctx));
    const merged = mergeAllOf(parts);
    if (merged) {
      return mergeInto(merged, out);
    }
    out['allOf'] = parts;
  }
  return out;
}

const OBJECT_KEYS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'description',
  'title',
  'examples',
  'default',
  'minProperties',
  'maxProperties',
  'deprecated',
]);

/** Merge allOf members when they are all plain object schemas. Returns undefined if not mergeable. */
export function mergeAllOf(parts: JsonSchema[]): JsonSchema | undefined {
  for (const p of parts) {
    for (const k of Object.keys(p)) if (!OBJECT_KEYS.has(k)) return undefined;
    if (p['type'] !== undefined && p['type'] !== 'object') return undefined;
  }
  const out: JsonSchema = { type: 'object' };
  const props: Record<string, JsonSchema> = {};
  const required = new Set<string>();
  for (const p of parts) {
    for (const [k, v] of Object.entries((p['properties'] ?? {}) as Record<string, JsonSchema>)) {
      const existing = props[k];
      props[k] = existing && JSON.stringify(existing) !== JSON.stringify(v) ? { allOf: [existing, v] } : v;
    }
    for (const r of (p['required'] ?? []) as string[]) required.add(r);
    if (p['description'] !== undefined && out['description'] === undefined) out['description'] = p['description'];
    if (p['title'] !== undefined && out['title'] === undefined) out['title'] = p['title'];
    if (p['additionalProperties'] === false) out['additionalProperties'] = false;
  }
  if (Object.keys(props).length) out['properties'] = props;
  if (required.size) out['required'] = [...required];
  return out;
}

/** Overlay sibling keywords of an allOf (e.g. description) onto the merged result. */
function mergeInto(merged: JsonSchema, siblings: JsonSchema): JsonSchema {
  const out = { ...merged };
  for (const [k, v] of Object.entries(siblings)) {
    if (k === 'properties') {
      out['properties'] = { ...((out['properties'] ?? {}) as object), ...(v as object) };
    } else if (k === 'required') {
      out['required'] = [...new Set([...((out['required'] ?? []) as string[]), ...(v as string[])])];
    } else if (k !== 'type' || v !== 'object') {
      out[k] = v;
    }
  }
  return out;
}
