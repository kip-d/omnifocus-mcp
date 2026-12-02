/**
 * OmniJS Emitter - Transforms FilterAST to OmniJS JavaScript code
 *
 * Generates JavaScript code that can be embedded in OmniJS scripts to filter tasks.
 * OmniJS uses direct property access (task.completed) instead of JXA-style method calls (task.completed()).
 *
 * @see docs/plans/2025-11-24-ast-filter-contracts-design.md
 */

import type { FilterNode, ComparisonNode, ExistsNode, ComparisonOperator } from '../types.js';
import { SYNTHETIC_FIELD_MAP } from '../types.js';
import { emitTextCondition } from '../text-condition.js';

/**
 * Result of emitting a filter node to OmniJS code.
 * Separates setup code (preamble) from the filter expression (predicate).
 */
export interface EmitResult {
  /** Code that runs once before the filter loop (variable declarations, lookups) */
  preamble: string;
  /** The filter predicate expression */
  predicate: string;
  /**
   * OMN-407: how many `__projectTarget_N` variables (N = 0..count-1) the preamble defines, one per
   * `project` comparison. Set by emitOmniJS on the final result only, and only when > 0.
   */
  projectTargetCount?: number;
}

/**
 * Emit OmniJS JavaScript code from a FilterAST
 *
 * @param ast - The FilterNode to emit
 * @returns EmitResult with preamble and predicate
 */
export function emitOmniJS(ast: FilterNode): EmitResult {
  let projectCounter = 0;
  function nextProjectVar(): string {
    return `__projectTarget_${projectCounter++}`;
  }

  function emitNode(node: FilterNode): EmitResult {
    switch (node.type) {
      case 'literal':
        return { preamble: '', predicate: String(node.value) };

      case 'comparison':
        return emitComparison(node);

      case 'exists':
        return { preamble: '', predicate: emitExists(node) };

      case 'and': {
        if (node.children.length === 0) return { preamble: '', predicate: 'true' };
        const results = node.children.map(emitNode);
        const preamble = results
          .map((r) => r.preamble)
          .filter(Boolean)
          .join('\n');
        const predicate = `(${results.map((r) => r.predicate).join(' && ')})`;
        return { preamble, predicate };
      }

      case 'or': {
        if (node.children.length === 0) return { preamble: '', predicate: 'false' };
        const results = node.children.map(emitNode);
        const preamble = results
          .map((r) => r.preamble)
          .filter(Boolean)
          .join('\n');
        const predicate = `(${results.map((r) => r.predicate).join(' || ')})`;
        return { preamble, predicate };
      }

      case 'not': {
        const child = emitNode(node.child);
        return { preamble: child.preamble, predicate: `!(${child.predicate})` };
      }

      default:
        throw new Error(`Unknown node type: ${(node as FilterNode).type}`);
    }
  }

  function emitComparison(node: ComparisonNode): EmitResult {
    const { field, operator, value } = node;

    // Special handling for taskTags (array operations)
    if (field === 'taskTags') {
      return { preamble: '', predicate: emitTagComparison(operator, value as string[]) };
    }

    // Special handling for project ID
    if (field === 'task.containingProject') {
      return emitProjectComparison(operator, value as string);
    }

    // Synthetic fields: consult registry for special emission logic
    const syntheticDef = SYNTHETIC_FIELD_MAP.get(field);
    if (syntheticDef?.omnijs) {
      return { preamble: '', predicate: syntheticDef.omnijs(operator, value) };
    }

    // Get the field accessor (OmniJS uses direct property access)
    const accessor = getFieldAccessor(field);

    // Handle different operators
    let predicate: string;
    switch (operator) {
      case '==':
        predicate = `${accessor} === ${emitValue(value)}`;
        break;

      case '!=':
        predicate = `${accessor} !== ${emitValue(value)}`;
        break;

      case '<':
      case '>':
      case '<=':
      case '>=':
        // OMN-49: numeric comparisons emit raw operators; strings stay date-typed.
        if (typeof value === 'number') {
          predicate = `${accessor} ${operator} ${value}`;
        } else {
          predicate = emitDateComparison(accessor, operator, value as string);
        }
        break;

      case 'includes':
        // OMN-215: delegate to the shared emitter (single source of truth across
        // the string-codegen and AST-emit layers). The term is lowercased at
        // codegen time — `includes("home")`, not the older runtime-lowercase
        // `includes("Home".toLowerCase())` form. Behaviourally identical.
        predicate = emitTextCondition(accessor, String(value));
        break;

      case 'matches':
        // OMN-149: the pattern crosses into generated code ONLY as a JSON string
        // literal (the shared emitter enforces this) — never a raw regex literal,
        // which would let a `/` break the script or inject code. OMN-215: same
        // canonical emitter as project/folder/tag filters.
        predicate = emitTextCondition(accessor, String(value), 'MATCHES');
        break;

      case 'some':
      case 'every':
        // Generic array operators (shouldn't reach here for taskTags)
        predicate = `${accessor}.${operator}(v => ${emitValue(value)}.includes(v))`;
        break;

      default:
        throw new Error(`Unknown operator: ${String(operator)}`);
    }

    return { preamble: '', predicate };
  }

  function emitProjectComparison(operator: ComparisonOperator, projectValue: string): EmitResult {
    const varName = nextProjectVar();
    const val = JSON.stringify(projectValue);

    // OMN-224: resolve a project name to a LIVE project via a status-aware scan of
    // `flattenedProjects`. Two reasons it is written this way:
    //   1. The previous `document.projectsMatching(target)` threw at runtime — in
    //      OmniJS `projectsMatching` is a bare global (a Database method on the
    //      global scope), NOT a method on `document` (undefined there). That
    //      TypeError made EVERY name-scoped tasks read fail with a SCRIPT_ERROR.
    //   2. `flattenedProjects.byName()` is status-blind and ordered by creation, so
    //      a dropped/completed same-named project that precedes the active one would
    //      resolve first — the predicate then targets the dead project and the
    //      active project's tasks go silently invisible (success, 0 tasks). We
    //      therefore prefer non-dropped, non-completed matches, falling back to dead
    //      matches only when no live project carries the name (so a deliberately
    //      dropped-project query does not newly return nothing). Duplicate detection
    //      counts the same live pool, so dead projects never inflate the warning.
    const preamble = `var ${varName} = (function() {
  var target = ${val};
  var byId = Project.byIdentifier(target);
  if (byId) return { project: byId, method: "id", duplicates: 0, allMatches: [{ id: byId.id.primaryKey, name: byId.name }] };
  var named = flattenedProjects.filter(function(p) { return p.name === target; });
  if (named.length === 0) return null;
  var live = named.filter(function(p) { return p.status !== Project.Status.Dropped && p.status !== Project.Status.Done; });
  var pool = live.length > 0 ? live : named;
  return {
    project: pool[0],
    method: "name",
    duplicates: pool.length - 1,
    allMatches: pool.map(function(p) {
      var m = { id: p.id.primaryKey, name: p.name };
      // OMN-407: same-named projects are told apart by folder. Walked only when the name is
      // ambiguous (pool.length > 1), so a unique name costs no extra reads. A Project's folder is
      // parentFolder; a Folder's own parent is parent (same walk as getFolderPath in the projects script).
      if (pool.length > 1) {
        var parts = [];
        for (var f = p.parentFolder; f; f = f.parent) parts.unshift(f.name);
        m.folderPath = parts.length > 0 ? parts.join("/") : null;
      }
      return m;
    })
  };
})();`;

    let predicate: string;
    switch (operator) {
      case '==':
        predicate = `(${varName} && task.containingProject === ${varName}.project)`;
        break;
      case '!=':
        predicate = `(!${varName} || task.containingProject !== ${varName}.project)`;
        break;
      default:
        throw new Error(`Unsupported project operator: ${operator}`);
    }

    return { preamble, predicate };
  }

  const emitted = emitNode(ast);
  return projectCounter > 0 ? { ...emitted, projectTargetCount: projectCounter } : emitted;
}

function emitTagComparison(operator: ComparisonOperator, tags: string[]): string {
  const tagArray = JSON.stringify(tags);

  switch (operator) {
    case 'some':
      // At least one tag matches
      return `taskTags.some(t => ${tagArray}.includes(t))`;

    case 'every':
      // All specified tags must be present
      return `${tagArray}.every(t => taskTags.includes(t))`;

    default:
      throw new Error(`Unsupported tag operator: ${operator}`);
  }
}

// OMN-332: JSON.stringify, never a raw splice — the date was the one read-side value
// that reached OmniJS unescaped, so a `"` in it rewrote the predicate.
function emitDateComparison(accessor: string, operator: string, dateStr: string): string {
  return `${accessor} ${operator} new Date(${JSON.stringify(dateStr)})`;
}

function emitExists(node: ExistsNode): string {
  const accessor = getFieldAccessor(node.field);

  if (node.exists) {
    return `${accessor} !== null`;
  } else {
    return `${accessor} === null`;
  }
}

function getFieldAccessor(field: string): string {
  // OmniJS uses direct property access, not method calls
  // task.completed -> task.completed (not task.completed())
  // task.id.primaryKey -> task.id.primaryKey (not task.id().primaryKey())
  return field;
}

function emitValue(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return JSON.stringify(value);
  }
  throw new Error(`Unsupported value type: ${typeof value}`);
}
