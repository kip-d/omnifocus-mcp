/**
 * Every parameter omnifocus_read accepts must change what it does, or be rejected.
 *
 * An accepted parameter that nothing reads answers a different question than the one asked, and says
 * success (OMN-30, 131, 151, 156, 162, 166, 245, 309, 310, 311, 330, 331, …). Often the parameter works
 * alone and is lost only in combination, so each filter is also tried under countOnly, beside another
 * filter, inside AND / OR / NOT, and in the inbox.
 *
 * Parameters come from the schema: a new one fails here until it has sample values.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CacheManager } from '../../../src/cache/CacheManager.js';
import {
  DAY_MS,
  TaskStatus,
  callTool,
  fakeFolder,
  fakeOmniFocus,
  fakeProject,
  fakeTag,
  fakeTask,
  useRealScriptExecution,
  type FakeItem,
  type ToolCall,
} from '../../support/fake-omnifocus.js';

vi.mock('node:child_process', async () => (await import('../../support/fake-omnifocus.js')).childProcessMock());

import { OmniFocusReadTool } from '../../../src/tools/unified/OmniFocusReadTool.js';

type Query = Record<string, any>;

// ── Parameters, from the schema ─────────────────────────────────────────────

function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (schema instanceof z.ZodEffects) return unwrap(schema.innerType());
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return unwrap(schema.unwrap());
  return schema;
}
const shapeOf = (schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> =>
  (unwrap(schema) as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;

const querySchema = unwrap(shapeOf(new OmniFocusReadTool(new CacheManager()).schema).query);
const queryShapes = (querySchema as unknown as { options: z.ZodTypeAny[] }).options.map(shapeOf);
const LOGICAL = ['AND', 'OR', 'NOT'];
const filterKeys = Object.keys(shapeOf(queryShapes[0].filters)).filter((key) => !LOGICAL.includes(key));

// ── Values for each, no two of which may give the same answer ─────────────────

interface Sample {
  values: unknown[];
  /** What the parameter needs before it means anything. */
  given?: Query;
}
const dates: Sample = { values: [{ before: '2026-01-10' }, { after: '2026-02-10' }] };
const text: Sample = { values: [{ contains: 'aaa' }, { contains: 'bbb' }] };
const flag: Sample = { values: [true, false] };

const FILTER_SAMPLES: Record<string, Sample> = {
  id: { values: ['item1', 'item2'] }, // a task and a project each
  status: { values: ['active', 'completed', 'dropped', 'on_hold'] },
  completed: flag,
  tags: { values: [{ any: ['tag 0'] }, { none: ['tag 0'] }] },
  project: { values: ['Project 000', 'Project 001'] },
  projectId: { values: ['item0', 'item1'] },
  parentTaskId: { values: ['item1', 'item2'] },
  dueDate: dates,
  deferDate: dates,
  plannedDate: dates,
  completionDate: dates,
  added: dates,
  flagged: flag,
  blocked: flag,
  available: flag,
  inInbox: flag,
  text,
  name: text,
  estimatedMinutes: { values: [{ lessThan: 10 }, { greaterThan: 60 }] },
  folder: { values: ['Folder 0', 'Folder 1'] },
};
const QUERY_SAMPLES: Record<string, Sample> = {
  sort: {
    values: [[{ field: 'name', direction: 'asc' }], [{ field: 'name', direction: 'desc' }]],
  },
  limit: { values: [2, 3] },
  offset: { values: [1, 2] },
  fields: { values: [['id'], ['id', 'name']] },
  mode: { values: ['flagged', 'overdue'] },
  details: flag,
  fastSearch: { values: [true, false], given: { filters: { text: { contains: 'aaa' } } } },
  daysAhead: { values: [2, 20], given: { mode: 'upcoming' } },
  countOnly: flag,
  includeProjectRoot: flag,
  includeStats: flag,
};
/** A count has no rows for these to act on. */
const ROW_SHAPING = ['sort', 'limit', 'offset', 'fields', 'details', 'includeStats'];

/** Bugs this check found and nobody has fixed yet. Delete the entry with the fix. */
const KNOWN_BUGS = [
  // project:null with inInbox:false contradicts itself, but returns the inbox instead of being refused.
  'tasks filter inInbox in the inbox',
  // An id lookup ignores the filters beside it; countOnly applies them.
  'tasks count of id in the inbox',
];

// ── Running a query ─────────────────────────────────────────────────────────

const inbox = (i: number): boolean => i % 4 === 0;
const LONG_NOTE = 'note '.repeat(100);
const projects = Array.from({ length: 6 }, (_, i) =>
  fakeProject(i, { id: { primaryKey: `item${i}` }, flagged: i % 2 === 0, note: LONG_NOTE }),
);
const day = (offset: number): Date => new Date(Date.now() + offset * DAY_MS);
const DATABASE = {
  tasks: Array.from({ length: 40 }, (_, i) =>
    fakeTask(`item${i}`, {
      note: LONG_NOTE,
      name: `${i % 3 ? 'aaa' : 'bbb'} ${i}`,
      flagged: i % 2 === 0,
      inInbox: inbox(i),
      containingProject: inbox(i) ? null : projects[i % 6],
      tags: [fakeTag(i % 5)],
      dueDate: day(i - 20),
      completed: i % 10 === 9,
      completionDate: i % 10 === 9 ? day(-1) : null,
      taskStatus: i % 10 === 9 ? TaskStatus.Completed : TaskStatus.Available,
    }),
  ),
  projects,
  tags: Array.from({ length: 6 }, (_, i) => fakeTag(i)),
  folders: Array.from({ length: 6 }, (_, i) => fakeFolder(i)),
};

const ask = (query: Query): Promise<ToolCall> => callTool(OmniFocusReadTool, { query });
const accepted = ({ response }: ToolCall): boolean => response.success === true;
/** What the call did: the programs it sent and the rows it returned. Metadata may echo the input. */
const effect = ({ response, scripts }: ToolCall): string => JSON.stringify([scripts, response.data]);

function merge(a: Query, b: Query): Query {
  const filters = a.filters || b.filters ? { filters: { ...a.filters, ...b.filters } } : {};
  return { ...a, ...b, ...filters };
}

/** Undefined when the two values lead to different work, or when the pair is refused. */
async function problem(first: Query, second: Query): Promise<string | undefined> {
  const [a, b] = [await ask(first), await ask(second)];
  if (!accepted(a) || !accepted(b)) return undefined;
  if (effect(a) === effect(b)) return `ignored: ${JSON.stringify(first)}`;
  const sameScripts = JSON.stringify(a.scripts) === JSON.stringify(b.scripts);
  const cached = a.cacheKeys.length > 0 && b.cacheKeys.length > 0;
  if (!sameScripts && cached && a.cacheKeys.join() === b.cacheKeys.join()) {
    return `same cache key: ${JSON.stringify(first)}`;
  }
  return undefined;
}

const pairs = (values: unknown[]): [unknown, unknown][] =>
  values.flatMap((a, i) => values.slice(i + 1).map((b): [unknown, unknown] => [a, b]));

// ── Where a filter can stand ────────────────────────────────────────────────

const OTHER = { flagged: true };
const PLACEMENTS: Record<string, (filter: Query) => Query> = {
  alone: (filter) => ({ filters: filter }),
  'under countOnly': (filter) => ({ filters: filter, countOnly: true }),
  'beside another filter': (filter) => ({ filters: { ...OTHER, ...filter } }),
  'beside OR': (filter) => ({ filters: { ...filter, OR: [OTHER, { name: { contains: 'zz' } }] } }),
  'beside AND': (filter) => ({ filters: { ...filter, AND: [OTHER] } }),
  'beside NOT': (filter) => ({ filters: { ...filter, NOT: { status: 'completed' } } }),
  'in AND': (filter) => ({ filters: { AND: [OTHER, filter] } }),
  'first in OR': (filter) => ({ filters: { OR: [filter, OTHER] } }),
  'last in OR': (filter) => ({ filters: { OR: [OTHER, filter] } }),
  'last in OR under countOnly': (filter) => ({ filters: { OR: [OTHER, filter] }, countOnly: true }),
  'in NOT': (filter) => ({ filters: { NOT: filter } }),
  'in the inbox': (filter) => ({ filters: { project: null, ...filter } }),
};
const SETTINGS: Record<string, Query> = {
  alone: {},
  'with a filter': { filters: OTHER },
  'in the inbox': { filters: { project: null } },
  'with chosen fields': { fields: ['id', 'note'] },
  'under countOnly': { countOnly: true },
};
const TYPES = queryShapes.map((shape) => [String((shape.type as z.ZodLiteral<string>).value), shape] as const);

describe.each(TYPES)('%s queries', (type, shape) => {
  beforeAll(() => {
    useRealScriptExecution();
    fakeOmniFocus.use(DATABASE);
  });

  const params = Object.keys(shape).filter((key) => !['type', 'filters'].includes(key));

  it.each(params)('%s takes effect wherever it is accepted', async (param) => {
    const { values, given = {} } = QUERY_SAMPLES[param];
    const problems = [];
    for (const [where, setting] of Object.entries(SETTINGS)) {
      if (setting.countOnly && ROW_SHAPING.includes(param)) continue;
      const base = merge({ type, ...given }, setting);
      for (const [a, b] of pairs(values)) {
        const found = await problem({ ...base, [param]: a }, { ...base, [param]: b });
        if (found) problems.push(`${where}: ${found}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it.each(filterKeys)('filter %s takes effect wherever it is accepted', async (key) => {
    const problems = [];
    for (const [where, place] of Object.entries(PLACEMENTS)) {
      if (KNOWN_BUGS.includes(`${type} filter ${key} ${where}`)) continue;
      for (const [a, b] of pairs(FILTER_SAMPLES[key].values)) {
        const found = await problem({ type, ...place({ [key]: a }) }, { type, ...place({ [key]: b }) });
        if (found) problems.push(`${where}: ${found}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('countOnly counts the rows the same query returns', async () => {
    const queries: Query[] = [
      {},
      ...filterKeys.flatMap((key) =>
        ['alone', 'in the inbox', 'last in OR']
          .filter((where) => !KNOWN_BUGS.includes(`${type} count of ${key} ${where}`))
          .map((where) => PLACEMENTS[where]({ [key]: FILTER_SAMPLES[key].values[0] })),
      ),
      ...['all', 'inbox', 'today', 'overdue', 'upcoming', 'flagged', 'available', 'blocked'].map((mode) => ({ mode })),
    ];
    const problems = [];
    for (const query of queries) {
      const rows = await ask({ type, ...query, limit: 200 });
      const count = await ask({ type, ...query, countOnly: true });
      if (!accepted(rows) || !accepted(count)) continue;
      const returned = Object.values(rows.response.data as FakeItem).find(Array.isArray) as unknown[];
      const total = (count.response.metadata as FakeItem).total_count as number;
      if (total !== returned.length) problems.push(`${JSON.stringify(query)}: ${returned.length} rows, count ${total}`);
    }
    expect(problems).toEqual([]);
  });
});

describe('the samples', () => {
  it('are accepted by at least one query type', async () => {
    useRealScriptExecution();
    fakeOmniFocus.use(DATABASE);
    const refused = [];
    for (const key of filterKeys) {
      const calls = TYPES.map(([type]) => ask({ type, filters: { [key]: FILTER_SAMPLES[key].values[0] } }));
      if (!(await Promise.all(calls)).some(accepted)) refused.push(key);
    }
    expect(refused).toEqual([]);
  });
});
