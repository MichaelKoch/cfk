// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['out/**', 'out-test/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'test/**/*.ts'],
    rules: {
      curly: 'error',
      eqeqeq: ['error', 'always'],
      'no-throw-literal': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    // Architecture: UI code talks to backends only through the SqlBackend interface.
    files: ['src/vscode/**/*.ts', 'src/extension.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ group: ['**/backends/cmf/**', '**/backends/flinkSqlGateway/**'], message: 'Use the SqlBackend interface (core/backend) instead of adapter internals.' }] },
      ],
    },
  },
  {
    // Core and adapters must stay free of the VS Code API (unit-testable in plain Node).
    files: ['src/core/**/*.ts', 'src/backends/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { paths: [{ name: 'vscode', message: 'core/backends must not depend on vscode' }] }] },
  },
  {
    files: ['test/**/*.ts'],
    rules: { curly: 'off', '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    files: ['media/**/*.js'],
    languageOptions: { globals: { window: 'readonly', document: 'readonly', acquireVsCodeApi: 'readonly', HTMLElement: 'readonly', HTMLSelectElement: 'readonly', Node: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', setTimeout: 'readonly', queueMicrotask: 'readonly' } },
    rules: { '@typescript-eslint/no-unused-vars': 'off' },
  },
);
