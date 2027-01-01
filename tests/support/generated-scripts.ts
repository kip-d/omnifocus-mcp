/**
 * Every script this server can generate, as the programs OmniFocus actually receives.
 *
 * tsc sees generated scripts only as strings, so checks over them need the emitted text. This module
 * discovers every exported script template and `build…Script` function under the script directories,
 * builds each with the sample arguments below, and runs the outer JXA against a stub Application to
 * capture the OmniJS program passed to `evaluateJavascript`.
 *
 * Adding a builder? Add a SAMPLE_ARGS entry that sets as many options as it takes: the checks can only
 * see branches a sample turns on. `generated-omnijs-types.test.ts` fails for a builder with no entry.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { PROJECT_FIELD_NAMES } from '../../src/contracts/ast/script-builder.js';
import { TaskFieldEnum } from '../../src/tools/unified/schemas/read-schema.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const SCRIPT_DIRS = ['src/contracts/ast', 'src/omnifocus/scripts'];

const TASK_FIELDS: readonly string[] = TaskFieldEnum.options;
const PROJECT_FIELDS: readonly string[] = [...(PROJECT_FIELD_NAMES ?? [])];

const DAY = '2026-01-02';
const REPEAT = {
  frequency: 'weekly',
  interval: 2,
  daysOfWeek: [{ day: 'MO' }],
  scheduleType: 'from-completion',
  anchorDateKey: 'defer-date',
  catchUpAutomatically: true,
};
const TASK = {
  name: 'n',
  note: 'x',
  project: 'p1',
  tags: ['a', 'b : c'],
  dueDate: `${DAY} 17:00`,
  deferDate: `${DAY} 08:00`,
  plannedDate: `${DAY} 12:00`,
  flagged: true,
  estimatedMinutes: 5,
  sequential: true,
  repetitionRule: REPEAT,
};
const PROJECT = {
  name: 'n',
  note: 'x',
  folder: 'A : B',
  tags: ['a'],
  dueDate: `${DAY} 17:00`,
  deferDate: `${DAY} 08:00`,
  plannedDate: `${DAY} 12:00`,
  flagged: true,
  sequential: true,
  status: 'on_hold',
  reviewInterval: { unit: 'weeks', steps: 1 },
  repetitionRule: REPEAT,
};
const FILTER = {
  completed: false,
  dropped: false,
  flagged: true,
  blocked: false,
  text: 'x',
  tags: ['a'],
  dueBefore: DAY,
  deferAfter: DAY,
  plannedBefore: DAY,
  projectId: 'Proj name',
  estimatedMinutesLessThan: 5,
};

/** Builder name → argument lists to call it with. */
export const SAMPLE_ARGS: Record<string, unknown[][]> = {
  // Reads
  buildListTasksScriptV4: [
    [{ filter: FILTER, fields: TASK_FIELDS, sort: [{ field: 'dueDate', direction: 'asc' }] }],
    [{ filter: { id: 'x' }, fields: TASK_FIELDS }],
    [{ filter: { inInbox: true }, fields: TASK_FIELDS, mode: 'inbox' }],
    [{ filter: { text: 'x', textOperator: 'MATCHES' }, fields: ['id'] }],
    [{ filter: { name: 'x' }, fields: ['id'] }],
    [{ filter: { completed: true, completionAfter: DAY, completionBefore: DAY }, fields: ['id'] }],
  ],
  buildFilteredTasksScript: [
    [FILTER, { fields: TASK_FIELDS }],
    [{ orBranches: [{ flagged: true }, { text: 'x' }] }, { fields: TASK_FIELDS }],
  ],
  buildInboxScript: [[{}, { fields: TASK_FIELDS }]],
  buildTaskByIdScript: [['x', TASK_FIELDS]],
  buildTasksByIdsScript: [[['x'], TASK_FIELDS]],
  buildTasksByIdsQueryScript: [[['x'], TASK_FIELDS, 10]],
  buildTaskCountScript: [[FILTER], [{ inInbox: true }]],
  buildProjectScopedDedupScript: [['p']],
  buildFilteredProjectsScript: [
    [
      { status: ['active'], text: 'x', folderName: 'A', flagged: true },
      { fields: PROJECT_FIELDS, includeStats: true, performanceMode: 'normal' },
    ],
    [{}, { fields: PROJECT_FIELDS, performanceMode: 'lite' }],
  ],
  buildProjectByIdScript: [['x', PROJECT_FIELDS]],
  buildFilteredFoldersScript: [[{ filter: { name: 'x' }, includeProjects: true, includeSubfolders: true }]],
  buildTagsScript: [
    [{ mode: 'names' }],
    [{ mode: 'basic', name: 'x', nameOperator: 'CONTAINS' }],
    [{ mode: 'full', includeUsageStats: true }],
  ],
  buildRecurringTasksScript: [[{}]],
  buildSlimmedDataScript: [[{ maxTasks: 10, includeCompleted: false }]],
  buildProjectsForReviewScript: [[{ filter: {} }]],
  // Writes
  buildCreateTaskScript: [[TASK], [{ ...TASK, project: undefined, parentTaskId: 't' }]],
  buildBatchCreateTasksScript: [
    [
      [
        { ...TASK, tempId: 't1' },
        { name: 'b', tempId: 't2', parentTempId: 't1' },
      ],
    ],
  ],
  buildCreateProjectScript: [[PROJECT]],
  buildCreateFolderScript: [[{ name: 'f', parentFolder: 'A' }]],
  buildUpdateTaskScript: [
    ['t', TASK],
    ['t', { addTags: ['a'], removeTags: ['b'], parentTaskId: 'p', status: 'dropped', clearRepetitionRule: true }],
    ['t', { status: 'completed', project: null }],
    ['t', { status: 'active' }],
  ],
  buildUpdateProjectScript: [
    ['t', PROJECT],
    ['t', { status: 'dropped', addTags: ['a'], removeTags: ['b'], folder: null }],
    ['t', { status: 'completed' }],
  ],
  buildCompleteScript: [
    ['task', 'x', '2026-01-01T00:00:00Z'],
    ['project', 'x'],
  ],
  buildDeleteScript: [
    ['task', 'x'],
    ['project', 'x'],
  ],
  buildBulkDeleteTasksScript: [[{ taskIds: ['a'] }]],
  buildMarkProjectReviewedScript: [[{ projectId: 'x', reviewDate: DAY, updateNextReviewDate: true }]],
  buildMarkProjectsReviewedScript: [[{ projectIds: ['x'], reviewDate: DAY, updateNextReviewDate: true }]],
  buildSetReviewScheduleScript: [
    [{ projectIds: ['x'], reviewInterval: { unit: 'weeks', steps: 1 }, nextReviewDate: DAY }],
    [{ projectIds: ['x'], reviewInterval: { unit: 'weeks', steps: 1 }, nextReviewDate: null }],
  ],
  buildCreateTagScript: [[{ tagName: 'a : b' }], [{ tagName: 'a', parentTagName: 'b' }]],
  buildRenameTagScript: [[{ tagName: 'a', newName: 'b' }]],
  buildDeleteTagScript: [[{ tagName: 'a' }]],
  buildMergeTagsScript: [[{ tagName: 'a', targetTag: 'b' }]],
  buildNestTagScript: [[{ tagName: 'a', parentTagName: 'b' }]],
  buildUnparentTagScript: [[{ tagName: 'a' }]],
  buildReparentTagScript: [[{ tagName: 'a', parentTagName: 'b' }]],
  // Sandbox guard
  buildProjectSandboxCheckScript: [['a', 'b']],
  buildTaskSandboxCheckScript: [['a', 'b']],
  buildProjectRefSandboxCheckScript: [['a', 'b']],
  buildFolderSandboxCheckScript: [['a', 'b']],
};

/** Values for the `{{options}}` placeholder of a static template, where `{}` returns before the bridge. */
const TEMPLATE_OPTIONS: Record<string, unknown> = {
  PRODUCTIVITY_STATS_SCRIPT_V3: { period: 'week', includeProjectStats: true, includeTagStats: true },
};

export type ScriptBuilder = (...args: unknown[]) => unknown;

export interface ScriptSource {
  name: string;
  /** A static template's text, or a builder to call. */
  template?: string;
  build?: ScriptBuilder;
}

function tsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** Every exported script template and builder, found by export name so new ones are picked up. */
export async function discoverScripts(): Promise<ScriptSource[]> {
  const found = new Map<string, ScriptSource>();
  for (const file of SCRIPT_DIRS.flatMap((dir) => tsFiles(path.join(REPO_ROOT, dir)))) {
    const module = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(module)) {
      if (typeof value === 'string' && /(?:_SCRIPT|_V\d+)$/.test(name)) found.set(name, { name, template: value });
      if (typeof value === 'function' && /^build\w*Script(V\d+)?$/.test(name)) {
        found.set(name, { name, build: value as ScriptBuilder });
      }
    }
  }
  return [...found.values()];
}

export async function buildScriptText(build: ScriptBuilder, args: unknown[]): Promise<string> {
  const built = (await build(...args)) as string | { script: string };
  return typeof built === 'string' ? built : built.script;
}

export function fillTemplate(source: ScriptSource): string {
  return (source.template ?? '')
    .replaceAll('{{options}}', JSON.stringify(TEMPLATE_OPTIONS[source.name] ?? {}))
    .replace(/\{\{include\w+\}\}/g, 'true')
    .replace(/\{\{\w+\}\}/g, '10');
}

/** Stands in for any JXA object: every property and call yields another one. */
const anything: unknown = new Proxy(function () {}, {
  get: (_target, key) => {
    if (key === Symbol.toPrimitive) return () => '';
    if (key === Symbol.iterator) return function* () {};
    return anything;
  },
  apply: () => anything,
});

/** Runs the outer JXA against a stub Application and returns each OmniJS program it sends. */
export function captureBridgePrograms(script: string): string[] {
  if (!/Application\(|\bapp\./.test(script)) return [script];
  const programs: string[] = [];
  const app = new Proxy({} as Record<string | symbol, unknown>, {
    get: (_target, key) =>
      key === 'evaluateJavascript'
        ? (program: string) => {
            programs.push(program);
            return '{}';
          }
        : anything,
  });
  const body = /^\s*\(/.test(script) ? `return ${script.trim()}` : script;
  const silent = { log() {}, error() {} };
  try {
    vm.runInNewContext(`(() => { ${body}\n})()`, { Application: () => app, app, JSON, console: silent });
  } catch (error) {
    // Reading the stub's empty reply can throw; that only matters if nothing was captured first.
    if (programs.length === 0) throw error;
  }
  return programs;
}
