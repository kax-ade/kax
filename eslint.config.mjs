// The TypeScript half of the lint floor (#737). `pnpm lint` runs this over every workspace package
// from the root, in one process: one config, one command, one place a rule is decided.
//
// Deliberately lean. The compiler already runs with `strict: true` everywhere, so this adds what
// `tsc` cannot see - hook rules, dead bindings, disables that no longer disable anything - rather
// than a style guide.
// Type-aware linting is off: it needs a full program per tsconfig, costs minutes rather than
// seconds on this tree, and duplicates most of what `pnpm typecheck` already enforces.
//
// Every rule turned off below says why. Turning a rule off here is a decision about the whole
// tree; a single site that needs an exception takes an `eslint-disable-next-line <rule> -- reason`
// instead, and `reportUnusedDisableDirectives` makes that comment fail once it stops being needed.
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/target/**',
      '**/target-*/**',
      '**/playwright-report/**',
      '**/test-results/**',
      '**/.vite/**',
      // The NSH compiler generates the native SDK declarations and bundled app here.
      'nsh-client/.nsh/**',
      '**/dist-*/**',
      // UI Studio's compiled plugin, written by `pnpm build`; its source is `editor/src`.
      'plugins/ui-studio/editor/lib/**',
      // Gitignored copies of plugin sources the desktop build packs into the app (`pack-sidecar.mjs`):
      // linting them would report on a stale copy after the source is fixed.
      'packages/client/src-tauri/plugin-bundles/**',
      // Generated SDK host bundle copied by `pack-sidecar.mjs`; lint its upstream source instead.
      'packages/client/src-tauri/claude-host/**',
      // The phone app's native projects. `cap sync` copies the built bundle into them (gitignored
      // there too), and the rest is Swift, Kotlin and Gradle - nothing ESLint owns.
      'packages/client/ios/**',
      'packages/client/android/**',
      // Other sessions' checkouts; `eslint .` from the primary checkout would otherwise lint them.
      '.claude/**',
      '**/.worktrees/**',
    ],
  },
  {
    linterOptions: {
      // A disable comment is a claim that a rule fires here. This is what keeps it true.
      reportUnusedDisableDirectives: 'error',
    },
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: {
      // Browser and Node together: packages mix webview code, Node scripts and tests that run in
      // both, and `no-undef` is off for TypeScript (the compiler owns undefined names there).
      globals: { ...globals.browser, ...globals.node },
      parserOptions: { tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // An `any` switches the compiler off for everything it touches, so non-test code takes a
      // real type or `unknown` plus narrowing (#993, decided 2026-10-26). Where one is genuinely
      // needed - an untyped external API, a generic escape hatch - the site takes an
      // `eslint-disable-next-line` with its reason. Tests are exempt in the block below.
      '@typescript-eslint/no-explicit-any': 'error',
      // `tsc` runs without `noUnusedLocals`, so this is the only check for dead bindings. A leading
      // underscore is the conventional "unused on purpose" (a positional callback argument, a
      // destructured slot); `ignoreRestSiblings` allows `const { a, ...rest } = x` to drop `a`.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      // Grouped `case` labels with a comment between them are this tree's way of saying why each
      // one routes where it does (`multi-machine.ts` has eleven). A `case` with a body that falls
      // into the next is still an error.
      'no-fallthrough': ['error', { allowEmptyCase: true }],
      // `catch {}` is the idiom for best-effort work whose failure changes nothing: a kill of a
      // process that may be gone, a `localStorage` write that may be refused. An empty `if` or
      // function body is still an error.
      'no-empty': ['error', { allowEmptyCatch: true }],
      // A timer declared before the closure that clears it and assigned after is `let` by
      // necessity; the option exempts exactly that shape and nothing else.
      'prefer-const': ['error', { ignoreReadBeforeAssign: true }],
    },
  },
  {
    // Tests are exempt from `no-explicit-any`: test doubles and fixtures stand in for half of an
    // interface on purpose, and an `as unknown as T` there is no safer, only noisier. These globs
    // are every test location in the tree: colocated `*.test`/`*.spec` files, Playwright's `e2e/`,
    // the shared `test-support/` helpers, and a package-level `test/` directory.
    files: [
      '**/*.{test,spec}.{ts,tsx,mts,cts}',
      '**/e2e/**',
      '**/test-support/**',
      '**/test/**',
    ],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    // zod 4 probes `new Function` when it builds a schema unless it is configured `jitless` first,
    // and the client's CSP reports the probe as a violation. Each package's `src/zod.ts` sets that
    // and re-exports `z`; importing zod directly can build a schema before it has run. Types are
    // fine, and tests run in Node, where there is no policy to trip.
    files: ['packages/protocol/src/**/*.{ts,tsx}', 'packages/client/src/**/*.{ts,tsx}'],
    ignores: ['packages/*/src/zod.ts', '**/*.{test,spec}.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [{ name: 'zod', message: 'Import `z` from the package\'s src/zod.ts, which configures zod for the CSP.', allowTypeImports: true }],
      }],
    },
  },
  {
    // `plugins/` is the kax-plugins submodule, with its own repository, PRs and CI. Whether
    // its code may use `any` is decided there, not by this repository's lint floor.
    files: ['plugins/**'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    // UI Studio's editor ships as the tarball in `plugins/ui-studio/vendor/`, and CI's
    // `verify:vendor` byte-compares a fresh build of this source against it. Fixing these two
    // rules changes the emitted code (a regex's escapes, a callback's parameter list), so each fix
    // is a repack and a lockfile update, not a lint pass. Off here until that repack is done.
    files: ['plugins/ui-studio/editor/src/**'],
    rules: {
      'no-useless-escape': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
  {
    // Tailwind loads its config through its own loader, and its plugins are documented as
    // `require(...)` calls; the file has no `import` side to move them to.
    files: ['packages/client/tailwind.config.js'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      // Only the two classic hook rules, not the plugin's `recommended` set: since v7 that also
      // carries the React Compiler's diagnostics, which assume a compiler this tree does not run.
      //
      // `rules-of-hooks` everywhere: a hook called conditionally is a crash waiting for the render
      // that takes the other branch, whichever package it is in. It found one when it was adopted.
      'react-hooks/rules-of-hooks': 'error',
    },
  },
  {
    // `exhaustive-deps` for the two front ends only. The plugin frames under `plugins/` are written
    // in a mount-keyed style (26 effects when this was adopted), where adding the dependencies the
    // rule asks for would re-run effects that are deliberately once-per-mount - a behaviour change
    // per site, which is its own piece of work rather than a lint pass.
    files: ['packages/client/**/*.{ts,tsx}', 'packages/web/**/*.{ts,tsx}'],
    rules: {
      'react-hooks/exhaustive-deps': 'error',
    },
  },
);
