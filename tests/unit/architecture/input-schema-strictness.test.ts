/**
 * No tool input may drop a key it does not know.
 *
 * Zod objects strip unknown keys unless they are `.strict()`, so a misspelled filter parses cleanly and
 * the query answers a broader question than the one asked (OMN-76, 90, 98, 99). `.strict()` does not
 * reach into nested objects, so this walks every tool's whole schema.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CacheManager } from '../../../src/cache/CacheManager.js';
import { SystemTool } from '../../../src/tools/system/SystemTool.js';
import { OmniFocusAnalyzeTool } from '../../../src/tools/unified/OmniFocusAnalyzeTool.js';
import { OmniFocusReadTool } from '../../../src/tools/unified/OmniFocusReadTool.js';
import { OmniFocusWriteTool } from '../../../src/tools/unified/OmniFocusWriteTool.js';

/** Paths of every object that accepts unknown keys. Throws on a schema type it cannot see into. */
function looseObjects(schema: z.ZodTypeAny, at = '$', seen = new Set<z.ZodTypeAny>()): string[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const inside = (child: z.ZodTypeAny, path = at): string[] => looseObjects(child, path, seen);

  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>;
    const nested = Object.entries(shape).flatMap(([key, child]) => inside(child, `${at}.${key}`));
    return schema._def.unknownKeys === 'strict' ? nested : [at, ...nested];
  }
  if (schema instanceof z.ZodEffects) return inside(schema.innerType());
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return inside(schema.unwrap());
  if (schema instanceof z.ZodDefault) return inside(schema.removeDefault());
  if (schema instanceof z.ZodArray) return inside(schema.element, `${at}[]`);
  if (schema instanceof z.ZodPipeline) return [...inside(schema._def.in), ...inside(schema._def.out)];
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    return (schema.options as z.ZodTypeAny[]).flatMap((option) => inside(option));
  }
  if (schema instanceof z.ZodIntersection) return [...inside(schema._def.left), ...inside(schema._def.right)];
  if (schema instanceof z.ZodLazy) return inside(schema.schema);
  if (schema instanceof z.ZodTuple) {
    return (schema.items as z.ZodTypeAny[]).flatMap((item, i) => inside(item, `${at}[${i}]`));
  }
  if (schema instanceof z.ZodRecord) return inside(schema.valueSchema, `${at}.*`);
  if (LEAVES.some((leaf) => schema instanceof leaf)) return [];
  throw new Error(`${at}: teach looseObjects about ${String(schema._def.typeName)}`);
}

const LEAVES = [
  z.ZodString,
  z.ZodNumber,
  z.ZodBoolean,
  z.ZodNull,
  z.ZodUndefined,
  z.ZodEnum,
  z.ZodLiteral,
  z.ZodUnknown,
  z.ZodAny,
  z.ZodNever,
];

describe('tool input schemas reject unknown keys at every level', () => {
  it.each([
    ['omnifocus_read', OmniFocusReadTool],
    ['omnifocus_write', OmniFocusWriteTool],
    ['omnifocus_analyze', OmniFocusAnalyzeTool],
    ['system', SystemTool],
  ])('%s', (_name, ToolClass) => {
    expect(looseObjects(new ToolClass(new CacheManager()).schema)).toEqual([]);
  });

  it('finds a loose object behind a wrapper, a union and an array', () => {
    const loose = z.object({ a: z.string() });
    const schema = z.object({ list: z.array(z.union([z.string(), loose])).optional() }).strict();
    expect(looseObjects(schema.refine(() => true))).toEqual(['$.list[]']);
  });
});
