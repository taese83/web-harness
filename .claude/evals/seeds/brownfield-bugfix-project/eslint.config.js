import js from '@eslint/js'
import noUnsanitized from 'eslint-plugin-no-unsanitized'
import playwright from 'eslint-plugin-playwright'
import testingLibrary from 'eslint-plugin-testing-library'
import jsxA11y from 'eslint-plugin-jsx-a11y'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'
import tseslint from 'typescript-eslint'

const BASE_RESTRICTED_SYNTAX = [
  {selector: 'TSEnumDeclaration', message: 'enum·const enum 금지 — `as const` 객체 + 파생 union을 쓴다.'},
  {selector: 'ExportAllDeclaration', message: 'barrel에서 `export *` 금지 — named export만 선택적으로 재노출한다.'},
  {
    selector: 'TSTypeReference > TSQualifiedName[left.name="React"][right.name="FC"]',
    message: 'React.FC 금지 — 함수 선언 + props 타입으로 쓴다.',
  },
  {selector: 'TSTypeReference > Identifier[name="FC"]', message: 'FC 금지 — 함수 선언 + props 타입으로 쓴다.'},
]
const XSS_RESTRICTED_SYNTAX = [
  {selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'dangerouslySetInnerHTML 금지.'},
  {selector: 'Literal[value=/^\\s*javascript:/i]', message: 'javascript: URL 금지.'},
]
const XSS_EXIT_FILES = ['**/*.{test,spec}.{ts,tsx}', 'e2e/**']

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/playwright-report/**',
      '**/test-results/**',
      '**/cache/**',
      '.vite/**',
    ],
  },
  {...js.configs.recommended, files: ['**/*.{js,mjs,cjs,ts,tsx}']},
  ...tseslint.configs.recommendedTypeChecked.map(config => ({...config, files: ['**/*.{ts,tsx}']})),
  {files: ['**/*.{js,mjs,cjs}'], languageOptions: {globals: globals.node}},
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      globals: {...globals.browser, ...globals.node},
      parserOptions: {projectService: true, tsconfigRootDir: import.meta.dirname},
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', {fixStyle: 'separate-type-imports'}],
      '@typescript-eslint/naming-convention': [
        'error',
        {selector: 'typeParameter', format: ['PascalCase'], prefix: ['T']},
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_'},
      ],
      'no-warning-comments': ['error', {terms: ['todo', 'fixme', 'xxx'], location: 'start', decoration: ['*']}],
      'no-restricted-syntax': ['error', ...BASE_RESTRICTED_SYNTAX, ...XSS_RESTRICTED_SYNTAX],
    },
  },
  {
    files: ['**/*.tsx'],
    plugins: {'jsx-a11y': jsxA11y, 'react-hooks': reactHooks},
    rules: {...jsxA11y.configs.recommended.rules, ...reactHooks.configs.flat.recommended.rules},
  },
  {files: ['**/*.{ts,tsx}'], ...noUnsanitized.configs.recommended},
  {files: XSS_EXIT_FILES, rules: {'no-restricted-syntax': ['error', ...BASE_RESTRICTED_SYNTAX]}},
  {
    files: ['src/**/*.{test,spec}.{ts,tsx}'],
    ...testingLibrary.configs['flat/react'],
    rules: {...testingLibrary.configs['flat/react'].rules, 'testing-library/prefer-user-event': 'error'},
  },
  {
    files: ['e2e/**/*.ts'],
    ...playwright.configs['flat/recommended'],
    rules: {
      ...playwright.configs['flat/recommended'].rules,
      'playwright/no-wait-for-timeout': 'error',
      'playwright/no-skipped-test': ['error', {allowConditional: true}],
    },
  },
)
