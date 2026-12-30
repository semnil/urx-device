# urx-device

[![CI](https://github.com/semnil/urx-device/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/semnil/urx-device/actions/workflows/ci.yml)
[![Test coverage](https://codecov.io/gh/semnil/urx-device/branch/main/graph/badge.svg)](https://codecov.io/gh/semnil/urx-device)

[日本語](README.ja.md)

Shared device definitions, semantic operations and Device Center transport for the YAMAHA URX22, URX44 and URX44V. The router GUI and the `urx` command line tool consume this repository as a pinned Git submodule at `vendor/urx-device`.

## Layout

| Path | Contents |
| --- | --- |
| `packages/control` | `@urx/device-control`: TypeScript definitions, codecs and operations over a caller-supplied transport, and the composition that plans and applies a settings file through them. `./catalog` and `./operations` are separate entry points; the catalog never imports operations or platform APIs |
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

The root `package.json` `version` is the only version. The control package and the transport crate carry none of their own (Cargo reads the crate as `0.0.0`), and `pnpm version:check` fails when either of them carries one again. Once CI passes on the merge of a pull request that changed that version, `.github/workflows/tag-release.yml` tags the merge commit `vX.Y.Z`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security problems go through [SECURITY.md](SECURITY.md).

## Disclaimer

This library talks to the hardware using a control protocol determined by independent analysis, not from official documentation. Sending data to hardware always carries some risk. The software is provided "as is", without warranty of any kind, and the authors are not liable for any damage to hardware, loss of settings, or other loss arising from its use.

## License

[MIT](LICENSE).
