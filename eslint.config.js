import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    // The proxy Workers' src/*.js are linted below; only their local dev
    // helper (with its self-signed certs) stays out.
    ignores: ['dist/**', 'worker/**', 'jira-proxy/local/**', 'src/locales/**'],
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // Japanese text legitimately uses U+3000 (ideographic space) in strings,
      // templates and comments; only flag it in actual code identifiers.
      'no-irregular-whitespace': [
        'error',
        { skipStrings: true, skipTemplates: true, skipComments: true, skipRegExps: true },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Plain-JS support code (the release/licence/budget scripts) gets the
    // base JavaScript rules with Node's globals: syntax errors and undefined
    // variables are caught by lint, not first by CI.
    files: ['scripts/**/*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: { globals: { console: 'readonly', process: 'readonly' } },
  },
  {
    // The two proxy Workers are plain JavaScript Cloudflare Workers: globals
    // such as `env`, `AbortSignal` and `caches` come from the runtime.
    files: ['proxies/**/*.js', 'jira-proxy/src/**/*.js', 'testrail-proxy/src/**/*.js'],
    extends: [js.configs.recommended],
    languageOptions: {
      globals: { env: 'readonly', AbortSignal: 'readonly', caches: 'readonly', Request: 'readonly', Response: 'readonly', URL: 'readonly', fetch: 'readonly' },
    },
  },
);
