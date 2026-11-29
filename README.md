# urx-device

[![CI](https://github.com/semnil/urx-device/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/semnil/urx-device/actions/workflows/ci.yml)
[![Test coverage](https://codecov.io/gh/semnil/urx-device/branch/main/graph/badge.svg)](https://codecov.io/gh/semnil/urx-device)

[日本語](README.ja.md)

Shared device definitions, semantic operations and Device Center transport for the YAMAHA URX22, URX44 and URX44V. The router GUI and the `urx` command line tool consume this repository as a pinned Git submodule at `vendor/urx-device`.

**Status:** initial development toward `0.1.0`. The packages below have no device behavior yet.

## Layout

| Path | Contents |
| --- | --- |
| `packages/control` | `@urx/device-control`: TypeScript definitions, codecs and operations over a caller-supplied transport. `./catalog` and `./operations` are separate entry points; the catalog never imports operations or platform APIs |
| `crates/transport` | `urx-device-transport`: Rust Device Center transport, independent of Tauri and Node-API |

Application adapters, GUI plans and terminal behavior stay in the consuming applications.

## Building and testing

Requirements: Node.js 26 (`.node-version`), pnpm (`packageManager` in `package.json`) and rustup, which installs the Rust toolchain pinned in `rust-toolchain.toml`.

```sh
pnpm install --frozen-lockfile
pnpm version:check
pnpm typecheck
pnpm build
pnpm test
cargo test --workspace --locked
```

## Versioning

The root `package.json` `version` is the only hand-edited version. `pnpm version:write` regenerates the package and crate versions and the crate's `Cargo.lock` entry from it, and `pnpm version:check` fails when any of them differs.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security problems go through [SECURITY.md](SECURITY.md).

## Disclaimer

This library talks to the hardware using a control protocol determined by independent analysis, not from official documentation. Sending data to hardware always carries some risk. The software is provided "as is", without warranty of any kind, and the authors are not liable for any damage to hardware, loss of settings, or other loss arising from its use.

## License

[MIT](LICENSE).
