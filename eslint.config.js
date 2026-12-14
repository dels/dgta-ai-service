// NOTE (Task 1, 2026-12-13): `typescript` is pinned to 6.0.3, not the Tech Stack's nominal
// 7.0.2, across every package.json in this monorepo. `@typescript-eslint` 8.75.0 (latest
// stable) throws at require() time against typescript@7.0.2 — its npm package is the new
// native/Go compiler and exposes almost no JS API (`Object.keys(require('typescript'))` is
// just `['version', 'versionMajorMinor']`; no `createProgram`/`createSourceFile`) — so
// type-aware linting cannot work against it. 6.0.3 is the highest version within
// `@typescript-eslint/parser@8.75.0`'s declared peer range (`>=4.8.4 <6.1.0`) and is a
// stable release (no prerelease tag), confirmed via `npm view typescript versions`. See the
// Task 1 report for the full investigation, including a verified-but-unused alternative
// (TypeScript's documented TS6/TS7 side-by-side package aliasing) that would have kept the
// 7.0.2 pin at the cost of more moving parts.
const parser = require('@typescript-eslint/parser');
const plugin = require('@typescript-eslint/eslint-plugin');

module.exports = [
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/.prisma/**', '**/coverage/**'],
  },
  {
    files: ['apps/api/src/**/*.ts', 'apps/api/src/**/*.tsx'],
    plugins: { '@typescript-eslint': plugin },
    languageOptions: {
      parser,
      parserOptions: {
        project: './apps/api/tsconfig.json',
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      ...plugin.configs['recommended'].rules,
      ...plugin.configs['recommended-type-checked'].rules,
      // Allows `const { secretField, ...rest } = obj` to destructure-and-drop
      // a field (used by env.test.ts to build an env fixture missing one
      // required key) without having to reference `secretField`.
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
  {
    files: ['apps/api/prisma/**/*.ts', 'apps/api/vitest.config.ts', 'apps/api/prisma.config.ts'],
    plugins: { '@typescript-eslint': plugin },
    languageOptions: {
      parser,
      parserOptions: {
        project: './apps/api/tsconfig.typecheck.json',
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      ...plugin.configs['recommended'].rules,
      ...plugin.configs['recommended-type-checked'].rules,
    },
  },
  {
    files: ['apps/web/src/**/*.ts', 'apps/web/src/**/*.tsx'],
    plugins: { '@typescript-eslint': plugin },
    languageOptions: {
      parser,
      parserOptions: {
        project: './apps/web/tsconfig.json',
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      ...plugin.configs['recommended'].rules,
      ...plugin.configs['recommended-type-checked'].rules,
    },
  },
  {
    files: [
      'apps/web/vite.config.ts',
      'apps/web/vitest.config.ts',
      'apps/web/playwright.config.ts',
      'apps/web/e2e/**/*.ts',
    ],
    plugins: { '@typescript-eslint': plugin },
    languageOptions: {
      parser,
      parserOptions: {
        project: './apps/web/tsconfig.typecheck.json',
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      ...plugin.configs['recommended'].rules,
      ...plugin.configs['recommended-type-checked'].rules,
    },
  },
  {
    files: ['packages/shared/src/**/*.ts'],
    plugins: { '@typescript-eslint': plugin },
    languageOptions: {
      parser,
      parserOptions: {
        project: './packages/shared/tsconfig.json',
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      ...plugin.configs['recommended'].rules,
      ...plugin.configs['recommended-type-checked'].rules,
    },
  },
];
