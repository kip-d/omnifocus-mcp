import { afterAll, describe, it } from 'vitest';
import { RuleTester } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import plugin from '../../../eslint-rules/index.js';

// Wire ESLint's RuleTester into vitest's runner (see use-standard-response.test.ts).
RuleTester.afterAll = afterAll;
RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const rule = (plugin as { rules: Record<string, unknown> }).rules['no-utc-day-key'];
if (!rule) {
  throw new Error('no-utc-day-key rule not found on plugin export');
}

const errors = [{ messageId: 'utcDay' }];

const ruleTester = new RuleTester({
  languageOptions: { parser: tsParser, ecmaVersion: 2022, sourceType: 'module' },
});

ruleTester.run('no-utc-day-key', rule as never, {
  valid: [
    'const day = formatLocalDay(due);',
    'const wire = due.toISOString();',
    'const parts = path.split("T")[0];',
    'const program = `const wire = d.toISOString(); const parts = path.split("T");`;',
  ],
  invalid: [
    { code: "const day = new Date().toISOString().split('T')[0];", errors },
    { code: 'const day = due.toISOString().slice(0, 10);', errors },
    { code: 'const day = due?.toISOString()?.substring(0, 10);', errors },
    // Generated OmniJS is text to TypeScript, so the rule reads inside template literals too.
    { code: 'const program = `const day = d.toISOString().split("T")[0];`;', errors },
    { code: 'const program = `${helpers} days[d.toISOString()\n  .slice(0, 10)] = ${n};`;', errors },
  ],
});
