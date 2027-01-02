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
 * The scheduler's queries that skip UserId (architecture §5) — the purges
 * by age, the refresh candidates and the alert queue — and the steps that
 * run them: the scheduler only. Matched by module name, so a sibling re-export
 * (`./housekeeping` in a repositories barrel) is caught.
 */
/**
 * Workers Logs keep what is logged (architecture §8): an error, its message
 * or its stack can carry Drizzle's bound parameters or a secret, so inside a
 * console call's arguments they must go through describeError() or
 * describeForLog() (security/redact.ts). Best effort: an aliased console or
 * an error under another name escapes it.
 */
const RAW_ERROR_MESSAGE =
  'Log an error through describeForLog() or describeError() from security/redact.ts, never raw (architecture §8).';
const DESCRIBED = 'CallExpression[callee.name=/^describe(Error|ForLog)$/]';
// An error-like name, as a variable or as a property (outcome.error, r.reason).
const ERROR_NAME = '/^(e|err|error|cause|reason|message|stack|\\w+Error)$/';
const CONSOLE = "CallExpression[callee.object.name='console']";
// Anything under a describeError()/describeForLog() call is fine.
const NOT_DESCRIBED = `:not(${DESCRIBED} *)`;
const RAW_ERROR_LOGS = [
  ...[`${CONSOLE} > Identifier.arguments`, `${CONSOLE} > *.arguments Identifier`].map((at) => ({
    selector: `${at}[name=${ERROR_NAME}]:not(MemberExpression > Identifier.property, Property > Identifier.key)${NOT_DESCRIBED}`,
    message: RAW_ERROR_MESSAGE,
  })),
  ...[`${CONSOLE} > MemberExpression.arguments`, `${CONSOLE} > *.arguments MemberExpression`].map(
    (at) => ({
      selector: `${at}[property.name=${ERROR_NAME}]${NOT_DESCRIBED}`,
      message: RAW_ERROR_MESSAGE,
    }),
  ),
  {
    selector: "CallExpression > MemberExpression.arguments[object.name='console']",
    message: RAW_ERROR_MESSAGE,
  },
  {
    selector: "MemberExpression[object.name='globalThis'][property.name='console']",
    message: RAW_ERROR_MESSAGE,
  },
];

const SCHEDULER_ONLY = {
  regex:
    '(^|/)(housekeeping|catalogRefresh|alertQueue|jobState|detectAired|detectPostponed|deliverAlerts|weeklyDigest|traktUsers)(\\.[jt]s)?$',
  message: 'Only the scheduler may query across Users (architecture §5).',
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
          patterns: [MINTER, SCHEDULER_ONLY],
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
        ...RAW_ERROR_LOGS,
        {
          selector:
            'ImportExpression[source.value=/housekeeping|catalogRefresh|alertQueue|jobState|detectAired|detectPostponed|deliverAlerts|weeklyDigest|traktUsers/]',
          message: SCHEDULER_ONLY.message,
        },
      ],
    },
  },
  {
    // The block above leaves src/security/** out; its logs are kept too.
    files: ['apps/worker/src/security/**/*.ts'],
    rules: { 'no-restricted-syntax': ['error', ...RAW_ERROR_LOGS] },
  },
  {
    // The scheduler runs the housekeeping step; it still may not mint a UserId.
    files: ['apps/worker/src/services/scheduler/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [MINTER] }],
    },
  },
);
