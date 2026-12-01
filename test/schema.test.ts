import { describe, expect, it } from 'vitest';
import { convertSchema, mergeAllOf, resolvePointer, Warnings } from '../src/schema.js';

const req = { direction: 'request' as const };

describe('resolvePointer', () => {
  it('follows JSON pointers with escapes', () => {
    const doc = { a: { 'b/c': { '~d': 1 } } };
    expect(resolvePointer(doc, '#/a/b~1c/~0d')).toBe(1);
    expect(resolvePointer(doc, '#/missing')).toBeUndefined();
    expect(resolvePointer(doc, 'other.yaml#/a')).toBeUndefined();
  });
});

describe('convertSchema', () => {
  it('inlines local $refs', () => {
    const doc = { components: { schemas: { Id: { type: 'integer', format: 'int64' } } } };
    const s = convertSchema(doc, { type: 'object', properties: { id: { $ref: '#/components/schemas/Id' } } }, new Warnings(), req);
    expect(s).toEqual({ type: 'object', properties: { id: { type: 'integer', format: 'int64' } } });
  });

  it('converts OAS 3.0 nullable to a type union', () => {
    const s = convertSchema({}, { type: 'string', nullable: true, enum: ['a', 'b'] }, new Warnings(), req);
    expect(s).toEqual({ type: ['string', 'null'], enum: ['a', 'b', null] });
  });

  it('converts boolean exclusive bounds and example', () => {
    const s = convertSchema({}, { type: 'integer', maximum: 10, exclusiveMaximum: true, minimum: 1, exclusiveMinimum: false, example: 5 }, new Warnings(), req);
    expect(s).toEqual({ type: 'integer', exclusiveMaximum: 10, minimum: 1, examples: [5] });
  });

  it('drops readOnly properties from request schemas and from required', () => {
    const doc = { components: { schemas: { Id: { type: 'integer', readOnly: true } } } };
    const s = convertSchema(
      doc,
      { type: 'object', required: ['id', 'name'], properties: { id: { $ref: '#/components/schemas/Id' }, name: { type: 'string' } } },
      new Warnings(),
      req,
    );
    expect(s).toEqual({ type: 'object', required: ['name'], properties: { name: { type: 'string' } } });
  });

  it('keeps writeOnly out of response schemas', () => {
    const s = convertSchema({}, { type: 'object', properties: { pw: { type: 'string', writeOnly: true } } }, new Warnings(), {
      direction: 'response',
    });
    expect(s['properties']).toEqual({});
  });

  it('cuts recursion and records a warning', () => {
    const doc = { definitions: { Node: { type: 'object', properties: { next: { $ref: '#/definitions/Node' } } } } };
    const w = new Warnings();
    const s = convertSchema(doc, { $ref: '#/definitions/Node' }, w, req);
    expect(s).toEqual({ type: 'object', properties: { next: { description: 'Recursive reference to Node (not expanded).' } } });
    expect(w.list.join()).toMatch(/Recursive schema Node/);
  });

  it('merges object allOf members', () => {
    const doc = { c: { A: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } } } };
    const s = convertSchema(
      doc,
      { description: 'combined', allOf: [{ $ref: '#/c/A' }, { properties: { b: { type: 'number' } }, required: ['b'] }] },
      new Warnings(),
      req,
    );
    expect(s).toEqual({
      type: 'object',
      description: 'combined',
      properties: { a: { type: 'string' }, b: { type: 'number' } },
      required: ['a', 'b'],
    });
  });

  it('keeps non-object allOf as allOf', () => {
    const s = convertSchema({}, { allOf: [{ type: 'string' }, { minLength: 3 }] }, new Warnings(), req);
    expect(s).toEqual({ allOf: [{ type: 'string' }, { minLength: 3 }] });
  });

  it('keeps oneOf and notes the discriminator', () => {
    const s = convertSchema(
      {},
      { oneOf: [{ type: 'string' }, { type: 'integer' }], discriminator: { propertyName: 'kind' } },
      new Warnings(),
      req,
    );
    expect(s['oneOf']).toEqual([{ type: 'string' }, { type: 'integer' }]);
    expect(s['description']).toMatch(/"kind"/);
    expect(s).not.toHaveProperty('discriminator');
  });

  it('strips vendor extensions and OpenAPI-only keywords', () => {
    const s = convertSchema({}, { type: 'number', 'x-unit': 'USD', xml: { name: 'p' }, externalDocs: {} }, new Warnings(), req);
    expect(s).toEqual({ type: 'number' });
  });

  it('warns on external refs instead of failing', () => {
    const w = new Warnings();
    const s = convertSchema({}, { $ref: 'other.yaml#/X' }, w, req);
    expect(s['description']).toMatch(/external reference/);
    expect(w.list[0]).toMatch(/External \$ref/);
  });

  it('honours $ref siblings (OAS 3.1)', () => {
    const doc = { c: { S: { type: 'string', description: 'orig' } } };
    expect(convertSchema(doc, { $ref: '#/c/S', description: 'override' }, new Warnings(), req)).toEqual({
      type: 'string',
      description: 'override',
    });
  });
});

describe('mergeAllOf', () => {
  it('returns undefined for non-object members', () => {
    expect(mergeAllOf([{ type: 'string' }])).toBeUndefined();
  });
  it('wraps conflicting property definitions in allOf', () => {
    const m = mergeAllOf([{ properties: { a: { type: 'string' } } }, { properties: { a: { maxLength: 2 } } }]);
    expect(m?.['properties']).toEqual({ a: { allOf: [{ type: 'string' }, { maxLength: 2 }] } });
  });
});
