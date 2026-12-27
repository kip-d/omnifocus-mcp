/**
 * Runs the suite as if it were TEST_CLOCK (an ISO instant). Without it, does nothing.
 *
 * `npm run test:unit:month-end` pins the last evening of a 31-day month, years ahead. There the local day
 * is not the UTC day, "a month ago" is as long as it gets, and a fixture written as a fixed date without
 * a fixed clock is long out of date. Each has broken main with no commit involved (OMN-299, OMN-325).
 */
import { syncBuiltinESMExports } from 'node:module';
import vm from 'node:vm';

/** Evaluated in each realm, so `instanceof Date` holds there. Time still advances. */
const SHIFT_DATE = `((offset) => {
  const RealDate = Date;
  globalThis.Date = class Date extends RealDate {
    constructor(...args) {
      if (args.length > 0) super(...args);
      else super(RealDate.now() + offset);
    }
    static now() {
      return RealDate.now() + offset;
    }
  };
})`;

const SHIFTED = Symbol.for('omnifocus-mcp.test-clock');
const pinned = process.env.TEST_CLOCK;
const realm = globalThis as Record<symbol, unknown>;

if (pinned && !realm[SHIFTED]) {
  realm[SHIFTED] = true;
  const offset = new Date(pinned).getTime() - Date.now();
  if (Number.isNaN(offset)) throw new Error(`TEST_CLOCK is not a date: ${pinned}`);
  const shift = (run: (code: string) => unknown): void => (run(SHIFT_DATE) as (ms: number) => void)(offset);

  shift((code) => vm.runInThisContext(code));

  // Generated scripts run in vm contexts, which come with a Date of their own.
  const { createContext, runInContext } = vm;
  const prepare = (given?: unknown): vm.Context => {
    const sandbox = (given ?? {}) as vm.Context;
    if (vm.isContext(sandbox)) return sandbox;
    const context = createContext(sandbox);
    if (!Object.hasOwn(context, 'Date')) shift((code) => runInContext(code, context));
    return context;
  };
  vm.createContext = prepare as typeof vm.createContext;
  vm.runInNewContext = (code, sandbox, options) => runInContext(code, prepare(sandbox), options);
  vm.Script.prototype.runInNewContext = function (sandbox, options) {
    return this.runInContext(prepare(sandbox), options) as unknown;
  };
  syncBuiltinESMExports();
}
