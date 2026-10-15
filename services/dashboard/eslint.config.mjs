// ESLint for the dashboard: type-aware, plus React's hook rules.
//
// Same narrow philosophy as services/gateway/eslint.config.mjs, which carries
// the long version: no recommendedTypeChecked preset, because its no-unsafe-*
// family fires on every value typed `any` and this app consumes JSON from the
// gateway. Each rule below answers "does this find a bug".
//
// WHY THE HOOK RULES EARN THEIR PLACE
//
// They are the two rules in the React ecosystem that find defects rather than
// style. rules-of-hooks catches a hook called conditionally or in a loop, which
// corrupts React's hook ordering and produces behaviour that looks like
// unrelated state corruption. exhaustive-deps catches a useEffect or useCallback
// whose dependency array omits something it closes over -- the stale-closure
// bug, where a handler keeps acting on the value a variable had several renders
// ago. Both are the sort of thing that works in testing and misbehaves once the
// data changes underneath, which is precisely what a dashboard polling a
// gateway does.

import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**'] },
  js.configs.recommended,
  tseslint.configs.base,
  {
    /*
     * verify-render.mjs runs in NODE, not the browser.
     *
     * Everything else in this package is browser code, so no-undef is enabled
     * with no Node globals in scope and it correctly reported `process` and
     * `console` as undefined here. Declared explicitly rather than switching
     * the rule off: in the browser files, an undefined global really is a bug.
     */
    files: ['verify-render.mjs'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly' },
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.eslint.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      // ---- React correctness ----------------------------------------------
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',

      // ---- promises --------------------------------------------------------
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',

      // ---- things that are always a mistake --------------------------------
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-array-delete': 'error',
      '@typescript-eslint/no-implied-eval': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',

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
