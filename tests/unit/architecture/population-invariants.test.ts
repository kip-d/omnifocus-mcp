/**
 * Results must not depend on database order, or on rows that should not count.
 *
 * Two bug classes that no single-row test shows (OMN-253, 254, 290, 335, 338, 339, 340, 385612ee, …):
 *  - a row cap applied in database order, before the sort or the total it feeds;
 *  - dropped tasks, completed tasks or project root rows leaking into a result.
 *
 * Each case runs the real tool twice over a fake OmniFocus, changing only what must not matter, and
 * compares the answers. To cover a new query or analysis, add its arguments below.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  type FakeDatabase,
  type FakeItem,
} from '../../support/fake-omnifocus.js';

vi.mock('node:child_process', async () => (await import('../../support/fake-omnifocus.js')).childProcessMock());

import { OmniFocusAnalyzeTool } from '../../../src/tools/unified/OmniFocusAnalyzeTool.js';
import { OmniFocusReadTool } from '../../../src/tools/unified/OmniFocusReadTool.js';

const TASKS = 160;
const PROJECTS = 150;
const NOW = Date.now();
const daysAgo = (days: number): Date => new Date(NOW - days * DAY_MS);

/** Unalike words: near-identical names would all cluster as duplicates of each other. */
const word = (i: number): string => ((i + 1) * 7_919_317).toString(36).split('').reverse().join('');

const tags = Array.from({ length: 12 }, (_, i) => ({ ...fakeTag(i), name: word(i + 500) }));
const folders = Array.from({ length: 12 }, (_, i) => fakeFolder(i));
const projects = Array.from({ length: PROJECTS }, (_, i) => fakeProject(i));

/** Unfinished tasks, every sortable value distinct so there are no ties for database order to break. */
const openTasks = (count: number): FakeItem[] =>
  Array.from({ length: count }, (_, i) => {
    const inInbox = i % 8 === 7;
    let dueDate = daysAgo(i + 2);
    if (i >= 100 && i < 104) dueDate = new Date(daysAgo(102).setHours(12, i, 0, 0)); // one busiest day
    if (i >= 150) dueDate = daysAgo(148 - i); // the last ten are due in the coming days
    const openStatus = dueDate.getTime() < NOW ? TaskStatus.Overdue : TaskStatus.Available;
    return fakeTask(`t${i}`, {
      name: word(i),
      // 1, 3, 5, … tasks per project, so no two projects tie either.
      containingProject: inInbox ? null : projects[Math.floor(Math.sqrt(i))],
      inInbox,
      flagged: i % 7 === 0,
      taskStatus: i % 5 === 0 ? TaskStatus.Blocked : openStatus,
      dueDate,
      deferDate: i % 3 === 0 ? daysAgo(-(i + 20)) : daysAgo(i + 3),
      plannedDate: daysAgo(i + 4),
      added: daysAgo(i + 400),
      modified: daysAgo(i + 5),
      estimatedMinutes: 10 + i,
      tags: [tags[i % 4]],
    });
  });
const live = openTasks(TASKS);
const finished = Array.from({ length: 12 }, (_, i) =>
  fakeTask(`done${i}`, {
    completed: true,
    completionDate: new Date(NOW - (i + 1) * 60 * 60 * 1000),
    taskStatus: TaskStatus.Completed,
    containingProject: projects[2],
  }),
);

/** Values that would stand out in any ranking, average or count they leaked into. */
const conspicuous = (i: number): FakeItem => ({
  name: `LEAK ${i} waiting for`,
  flagged: true,
  dueDate: daysAgo(3000 + i),
  effectiveDueDate: daysAgo(3000 + i),
  deferDate: daysAgo(-(3000 + i)),
  plannedDate: daysAgo(3000 + i),
  added: daysAgo(5000 + i),
  modified: daysAgo(4000 + i),
  estimatedMinutes: 9000,
  tags: [tags[1]],
  inInbox: i % 2 === 0,
  containingProject: i % 2 === 0 ? null : projects[1],
});
const dropped = Array.from({ length: 9 }, (_, i) =>
  fakeTask(`dropped${i}`, { ...conspicuous(i), taskStatus: TaskStatus.Dropped, dropDate: daysAgo(1) }),
);
const completed = Array.from({ length: 9 }, (_, i) =>
  fakeTask(`completed${i}`, {
    ...conspicuous(i),
    completed: true,
    completionDate: daysAgo(500 + i),
    taskStatus: TaskStatus.Completed,
  }),
);
const roots = projects.slice(0, 9).map((project, i) =>
  fakeTask(project.id.primaryKey, {
    ...conspicuous(i),
    taskStatus: TaskStatus.Overdue,
    inInbox: false,
    project,
    containingProject: project,
  }),
);

const shuffle = <T>(items: T[]): T[] => items.map((_, i) => items[(i * 67 + 41) % items.length]);
const database = (tasks: FakeItem[]): FakeDatabase => ({ tasks, projects, tags, folders });
const BASE = database([...live, ...finished]);
const SHUFFLED: FakeDatabase = {
  tasks: shuffle(BASE.tasks),
  projects: shuffle(projects),
  tags: shuffle(tags),
  folders: shuffle(folders),
};

const LARGE = database([...openTasks(3500), ...finished]);

type Case = [name: string, tool: 'read' | 'analyze', args: FakeItem];

const read = (name: string, query: FakeItem): Case => [name, 'read', { query }];
const TASK_MODES = ['all', 'inbox', 'overdue', 'today', 'upcoming', 'available', 'blocked', 'flagged', 'forecast_past'];

const ANALYSES: Case[] = [
  ['productivity_stats', 'analyze', { analysis: { type: 'productivity_stats' } }],
  ['task_velocity', 'analyze', { analysis: { type: 'task_velocity' } }],
  ['overdue_analysis', 'analyze', { analysis: { type: 'overdue_analysis' } }],
  ['workflow_analysis', 'analyze', { analysis: { type: 'workflow_analysis' } }],
  ['pattern_analysis', 'analyze', { analysis: { type: 'pattern_analysis', params: { insights: ['all'] } } }],
  ['recurring_tasks', 'analyze', { analysis: { type: 'recurring_tasks' } }],
  ['manage_reviews', 'analyze', { analysis: { type: 'manage_reviews', params: { operation: 'list_for_review' } } }],
];
const localDay = (date: Date): string =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
const byDue = [{ field: 'dueDate', direction: 'asc' }];
const PAGED: Case[] = [
  read('tasks sorted', { type: 'tasks', fields: ['id', 'dueDate'], sort: byDue, limit: 5 }),
  read('tasks sorted by a field not returned', { type: 'tasks', fields: ['id'], sort: byDue, limit: 5 }),
  read('inbox sorted', { type: 'tasks', mode: 'inbox', fields: ['id'], sort: byDue, limit: 5 }),
  // Scores stop rising at 20 days late, and ties keep database order by design; stay below that.
  read('smart_suggest', {
    type: 'tasks',
    mode: 'smart_suggest',
    filters: { dueDate: { after: localDay(daysAgo(20)) } },
    fields: ['id'],
    limit: 4,
  }),
  read('projects sorted', { type: 'projects', sort: [{ field: 'name', direction: 'asc' }], limit: 5 }),
  read('tags', { type: 'tags', limit: 5 }),
  read('folders', { type: 'folders', limit: 5 }),
];
const TASK_READS: Case[] = [
  read('tasks', { type: 'tasks', fields: ['id'], limit: 200 }),
  read('text search', { type: 'tasks', filters: { text: { contains: 'a' } }, fields: ['id'], limit: 200 }),
  read('search mode', { type: 'tasks', mode: 'search', filters: { text: { contains: 'a' } }, limit: 200 }),
  read('smart_suggest', { type: 'tasks', mode: 'smart_suggest', fields: ['id'], limit: 100 }),
  ...TASK_MODES.map((mode) => read(`mode ${mode}`, { type: 'tasks', mode, fields: ['id'], limit: 200 })),
  ...TASK_MODES.map((mode) => read(`count ${mode}`, { type: 'tasks', mode, countOnly: true })),
];

/**
 * Fields that count the whole database on purpose, by analysis. Everything else must ignore the added
 * rows. A key covers everything beneath it; `*` stands for one path segment.
 */
type Census = Record<string, string[]>;

const COUNTS_DROPPED: Census = {
  // OMN-254 kept totalTasks as a census of every task, and completionRate divides by it.
  productivity_stats: [
    '.data.stats.overview.totalTasks',
    '.data.stats.overview.completionRate',
    '.data.stats.projectStats.*.total',
    '.summary.key_findings',
  ],
  task_velocity: ['.data.velocity.tasksAnalyzed'],
  workflow_analysis: ['.data.metadata.totalTasks', '.data.metadata.dataPoints'],
  pattern_analysis: ['.metadata.coverage.scanned_total'],
  manage_reviews: ['.data.projects.*.taskCounts.total'],
};
const COUNTS_ROOTS: Census = {
  workflow_analysis: ['.data.metadata.dataPoints'],
  pattern_analysis: ['.metadata.coverage.scanned_total'],
};

const COUNTS_COMPLETED: Census = {
  pattern_analysis: ['.metadata.coverage.scanned_total'],
  manage_reviews: ['.data.projects.*.taskCounts.total', '.data.projects.*.taskCounts.completed'],
};

/** The other analyses measure finished work, so completed rows belong in them. */
const ABOUT_OPEN_WORK = ANALYSES.filter(
  ([name]) => !['productivity_stats', 'task_velocity', 'workflow_analysis'].includes(name),
);
/** pattern_analysis reads at most 3000 tasks and says so in metadata.coverage (OMN-340). */
const UNCAPPED = ANALYSES.filter(([name]) => name !== 'pattern_analysis');

/** Clock readings, by whole name: a looser match also hides totals such as timeBuckets and estimatedTime. */
const VOLATILE = /^(?:timestamp|analysisTime|generated\w*|\w+_ms)$/;

const isNamed = (item: unknown): item is { name: string } =>
  typeof (item as { name?: unknown } | null)?.name === 'string';

/** Every leaf by path. Unless `ordered`, arrays compare as sets and named rows are matched by name. */
function leaves(value: unknown, ordered: boolean, at = '', out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(value) && value.length > 0 && !ordered && value.every(isNamed)) {
    for (const row of value) leaves({ ...row }, ordered, `${at}.${row.name}`, out);
  } else if (Array.isArray(value)) {
    const items = value.map((item) => JSON.stringify([...leaves(item, ordered)]));
    if (!ordered) items.sort((a, b) => a.localeCompare(b));
    out.set(`${at}[]`, JSON.stringify(items));
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (!VOLATILE.test(key)) leaves(child, ordered, `${at}.${key}`, out);
    }
  } else {
    out.set(at, JSON.stringify(value) ?? 'undefined');
  }
  return out;
}

async function answer([, tool, args]: Case, db: FakeDatabase, ordered = false): Promise<Map<string, string>> {
  fakeOmniFocus.use(db);
  const { response } = await callTool(tool === 'read' ? OmniFocusReadTool : OmniFocusAnalyzeTool, args);
  expect(response.success, JSON.stringify(response).slice(0, 600)).toBe(true);
  return leaves(response, ordered);
}

/** Whether `key` is `counted` or something beneath it. */
function covers(counted: string, key: string): boolean {
  const path = key.replaceAll('[]', '').split('.');
  return counted.split('.').every((segment, i) => segment === '*' || segment === path[i]);
}

function differences(before: Map<string, string>, after: Map<string, string>, census: string[] = []): string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((key) => before.get(key) !== after.get(key) && !census.some((counted) => covers(counted, key)))
    .map((key) => `${key}: ${before.get(key)?.slice(0, 80)} → ${after.get(key)?.slice(0, 80)}`);
}

describe('population invariants', () => {
  beforeAll(() => {
    useRealScriptExecution();
    vi.useFakeTimers({ toFake: ['Date'], now: NOW }); // responses echo cutoffs derived from the clock
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  it.each([...PAGED, ...ANALYSES])('%s does not depend on database order', async (...testCase) => {
    const ordered = testCase[1] === 'read';
    const before = await answer(testCase, BASE, ordered);
    expect(differences(before, await answer(testCase, SHUFFLED, ordered))).toEqual([]);
  });

  it.each([...TASK_READS, ...ANALYSES])('%s ignores dropped tasks', async (...testCase) => {
    const before = await answer(testCase, BASE);
    const after = await answer(testCase, database([...dropped, ...BASE.tasks]));
    expect(differences(before, after, COUNTS_DROPPED[testCase[0]])).toEqual([]);
  });

  it.each([...TASK_READS, ...ANALYSES])('%s ignores project root rows', async (...testCase) => {
    const before = await answer(testCase, BASE);
    const after = await answer(testCase, database([...roots, ...BASE.tasks]));
    expect(differences(before, after, COUNTS_ROOTS[testCase[0]])).toEqual([]);
  });

  it.each(TASK_READS)('%s ignores completed tasks', async (...testCase) => {
    const before = await answer(testCase, BASE);
    const after = await answer(testCase, database([...completed, ...BASE.tasks]));
    expect(differences(before, after)).toEqual([]);
  });

  it.each(ABOUT_OPEN_WORK)('%s ignores completed tasks', async (...testCase) => {
    const before = await answer(testCase, BASE);
    const after = await answer(testCase, database([...completed, ...BASE.tasks]));
    expect(differences(before, after, COUNTS_COMPLETED[testCase[0]])).toEqual([]);
  });

  it.each(UNCAPPED)('%s does not depend on the order of a large database', async (...testCase) => {
    const before = await answer(testCase, LARGE);
    expect(differences(before, await answer(testCase, { ...LARGE, tasks: shuffle(LARGE.tasks) }))).toEqual([]);
  });

  it('skips clock readings but not totals with time in their name', () => {
    const clock = { timestamp: 1, analysisTime: 1, generated_at: 1, query_time_ms: 1 };
    const totals = { timeBuckets: { week: 1 }, estimatedTime: 1, timePatterns: 1 };
    expect([...leaves({ ...clock, ...totals }, false).keys()]).toEqual([
      '.timeBuckets.week',
      '.estimatedTime',
      '.timePatterns',
    ]);
  });

  it('compares answers that have something in them', async () => {
    for (const testCase of [...TASK_READS, ...PAGED]) {
      const text = JSON.stringify([...(await answer(testCase, BASE))]);
      expect(text, testCase[0]).toMatch(/\bt\d+\b|total_count","[1-9]|project\d|tag\d|folder\d/);
    }
  });
});
