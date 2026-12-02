/**
 * list-tasks-ast.ts - AST-Powered Task Query Script (V4)
 *
 * This is an experimental version that uses AST-generated filter predicates
 * instead of inline filter logic. Benefits:
 *
 * 1. Single source of truth for filter logic (AST)
 * 2. Validated filters catch errors before script generation
 * 3. Consistent behavior across all query modes
 * 4. Smaller, cleaner scripts (~40% code reduction)
 * 5. Testable filter logic (unit tests for AST)
 *
 * Architecture:
 * - TaskFilter → buildAST() → FilterNode → emitOmniJS() → filter predicate
 * - Script generator embeds the predicate in OmniJS script
 *
 * @see docs/plans/2025-11-24-ast-filter-contracts-design.md
 */

import type { TaskFilter, NormalizedTaskFilter } from '../../../contracts/filters.js';
import type { SortableField } from '../../../contracts/ast/script-builder.js';
import {
  buildFilteredTasksScript,
  buildInboxScript,
  buildTaskByIdScript,
  buildTasksByIdsScript,
} from '../../../contracts/ast/script-builder.js';

/**
 * Whether a task list query runs on the inbox script. The single definition of the
 * route: buildListTasksScriptV4 dispatches on it, and callers use it for anything that
 * depends on the route (e.g. the inbox script never sorts in-script). OMN-330.
 */
export function isInboxRoute(mode: string | undefined, filter: Pick<TaskFilter, 'inInbox'>): boolean {
  return mode === 'inbox' || filter.inInbox === true;
}

/**
 * Build a V4 task query script using AST-generated filters
 *
 * This is the main entry point for AST-powered task queries.
 * It replaces the template-based approach in V3 with compile-time
 * filter generation.
 *
 * @param params - Query parameters including filter and options
 * @returns JXA script string ready for execution
 */
export function buildListTasksScriptV4(params: {
  filter: TaskFilter | NormalizedTaskFilter;
  fields?: string[];
  limit?: number;
  /** Scan every match with no cap (smart_suggest phase 1); `limit` is then only reported as limit_applied. */
  uncapped?: boolean;
  offset?: number;
  mode?: string;
  sort?: Array<{ field: SortableField; direction: 'asc' | 'desc' }>;
  noteTruncateLength?: number;
}): string {
  const { filter, fields = [], limit = 50, uncapped, offset = 0, mode = 'all', sort, noteTruncateLength } = params;

  // Route to appropriate script builder based on mode
  // Filter is expected to be already normalized by QueryCompiler.
  // buildInboxScript and buildFilteredTasksScript also normalize internally
  // as a safety net for direct callers.
  let generatedScript;

  if (filter.id) {
    // ID lookup mode
    generatedScript = buildTaskByIdScript(filter.id, fields);
  } else if (isInboxRoute(mode, filter)) {
    // Inbox mode - exclude completed items by default
    const inboxFilter = { ...filter };
    delete inboxFilter.inInbox; // Already handled by inbox collection
    generatedScript = buildInboxScript(inboxFilter, {
      limit,
      uncapped,
      offset,
      fields,
      includeCompleted: filter.completed === true,
      // OMN-335 slice 2: buildInboxScript now has a `sort` option (sort-before-slice,
      // D1) — pass it through like the general-query branch below.
      sort,
      noteTruncateLength,
    });
  } else {
    // General filtered query
    generatedScript = buildFilteredTasksScript(filter, {
      limit,
      uncapped,
      offset,
      fields,
      includeCompleted: filter.completed === true,
      sort,
      noteTruncateLength,
    });
  }

  // Wrap the OmniJS script in JXA execution context
  return `
(() => {
  const app = Application('OmniFocus');

  try {
    // Execute AST-generated OmniJS script (OMN-129: the program crosses the
    // JXA→OmniJS boundary as a single JSON.stringify'd string literal — no nested
    // backtick, no hand-rolled escaper — which kills the OMN-111/113 class outright).
    const resultJson = app.evaluateJavascript(${JSON.stringify(generatedScript.script)});
    const result = JSON.parse(resultJson);

    // OMN-218: propagate an in-script error envelope (e.g. the folder-not-found guard)
    // verbatim rather than wrapping it into a success shape with undefined tasks.
    if (result && result.error) {
      return resultJson;
    }

    // Return with metadata
    return JSON.stringify({
      tasks: result.tasks,
      metadata: {
        total_count: result.count,
        total_matched: result.total_matched,
        sorted_in_script: result.sorted_in_script || false,
        limit_applied: ${limit},
        offset: ${offset},
        offset_applied: result.offset_applied,
        mode: result.mode,
        filter_description: result.filter_description,
        optimization: 'ast_v4',
        architecture: 'ast_first',
        // OMN-407: duplicate-project-name warning; undefined (dropped by JSON.stringify) unless ambiguous.
        warnings: result.warnings,
        duplicateProjects: result.duplicateProjects
      }
    });

  } catch (error) {
    return JSON.stringify({
      error: true,
      message: error.message || String(error),
      stack: error.stack || '',
      context: 'list_tasks_v4_ast'
    });
  }
})();
`;
}

/**
 * Build a V4 multi-id task fetch script (OMN-335 slice 3, smart_suggest phase 2).
 *
 * Resolves each id via Task.byIdentifier (O(1) per id, never flattenedTasks —
 * mirrors buildTaskByIdScript/buildListTasksScriptV4's id-lookup branch) and
 * wraps the result in the SAME JXA + metadata envelope buildListTasksScriptV4
 * emits, so the caller can validate the response with the identical
 * TASK_LIST_SCHEMA / TaskListMetadataSchema (no new response-schema layer).
 * `sorted_in_script`/`offset`/`limit_applied` are filled with the fixed values
 * that are always true for this path (no sort, no pagination — the caller
 * already decided the exact id set and its order).
 *
 * An id that doesn't resolve (task completed/deleted between phase 1 and
 * phase 2) is simply absent from `result.tasks` — the caller diffs the
 * requested ids against the returned rows to detect and report the gap.
 */
export function buildTasksByIdsQueryScript(
  taskIds: string[],
  fields: string[] = [],
  noteTruncateLength?: number,
  terminal?: { skipCompleted?: boolean; skipDropped?: boolean },
): string {
  const generatedScript = buildTasksByIdsScript(taskIds, fields, noteTruncateLength, terminal);

  return `
(() => {
  const app = Application('OmniFocus');

  try {
    const resultJson = app.evaluateJavascript(${JSON.stringify(generatedScript.script)});
    const result = JSON.parse(resultJson);

    if (result && result.error) {
      return resultJson;
    }

    return JSON.stringify({
      tasks: result.tasks,
      metadata: {
        total_count: result.count,
        total_matched: result.count,
        sorted_in_script: false,
        limit_applied: ${taskIds.length},
        offset: 0,
        mode: result.mode,
        filter_description: ${JSON.stringify(generatedScript.filterDescription)},
        optimization: 'ast_v4',
        architecture: 'ast_first'
      }
    });

  } catch (error) {
    return JSON.stringify({
      error: true,
      message: error.message || String(error),
      stack: error.stack || '',
      context: 'tasks_by_ids_v4_ast'
    });
  }
})();
`;
}

/**
 * Script template for V4 - kept for compatibility with buildScript pattern
 *
 * Note: This is a simplified template that gets the filter and options
 * injected at runtime. The actual filtering logic is generated by the
 * AST pipeline.
 */
// Re-export for convenience
export { buildFilteredTasksScript, buildInboxScript, buildTaskByIdScript, buildTasksByIdsScript };
