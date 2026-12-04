// V5: the root package.json "version" is the only version this repository
// carries. The control package and the transport crate carry none of their
// own: pnpm links a workspace package without one, and Cargo reads a crate
// without one as 0.0.0, so a release changes the root package.json alone.
// `--check` fails when the root version is not MAJOR.MINOR.PATCH, or when
// either manifest carries a version again.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

// Each number 0 or without a leading zero, as SemVer writes it.
const RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/** Manifests that carry no version, relative to the repository root. */
export const UNVERSIONED = [
  { path: "packages/control/package.json", kind: "json" },
  { path: "crates/transport/Cargo.toml", kind: "cargo" },
];

export function canonicalVersion(rootPackageText) {
  const version = JSON.parse(rootPackageText).version;
  if (typeof version !== "string" || !RELEASE_VERSION.test(version)) {
    throw new Error(`root package.json version must be MAJOR.MINOR.PATCH, got ${JSON.stringify(version)}`);
  }
  return version;
}

/** The manifest's `version`, or undefined when it has none. */
export function jsonVersion(text) {
  return JSON.parse(text).version;
}

/**
 * The crate's own `version`, read as TOML, however it is written: a value, or
 * the table that inherits the workspace's; undefined when it has none. Cargo
 * reads the `project` table as `package` up to edition 2021, so both count.
 */
export function cargoVersion(text) {
  const manifest = parse(text);
  for (const key of ["package", "project"]) {
    const table = manifest[key];
    if (table !== null && typeof table === "object" && Object.hasOwn(table, "version")) {
      return table.version;
    }
  }
  return undefined;
}

const READ = { json: jsonVersion, cargo: cargoVersion };

/** What breaks the single-version rule, one message each; empty when nothing does. */
export function problems(root) {
  const found = [];
  try {
    canonicalVersion(readFileSync(join(root, "package.json"), "utf8"));
  } catch (error) {
    found.push(`package.json: ${error.message}`);
  }
  for (const target of UNVERSIONED) {
    const version = READ[target.kind](readFileSync(join(root, target.path), "utf8"));
    if (version !== undefined) {
      found.push(`${target.path}: carries version ${JSON.stringify(version)}; the root package.json version is the only one`);
    }
  }
  return found;
}

function main(argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--check")) {
    process.stderr.write("usage: node scripts/version.mjs [--check]\n");
    return 2;
  }
  const found = problems(fileURLToPath(new URL("..", import.meta.url)));
  for (const problem of found) {
    process.stderr.write(`${problem}\n`);
  }
  return found.length > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
