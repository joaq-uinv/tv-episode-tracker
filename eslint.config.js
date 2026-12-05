import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.wrangler/**',
      '**/node_modules/**',
      'docs/**',
      'apps/worker/migrations/**',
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
    // A UserId may only be minted from a verified session or Linked Chat
    // (architecture §5). Outside src/security/** and tests, importing the
    // minting function is an error.
    files: ['apps/worker/src/**/*.ts'],
    ignores: ['apps/worker/src/security/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/security/mintUserId', '**/security/mintUserId.ts'],
              message:
                'Only src/security/** may mint a UserId; take a UserId parameter instead (architecture §5).',
            },
          ],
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
      ],
    },
  },
);
