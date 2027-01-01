/**
 * When OmniFocus refuses or a script dies, every operation must report failure and say why.
 *
 * The defects this catches turn a failed script into success with zeros, a "healthy" verdict, or a
 * fixed sentence that hides the cause (OMN-144, 268, 333, 337, 404).
 *
 * Operations come from the schemas: a new one fails here until SAMPLES has arguments for it.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CacheManager } from '../../../src/cache/CacheManager.js';
import { callTool, fakeOmniFocus, useRealScriptExecution, type FakeItem } from '../../support/fake-omnifocus.js';

vi.mock('node:child_process', async () => (await import('../../support/fake-omnifocus.js')).childProcessMock());

import { SystemTool } from '../../../src/tools/system/SystemTool.js';
import { OmniFocusAnalyzeTool } from '../../../src/tools/unified/OmniFocusAnalyzeTool.js';
import { OmniFocusReadTool } from '../../../src/tools/unified/OmniFocusReadTool.js';
import { OmniFocusWriteTool } from '../../../src/tools/unified/OmniFocusWriteTool.js';

// ── Operations, from the schemas ────────────────────────────────────────────

function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (schema instanceof z.ZodEffects) return unwrap(schema.innerType());
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return unwrap(schema.unwrap());
  if (schema instanceof z.ZodDefault) return unwrap(schema.removeDefault());
  if (schema instanceof z.ZodArray) return unwrap(schema.element);
  return schema;
}
const field = (schema: z.ZodTypeAny, key: string): z.ZodTypeAny => {
  const shape = (unwrap(schema) as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;
  return unwrap(shape[key]);
};
const members = (union: z.ZodTypeAny): z.ZodTypeAny[] => (union as unknown as { options: z.ZodTypeAny[] }).options;
const names = (schema: z.ZodTypeAny): string[] =>
  schema instanceof z.ZodLiteral ? [String(schema.value)] : [...(schema as z.ZodEnum<[string, ...string[]]>).options];

const has = (schema: z.ZodTypeAny, key: string): boolean => key in (unwrap(schema) as z.AnyZodObject).shape;
const named = (schema: z.ZodTypeAny, key: string): string[] => (has(schema, key) ? names(field(schema, key)) : ['']);
const label = (...parts: string[]): string => parts.filter(Boolean).join(' ');

const cache = new CacheManager();
const reads = members(field(new OmniFocusReadTool(cache).schema, 'query')).flatMap((query) => [
  ...named(query, 'type'),
  ...(names(field(query, 'type'))[0] === 'tasks' ? named(query, 'mode').map((mode) => `tasks ${mode}`) : []),
]);
const analyses = members(field(new OmniFocusAnalyzeTool(cache).schema, 'analysis')).flatMap((analysis) => {
  const [type] = names(field(analysis, 'type'));
  const params = has(analysis, 'params') ? field(analysis, 'params') : z.object({});
  return named(params, 'operation').map((operation) => label(type, operation));
});
const writes = members(field(new OmniFocusWriteTool(cache).schema, 'mutation')).flatMap((mutation) => {
  const [operation] = names(field(mutation, 'operation'));
  if (operation === 'batch') {
    return members(field(mutation, 'operations')).flatMap((item) =>
      named(item, 'target').map((target) => label('batch', names(field(item, 'operation'))[0], target)),
    );
  }
  return named(mutation, has(mutation, 'action') ? 'action' : 'target').map((variant) => label(operation, variant));
});

// ── Arguments ───────────────────────────────────────────────────────────────

const TAG_ARGS: Record<string, FakeItem> = {
  rename: { newName: 'b' },
  merge: { targetTag: 'b' },
  nest: { parentTag: 'b' },
  reparent: { parentTag: 'b' },
};
const REVIEW_ARGS: Record<string, FakeItem> = {
  mark_reviewed: { projectId: 'x' },
  set_schedule: { projectId: 'x', reviewInterval: { unit: 'week', steps: 1 } },
};
const itemArgs: Record<string, FakeItem> = {
  create: { data: { name: 'a' } },
  update: { id: 'x', changes: { name: 'b' } },
  complete: { id: 'x' },
  delete: { id: 'x' },
  bulk_delete: { ids: ['x', 'y'] },
};

function readArgs(name: string): FakeItem {
  const [type, mode] = name.split(' ');
  const search = mode === 'search' ? { filters: { text: { contains: 'a' } } } : {};
  return { query: { type, ...(mode ? { mode } : {}), ...search } };
}
function analyzeArgs(name: string): FakeItem {
  const [type, operation] = name.split(' ');
  if (type === 'parse_meeting_notes') return { analysis: { type, params: { items: [{ name: 'a', project: 'p' }] } } };
  return { analysis: { type, ...(operation ? { params: { operation, ...REVIEW_ARGS[operation] } } : {}) } };
}
function writeArgs(name: string): FakeItem {
  const [operation, variant, target] = name.split(' ');
  if (operation === 'tag_manage') {
    return { mutation: { operation, action: variant, tagName: 'a', ...TAG_ARGS[variant] } };
  }
  if (operation === 'create_folder') return { mutation: { operation, data: { name: 'a' } } };
  if (operation === 'batch') {
    const tempId = variant === 'create' ? { data: { name: 'a', tempId: 't' } } : {};
    return { mutation: { operation, operations: [{ operation: variant, target, ...itemArgs[variant], ...tempId }] } };
  }
  return { mutation: { operation, target: variant, ...itemArgs[operation] } };
}

const byId = { filters: { id: 'x' } };
const CASES = [
  ...reads.map((name) => [`read ${name}`, OmniFocusReadTool, readArgs(name)] as const),
  ...['tasks', 'projects', 'tags', 'folders'].map(
    (type) => [`count ${type}`, OmniFocusReadTool, { query: { type, countOnly: true } }] as const,
  ),
  ['read one task', OmniFocusReadTool, { query: { type: 'tasks', ...byId } }] as const,
  ['read one project', OmniFocusReadTool, { query: { type: 'projects', ...byId } }] as const,
  ...analyses.map((name) => [`analyze ${name}`, OmniFocusAnalyzeTool, analyzeArgs(name)] as const),
  ...writes.map((name) => [`write ${name}`, OmniFocusWriteTool, writeArgs(name)] as const),
];

/** Previews what it was given and warns about each lookup it could not make (OMN-204). */
const WARNS_INSTEAD = 'analyze parse_meeting_notes';

const CAUSE = 'THE_REAL_CAUSE';
const FAILURES: [string, () => void][] = [
  ['osascript exits 1', () => fakeOmniFocus.failWith(CAUSE)],
  ['the script reports {error}', () => fakeOmniFocus.replyWith(JSON.stringify({ error: true, message: CAUSE }))],
  [
    'the script reports {success: false}',
    () => fakeOmniFocus.replyWith(JSON.stringify({ success: false, error: CAUSE })),
  ],
];

describe.each(FAILURES)('when %s', (_how, fail) => {
  beforeAll(useRealScriptExecution);

  it.each(CASES.filter(([name]) => name !== WARNS_INSTEAD))(
    '%s reports failure and the cause',
    async (_name, ToolClass, args) => {
      fail();
      const { response, scripts } = await callTool(ToolClass, args);
      const text = JSON.stringify(response);
      expect(scripts.length, `ran no script: ${text.slice(0, 300)}`).toBeGreaterThan(0);
      expect({ success: response.success, namesCause: text.includes(CAUSE) }, text.slice(0, 600)).toEqual({
        success: false,
        namesCause: true,
      });
    },
  );

  it(`${WARNS_INSTEAD} warns about every failed lookup`, async () => {
    fail();
    const { response, scripts } = await callTool(OmniFocusAnalyzeTool, analyzeArgs('parse_meeting_notes'));
    const warnings = ((response.data as FakeItem).warnings as string[]).filter((text) => text.includes('unavailable'));
    expect(warnings.length).toBe(scripts.length);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('system diagnostics is not healthy', async () => {
    fail();
    const { response, scripts } = await callTool(SystemTool, { operation: 'diagnostics' });
    expect(scripts.length).toBeGreaterThan(0);
    expect(JSON.stringify(response)).toContain(CAUSE);
    expect(JSON.stringify(response)).not.toMatch(/"health":"healthy"/);
  });
});
