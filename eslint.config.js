import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const SECURITY_ONLY =
  'Only src/security/** may mint a UserId; take a UserId parameter instead (architecture §5).';

/**
 * The minter itself, and the security folder's index (a barrel could
 * re-export it). Other security modules (sessions, passkeys, rate limit)
 * hand out a UserId only after verifying a credential, so routes may import
 * them.
 */
const MINTER = {
  regex: '(^|/)security(/(index|mintUserId)(\\.[jt]s)?)?$',
  message: SECURITY_ONLY,
};

/**
 * The purges by age that skip UserId (architecture §5), and the step that
 * runs them: the scheduler only. Any module named housekeeping, so a
 * sibling re-export (`./housekeeping` in a repositories barrel) is caught.
 */
const HOUSEKEEPING = {
  regex: '(^|/)housekeeping(\\.[jt]s)?$',
  message: 'Only the scheduler may purge across Users (architecture §5).',
};

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.wrangler/**',
      '**/node_modules/**',
      'docs/**',
      'apps/worker/migrations/**',
      // Vendored from joaq-uinv/agent-skills; linted and tested upstream (not re-checked here).
      '.claude/skills/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // Type-aware rules for the Worker: values typed `any` (e.g. an unparsed
    // request body) cannot flow into typed parameters such as a UserId.
    files: ['apps/worker/**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  {
    // A UserId may only be minted from a verified session or Linked Chat
    // (architecture §5). Outside src/security/** and tests, importing the
    // minting function, casting to UserId or importing security dynamically
    // is an error.
    files: ['apps/worker/src/**/*.ts'],
    ignores: ['apps/worker/src/security/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [MINTER, HOUSEKEEPING],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "TSAsExpression[typeAnnotation.typeName.name='UserId'], TSTypeAssertion[typeAnnotation.typeName.name='UserId']",
          message:
            'Casting to UserId bypasses authentication; mint it in src/security/** (architecture §5).',
        },
        {
          selector: 'ImportExpression[source.value=/security/]',
          message: SECURITY_ONLY,
        },
        {
          selector: 'ImportExpression[source.value=/housekeeping/]',
          message: HOUSEKEEPING.message,
        },
      ],
    },
  },
  {
    // The scheduler runs the housekeeping step; it still may not mint a UserId.
    files: ['apps/worker/src/services/scheduler/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [MINTER] }],
    },
  },
);
