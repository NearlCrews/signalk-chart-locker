# Development

Chart Locker targets Node.js 22 or newer for runtime and the `devEngines` range for tooling. The
Rust tile-cache service lives in a Cargo workspace under `container/` and uses the pinned Rust
1.100.1 toolchain.

## Toolchain notes

- **TypeScript 7 and 6 split:** `@typescript/native` owns the `tsc` binary so `npm run typecheck`
  compiles with TypeScript 7, while `typescript` aliases `@typescript/typescript6` so ESLint and
  `typescript-eslint` can consume the TypeScript 6 compiler API.
- **ESLint 10:** Chart Locker runs ESLint 10 flat config with `neostandard` 0.14.x and
  `@eslint-react/eslint-plugin` 5.x.
- **Configuration panel build:** `npm run build:panel` bundles the React 19 Admin panel remote with
  webpack and checks bundle size and runtime exports via `snui-check-consumer`.
- **Dependency and pin policy:** See [Dependency updates](DEPENDENCY_UPDATES.md) for Dependabot
  rules, manual pins, and cooldown requirements.

## Setup and commands

```bash
git clone https://github.com/NearlCrews/signalk-chart-locker.git
cd signalk-chart-locker
npm ci
npx --no-install playwright install --with-deps chromium firefox webkit # one-time browser install
npm run typecheck          # TypeScript type-check across plugin, panel, tests, and browser tests
npm run lint               # ESLint, markdownlint, and cspell
npm run ci:workflows       # GitHub Actions workflow checks
npm run deadcode           # knip unused code check
npm test                   # node --test unit tests
npm run test:coverage      # unit tests with coverage
npm run test:browser:cross # production panel remote in Chromium, Firefox, WebKit, and mobile Chromium
npm run build              # clean and compile dist/, then build the panel remote
npm run check:package      # verify tarball contents, screenshot sizes, and third-party notices
npm run licenses:rust:check # verify locked Rust runtime attribution
npm audit                  # runtime and build-time dependencies
```

## Rust container (`container/`)

Build, lint, test, and audit the tile-cache workspace with Cargo:

```bash
cd container
cargo test --locked --workspace --all-features
cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
cargo build --locked --release --bin tilecache --all-features
cargo install cargo-audit --version 0.23.0 --locked
cargo audit --file Cargo.lock
cd ..
```

## Node-to-Rust integration tests

Exercise the real plugin HTTP contract against the compiled `tilecache` binary by setting
`TILECACHE_BIN`:

```bash
TILECACHE_BIN="$PWD/container/target/release/tilecache" npm run test:node-rust-contract
```

## Verification and releasing

Run the complete local verification gate before preparing a release:

```bash
npm run verify:publish
```

See [Contributing](../.github/CONTRIBUTING.md) for repository conventions and the
[publish runbook](superpowers/2026-06-30-publish-runbook.md) for the release sequence. Publishing
the npm package or creating a version tag requires explicit owner approval.
