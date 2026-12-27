/**
 * An in-memory OmniFocus behind a fake `osascript`, for tests that run the real tools end to end.
 *
 * Everything above the process boundary is the shipping code: schemas, compilers, script builders,
 * response parsing. The generated JXA and the OmniJS inside it run in node:vm against `database`.
 *
 * In the test file:
 *   vi.mock('node:child_process', async () => (await import('…/support/fake-omnifocus.js')).childProcessMock());
 */
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { vi } from 'vitest';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { OmniAutomation } from '../../src/omnifocus/OmniAutomation.js';
import { Project as ProjectEnums, Task as TaskEnums } from '../unit/contracts/ast/omnijs-vm-fixture.js';

export const DAY_MS = 24 * 60 * 60 * 1000;

// Only what the scripts read; loose on purpose, since each script reads a different subset.
export type FakeItem = Record<string, any>;

export interface FakeDatabase {
  tasks: FakeItem[];
  projects: FakeItem[];
  tags: FakeItem[];
  folders: FakeItem[];
}

const enumOf = (name: string, members: string[]): Record<string, { toString(): string }> =>
  Object.fromEntries(members.map((member) => [member, { toString: () => `[object ${name}: ${member}]` }]));

const Tag = { Status: enumOf('Tag.Status', ['Active', 'OnHold', 'Dropped']) };
const Folder = { Status: enumOf('Folder.Status', ['Active', 'Dropped']) };
const Task = {
  ...TaskEnums,
  RepetitionMethod: enumOf('Task.RepetitionMethod', ['Fixed', 'DueDate', 'DeferUntilDate', 'None']),
};
const PERSPECTIVES = Array.from({ length: 8 }, (_, i) => ({
  name: `Perspective ${i}`,
  identifier: `perspective${i}`,
  archivedTopLevelFilterAggregation: 'all',
  archivedFilterRules: [{ actionAvailability: 'remaining' }],
}));
export const TaskStatus = TaskEnums.Status;

const state = {
  database: { tasks: [], projects: [], tags: [], folders: [] } as FakeDatabase,
  scripts: [] as string[],
  failure: null as string | null,
  reply: null as string | null,
};

export const fakeOmniFocus = {
  use(database: FakeDatabase): void {
    state.database = database;
    state.failure = null;
    state.reply = null;
  },
  /** Every script from here on exits 1 with this text on stderr. */
  failWith(cause: string): void {
    state.failure = cause;
    state.reply = null;
  },
  /** Every script from here on exits 0 and prints this. */
  replyWith(output: string): void {
    state.reply = output;
    state.failure = null;
  },
  /** Scripts sent since the last call. */
  takeScripts(): string[] {
    return state.scripts.splice(0);
  },
};

function runScript(script: string): string {
  const { tasks, projects, tags, folders } = state.database;
  const byId = (items: FakeItem[]) => (id: string) => items.find((item) => item.id.primaryKey === id) ?? null;
  const omniJs = {
    flattenedTasks: tasks,
    flattenedProjects: projects,
    flattenedTags: tags,
    flattenedFolders: folders,
    tags,
    folders,
    inbox: tasks.filter((task) => task.inInbox),
    Task: { ...Task, byIdentifier: byId(tasks) },
    Project: { ...ProjectEnums, byIdentifier: byId(projects) },
    Tag: { ...Tag, byIdentifier: byId(tags) },
    Folder: { ...Folder, byIdentifier: byId(folders) },
    Perspective: { BuiltIn: { all: PERSPECTIVES.slice(0, 3) }, Custom: { all: PERSPECTIVES.slice(3) } },
    console,
  };
  const app = { evaluateJavascript: (program: string): unknown => vm.runInNewContext(program, { ...omniJs }) };
  return String(vm.runInNewContext(script, { Application: () => app, console }));
}

function spawn(): unknown {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  let script = '';
  const finish = (): void => {
    state.scripts.push(script);
    let code = 0;
    if (state.failure === null) {
      child.stdout.emit('data', Buffer.from(state.reply ?? runScript(script)));
    } else {
      child.stderr.emit('data', Buffer.from(state.failure));
      code = 1;
    }
    child.emit('close', code, null);
  };
  const stdin = {
    write: (text: string) => {
      script += text;
    },
    end: () => setImmediate(finish),
  };
  return Object.assign(child, { stdin });
}

export async function childProcessMock(): Promise<Record<string, unknown>> {
  const actual = await vi.importActual<Record<string, unknown>>('node:child_process');
  return { ...actual, spawn, default: { ...actual, spawn } };
}

/** tests/support/setup-unit.ts stubs executeJson for every unit test; these tests need the real one. */
export function useRealScriptExecution(): void {
  const method = OmniAutomation.prototype.executeJson;
  if (vi.isMockFunction(method)) method.mockRestore();
}

interface Tool {
  execute(args: Record<string, unknown>): Promise<unknown>;
}

export interface ToolCall {
  response: FakeItem;
  scripts: string[];
  cacheKeys: string[];
}

/** One tool call on a cold cache. A thrown error comes back as an unsuccessful response. */
export async function callTool(
  ToolClass: new (cache: CacheManager) => Tool,
  args: Record<string, unknown>,
): Promise<ToolCall> {
  const cache = new CacheManager();
  const cacheKeys: string[] = [];
  const get = cache.get.bind(cache);
  cache.get = ((category: Parameters<typeof get>[0], key: string) => {
    cacheKeys.push(`${category}|${key}`);
    return get(category, key);
  }) as typeof cache.get;

  fakeOmniFocus.takeScripts();
  let response: FakeItem;
  try {
    const raw = (await new ToolClass(cache).execute(args)) as FakeItem;
    response = raw?.content ? (JSON.parse(raw.content[0].text) as FakeItem) : raw;
  } catch (error) {
    response = { success: false, thrown: (error as Error).message };
  }
  return { response, scripts: fakeOmniFocus.takeScripts(), cacheKeys };
}

// ── Rows ────────────────────────────────────────────────────────────────────

export function fakeFolder(index: number): FakeItem {
  return {
    id: { primaryKey: `folder${index}` },
    name: `Folder ${index}`,
    status: Folder.Status.Active,
    parent: null,
    folders: [],
    projects: [],
    flattenedFolders: [],
    flattenedProjects: [],
    added: null,
    modified: null,
  };
}

export function fakeTag(index: number): FakeItem {
  return {
    id: { primaryKey: `tag${index}` },
    name: `tag ${index}`,
    status: Tag.Status.Active,
    parent: null,
    children: [],
    tags: [],
    tasks: [],
    availableTasks: [],
    remainingTasks: [],
    allowsNextAction: true,
  };
}

export function fakeTask(id: string, overrides: FakeItem = {}): FakeItem {
  return {
    id: { primaryKey: id },
    name: `Task ${id}`,
    note: '',
    flagged: false,
    completed: false,
    completionDate: null,
    taskStatus: TaskStatus.Available,
    dueDate: null,
    effectiveDueDate: null,
    deferDate: null,
    effectiveDeferDate: null,
    plannedDate: null,
    dropDate: null,
    added: new Date(Date.now() - 100 * DAY_MS),
    modified: new Date(Date.now() - 50 * DAY_MS),
    estimatedMinutes: null,
    inInbox: false,
    project: null,
    containingProject: null,
    parent: null,
    assignedContainer: null,
    tags: [],
    tasks: [],
    children: [],
    flattenedTasks: [],
    hasChildren: false,
    sequential: false,
    repetitionRule: null,
    ...overrides,
  };
}

export function fakeProject(index: number, overrides: FakeItem = {}): FakeItem {
  const now = Date.now();
  const id = `project${index}`;
  const project: FakeItem = {
    ...fakeTask(id),
    name: `Project ${String(index).padStart(3, '0')}`,
    status: ProjectEnums.Status.Active,
    parentFolder: null,
    lastReviewDate: new Date(now - 60 * DAY_MS),
    nextReviewDate: new Date(now - (200 - index) * DAY_MS),
    reviewInterval: { unit: 'weeks', steps: 1 },
    containsSingletonActions: false,
    completedByChildren: false,
    ...overrides,
  };
  // The root task shares the project's id and is the row OmniJS lists in flattenedTasks.
  project.task = fakeTask(id, { name: project.name, project, containingProject: project });
  return project;
}
