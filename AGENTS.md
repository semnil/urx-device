# AGENTS.md — urx-device

## Overview

Shared device knowledge for the YAMAHA URX22 / URX44 / URX44V: model capabilities, setting definitions, codecs and semantic operations in TypeScript, and the Device Center transport in Rust. Two applications consume it as a pinned Git submodule at `vendor/urx-device`: the router GUI (urx-router) and the `urx` command line tool (urx-cli). Neither application's code lives here.

## Structure

- `packages/control` — `@urx/device-control`. `src/catalog/` holds definitions and codecs; `src/operations/` holds operations over a transport the caller supplies. The catalog never imports operations
- `crates/transport` — `urx-device-transport`: discovery, connections, request/reply matching, notifications and subscriptions
- `scripts/` — repository tooling: `version.mjs` and `workflow-block.test-util.mjs` (takes a workflow step's `run:` block out of the YAML, so `dependabot-auto-merge.test.mjs` and `tag-release.test.mjs` run the block itself)
- `.github/required-checks.json` — the status checks the `required checks` ruleset requires, the only copy outside GitHub's settings

## Development

```sh
pnpm install --frozen-lockfile
pnpm version:check   # only the root package.json carries a version
pnpm typecheck       # source config (no Node or DOM types) and test config
pnpm build           # tsc emit of packages/control into dist/
pnpm test            # vitest: packages/*/{src,test}/**/*.test.ts and scripts/**/*.test.mjs
pnpm test:coverage   # the same tests with v8 coverage of packages/*/src into coverage/
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

A local verification names every one of these commands; a command left out is named as left out in the report.

## Boundaries

- **What belongs here is device semantics, not application policy.** GUI plans, undo history, rendering and GUI restoration policy stay in urx-router; command parsing, terminal output, exit codes and process lifecycle stay in urx-cli. An operation does not discover devices, select a device, or read process-global current-device state
- **The control package imports nothing but its own relative paths.** No Node built-ins, DOM, Tauri or package dependency in `src/`; `tsconfig.json` loads no Node or DOM types, and `test/import-boundary.test.ts` rejects any module specifier that is not a literal relative path (packages, `node:`, `#` subpath imports, computed dynamic imports), and lists the files TypeScript loads for `tsconfig.json` and `tsconfig.catalog.json` to reject any outside `src`, or under `src/operations` when loaded from the catalog. A test may use Node
- **The transport crate depends on neither Tauri nor Node-API.** Each application wraps it in its own adapter in its own repository
- **One definition per fact.** Ranges, units, rounding and capabilities are defined once in the catalog and referenced by operations and by the applications' bindings. No second value table, no copy of a codec in Rust
- **The setting registry is closed and static.** No runtime plug-in registration, declarative operation language, dependency-graph scheduler or general workflow engine. A composition is an explicit function calling individual operations in a fixed order

## Device-traffic rules

- **No added device reads.** An operation performs the reads its contract defines and no more: no equality checks, readback, mode probes, status polling or evidence-fetch reads for convenience. A required fresh read is never replaced by a cached value. Tests compare request traces with the defined reads
- **Requested values are sent as requested.** No GUI defaulting, state prediction, corrective writes, automatic restoration of related values, retries, rollback or replay. Device-driven changes to related values are accepted and observed
- **A request acknowledgment is not readback evidence**, and progress already accepted is kept when a later step fails
- **A single send is the baseline.** A second write for one setting needs measured evidence; stereo presentation alone is not that evidence
- **Bind the mappings the design selects, and only those.** A setting, model and address enters the catalog when the design record selects it, including a mapping that design records as not yet verified on that model. A mapping the design makes depend on evidence (for example F03-G write multiplicity, or D15 firmware facts) stays unbound until that evidence exists; never add an address the design does not select

## Primary sources

- Block diagram (`MWEM-D0`): <https://download.yamaha.com/download/files/2927153/>
- User guide (HTML): <https://manual.yamaha.com/audio/music_audio_production/urx44_urx22/ug/en-US/>

Observing the protocol from outside — sending a request and recording what comes back — is the permitted route. **Reading a distributed binary is not**: do not analyze firmware images or application binaries, and do not propose it.

## Documentation

- **English is the base language.** This file is English only and has no Japanese counterpart. Every other document for readers has its English text at its own path and a Japanese counterpart beside it (`README.ja.md`, `CONTRIBUTING.ja.md`, `SECURITY.ja.md`, `CODE_OF_CONDUCT.ja.md`), kept section for section and cross-linked at the top
- **Documentation writes no control-protocol parameter number and no raw value.** It names an item the way the unit's screen, its user guide or an application's UI names it. The numbers live in the source, its tests and comments
- **This repository is public.** Raw device evidence, real device identifiers, private research notes and links to private material stay out of it — source, comments, documentation, commit messages and pull request bodies alike

## Versioning and adoption

- The root `package.json` `version` is the only version. The control package and the transport crate carry none (Cargo reads the crate as `0.0.0`), so a release changes that one line; `pnpm version:check` fails when either manifest carries a version again
- A version change is a pull request that carries nothing else (`chore(release): X.Y.Z`). Merging it is the release: once CI passes on the merge commit, `.github/workflows/tag-release.yml` tags that commit `vX.Y.Z`, lightweight. A released tag matches that version and is never moved or rewritten; the workflow fails rather than move one, and `pnpm test tag-release` runs its decision
- A change lands here first; each application adopts a pinned commit in its own pull request with its own checks. A green run here is not evidence for either application. Fixes are never made inside a consumer's submodule checkout

## Repository checks

- The `required checks` ruleset requires the contexts listed in `.github/required-checks.json`. A workflow change keeps every pull-request workflow triggering unfiltered, keeps each gate an `if: always()` job that reads `needs.*.result`, and updates that file and the ruleset together
- Every job, and every step that fetches from outside GitHub, carries a `timeout-minutes`; third-party actions are pinned to a 40-character SHA with a version comment; nothing in CI writes to a pull request's branch
- Keep `rust-macos` and `rust-windows` separate. For each OS, `ci-required` checks both a successful result and the first step's `ran=true` output. If a runner never picks up a job, re-run the failed jobs. `pnpm test ci-required` exercises the workflow's decision
- CI's `typescript` job runs `pnpm test:coverage` and hands `coverage/lcov.info` to the `coverage` job, which uploads it to Codecov with the tokenless OIDC upload and is the only job with `id-token: write`; a lost report or a failed upload fails a pull request only, where `ci-required` requires that job; a push to `main` passes without it. The Rust crate is not measured. `codecov/project`, which Codecov reports once the upload has arrived, is one of the required checks (`codecov_contexts` in `.github/required-checks.json`)
- A Dependabot pull request in which every updated dependency is a patch or a minor update, a minor update of a cargo crate below 1.0 excepted, merges on its own once the required checks pass; a major update, and any pull request that is not one verified Dependabot commit at the head, stays open for a person. `.github/workflows/dependabot-auto-merge.yml` decides it in the job that reports `auto-merge`, a required context, and its header says why each condition is there; `pnpm test dependabot-auto-merge` runs that decision against each kind of update. The merge is attributed to `GITHUB_TOKEN`, so `ci.yml` does not run on its merge commit, and the branch it leaves behind is deleted by hand

## Conventions

- Commits follow Conventional Commits. The release notes are generated from merged pull request titles, so a title is user-facing text
- A pull request body follows `.github/PULL_REQUEST_TEMPLATE.md`; `gh pr create --body` replaces the template, so reproduce its sections
- Identifiers and comments in English. Comments describe behavior, not history
- Retain the MIT copyright and permission notice on code moved from urx-router
