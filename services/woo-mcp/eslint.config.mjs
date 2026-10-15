// ESLint, type-aware, deliberately narrow.
//
// Same reasoning as services/gateway/eslint.config.mjs, which carries the long
// version: `tsc --noEmit` already runs over this package with strict on, so
// this is not here to check types. It is here for the mistakes that are
// type-correct and still wrong -- above all a promise nobody waited for.
//
// typescript-eslint's recommendedTypeChecked preset is NOT used. Its no-unsafe-*
// family fires on any value typed `any`, and these services handle JSON they did
// not define, so the preset reports hundreds of true-but-uninteresting findings
// and buries the few that are bugs. Every rule below answers "does this find a
// bug" rather than "is this tidier".

import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**'] },
  js.configs.recommended,
  tseslint.configs.base,
  {
    files: ['src/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.eslint.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // ---- the reason this file exists -------------------------------------
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          // node:test's `test()` returns a promise callers are not meant to
          // await. Named precisely rather than disabling the rule across
          // test/, so a genuine floating promise inside a test still reports.
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'before', 'after'] },
          ],
        },
      ],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',

      // ---- things that are always a mistake --------------------------------
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-array-delete': 'error',
      '@typescript-eslint/no-implied-eval': 'error',
      '@typescript-eslint/no-duplicate-enum-values': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/no-misused-new': 'error',

      // ---- noise control ---------------------------------------------------
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
    },
  },
);
