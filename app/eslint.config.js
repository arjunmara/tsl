import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

// Layer rule:
// ui may import nothing else in src.
// features may import ui and domain.
// domain may import outbox and Supabase.
// outbox may import Supabase.
// sample (tokens.html) may import only ui.
const supabase = { group: ['@supabase/*'], message: 'only domain and outbox import Supabase' }
const below = 'ui imports nothing below it'

export default tseslint.config(
  { ignores: ['dist', 'dev-dist'] },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended, reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: { 'no-restricted-imports': ['error', { patterns: [supabase] }] },
  },
  {
    files: ['src/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['**/features', '**/features/**', '**/domain', '**/domain/**', '**/outbox', '**/outbox/**'], message: below },
          { group: ['@supabase/*'], message: below },
        ],
      }],
    },
  },
  {
    // The token sample page (tokens.html) obeys the ui rule: it may import only ui.
    files: ['src/sample/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['**/features', '**/features/**', '**/domain', '**/domain/**', '**/outbox', '**/outbox/**'], message: 'the sample page imports only ui' },
          { group: ['@supabase/*'], message: 'the sample page imports only ui' },
        ],
      }],
    },
  },
  {
    files: ['src/features/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [supabase, { group: ['**/outbox', '**/outbox/**'], message: 'features write through domain' }],
      }],
    },
  },
  {
    files: ['src/domain/**/*.{ts,tsx}', 'src/outbox/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{ group: ['**/features', '**/features/**', '**/ui', '**/ui/**'], message: 'domain and outbox import nothing above them' }],
      }],
    },
  },
  {
    // The Overlay page is public and runs in OBS: it imports only the overlay read path, the server clock and ui/brand, never commands, the outbox or another domain read.
    files: ['src/features/overlay/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [supabase,
          { group: ['**/outbox', '**/outbox/**', '**/domain/*', '!**/domain/overlay', '!**/domain/clock', '!**/domain/format', '**/ui/*', '!**/ui/brand'],
            message: 'the Overlay imports only domain/overlay, domain/clock, domain/format and ui/brand' }],
      }],
    },
  },
  {
    files: ['src/domain/overlay.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['**/features', '**/features/**', '**/ui', '**/ui/**', '**/outbox', '**/outbox/**', './*', '!./supabase', '!./clock', '!./layout'],
            message: 'the overlay read path imports only supabase, clock and the pure layout geometry' }],
      }],
    },
  },
)
