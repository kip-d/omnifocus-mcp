import { BaseTool } from '../base.js';
import { CacheManager } from '../../cache/CacheManager.js';
import { ReadSchema, type ReadInput } from './schemas/read-schema.js';
import { QueryCompiler, type CompiledQuery } from './compilers/QueryCompiler.js';
import { buildListTasksScriptV4, buildTasksByIdsQueryScript, isInboxRoute } from '../../omnifocus/scripts/tasks.js';
import {
  buildTaskCountScript,
  buildFilteredProjectsScript,
  buildFilteredFoldersScript,
  buildProjectByIdScript,
  NOTE_TRUNCATE_LENGTH,
  resolveEffectiveTaskFields,
  resolveEffectiveProjectFields,
  type ProjectScriptOptions,
} from '../../contracts/ast/script-builder.js';
import { isScriptSuccess, type ScriptResult, type ScriptError } from '../../omnifocus/script-result-types.js';
import {
  listResultSchema,
  CountResultSchema,
  astEnvelopeSchema,
  ProjectByIdSchema,
  FolderListSchema,
  TaskRowSchema,
  ProjectRowSchema,
  TaskListMetadataSchema,
  ProjectListMetadataSchema,
  TagItemSchema,
  TagSummarySchema,
  PerspectiveItemSchema,
  PerspectiveSummarySchema,
} from '../../omnifocus/script-response-schemas.js';
import {
  createTaskResponseV2,
  createListResponseV2,
  createErrorResponseV2,
  createSuccessResponseV2,
  applyCountHonesty,
  OperationTimerV2,
  type StandardMetadataV2,
} from '../../utils/response-format.js';
import type { TaskFilter, ProjectFilter, TagFilter, FolderFilter } from '../../contracts/filters.js';
import { stripNormalizedBrand } from '../../contracts/filters.js';
import {
  augmentFilterForMode,
  getDefaultSort,
  isUnconstrainedMode,
  parseTasks,
  sortTasks,
  projectFields,
  carryNoteTruncatedMarker,
  rankForSmartSuggest,
  countTodayCategories,
  MODE_INJECTED_FIELDS,
  type TaskQueryMode,
  type ScreenableTask,
} from '../tasks/task-query-pipeline.js';
import type { OmniFocusTask } from '../../omnifocus/types.js';
import { buildTagsScript } from '../../contracts/ast/tag-script-builder.js';
import { isEmptyFolderFilter } from '../../contracts/ast/filter-generator.js';
import type { TagQueryOptions, TagQueryMode, TagSortBy } from '../../contracts/tag-options.js';
import { LIST_PERSPECTIVES_SCRIPT } from '../../omnifocus/scripts/perspectives/list-perspectives.js';
import { liftWarnings } from './batch-response-flatten.js';

// =============================================================================
// MODULE-SCOPE SUCCESS SCHEMAS (OMN-139)
// Instantiated once; never constructed per-request.
// Source-verified against the emitting script before finalizing each schema.
// =============================================================================

/**
 * OMN-407: lift the duplicate-project-name warning off a script result into a fragment
 * spread into `response.data`. `source` is the count result itself, or a list result's
 * `metadata`. Same omit-when-empty rule as the write tool's `warnings` (liftWarnings is the
 * shared implementation): an unambiguous name yields {}, so neither key exists.
 */
function liftDuplicateProjects(source: unknown): { warnings?: string[]; duplicateProjects?: unknown[] } {
  const dupes = (source as { duplicateProjects?: unknown } | null | undefined)?.duplicateProjects;
  return {
    ...liftWarnings(source),
    ...(Array.isArray(dupes) && dupes.length > 0 ? { duplicateProjects: dupes } : {}),
  };
}

/** Merge a lifted fragment into a task response's `data` (no-op for {}). */
function withDuplicateProjects<R>(response: R, fragment: ReturnType<typeof liftDuplicateProjects>): R {
  if (Object.keys(fragment).length > 0) {
    const r = response as { data: Record<string, unknown> };
    r.data = { ...r.data, ...fragment };
  }
  return response;
}

/**
 * Task list/id-lookup result — emitted by buildListTasksScriptV4 (wraps
 * buildFilteredTasksScript / buildInboxScript / buildTaskByIdScript).
 * Wire shape: {tasks, metadata} — the outer JXA wrapper always uses 'tasks'.
 * The 'items' variant covers any legacy callers that use data.tasks||data.items.
 *
 * Source: src/omnifocus/scripts/tasks/list-tasks-ast.ts — return JSON.stringify({tasks, metadata}).
 */
const TASK_LIST_SCHEMA = listResultSchema(['tasks', 'items'], {
  rowSchema: TaskRowSchema,
  metadata: TaskListMetadataSchema,
});

/**
 * OMN-335 slice 3: smart_suggest phase 1's projection — exactly the fields
 * `ScreenableTask`/`scoreForSmartSuggest` read. `satisfies` pins every entry to a
 * key of `ScreenableTask`, so a renamed or removed key fails the build.
 */
const SMART_SUGGEST_SCREEN_FIELDS = [
  'id',
  'dueDate',
  'flagged',
  'available',
  'estimatedMinutes',
] as const satisfies readonly (keyof ScreenableTask)[];

/**
 * Filtered project list result — emitted by buildFilteredProjectsScript.
 * Wire shape: {projects, metadata}
 * The 'items' variant covers any legacy callers using data.projects||data.items.
 *
 * Source: src/contracts/ast/script-builder.ts → buildFilteredProjectsScript →
 *   return JSON.stringify({ projects, metadata: {...} }).
 */
const PROJECT_LIST_SCHEMA = listResultSchema(['projects', 'items'], {
  rowSchema: ProjectRowSchema,
  metadata: ProjectListMetadataSchema,
});

/**
 * Tag list result — emitted by buildTagsScript (basic mode in the read tool).
 * Wire shape: {ok: true, v: 'ast', items, summary}
 * Read tool uses basic mode: items are {id, name, parentId} objects.
 * OMN-145: parentId is null for top-level tags; non-null string ID for nested tags.
 *
 * Source: src/contracts/ast/tag-script-builder.ts — return JSON.stringify({ok:true, v:'ast', items, summary}).
 */
const TAG_LIST_SCHEMA = astEnvelopeSchema('items', {
  rowSchema: TagItemSchema,
  summarySchema: TagSummarySchema,
});

/**
 * Perspective list result — emitted by LIST_PERSPECTIVES_SCRIPT.
 * Wire shape: {items, summary}
 *
 * Source: src/omnifocus/scripts/perspectives/list-perspectives.ts →
 *   return JSON.stringify({ items: perspectives, summary: {...} }).
 */
const PERSPECTIVE_LIST_SCHEMA = listResultSchema(['items'], {
  rowSchema: PerspectiveItemSchema,
  extras: { summary: PerspectiveSummarySchema.optional() },
});

/**
 * Post-hoc field projection for project query results.
 * Strips project objects to only the requested fields.
 * Always includes 'id' for identity (matching task projectFields behavior).
 *
 * Handles the StandardResponseV2 envelope: projects live at result.data.projects.
 */
export function projectFieldsOnResult(
  result: Record<string, unknown>,
  fields: string[] | undefined,
): Record<string, unknown> {
  if (!fields || fields.length === 0) return result;

  const data = result.data as Record<string, unknown> | undefined;
  if (!data) return result;

  const projects = data.projects as Record<string, unknown>[] | undefined;
  if (!projects || !Array.isArray(projects)) return result;

  const projectOne = (project: Record<string, unknown>) => {
    const out: Record<string, unknown> = { id: project.id };
    for (const field of fields) {
      if (field in project) {
        out[field] = project[field];
      }
    }
    // OMN-270: taskCounts/nextTask/stats are not `fields` — they ride on the
    // performance-mode/includeStats mechanism, so a caller who requested them
    // must receive them regardless of the fields projection. Stripping them
    // here was invisible while the taskCounts emitter was dead (the OMN-204
    // projection-strip class).
    for (const extra of ['taskCounts', 'nextTask', 'stats'] as const) {
      if (extra in project) {
        out[extra] = project[extra];
      }
    }
    carryNoteTruncatedMarker(project, out);
    return out;
  };

  const projected = projects.map(projectOne);

  return { ...result, data: { ...data, projects: projected } };
}

/**
 * OMN-310 r2: ONE definition of the paginated cache-key suffix shared by the
 * tags and folders handlers — a format change (e.g. a version tag) lands in
 * both paths or neither, closing the same drift class OMN-309/310 fixed.
 */
function paginationCacheKey(
  base: string,
  paginated: boolean,
  limit: number | undefined,
  offset: number | undefined,
): string {
  return paginated ? `${base}_limit:${limit ?? 'all'}_offset:${offset ?? 0}` : base;
}

/**
 * One truncation policy for BOTH entity paths: list-style reads truncate
 * notes unless the caller asked for details. Tasks and projects must never
 * diverge on this — change it here, not per call site.
 */
function resolveNoteTruncateLength(details: boolean | undefined): number | undefined {
  return !details ? NOTE_TRUNCATE_LENGTH : undefined;
}

// =============================================================================
// TASK QUERY BUILDER
// =============================================================================

interface TaskQueryPlan {
  filter: TaskFilter;
  mode: TaskQueryMode | undefined;
  inboxRoute: boolean;
  scriptFields: string[];
  limit: number;
  fieldsMode: FieldsMode;
  noteTruncateLength: number | undefined;
  /** Caller sort, else the mode's default sort. */
  userSort: Extract<CompiledQuery, { type: 'tasks' }>['sort'] | ReturnType<typeof getDefaultSort>;
}

/** A task-list script's outcome: raw script data, or a ready-to-return error response (shared by every task-list script run, incl. both smart_suggest phases). */
type TaskScriptOutcome = { ok: true; data: unknown } | { ok: false; response: unknown };

/** How a query's response fields were determined — shared alias (sonarjs/use-type-alias: 3+ inline repeats of this union). */
type FieldsMode = 'minimal' | 'detailed' | 'explicit';

/**
 * Determine the fields_mode for metadata reporting.
 */
function resolveFieldsMode(userFields: string[] | undefined, details: boolean | undefined): FieldsMode {
  if (userFields && userFields.length > 0) return 'explicit';
  if (details) return 'detailed';
  return 'minimal';
}

/**
 * OMN-19/OMN-223/OMN-229: a filter targeting specific items by name, text, or id
 * is a "narrow lookup" — the dashboard summary block is noise there and is
 * suppressed. Shared by the task and project paths so the rule has a single
 * edit point. An OR filter narrows iff EVERY branch narrows (a branch with
 * only broad keys, e.g. {flagged: true}, means the caller may get a
 * dashboard-shaped slice); branches are checked recursively since a branch
 * may itself carry orBranches.
 */
interface NarrowLookupFilter {
  name?: unknown;
  text?: unknown;
  id?: unknown;
  orBranches?: NarrowLookupFilter[];
}

export function isNarrowLookupFilter(filter: NarrowLookupFilter): boolean {
  if (filter.name || filter.text || filter.id) return true;
  if (filter.orBranches && filter.orBranches.length > 0) {
    return filter.orBranches.every((branch) => isNarrowLookupFilter(branch));
  }
  return false;
}

/**
 * OMN-335 slice 3: merge smart_suggest's phase-2 full rows back onto the
 * phase-1 score order, reattaching each task's screen_reasons. An id selected
 * in phase 1 that no longer resolves in phase 2 (completed/deleted in
 * between) is reported via `vanishedIds` rather than silently dropped from
 * the count — the caller surfaces it in metadata + a key_insight.
 */
function reconcileSmartSuggestOrder(
  selectedIds: string[],
  reasonsById: Map<string, string[]>,
  fullRowsById: Map<string, OmniFocusTask>,
): { orderedTasks: OmniFocusTask[]; vanishedIds: string[] } {
  const orderedTasks: OmniFocusTask[] = [];
  const vanishedIds: string[] = [];
  for (const id of selectedIds) {
    const row = fullRowsById.get(id);
    if (!row) {
      vanishedIds.push(id);
      continue;
    }
    orderedTasks.push({ ...row, screen_reasons: reasonsById.get(id) });
  }
  return { orderedTasks, vanishedIds };
}

/**
 * Plan the task query: resolve mode, augment filters, inject fields, resolve sort.
 * Shared by the single-script path (buildTaskScript) and smart_suggest's two
 * phases, so field/filter resolution (the 'available' force-inject, the
 * isProjectRoot injection, fields_mode, note truncation) can't drift between them.
 */
function planTaskQuery(compiled: CompiledQuery): TaskQueryPlan {
  if (compiled.type !== 'tasks') throw new Error('planTaskQuery: wrong type');
  const limit = compiled.limit || 25;
  // OMN-330: a constraining mode wins. 'inbox' replaces only the modes that add no
  // constraint — 'all' (the compiler's default) and 'search' — so their label reflects
  // the inbox scope. Overwriting every mode whenever the filter targets the inbox
  // (project:null → inInbox) dropped the mode's constraint. Routing is a separate
  // concern, decided by the shared isInboxRoute.
  const requested = compiled.mode ?? 'all';
  // OMN-366: was a hardcoded ['all','search'] list — isUnconstrainedMode derives
  // the same answer from MODE_DEFINITIONS, so a mode added there (or a new
  // unconstrained pseudo-mode) can't silently drift out of sync with this check.
  const unconstrained = isUnconstrainedMode(requested);
  const mode = (unconstrained && compiled.filters.inInbox ? 'inbox' : compiled.mode) as TaskQueryMode | undefined;
  const inboxRoute = isInboxRoute(mode, compiled.filters);

  // OMN-153/192: includeProjectRoot is a query-level param threaded onto the
  // compiled filter at compile time (QueryCompiler, same path as fastSearch), so
  // compiled.filters is the single source of truth — no re-merge here. It rides
  // through augmentFilterForMode (which spreads ...filter, preserving it) into
  // both the row script and the count filter.
  const filter = augmentFilterForMode(mode, compiled.filters, {
    daysAhead: compiled.daysAhead,
  });

  const userExplicitFields = compiled.fields && compiled.fields.length > 0 ? compiled.fields : undefined;
  const fieldsMode = resolveFieldsMode(userExplicitFields, compiled.details);

  // Resolve effective fields: explicit > details=true > MINIMAL_FIELDS
  let scriptFields = resolveEffectiveTaskFields(userExplicitFields, compiled.details);

  // OMN-153: when the caller opts in to project-root rows, auto-inject isProjectRoot
  // into the projection so every root row is ALWAYS marked — regardless of whether the
  // client asked for the field. Without this, a root row returned via includeProjectRoot:true
  // on the DEFAULT projection carries NO marker and is indistinguishable from a regular task,
  // which is the exact P5 safety hazard the ticket exists to prevent.
  // details:true / explicit fields:[...'isProjectRoot'...] already get it through the normal
  // resolveEffectiveTaskFields path; this guard covers the remaining default-field case.
  if (compiled.includeProjectRoot === true && !scriptFields.includes('isProjectRoot')) {
    scriptFields = [...scriptFields, 'isProjectRoot'];
  }

  // Today mode needs extra fields for category counting
  if (mode === 'today') {
    scriptFields = [...new Set([...scriptFields, ...MODE_INJECTED_FIELDS])];
  }

  // OMN-130 #3: smart_suggest scoring uses task.available (+30 pts). Force-inject
  // 'available' so the score is reliable even when the caller passes explicit fields
  // that omit it. MINIMAL_FIELDS already includes 'available' on the default path;
  // this guards the explicit-fields case (mirror of the today-mode reason/daysOverdue
  // injection above).
  if (mode === 'smart_suggest' && !scriptFields.includes('available')) {
    scriptFields = [...scriptFields, 'available'];
  }

  // Note truncation: shared policy — see resolveNoteTruncateLength.
  const noteTruncateLength = resolveNoteTruncateLength(compiled.details);

  // OMN-335 P2 (slice 1) + P1 (slice 2): an explicit caller sort wins; otherwise
  // fall back to the mode's default sort (MODE_DEFINITIONS.defaultSort —
  // overdue/upcoming: dueDate asc, today: modified desc) so the POPULATION is
  // sorted in-script before the cap, not the capped page after it. This relies
  // on the D2 fix: the comparator reads raw task values, so the sort works even
  // though scriptFields may omit the sort key. buildInboxScript now has a `sort`
  // option too (slice 2, D1), so this applies uniformly on every route —
  // including inbox — with no more route-specific carve-out.
  const userSort = compiled.sort ?? getDefaultSort(mode);

  return { filter, mode, inboxRoute, scriptFields, limit, fieldsMode, noteTruncateLength, userSort };
}

/** Build the single-script (one capped scan) task-list script for a plan. */
function buildTaskScript(plan: TaskQueryPlan, offset: number | undefined): string {
  return buildListTasksScriptV4({
    filter: plan.filter,
    fields: plan.scriptFields,
    limit: plan.limit,
    offset,
    mode: plan.inboxRoute ? 'inbox' : undefined,
    sort: plan.userSort,
    noteTruncateLength: plan.noteTruncateLength,
  });
}

// OMN-88: date fields parseProjects converts string → Date. Mirrors the
// TASK_DATE_FIELDS contract in `src/tools/tasks/task-query-pipeline.ts`.
const PROJECT_DATE_FIELDS = ['dueDate', 'completionDate', 'nextReviewDate', 'lastReviewDate'] as const;

/**
 * OMN-218: detect the in-script folder-existence guard's error envelope. The guard
 * (emitFolderNotFoundGuard) returns `{ error:true, details:{ code:'FOLDER_NOT_FOUND' } }`;
 * `detectKnownErrorShape` preserves the code inside `details` (a top-level `code` would be
 * dropped). Callers map this to a loud NOT_FOUND instead of a generic SCRIPT_ERROR, so an
 * unresolvable folder reference never masquerades as a valid-but-empty result.
 *
 * Takes `ScriptError` (not `ScriptResult`) — every call site is already inside an
 * `if (!isScriptSuccess(result))` block, which narrows the discriminated union for free.
 * A type predicate here lets callers use `result.error`/`result.details` directly instead
 * of re-checking `isScriptError` at each site.
 */
function isFolderNotFoundError(result: ScriptError): result is ScriptError & { details: { code: 'FOLDER_NOT_FOUND' } } {
  const details = result.details;
  return typeof details === 'object' && details !== null && (details as { code?: unknown }).code === 'FOLDER_NOT_FOUND';
}

export class OmniFocusReadTool extends BaseTool<typeof ReadSchema, unknown> {
  name = 'omnifocus_read';
  description = `Query OmniFocus data with flexible filtering. Returns tasks, projects, tags, perspectives, or folders.

COMMON QUERIES:
- Inbox: { query: { type: "tasks", filters: { project: null } } }
- Tasks in a specific project (by ID, fast): { query: { type: "tasks", filters: { projectId: "<id>" } } }
- Direct children of a task (subtasks): { query: { type: "tasks", filters: { parentTaskId: "<id>" } } }
- Overdue: { query: { type: "tasks", mode: "overdue" } }
- Today perspective: { query: { type: "tasks", mode: "today" } }
- Flagged: { query: { type: "tasks", mode: "flagged" } }
- Upcoming (7 days): { query: { type: "tasks", mode: "upcoming", daysAhead: 7 } }
- Smart suggestions: { query: { type: "tasks", mode: "smart_suggest", limit: 10 } }
- Count only (fast): { query: { type: "tasks", filters: { flagged: true }, countOnly: true } }
- metadata.total_count always reports the FULL matching population; truncated: true marks a partial result (raise limit or paginate with offset)
- Tasks filtered by project NAME (top level or inside an OR branch): when several projects share a name (live projects are preferred; dropped or completed ones are considered only when no live project has the name), the filter uses the first match only, and data.warnings (one per ambiguous name) plus data.duplicateProjects ([{id, name, folderPath}], grouped by name) are returned, also with countOnly. For each ambiguous name, the first entry listed for that name is the project the filter used. Both keys are absent when no name is ambiguous. Pass the project id to target a specific one.

MODES (tasks queries ONLY — not valid on type:"projects"):
- today: Due soon (≤3 days) OR flagged, matching OmniFocus Today perspective
- overdue: Tasks past their due date
- flagged: Flagged tasks
- upcoming: Tasks due in next N days (set daysAhead, default 7)
- inbox, available, blocked, search, all
- forecast_past: tasks past their dueDate OR past their plannedDate (the OmniFocus Forecast "Past" union), excluding blocked tasks. NOTE: a dueDate-overdue task buckets under "Today" (not "Past") in the OF Forecast UI, so this union is intentionally broader than the literal Past section. total_count is the exact matching population (limit-independent); truncated:true marks a partial page (raise limit or paginate with offset).
- smart_suggest: candidate shortlist from mechanical signals, NOT a priority ranking. Each task carries screen_reasons (e.g. overdue_5d, due_today, flagged, available, quick_win) naming the signals that selected it — YOU re-rank using GTD engage criteria (context, time available, energy, priority) plus whatever context you have that the server can't see. Includes overdue, due-soon, and next tasks (all actionable statuses).
  Paging: offset pages the ranked shortlist; total_count = shortlist size (tasks scoring > 0), metadata.screened_count = the screened population; truncated = more shortlist pages. A due-today task is promoted onto page 1. countOnly counts the screened population (no scoring). metadata.vanished_count = shortlisted tasks deleted, completed or dropped between the two phases. Cost: scans every incomplete task, so it scales with database size.
- To SEARCH projects (or tasks) use filters, not mode: filters: { name: { contains: "..." } } or filters: { text: { matches: "regex" } }

FILTER OPERATORS:
- tags: { any: [...] } (has any), { all: [...] } (has all), { none: [...] } (has none)
- dates (dueDate, deferDate, plannedDate, completionDate, added): { before: "YYYY-MM-DD" }, { after: "..." }, { between: ["...", "..."] }
  Local time zone (same as writes), but bounds are whole days — the 17:00/08:00 write defaults do not apply. Values must be "YYYY-MM-DD" or "YYYY-MM-DD HH:mm" (no ISO T/Z). A date-only bound is a whole local day, INCLUSIVE: before:"2026-03-31" includes tasks due any time on Mar 31; after:"2026-03-31" starts at Mar 31 00:00; between covers both named days fully. A "HH:mm" bound is that exact local instant.
- text: { contains: "..." }, { matches: "regex" } — full-text: matches name OR note
- name: { contains: "..." }, { matches: "regex" } — name ONLY (never matches note content)
- boolean: flagged, blocked, available, inInbox
- folder (tasks AND projects queries): "<Parent : Child path>" (or "Parent/Child" — both ':' and '/' separators are accepted, so a path copied from a folders query round-trips) matches the folder SUBTREE (a bare name is a single-segment path; case-insensitive substring per segment); an unresolvable folder path returns a NOT_FOUND error rather than a silent empty result; null = top-level only (no containing folder). On tasks queries it matches the folder ancestry of the task's containing project (inbox tasks excluded). status: "on_hold" is still rejected on tasks queries with guidance (query projects first, then tasks by projectId)
- logic: { OR: [...] }, { AND: [...] }; NOT supports ONLY { status: "completed" } or { status: "active" } — anything else is rejected. For tag exclusion use tags: { none: [...] }; for flag exclusion use flagged: false. A terminal status: "dropped"/"completed" inside an OR branch is rejected (tasks exclude those by default, so the branch would never match) — put it at the top level instead
- Projects filters: status, completed, flagged, name, text, folder, id. AND merges; OR: [...] returns the union of its branches; NOT: { status: "active"|"on_hold"|"completed"|"dropped" } matches the complement of that status over the four project states (broader than the tasks NOT, which is completed/active only).

RESPONSE CONTROL:
- Default returns minimal fields (id, name, flagged, completed, dueDate, deferDate, tags, project, available, hasNote)
- details: true returns all fields with full notes
- fields: [...] returns exactly those fields (note truncated to 200 chars unless details: true; a truncated note carries a sibling noteTruncated: true — absent when the note was returned in full; applies to tasks and projects)
- ID lookup always returns all fields with full notes
- fields are type-specific; requesting a field of the other type (e.g. reviewInterval on tasks) returns a guided error
- fields (tasks): id, name, completed, flagged, blocked, available, hasNote, estimatedMinutes, dueDate, deferDate, plannedDate, completionDate, added, modified, dropDate, note, projectId, project, tags, repetitionRule, parentTaskId, parentTaskName, inInbox, sequential
- available: true when actionable now (OmniFocus status Available, Next, DueSoon, or Overdue); blocked: true when waiting on a predecessor, a future defer date, or an on-hold project (status Blocked). Completed/dropped tasks are neither.
- fields (projects): id, name, status, flagged, note, dueDate, deferDate, completionDate, folder, folderPath, folderId, sequential, lastReviewDate, nextReviewDate, reviewInterval, defaultSingletonActionHolder, tags, plannedDate. Returned status values: "active" | "onHold" | "done" | "dropped" (input filters use the transport form status: "on_hold"; the response uses "onHold")
- includeStats: true (projects) attaches taskCounts {total, available, completed} and nextTask to every row (plus a stats block). These ride on includeStats, NOT on fields — they are attached even when a fields list omits them, so a fields projection combined with includeStats returns the requested fields PLUS these extras. All three taskCounts share one scope — every task in the project at any depth (the project's root task excluded) — so available <= total and completed <= total always hold; available counts actionable-now tasks and 0 reliably means "no workable task". Costs a whole-database task scan regardless of filter/limit — omit it when you only need project identity/metadata
- sort: [{ field: "dueDate", direction: "asc" }]. Projects support name, flagged, dueDate, deferDate, plannedDate, completionDate (task-only fields like added/modified/estimatedMinutes are rejected with guidance; project sort works even when the sort key is not in fields). Tags/folders reject sort — they are always name/path-sorted.
- limit/offset: Pagination (max: 500). Default limit: 25 for tasks and projects, 100 for folders; tags and perspectives return every row
- countOnly: true returns only the matching count (metadata.total_count), no rows — for "how many" questions. Valid on tasks, projects, tags, and folders (not perspectives). Skips row materialization (and, for projects, the per-project taskCounts/nextTask enrichment); on tags/folders it mainly trims the response payload, since those scripts already enumerate every row
- includeProjectRoot: false (default) — project-root rows are excluded from all tasks queries. In OmniFocus a project IS a task (its root task); completing or deleting that root row completes/deletes the PROJECT. Default exclusion prevents accidental project destruction. Set true only when intentionally inspecting project roots. Root rows always carry isProjectRoot: true when opted in (auto-injected regardless of fields selection).
- fields: isProjectRoot — boolean, true when the task is a project's root task (task.project !== null in OmniJS). Auto-included when includeProjectRoot: true; also requestable explicitly or via details: true.
- fields: sequential — boolean, governs the ordering of a task's OWN children (and so is only meaningful for projects and task action groups, matching the write side). It is the raw stored flag, reported on every task; a childless leaf returns its stored value (usually false), which says nothing about that task's position among its siblings — the PARENT's sequential governs that.

COMPLETED TASKS:
- Use filters: { completed: true } or filters: { status: "completed" } to query completed tasks

FOLDERS (type: "folders"):
- Returns a FLAT list; each folder appears once as a full entry (id, name, status, depth, path, parentId). Folders with subfolders additionally carry a children array of lightweight {id,name} refs plus childCount for navigation — those nested refs are adjacency hints, NOT duplicate rows.
- Filtering (OMN-170): filters: { name: { contains: "..." } } or { name: { matches: "regex" } } to filter folders by name; filters: { folder: "<name>" } matches folders whose PARENT folder name contains <name>; filters: { folder: null } returns top-level folders only. Other filter keys (status, flagged, logical operators, etc.) reject with a steering error.

TAGS (type: "tags"):
- Returns a flat {id, name, parentId} list; parentId is null for top-level tags, a string ID for nested tags. Filtering (OMN-170): filters: { name: { contains: "..." } } or { name: { matches: "regex" } } to filter tags by name. Other filter keys reject with a steering error.

PERSPECTIVES (type: "perspectives"):
- Returns built-in + custom perspectives, each with {name, type, isBuiltIn, identifier, filterRules, filterRuleCount, filterAggregation}. Built-ins have no archived filter rules → filterRules/filterRuleCount/filterAggregation are null.
- Default (compact) returns filterRuleCount (number of archived filter rules) + filterAggregation ("all" | null) per custom perspective, with filterRules: null. Pass details: true to include the full filterRules ARRAY — use it to answer "which perspectives reference tag/status X". Rule objects are OmniFocus-owned data (pass-through; vocabulary varies by OF version).
- Some custom perspectives expose no readable archived rules (filterRuleCount + filterRules both null even with details: true) — they are still listed, never dropped.

PERFORMANCE:
- Use countOnly for counting questions
- Use fields to select only needed data
- Use modes instead of raw filters when available
- Default queries are token-efficient (9 fields, no notes)`;

  schema = ReadSchema;

  /**
   * Hand-crafted minimal JSON Schema for MCP tool advertisement.
   *
   * The auto-generated schema from zodToJsonSchema() is ~22 KB due to
   * discriminatedUnion duplicating filters across 6 query type branches.
   * This minimal version is ~1 KB (~5K tokens saved per interaction turn).
   *
   * Server-side validation still uses the full Zod ReadSchema — this only controls
   * what the MCP tools/list response advertises to LLM clients.
   */
  override get inputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        query: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: ['tasks', 'projects', 'tags', 'perspectives', 'folders'],
            },
            mode: {
              type: 'string',
              description:
                'smart_suggest: offset pages the ranked shortlist; total_count = shortlist size, metadata.screened_count = screened population; countOnly counts the screened population; vanished_count = tasks deleted/completed/dropped between phases; a due-today task is promoted onto page 1; scans every incomplete task (cost scales with database size).',
              enum: [
                'all',
                'inbox',
                'search',
                'overdue',
                'today',
                'upcoming',
                'available',
                'blocked',
                'flagged',
                'smart_suggest',
                'forecast_past',
              ],
            },
            filters: { type: 'object' },
            sort: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  field: { type: 'string' },
                  direction: { type: 'string', enum: ['asc', 'desc'] },
                },
              },
            },
            fields: { type: 'array', items: { type: 'string' } },
            limit: { type: 'number' },
            offset: { type: 'number' },
            countOnly: { type: 'boolean' },
            fastSearch: { type: 'boolean' },
            daysAhead: { type: 'number' },
            includeProjectRoot: {
              type: 'boolean',
              description:
                'Tasks only: include project-root rows (default false). Project roots are excluded by default — completing/deleting a root row completes/deletes the PROJECT. When true, isProjectRoot: true is auto-injected into every root row.',
            },
            details: { type: 'boolean' },
            includeStats: { type: 'boolean' },
          },
          required: ['type'],
        },
      },
      required: ['query'],
    };
  }
  meta = {
    category: 'Utility' as const,
    stability: 'stable' as const,
    complexity: 'moderate' as const,
    performanceClass: 'fast' as const,
    tags: ['unified', 'read', 'query'],
    capabilities: ['tasks', 'projects', 'tags', 'perspectives', 'folders', 'smart_suggest'],
  };

  annotations = {
    title: 'Query OmniFocus Data',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };

  private compiler: QueryCompiler;

  constructor(cache: CacheManager) {
    super(cache);
    this.compiler = new QueryCompiler();
  }

  async executeValidated(args: ReadInput): Promise<unknown> {
    const compiled = this.compiler.compile(args);

    // Dispatch to handler based on query type
    switch (compiled.type) {
      case 'tasks':
        return this.handleTaskQuery(compiled);
      case 'projects':
        return this.handleProjectQuery(compiled);
      case 'tags':
        return this.handleTagQuery(compiled);
      case 'perspectives':
        return this.handlePerspectiveQuery(compiled);
      case 'folders':
        return this.handleFolderQuery(compiled);
      default: {
        // Exhaustiveness check — compiled is `never` here (all union variants handled)
        const _exhaustive: never = compiled as never;
        throw new Error(`Unsupported query type: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /**
   * OMN-218: shared NOT_FOUND mapping for the folder-existence guard's error envelope.
   * Single source of truth for all 4 call sites (tasks list, tasks count, projects list,
   * projects/tags/folders count-only tail) so the message/hint can't drift out of sync.
   */
  private folderNotFoundResponse(
    entityType: 'tasks' | 'projects' | 'tags' | 'folders',
    result: ScriptError & { details: { code: 'FOLDER_NOT_FOUND' } },
    timer: OperationTimerV2,
  ): unknown {
    return createErrorResponseV2(
      entityType,
      'NOT_FOUND',
      result.error,
      "Check the folder name; run a folders query to see exact paths (both ':' and '/' separators are accepted).",
      result.details,
      timer.toMetadata(),
    );
  }

  /**
   * OMN-404: the one place a failed read script becomes a client error. The message always
   * carries the script's own error text (`result.error`) after the handler's context, so a
   * timeout or OmniFocus failure is never replaced by a fixed string. Error code stays
   * SCRIPT_ERROR (code changes belong to OMN-395). `details` is the script error's own
   * details (stderr, code, ...); it never contains the generated script (OmniAutomation
   * does not attach it).
   */
  private scriptErrorResponse(
    entityType: 'tasks' | 'projects' | 'tags' | 'folders' | 'perspectives',
    result: ScriptError,
    context: string,
    suggestion: string,
    timer: OperationTimerV2,
  ): unknown {
    // Some scripts prefix their own error with the same context (tags); don't say it twice.
    let message = context;
    if (result.error) message = result.error.startsWith(context) ? result.error : `${context}: ${result.error}`;
    return createErrorResponseV2(entityType, 'SCRIPT_ERROR', message, suggestion, result.details, timer.toMetadata());
  }

  private async handleTaskQuery(compiled: CompiledQuery): Promise<unknown> {
    if (compiled.type !== 'tasks') throw new Error('handleTaskQuery: wrong type');
    const timer = new OperationTimerV2();

    // OMN-133: forecast_past rewrites to a single OR query and re-enters the standard
    // pipeline — dispatch before planTaskQuery (it is not a MODE_DEFINITIONS mode).
    if (compiled.mode === 'forecast_past') {
      return this.executeForecastPast(compiled);
    }

    const plan = planTaskQuery(compiled);
    const { filter, mode, fieldsMode } = plan;

    // --- Count-only fast path ---
    if (compiled.countOnly) {
      return this.executeCountOnly(filter, mode, timer);
    }

    // --- ID lookup fast path (always full detail) ---
    if (filter.id) {
      return this.executeIdLookup(filter, compiled.fields, timer);
    }

    // OMN-335 slice 3: smart_suggest is a two-phase query (slim uncapped screen,
    // then a by-id fetch for the scored top N) — it can't share the single-script,
    // single-cap shape below. It runs AFTER the countOnly and id fast paths (which
    // work the same for every mode) and shares the plan's field/filter resolution.
    if (mode === 'smart_suggest') {
      return this.executeSmartSuggest(compiled, plan, timer);
    }

    // --- Execute main query ---
    const sortedInScript = !!plan.userSort;
    const outcome = await this.execTaskScript(
      buildTaskScript(plan, compiled.offset),
      timer,
      `Failed to get tasks (mode: ${mode || 'all'})`,
    );
    if (!outcome.ok) return outcome.response;

    const data = outcome.data as {
      tasks?: unknown[];
      items?: unknown[];
      metadata?: {
        total_matched?: number;
        sorted_in_script?: boolean;
        warnings?: unknown;
        duplicateProjects?: unknown;
      };
    };
    let tasks = parseTasks(data.tasks || data.items || []);
    const totalMatched = data.metadata?.total_matched;

    // Sort: skip post-hoc sort when sort was already applied in-script.
    // OMN-335 (slices 1-2): user-specified sorts AND mode default sorts (e.g.,
    // overdue -> dueDate asc) are embedded in OmniJS via planTaskQuery's
    // userSort (sort-before-cap fix) whenever sortedInScript is true — on every
    // route, including inbox. This branch is now a harmless safety net, not the
    // primary path, for all of them.
    const sortOptions = sortedInScript ? undefined : compiled.sort || getDefaultSort(mode as TaskQueryMode);
    if (sortOptions) {
      tasks = sortTasks(tasks, sortOptions as import('../tasks/filter-types.js').SortOption[]);
    }

    // Build metadata
    const metadata: Partial<import('../../utils/response-format.js').StandardMetadataV2> = {
      ...timer.toMetadata(),
      from_cache: false,
      mode: mode || 'all',
      offset: compiled.offset || 0,
      sort_applied: sortedInScript || !!sortOptions,
      fields_mode: fieldsMode,
    };

    // Today mode: count categories BEFORE field projection
    if (mode === 'today') {
      const counts = countTodayCategories(tasks);
      metadata.due_soon_days = compiled.daysAhead || 3;
      metadata.overdue_count = counts.overdueCount;
      metadata.due_soon_count = counts.dueSoonCount;
      metadata.flagged_count = counts.flaggedCount;
    }

    // Project fields (after counting). OMN-241: projectFields() now returns the
    // honest partial shape (OmniFocusTask | ProjectedTask), so this is a
    // separate variable rather than reassigning `tasks` (which other code
    // above relies on being OmniFocusTask[]).
    const projectedTasks = projectFields(tasks, compiled.fields);

    // OMN-223: suppress the dashboard summary on narrow lookups, mirroring the
    // project side's rule. The id key is handled by the fast path above and
    // never reaches here; it stays in the shared predicate for parity and as
    // defense against future routing changes.
    const isNarrowLookup = isNarrowLookupFilter(filter);

    return withDuplicateProjects(
      createTaskResponseV2('tasks', projectedTasks, metadata, {
        population: totalMatched,
        offset: compiled.offset || 0,
        summary: !isNarrowLookup,
      }),
      liftDuplicateProjects(data.metadata),
    );
  }

  /**
   * OMN-335 slice 3 (D3a): smart_suggest's two-phase screen-then-judge.
   *
   * Phase 1 (screen): a slim, UNCAPPED scan over the whole actionable
   * population — buildListTasksScriptV4 with SMART_SUGGEST_SCREEN_FIELDS with
   * `uncapped: true` (no limit in the script), on the same filter/route (including the
   * inbox route via isInboxRoute) every other mode uses. The old single-phase
   * version capped at `limit` in DB order BEFORE scoring, so the "best N"
   * could only ever be the best of an arbitrary N — this phase visits every
   * match (bounded payload: 5 scalar fields per row, no notes/tags/etc.).
   * `total_matched` from this phase IS the actionable population (the script
   * never caps, so `total_matched === tasks.length` here).
   *
   * Score ALL of phase 1 in TS via scoreForSmartSuggest (weights/reasons
   * byte-identical to before), requesting the top `offset + limit` ids —
   * then slice off the first `offset` of that ranked list. `offset` gets its
   * natural meaning on a ranked list this way: rank window
   * [offset, offset+limit) in score order, not "skip N DB-order rows before
   * scoring" (which would be meaningless — there's no DB order to skip
   * before scoring). Tie-break: score desc, then phase-1 array order (a
   * stable sort — see scoreForSmartSuggest's doc comment).
   *
   * Phase 2 (judge's raw material): fetch full rows for exactly the ids in
   * that rank window via buildTasksByIdsQueryScript (Task.byIdentifier per
   * id — no flattenedTasks scan) with the caller's requested/default
   * fields, the same projection an ordinary query would use. Reattach
   * screen_reasons and restore the phase-1 score order (phase 2 doesn't
   * preserve order on its own). An id that no longer resolves
   * (completed/deleted between phases) is dropped — never silently
   * backfilled to the limit — and reported via metadata.vanished_count plus
   * a key_insight.
   *
   * total_count semantics (OMN-335 §4/D4, count honesty): the RANKED
   * CANDIDATE count (score > 0) — the population `offset` pages through, so
   * `truncated` (offset + returned < total_count) ends at the last real page.
   * The screened actionable population is reported separately as
   * metadata.screened_count. An offset beyond the candidates returns an empty
   * page with total_count still the candidate count.
   */
  private async executeSmartSuggest(
    compiled: CompiledQuery,
    plan: TaskQueryPlan,
    timer: OperationTimerV2,
  ): Promise<unknown> {
    if (compiled.type !== 'tasks') throw new Error('executeSmartSuggest: wrong type');
    const limit = plan.limit;
    const offset = compiled.offset || 0;

    const { filter, inboxRoute, fieldsMode, noteTruncateLength } = plan;
    // The RETURNED fields (phase 2); the plan already force-injected 'available'
    // (OMN-130 #3), so the response always carries it as it always has.
    const responseFields = plan.scriptFields;
    const isNarrowLookup = isNarrowLookupFilter(filter);

    // --- Phase 1: slim, uncapped screen over the whole actionable population ---
    const phase1Script = buildListTasksScriptV4({
      filter,
      fields: [...SMART_SUGGEST_SCREEN_FIELDS],
      limit,
      uncapped: true,
      offset: 0,
      mode: inboxRoute ? 'inbox' : undefined,
    });
    const phase1 = await this.execTaskScript(phase1Script, timer, 'Failed to get tasks (mode: smart_suggest)');
    if (!phase1.ok) return phase1.response;

    const phase1Data = phase1.data as {
      tasks?: unknown[];
      items?: unknown[];
      metadata?: { total_matched?: number; warnings?: unknown; duplicateProjects?: unknown };
    };
    const screenRows = parseTasks(phase1Data.tasks || phase1Data.items || []) as unknown as ScreenableTask[];
    const population = phase1Data.metadata?.total_matched ?? screenRows.length;
    // OMN-407: only phase 1 resolves the project name (phase 2 fetches by id).
    const duplicateFragment = liftDuplicateProjects(phase1Data.metadata);

    const baseMetadata: Partial<StandardMetadataV2> = {
      ...timer.toMetadata(),
      from_cache: false,
      mode: 'smart_suggest',
      offset,
      // The page order comes from the internal score; an explicit caller sort
      // is applied to the returned page afterwards (see below).
      sort_applied: !!compiled.sort,
      fields_mode: fieldsMode,
      // The whole actionable population phase 1 screened (total_count is the
      // ranked candidate count, the pageable subset of it).
      screened_count: population,
    };

    // --- Score the WHOLE population in TS; take the ranked window [offset, offset+limit) ---
    const ranked = rankForSmartSuggest(screenRows, limit);
    const selected = ranked.slice(offset, offset + limit);
    // The pageable population is the ranked candidate list (score > 0), not the
    // screened population: total_count/truncated are measured against it so a
    // client paging until truncated=false stops at the last real page.
    const candidateCount = ranked.length;
    if (selected.length === 0) {
      return withDuplicateProjects(
        createTaskResponseV2('tasks', [], baseMetadata, {
          population: candidateCount,
          offset,
          summary: !isNarrowLookup,
        }),
        duplicateFragment,
      );
    }

    const selectedIds = selected.map((t) => t.id);
    const reasonsById = new Map(selected.map((t) => [t.id, t.screen_reasons]));

    // --- Phase 2: fetch full rows for exactly the selected ids ---
    // An explicit sort key must be readable in phase 2 even when `fields` omits
    // it: project it, sort, then strip back to what the caller asked for.
    const sortKeys = (compiled.sort ?? []).map((sortSpec) => sortSpec.field as string);
    const phase2Fields = [...new Set([...responseFields, ...sortKeys])];
    // Mirror phase 1's effective filter: skip rows now completed/dropped only
    // when that state was excluded from the screen.
    const phase2Script = buildTasksByIdsQueryScript(selectedIds, phase2Fields, noteTruncateLength, {
      skipCompleted: filter.completed !== true,
      skipDropped: filter.dropped !== true,
    });
    const phase2 = await this.execTaskScript(phase2Script, timer, 'Failed to fetch smart_suggest shortlist details');
    if (!phase2.ok) return phase2.response;

    const phase2Data = phase2.data as { tasks?: unknown[]; items?: unknown[] };
    const fullRowsById = new Map(parseTasks(phase2Data.tasks || phase2Data.items || []).map((t) => [t.id, t]));

    const { orderedTasks, vanishedIds } = reconcileSmartSuggestOrder(selectedIds, reasonsById, fullRowsById);

    const metadata: Partial<StandardMetadataV2> = { ...baseMetadata };
    if (vanishedIds.length > 0) {
      metadata.vanished_count = vanishedIds.length;
    }

    // An explicit sort reorders the returned page only (it can't change which
    // tasks are selected — the score decides that). Sorted before projection;
    // phase 2 projected the sort keys, and projectFields strips them again.
    const pageTasks = compiled.sort
      ? sortTasks(orderedTasks, compiled.sort as import('../tasks/filter-types.js').SortOption[])
      : orderedTasks;
    const projectedTasks = projectFields(pageTasks, compiled.fields?.length ? compiled.fields : responseFields);
    const response = createTaskResponseV2('tasks', projectedTasks, metadata, {
      population: candidateCount,
      offset,
      // Vanished rows were consumed from the window even though not returned.
      consumed: selected.length,
      summary: !isNarrowLookup,
    }) as { summary?: { key_insights?: unknown } };

    withDuplicateProjects(response, duplicateFragment);

    if (vanishedIds.length > 0 && response.summary && Array.isArray(response.summary.key_insights)) {
      (response.summary.key_insights as string[]).unshift(
        `${vanishedIds.length} shortlisted task(s) vanished between screening and fetch (completed or deleted elsewhere) and were dropped, not backfilled`,
      );
    }

    return response;
  }

  /**
   * Shared script execution + error mapping for every task-list script (the
   * single-script path and both smart_suggest phases): the OMN-218 folder
   * NOT_FOUND mapping, else SCRIPT_ERROR. One copy, so the paths can't drift.
   */
  private async execTaskScript(
    script: string,
    timer: OperationTimerV2,
    failureMessage: string,
  ): Promise<TaskScriptOutcome> {
    const result = await this.execJson(script, TASK_LIST_SCHEMA);
    if (!isScriptSuccess(result)) {
      // OMN-218: an unresolvable folder reference fails loudly (NOT_FOUND), not as an
      // opaque SCRIPT_ERROR or a silent empty result.
      if (isFolderNotFoundError(result)) {
        return { ok: false, response: this.folderNotFoundResponse('tasks', result, timer) };
      }
      return {
        ok: false,
        response: this.scriptErrorResponse('tasks', result, failureMessage, 'Check if OmniFocus is running', timer),
      };
    }
    return { ok: true, data: result.data };
  }

  /**
   * OMN-133: forecast_past mode. The OmniFocus Forecast "Past" bucket is
   *   active ∧ ¬blocked ∧ (dueDate < startOfToday ∨ plannedDate < startOfToday)
   * — an OR across two date fields. Implemented as a SINGLE query via the shipped
   * orBranches OR path (OMN-151/171): the script's total_matched is the exact,
   * limit-independent union count, and the whole tested task pipeline (countOnly,
   * sort, offset/limit, truncation honesty) applies unchanged — no merge/dedup/
   * intersection-count code. A task matching both predicates appears once naturally.
   *
   * DECISION (Kip, 2026-06-16): switched from the ticket's original two-query-merge
   * design to single-OR. The original "NOT a single OR-filter" rationale ("avoid
   * OMN-131 NOT/OR dependency") aged out — OR-of-date-fields is OMN-151/171 (shipped);
   * OMN-131 (NOT-filters) is untouched. Live-verified the two-query merge under-counted
   * (limit-dependent total_count 9/37 vs the true union 67); single-OR returns 67 at
   * any limit. See [[project_selection_honesty_cluster]] / the OMN-133 PR.
   *
   * OF-UI parity note: a dueDate-overdue task buckets under "Today" (not "Past") in
   * the Forecast UI, so this union is intentionally broader than the literal Past
   * section — it answers "everything overdue or past-planned".
   */
  private async executeForecastPast(compiled: CompiledQuery): Promise<unknown> {
    if (compiled.type !== 'tasks') throw new Error('executeForecastPast: wrong type');

    // The mode OWNS the OR dimension (dueDate/plannedDate). A caller-supplied
    // top-level OR compiles onto compiled.filters.orBranches and would be silently
    // clobbered by the graft below (P2/P3: never drop a filter silently). Reject it.
    if (compiled.filters.orBranches && compiled.filters.orBranches.length > 0) {
      return createErrorResponseV2(
        'tasks',
        'VALIDATION_ERROR',
        "mode:'forecast_past' defines its own OR across dueDate/plannedDate and cannot be combined with a top-level OR filter.",
        'Drop the OR filter, or express the additional constraints as AND filters (they compose with forecast_past).',
        undefined,
        new OperationTimerV2().toMetadata(),
      );
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const cutoff = startOfToday.toISOString();

    // Hand-construct the date-OR in the exact shape the `overdue` mode emits
    // ({dueBefore, dueDateOperator:'<'}) — buildAST ANDs the base keys with this OR
    // (base ∧ (br1 ∨ br2)). `<` (not the `before` default `<=`) matches the OF "Past"
    // semantic: a task due AT start-of-today is "today", not "past". Caller filters
    // (project/tags/…) are spread first and AND-compose.
    const orBranches: TaskFilter[] = [
      { dueBefore: cutoff, dueDateOperator: '<' },
      { plannedBefore: cutoff, plannedDateOperator: '<' },
    ];

    const forecastFilter = {
      ...compiled.filters,
      completed: false,
      dropped: false,
      blocked: false,
      orBranches,
    };

    // Run as an ordinary single task query (mode cleared to avoid re-dispatch). The
    // standard pipeline handles countOnly, sort, offset/limit and truncation honesty;
    // the OR script's total_matched is the exact, limit-independent union population.
    const rewritten: CompiledQuery = { ...compiled, mode: undefined, filters: forecastFilter };
    const response = await this.handleTaskQuery(rewritten);

    // Restore the mode label so the response honestly reports what the caller asked for
    // (the rewritten query ran as a plain task query).
    if (response && typeof response === 'object' && 'metadata' in response) {
      const meta = (response as { metadata?: Record<string, unknown> }).metadata;
      if (meta) meta.mode = 'forecast_past';
    }
    return response;
  }

  private async executeCountOnly(
    filter: TaskFilter,
    mode: TaskQueryMode | undefined,
    timer: OperationTimerV2,
  ): Promise<unknown> {
    // mode is 'inbox' either because the caller asked for it or because an
    // unconstrained mode met an inInbox filter (planTaskQuery, OMN-330). 'inbox' is
    // not in MODE_DEFINITIONS, so augmentFilterForMode adds nothing — this guard is
    // what scopes an explicit mode:'inbox' count (no project:null) to the inbox.
    // OMN-367: reuses the single shared inbox-route predicate (isInboxRoute,
    // list-tasks-ast.ts) instead of a hand-rolled `mode === 'inbox' && !countFilter.inInbox`
    // check, so count and row paths can't drift on what "the inbox route" means.
    const countFilter = { ...filter };
    if (isInboxRoute(mode, countFilter)) {
      countFilter.inInbox = true;
    }
    // OMN-192: includeProjectRoot already rides on `filter` (compiled.filters →
    // augmentFilterForMode preserves it), so countFilter carries it without a
    // separate thread — countOnly agrees with the row path by construction.

    const { script } = buildTaskCountScript(countFilter, { maxScan: 10000 });
    const result = await this.execJson(script, CountResultSchema);

    if (!isScriptSuccess(result)) {
      // OMN-218: unresolvable folder → loud NOT_FOUND (parity with the list path).
      if (isFolderNotFoundError(result)) {
        return this.folderNotFoundResponse('tasks', result, timer);
      }
      return this.scriptErrorResponse(
        'tasks',
        result,
        'Failed to count tasks',
        'Check if OmniFocus is running and filters are valid',
        timer,
      );
    }

    const data = result.data as {
      count?: number;
      warning?: string;
      optimization?: string;
      filter_description?: string;
      filters_applied?: Record<string, unknown>;
    };
    const count = data.count ?? 0;
    // OMN-195/OMN-199: suppress the summary (matching the OMN-174 convention for
    // projects/tags/folders). generateTaskSummary([]) would produce an all-zero
    // breakdown contradicting total_count; metadata.total_count is the single
    // authoritative answer for a count-only result.
    return withDuplicateProjects(
      createTaskResponseV2(
        'tasks',
        [],
        {
          ...timer.toMetadata(),
          from_cache: false,
          mode: mode || 'count_only',
          count_only: true,
          total_count: count,
          // OMN-190: surface the script's honest echo (the EFFECTIVE filter incl.
          // auto-injected completed/dropped/project-root defaults), which the count
          // script computes alongside filter_description. Rebuilding from countFilter
          // here would re-introduce the very contradiction OMN-190 fixed — countFilter
          // lacks the defaults, so filters_applied:{} would disagree with a
          // filter_description that names three exclusions. The real count script
          // always emits the echo; the countFilter fallback only fires for partial
          // test mocks (CountResultSchema's z.unknown() field is optional-by-default,
          // so a missing key parses as undefined rather than failing validation).
          filters_applied: data.filters_applied ?? stripNormalizedBrand(countFilter),
          optimization: data.optimization || 'ast_omnijs_bridge',
          filter_description: data.filter_description,
          warning: data.warning,
        },
        { summary: false },
      ),
      liftDuplicateProjects(data),
    );
  }

  private async executeIdLookup(
    filter: TaskFilter,
    fields: string[] | undefined,
    timer: OperationTimerV2,
  ): Promise<unknown> {
    // ID lookup is a detail view — always use full fields, no truncation
    const idFields = resolveEffectiveTaskFields(fields, true);
    const script = buildListTasksScriptV4({
      filter,
      fields: idFields,
      limit: 1,
    });
    const result = await this.execJson(script, TASK_LIST_SCHEMA);

    if (!isScriptSuccess(result)) {
      return this.scriptErrorResponse(
        'tasks',
        result,
        `Failed to find task with ID: ${filter.id}`,
        'Verify the task ID is correct and the task exists',
        timer,
      );
    }

    const data = result.data as { tasks?: unknown[]; items?: unknown[] };
    const tasks = parseTasks(data.tasks || data.items || []);

    if (tasks.length === 0) {
      return createErrorResponseV2(
        'tasks',
        'NOT_FOUND',
        `Task not found with ID: ${filter.id}`,
        'Verify the task ID is correct and the task exists',
        undefined,
        timer.toMetadata(),
      );
    }

    if (tasks[0].id !== filter.id) {
      return createErrorResponseV2(
        'tasks',
        'ID_MISMATCH',
        `Task ID mismatch: requested ${filter.id}, received ${tasks[0].id}`,
        'This indicates a potential issue with the OmniFocus script - please report this bug',
        undefined,
        timer.toMetadata(),
      );
    }

    const projectedTasks = projectFields(tasks, fields);
    // Narrow lookup — suppress the dashboard-style summary (OMN-19 rule, OMN-199
    // `{ summary: false }` primitive). OMN-219: aligns task id-lookup with
    // executeProjectIdLookup, which already suppresses its summary on this path.
    return createTaskResponseV2(
      'tasks',
      projectedTasks,
      {
        ...timer.toMetadata(),
        from_cache: false,
        mode: 'id_lookup',
        sort_applied: false,
      },
      { summary: false },
    );
  }

  /**
   * OMN-40: project id-lookup fast path. Uses Project.byIdentifier() for O(1)
   * lookup, bypasses the projects-list cache (whose key did not include id), and
   * defensively verifies the returned project's id matches the request.
   *
   * OMN-245: deliberately NO note truncation here — an id-lookup is a targeted
   * fetch, so the caller gets the full note (parity with the task details path).
   */
  private async executeProjectIdLookup(projectId: string, fields: string[], timer: OperationTimerV2): Promise<unknown> {
    const generated = buildProjectByIdScript(projectId, fields);
    const result = await this.execJson(generated.script, ProjectByIdSchema);

    if (!isScriptSuccess(result)) {
      return this.scriptErrorResponse(
        'projects',
        result,
        `Failed to find project with ID: ${projectId}`,
        'Verify the project ID is correct and OmniFocus is running',
        timer,
      );
    }

    const data = result.data as { projects?: unknown[]; items?: unknown[] };
    const projects = this.parseProjects(data.projects || data.items || []);

    if (projects.length === 0) {
      return createErrorResponseV2(
        'projects',
        'NOT_FOUND',
        `Project not found with ID: ${projectId}`,
        'Verify the project ID is correct and the project exists',
        undefined,
        timer.toMetadata(),
      );
    }

    const found = projects[0] as { id?: string };
    if (found.id !== projectId) {
      return createErrorResponseV2(
        'projects',
        'ID_MISMATCH',
        `Project ID mismatch: requested ${projectId}, received ${found.id ?? 'unknown'}`,
        'This indicates a potential issue with the OmniFocus script - please report this bug',
        undefined,
        timer.toMetadata(),
      );
    }

    // Narrow lookup — suppress the dashboard-style summary (OMN-19 rule, OMN-199).
    const listResult = createListResponseV2(
      'projects',
      projects,
      'projects',
      {
        ...timer.toMetadata(),
        from_cache: false,
        operation: 'list',
        mode: 'id_lookup',
      },
      { summary: false },
    ) as unknown as Record<string, unknown>;

    return projectFieldsOnResult(listResult, fields);
  }

  /**
   * OMN-174: build a uniform count-only envelope for projects/tags/folders.
   *
   * Mirrors the tasks countOnly path (executeCountOnly): an intentionally
   * row-less result that reports the matching population in metadata.total_count.
   * We deliberately do NOT route the population through createListResponseV2's
   * `counts` arg / applyCountHonesty — with returned_count:0 that would compute
   * `0 < population → truncated` and emit a false "Showing 0 of N (truncated)"
   * notice. A count-only result is row-less by design, not a truncated row set.
   *
   * The summary block is suppressed (OMN-199 `{ summary: false }`): an all-zero
   * breakdown built from the empty rows (active/on_hold/completed/…) would
   * contradict total_count (e.g. active:0 alongside total_count:183). A count is a
   * single number, not a dashboard — metadata.total_count is the answer.
   * Mirrors the narrow-lookup summary suppression in handleProjectQuery.
   */
  private buildCountOnlyResponse(
    entityType: 'projects' | 'tags' | 'folders',
    population: number,
    timer: OperationTimerV2,
  ): unknown {
    const metadata: Partial<StandardMetadataV2> = {
      ...timer.toMetadata(),
      from_cache: false,
      operation: 'list',
      count_only: true,
      total_count: population,
      returned_count: 0,
    };
    // folders carry total_folders as their headline metric (mirrors the row path).
    if (entityType === 'folders') metadata.total_folders = population;

    return createListResponseV2(entityType, [], entityType, metadata, { summary: false });
  }

  /**
   * OMN-174: shared tail for the projects/tags/folders count-only fast paths.
   * Each entity differs only in its script + schema + where the population count
   * lives in the result; this collapses the otherwise-triplicated SCRIPT_ERROR
   * handling and envelope build into one place (and keeps the OmniFocus-down hint
   * identical across entities).
   */
  private countOnlyFromResult(
    entityType: 'projects' | 'tags' | 'folders',
    result: ScriptResult,
    extractPopulation: (data: unknown) => number,
    timer: OperationTimerV2,
  ): unknown {
    if (!isScriptSuccess(result)) {
      // OMN-218: unresolvable folder → loud NOT_FOUND (parity with the list path).
      // Only projects carries a folder path; tags/folders never emit this code.
      if (isFolderNotFoundError(result)) {
        return this.folderNotFoundResponse(entityType, result, timer);
      }
      return this.scriptErrorResponse(
        entityType,
        result,
        `Failed to count ${entityType}`,
        'Check if OmniFocus is running',
        timer,
      );
    }
    return this.buildCountOnlyResponse(entityType, extractPopulation(result.data), timer);
  }

  /**
   * OMN-174: count-only fast path for projects. `total_matched` is computed over
   * the full population regardless of `limit` (OMN-154), and `limit: 0` makes the
   * OmniJS loop `return` before the field-projection block — so it counts every
   * match but builds zero rows and skips the per-project taskCounts/nextTask
   * enrichment. `performanceMode: 'lite'` also drops the task-count block. This is
   * a genuine fast path, not new counting.
   */
  private async executeProjectCountOnly(projectFilter: ProjectFilter, timer: OperationTimerV2): Promise<unknown> {
    const { script } = buildFilteredProjectsScript(projectFilter, {
      limit: 0,
      includeStats: false,
      performanceMode: 'lite',
    });
    const result = await this.execJson(script, PROJECT_LIST_SCHEMA);
    return this.countOnlyFromResult(
      'projects',
      result,
      (data) => (data as { metadata?: { total_matched?: number } }).metadata?.total_matched ?? 0,
      timer,
    );
  }

  /**
   * OMN-336 D1: includeStats rows embed task-derived data (taskCounts,
   * nextTask, stats) that only task writes could stale — and task writes
   * deliberately don't touch the `projects` category (see
   * CacheManager.invalidateAfterWrite). Bypassing the cache for includeStats
   * reads keeps the invariant simple: a cached project row depends only on
   * project writes, never task writes.
   */
  private getCachedProjectList(
    includeStats: boolean,
    cacheKey: string,
  ): { projects: unknown[]; totalMatched?: number } | null {
    if (includeStats) return null;
    return this.cache.get<{ projects: unknown[]; totalMatched?: number }>('projects', cacheKey);
  }

  private async handleProjectQuery(compiled: CompiledQuery): Promise<unknown> {
    if (compiled.type !== 'projects') throw new Error('handleProjectQuery: wrong type');
    const timer = new OperationTimerV2();
    const limit = compiled.limit || 25;
    const offset = compiled.offset || 0; // OMN-309: was silently dropped
    // OMN-311: sort was silently dropped too. The ReadSchema superRefine
    // guarantees only project-sortable fields reach here, so the narrowing
    // cast to the builder's ProjectSortField union is sound. r3: an empty
    // sort array normalizes to undefined BEFORE the cache key — sort: [] and
    // an omitted sort compile the byte-identical unsorted script and must
    // share one cache entry (same normalization as tags/folders offset:0).
    const sort =
      compiled.sort && compiled.sort.length > 0 ? (compiled.sort as ProjectScriptOptions['sort']) : undefined;
    const useSort = sort !== undefined;
    const includeStats = compiled.includeStats ?? false;

    // OMN-174: count-only fast path (checked before id-lookup/row paths, mirroring
    // the tasks handler). compiled.filters is the typed ProjectFilter.
    if (compiled.countOnly) {
      return this.executeProjectCountOnly(compiled.filters, timer);
    }

    // Resolve effective project fields
    const userExplicitFields = compiled.fields && compiled.fields.length > 0 ? compiled.fields : undefined;
    const effectiveFields = resolveEffectiveProjectFields(userExplicitFields, compiled.details);

    // OMN-161 S1: compiled.filters is now typed as ProjectFilter directly.
    // The old projectFilter? side-channel is removed.
    const projectFilter: ProjectFilter = compiled.filters;

    if (projectFilter.id) {
      return this.executeProjectIdLookup(projectFilter.id, effectiveFields, timer);
    }

    // OMN-19: suppress review/bottleneck summary on narrow lookups (name or id).
    // Rationale: the summary is built for weekly-review/dashboard flows but is
    // pure noise when the caller is doing "find this one project to get its ID."
    // Status- and folder-only browses still return the summary — those look
    // dashboard-ish and users may be scanning review state. See Linear OMN-19
    // for the full option trade-off (explicit param vs heuristic vs slim mode).
    const isNarrowLookup = isNarrowLookupFilter(projectFilter);

    // OMN-245: mirror the task path — list reads truncate notes unless
    // details:true (the OMN-242 noteTruncated flag marks rows where it fired).
    const noteTruncateLength = resolveNoteTruncateLength(compiled.details);

    // Build cache key. noteTruncateLength MUST participate: a truncated
    // (details:false) and full-note (details:true) list now compile different
    // scripts, and a shared entry would serve truncated notes to a details:true
    // caller (or vice versa).
    // OMN-309: offset MUST participate — pages compile different scripts, and a
    // shared entry would serve page 1's rows to every offset (the live repro).
    // OMN-311: sort MUST participate too — sorted pages compile different scripts.
    const cacheParams = { ...projectFilter, limit, offset, sort, includeStats, noteTruncateLength };
    const cacheKey = `projects_list_${JSON.stringify(cacheParams)}`;

    const cached = this.getCachedProjectList(includeStats, cacheKey);
    if (cached) {
      const cacheResult = createListResponseV2(
        'projects',
        cached.projects,
        'projects',
        {
          ...timer.toMetadata(),
          from_cache: true,
          operation: 'list',
          offset, // OMN-309 review: surface the applied offset, matching the tasks path
          ...(useSort ? { sort_applied: true } : {}), // OMN-311
        },
        // OMN-309: same offset-aware truncation honesty as the fresh path
        { population: cached.totalMatched, offset, summary: !isNarrowLookup },
      ) as unknown as Record<string, unknown>;

      // Post-hoc field projection (always applied for thin-by-default)
      return projectFieldsOnResult(cacheResult, effectiveFields);
    }

    // Execute query using AST-powered script builder
    const generatedScript = buildFilteredProjectsScript(projectFilter, {
      limit,
      offset,
      sort, // OMN-311
      includeStats,
      performanceMode: includeStats ? 'normal' : 'lite',
      noteTruncateLength,
    });

    const result = await this.execJson(generatedScript.script, PROJECT_LIST_SCHEMA);

    if (!isScriptSuccess(result)) {
      // OMN-218: an unresolvable folder reference fails loudly (NOT_FOUND), not as an
      // opaque SCRIPT_ERROR or a silent empty result.
      if (isFolderNotFoundError(result)) {
        return this.folderNotFoundResponse('projects', result, timer);
      }
      return this.scriptErrorResponse(
        'projects',
        result,
        'Failed to query projects',
        'Check if OmniFocus is running',
        timer,
      );
    }

    // Parse dates and cache
    const resultData = result.data as {
      projects?: unknown[];
      items?: unknown[];
      metadata?: { total_matched?: number };
    };
    const totalMatched = resultData.metadata?.total_matched;
    const projects = this.parseProjects(resultData.projects || resultData.items || result.data);
    // OMN-336 D1: never cache includeStats rows (see the bypass above).
    if (!includeStats) {
      this.cache.set('projects', cacheKey, { projects, totalMatched });
    }

    const listResult = createListResponseV2(
      'projects',
      projects,
      'projects',
      {
        ...timer.toMetadata(),
        from_cache: false,
        operation: 'list',
        offset, // OMN-309 review: surface the applied offset, matching the tasks path
        ...(useSort ? { sort_applied: true } : {}), // OMN-311
      },
      // OMN-309: offset participates in truncation honesty (R2: truncated iff
      // offset + returned < population), matching the tasks pipeline.
      { population: totalMatched, offset, summary: !isNarrowLookup },
    ) as unknown as Record<string, unknown>;

    // Post-hoc field projection (always applied for thin-by-default)
    return projectFieldsOnResult(listResult, effectiveFields);
  }

  /**
   * Parse raw project data, converting date strings to Date objects.
   *
   * OMN-80 / OMN-88: date fields come through as `string | null` from the
   * OmniJS projection. `null` means "explicitly cleared in OmniFocus"; an
   * absent key means "field not requested by the script." parseProjects
   * honors all three:
   *   absent input  → absent output key
   *   null input    → null output
   *   string input  → Date object output
   * Truthy-check consumers (`if (proj.dueDate)`) are unaffected — both
   * null and absent are falsy. The observable win is that field-projection's
   * payload reduction is no longer defeated by parseProjects resurrecting
   * null date keys.
   *
   * OMN-81 resolved the related `completedDate`/`completionDate`
   * projection-strip bug by renaming the enum/script-builder to use
   * `completionDate` consistently; this override is now the canonical key
   * for that field.
   */
  private parseProjects(projects: unknown): unknown[] {
    if (!Array.isArray(projects)) return [];

    return projects.map((project: unknown) => {
      const projectRecord = project as Record<string, unknown>;
      const result: Record<string, unknown> = { ...projectRecord };
      for (const field of PROJECT_DATE_FIELDS) {
        if (field in projectRecord) {
          const raw = projectRecord[field];
          // Strict null/undefined check (see parseTasks for rationale).
          result[field] = raw === null || raw === undefined ? null : new Date(raw as string);
        }
      }
      return result;
    });
  }

  // Shared so the count-only path and the row path build byte-identical tag
  // scripts — a divergence would make a count disagree with the row population.
  private tagQueryOptions(filter: TagFilter, pagination?: { limit?: number; offset?: number }): TagQueryOptions {
    return {
      mode: 'basic' as TagQueryMode,
      includeEmpty: true,
      sortBy: 'name' as TagSortBy,
      name: filter.name,
      nameOperator: filter.nameOperator,
      // OMN-310: post-sort pagination; both absent = uncapped browse (unchanged).
      limit: pagination?.limit,
      offset: pagination?.offset,
    };
  }

  /**
   * OMN-174: count-only path for tags. Unlike projects, the tag script always
   * enumerates every tag, so this is a response-shape/token win (drop the rows),
   * not a script-level speedup. Population = the matching count the script reports.
   */
  private async executeTagCountOnly(filter: TagFilter, timer: OperationTimerV2): Promise<unknown> {
    const { script } = buildTagsScript(this.tagQueryOptions(filter));
    const result = await this.execJson(script, TAG_LIST_SCHEMA);
    return this.countOnlyFromResult(
      'tags',
      result,
      (data) => {
        const env = data as { items?: unknown[]; summary?: { total?: number; total_matched?: number } };
        return env.summary?.total_matched ?? env.summary?.total ?? (env.items ?? []).length;
      },
      timer,
    );
  }

  private async handleTagQuery(compiled: CompiledQuery): Promise<unknown> {
    if (compiled.type !== 'tags') throw new Error('handleTagQuery: wrong type');
    const timer = new OperationTimerV2();
    // OMN-170 S2: TagFilter (name only). Empty filter reuses the original browse
    // cache key (byte-identical, no regression); a name filter gets its own key so
    // a filtered query is never served the unfiltered slice (C17/R11 cache honesty).
    const filter = compiled.filters;

    // OMN-174: count-only fast path (checked before the row cache/script).
    if (compiled.countOnly) {
      return this.executeTagCountOnly(filter, timer);
    }

    // OMN-310: limit/offset paginate the (name-sorted) tag list. Both absent =
    // the original uncapped browse, keeping its byte-identical cache key.
    // r2: offset 0 is normalized to absent — a semantically identical query
    // must not create a second cache entry.
    const limit = compiled.limit;
    const offset = compiled.offset && compiled.offset > 0 ? compiled.offset : undefined;
    const paginated = limit !== undefined || offset !== undefined;

    const hasFilter = filter.name !== undefined;
    const baseCacheKey = hasFilter
      ? `list:name:true:false:false:true:false_${JSON.stringify(filter)}`
      : 'list:name:true:false:false:true:false';
    // Paginated pages compile different scripts, so they MUST key separately
    // (the OMN-309 lesson: a shared entry serves page 1 to every offset).
    const cacheKey = paginationCacheKey(baseCacheKey, paginated, limit, offset);
    const cached = this.cache.get<unknown>('tags', cacheKey);
    if (cached) {
      // OMN-310: the whole response is cached, so its stored metadata says
      // from_cache: false — restamp from_cache AND the timer fields honestly
      // on the hit path (r2: a cache hit must not report the cache-write
      // timestamp/duration; matches the folders/projects hit paths).
      const cachedResponse = cached as { metadata?: Record<string, unknown> };
      return {
        ...cachedResponse,
        metadata: {
          ...(cachedResponse.metadata ?? {}),
          ...timer.toMetadata(),
          timestamp: new Date().toISOString(),
          from_cache: true,
        },
      };
    }

    // Build and execute AST-powered tag list script (basic mode; name filter S2).
    const generatedScript = buildTagsScript(this.tagQueryOptions(filter, { limit, offset }));
    const result = await this.execJson(generatedScript.script, TAG_LIST_SCHEMA);

    if (!isScriptSuccess(result)) {
      return this.scriptErrorResponse('tags', result, 'Failed to list tags', 'Check OmniFocus is running', timer);
    }

    // Unwrap AST envelope: {ok: true, v: "ast", items: [...], summary: {...}}
    const envelope = result.data as {
      ok?: boolean;
      v?: string;
      items?: unknown[];
      summary?: { total?: number; total_matched?: number };
    };
    const items = envelope.items || [];
    // OMN-154/OMN-170: the matching population (pre-limit) is total_matched; falls
    // back to total when the script omits it (no name filter / older builds).
    const population = envelope.summary?.total_matched ?? envelope.summary?.total ?? items.length;

    const response = createListResponseV2(
      'tags',
      items,
      'tags',
      {
        ...timer.toMetadata(),
        // r2: the legacy `total` key is GONE — it reported the page size beside
        // total_count's population (OMN-154: total_count is the single truthful
        // field; no consumer read the bare `total`).
        operation: 'list',
        mode: 'ast_unified',
        // OMN-310: surface the applied offset on paginated queries (OMN-309 parity)
        ...(paginated ? { offset: offset ?? 0 } : {}),
      },
      // OMN-310: offset feeds truncation honesty (truncated iff offset + returned < population)
      { population, offset },
    );

    // Cache the result (keyed by filter — see cacheKey above)
    this.cache.set('tags', cacheKey, response);
    return response;
  }

  private async handlePerspectiveQuery(compiled: CompiledQuery): Promise<unknown> {
    const timer = new OperationTimerV2();

    try {
      // OMN-155: details:true rides the full archived filterRules array along with
      // the always-present rule count + aggregation. Default (counts-only) keeps the
      // response compact. includeFull is baked into the OmniJS program by buildScript.
      const script = this.omniAutomation.buildScript(LIST_PERSPECTIVES_SCRIPT, {
        includeFull: compiled.details === true,
      });
      const result = await this.execJson(script, PERSPECTIVE_LIST_SCHEMA);

      if (!isScriptSuccess(result)) {
        return this.scriptErrorResponse(
          'perspectives',
          result,
          'Failed to list perspectives',
          'Check if OmniFocus is running',
          timer,
        );
      }

      // Parse the result - handle both perspectives and items properties
      const parsedResult = result.data as {
        perspectives?: Array<Record<string, unknown>>;
        items?: Array<Record<string, unknown>>;
        metadata?: Record<string, unknown>;
      };

      const perspectives = parsedResult.perspectives || parsedResult.items || [];

      // Sort perspectives by name
      perspectives.sort((a, b) => {
        const nameA = (a.name as string) || '';
        const nameB = (b.name as string) || '';
        return nameA.localeCompare(nameB);
      });

      // Page after the sort, as tags and folders do; no limit returns every perspective.
      const offset = compiled.offset ?? 0;
      const page = perspectives.slice(offset, offset + (compiled.limit ?? perspectives.length));

      return createListResponseV2(
        'perspectives',
        page,
        'perspectives',
        {
          ...timer.toMetadata(),
          ...parsedResult.metadata,
          operation: 'list',
          ...(compiled.limit !== undefined || offset > 0 ? { offset } : {}),
        },
        { population: perspectives.length, offset },
      );
    } catch (error) {
      return createErrorResponseV2(
        'perspectives',
        'UNKNOWN_ERROR',
        error instanceof Error ? error.message : 'Unknown error',
        undefined,
        { operation: 'list' },
        timer.toMetadata(),
      );
    }
  }

  /**
   * OMN-174: count-only path for folders. `total_available` is the full matching
   * population regardless of limit (OMN-170 S2); `limit: 0` returns zero rows via
   * the post-sort slice. (OMN-310 note: the loop now projects every match before
   * slicing — the old in-loop cap skipped projection but returned an arbitrary
   * pre-sort subset. Folder populations are small; correctness won.)
   */
  private async executeFolderCountOnly(filter: FolderFilter, timer: OperationTimerV2): Promise<unknown> {
    const { script } = buildFilteredFoldersScript({ filter, limit: 0 });
    const result = await this.execJson(script, FolderListSchema);
    return this.countOnlyFromResult(
      'folders',
      result,
      (data) => {
        const d = data as { folders?: unknown[]; items?: unknown[]; metadata?: { total_available?: number } };
        return d.metadata?.total_available ?? (d.folders || d.items || []).length;
      },
      timer,
    );
  }

  private async handleFolderQuery(compiled: CompiledQuery): Promise<unknown> {
    if (compiled.type !== 'folders') throw new Error('handleFolderQuery: wrong type');
    const timer = new OperationTimerV2();
    // OMN-170 S2: FolderFilter (name / parent / topLevelOnly). Empty filter reuses
    // the original browse cache key (byte-identical); a filter gets its own key so a
    // filtered query is never served the unfiltered slice (C17/R11 cache honesty).
    const filter = compiled.filters;

    // OMN-174: count-only fast path (checked before the row cache/script).
    if (compiled.countOnly) {
      return this.executeFolderCountOnly(filter, timer);
    }

    const isEmpty = isEmptyFolderFilter(filter);

    // OMN-310: honor compiled.limit/offset (limit was hardcoded to 100 — the
    // memory §5 gotcha). Defaults preserve existing behavior: limit 100, offset 0.
    const limit = compiled.limit ?? 100;
    const offset = compiled.offset && compiled.offset > 0 ? compiled.offset : 0;
    // r2: an explicit limit equal to the 100 default, or offset 0, is the
    // unpaginated browse — a semantically identical query must not create a
    // second cache entry.
    const paginated = limit !== 100 || offset > 0;

    // Helper: build the folders response with honest counts on both paths
    const buildFoldersResponse = (
      folders: unknown[],
      totalAvailable: number | undefined,
      extraMeta: Partial<StandardMetadataV2>,
    ) => {
      const response = createSuccessResponseV2('folders', { folders }, undefined, {
        ...timer.toMetadata(),
        operation: 'list',
        returned_count: folders.length,
        total_folders: folders.length,
        // OMN-310: surface the applied offset on paginated queries (OMN-309 parity)
        ...(paginated ? { offset } : {}),
        ...extraMeta,
      });
      // OMN-310: offset feeds truncation honesty (truncated iff offset + returned < population)
      applyCountHonesty(response, { population: totalAvailable, offset }, 'folders');
      if (typeof response.metadata.total_count === 'number') {
        response.metadata.total_folders = response.metadata.total_count;
      }
      return response;
    };

    // Check cache first. Paginated pages compile different scripts, so they MUST
    // key separately (the OMN-309 lesson); the unpaginated browse keeps its
    // original byte-identical key.
    const baseCacheKey = isEmpty ? 'folders_list_basic' : `folders_list_basic_${JSON.stringify(filter)}`;
    const cacheKey = paginationCacheKey(baseCacheKey, paginated, limit, offset);
    const cached = this.cache.get<{ folders: unknown[]; totalAvailable?: number }>('folders', cacheKey);
    if (cached) {
      return buildFoldersResponse(cached.folders, cached.totalAvailable, { from_cache: true });
    }

    // Build and execute AST-generated folder list script
    const { script } = buildFilteredFoldersScript({ filter, limit, offset });
    const result = await this.execJson(script, FolderListSchema);

    if (!isScriptSuccess(result)) {
      return this.scriptErrorResponse(
        'folders',
        result,
        'Failed to query folders',
        'Check if OmniFocus is running',
        timer,
      );
    }

    const resultData = result.data as {
      folders?: unknown[];
      items?: unknown[];
      metadata?: { total_available?: number };
    };
    const folders = resultData.folders || resultData.items || [];
    const totalAvailable = resultData.metadata?.total_available;

    // Cache for 5 minutes (folders change infrequently)
    this.cache.set('folders', cacheKey, { folders, totalAvailable });

    return buildFoldersResponse(folders, totalAvailable, {});
  }
}
