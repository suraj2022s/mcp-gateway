// ESLint, type-aware, deliberately narrow.
//
// WHAT THIS IS FOR, AND WHAT IT IS NOT FOR
//
// `tsc --noEmit` already runs over this package with `strict: true`, so this is
// not here to check types. It is here for the mistakes that are type-correct and
// still wrong, and in a service that is almost entirely asynchronous that means
// one family above all others: a promise nobody waited for.
//
//   db.recordAudit(entry);        // no await
//
// Types are fine. Execution carries straight on. If the write rejects, the
// rejection is unhandled and the audit entry is simply missing -- and "every
// tool call is audited" is a claim this project makes in its threat model. No
// type checker has an opinion about that line. `no-floating-promises` does.
//
// WHY THE RECOMMENDED PRESET IS NOT USED
//
// typescript-eslint's `recommendedTypeChecked` preset includes the no-unsafe-*
// family: no-unsafe-assignment, no-unsafe-member-access, no-unsafe-argument and
// friends. They fire on any value typed `any`, and this gateway's whole job is
// handling JSON it did not define -- JSON-RPC envelopes, upstream tool results,
// JSONB columns, OAuth form bodies. Every one of those is an `any` at the
// boundary, so the preset would report hundreds of true-but-uninteresting
// findings and bury the two that are bugs.
//
// A linter nobody can get to zero is a linter nobody reads. So the rules below
// are chosen one at a time, every one of them answering "does this find a bug?"
// rather than "is this tidier?". Widening is a deliberate act, not a default.

import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import redos from 'eslint-plugin-redos-detector';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**'] },

  // Core ESLint's recommended set is almost all genuine bug-finding: duplicate
  // object keys, unreachable code, a constant condition, a switch case falling
  // through. Cheap and low-noise.
  js.configs.recommended,

  // `base` gives the TypeScript parser and plugin WITHOUT any rule preset,
  // which is exactly the point: the rules are listed explicitly below.
  tseslint.configs.base,

  {
    files: ['src/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        // The wider project, so tests are linted too. See tsconfig.eslint.json.
        project: ['./tsconfig.eslint.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { 'redos-detector': redos },
    rules: {
      /*
       * ReDoS, on regexes that run over text an UPSTREAM chose.
       *
       * sanitiseUpstreamText strips escapes from tool descriptions, the write
       * classifier splits tool names, and slug validation runs on admin input.
       * A pattern with catastrophic backtracking there is a denial of service
       * that a hostile upstream triggers simply by naming a tool carefully --
       * and the threat model already assumes an upstream may be hostile.
       */
      'redos-detector/no-unsafe-regex': 'error',

      // ---- the reason this file exists -------------------------------------
      // A promise whose result and rejection are both discarded.
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          // node:test's `test()` returns a promise that callers are not meant
          // to await; the runner tracks it. Without this the rule reports every
          // test in the suite -- 112 of them -- and the signal is lost. Named
          // precisely rather than disabling the rule across test/, so a genuine
          // floating promise INSIDE a test is still reported.
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'before', 'after'] },
          ],
        },
      ],
      // An async function passed where a synchronous one is expected: an
      // `async` express handler whose rejection never reaches the error
      // middleware, or `if (somePromise)`, which is always true.
      '@typescript-eslint/no-misused-promises': 'error',
      // `await` on something that is not a promise, which usually means a
      // function reference was awaited instead of its call.
      '@typescript-eslint/await-thenable': 'error',

      // ---- things that are always a mistake --------------------------------
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-array-delete': 'error',
      '@typescript-eslint/no-implied-eval': 'error',
      '@typescript-eslint/no-duplicate-enum-values': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/no-misused-new': 'error',

      // ---- noise control ---------------------------------------------------
      // TypeScript resolves identifiers itself, so core no-undef both
      // duplicates tsc and misreads type-only names.
      'no-undef': 'off',
      // The TypeScript-aware version understands type imports and overloads.
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
    },
  },
);
