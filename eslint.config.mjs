import { globalIgnores } from 'eslint/config'
import neostandard from 'neostandard'
import react from '@eslint-react/eslint-plugin'

export default [
  // .remember/ holds session-state TypeScript files that flat config would lint and error on, since flat config does not honor .gitignore.
  // public/ holds the webpack Module Federation output (remoteEntry.js and content-hashed chunks); it is a build artifact, not source.
  globalIgnores(['dist/', 'container/', 'public/', 'coverage/', '.remember/']),
  ...neostandard({ ts: true }),
  // The configurator panel is React. Scope the React rule set to it so the
  // Node plugin sources are unaffected. neostandard carries no React rules for
  // ESLint 10, because eslint-plugin-react does not support it.
  {
    ...react.configs['recommended-typescript'],
    files: ['src/panel/**/*.{ts,tsx}']
  },
  {
    files: ['src/panel/**/*.{ts,tsx}'],
    rules: {
      // A taste rule: the panel names a ref for what it holds.
      '@eslint-react/naming-convention-ref-name': 'off'
    }
  }
]
