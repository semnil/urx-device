import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { UNVERSIONED, canonicalVersion, cargoVersion, jsonVersion, problems } from "./version.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const temporary = [];

const CONTROL = { name: "@urx/device-control", private: true };
const CRATE = '[package]\nname = "urx-device-transport"\nedition = "2021"\n\n[dependencies]\nserde_json = "1"\n';

// A scratch root holding the root package.json at `version` and the two manifests as given.
function scratchRoot({ version = "0.1.0", control = CONTROL, crate = CRATE } = {}) {
  const root = mkdtempSync(join(tmpdir(), "urx-device-version-"));
  temporary.push(root);
  const files = {
    "package.json": `${JSON.stringify({ name: "urx-device", version }, null, 2)}\n`,
    "packages/control/package.json": `${JSON.stringify(control, null, 2)}\n`,
    "crates/transport/Cargo.toml": crate,
  };
  expect(Object.keys(files).sort()).toEqual(["package.json", ...UNVERSIONED.map((target) => target.path)].sort());
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

afterEach(() => {
  for (const root of temporary.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("the single common version (V5)", () => {
  it("holds in the repository", () => {
    expect(problems(repoRoot)).toEqual([]);
  });

  it("holds with a release version at the root and none in the manifests", () => {
    expect(problems(scratchRoot())).toEqual([]);
  });

  it("reports a version the control package carries again", () => {
    expect(problems(scratchRoot({ control: { ...CONTROL, version: "0.1.0" } }))).toEqual([
      'packages/control/package.json: carries version "0.1.0"; the root package.json version is the only one',
    ]);
  });

  it.each([
    ["a version key", CRATE.replace('edition = "2021"', 'version = "0.1.0"\nedition = "2021"'), '"0.1.0"'],
    ["a comment after the table header", CRATE.replace("[package]", '[package] # Transport\nversion = "0.0.0"'), '"0.0.0"'],
    ["a quoted key", CRATE.replace('edition = "2021"', '"version" = "0.0.0"\nedition = "2021"'), '"0.0.0"'],
    ["a dotted key with spaces", CRATE.replace('edition = "2021"', 'version . workspace = true\nedition = "2021"'), '{"workspace":true}'],
    ["a [package.version] table", `${CRATE}\n[package.version]\nworkspace = true\n`, '{"workspace":true}'],
    ["a top-level dotted key", `package.version = "0.0.0"\n${CRATE.replace("[package]\n", "package.").replace('edition = "2021"', 'package.edition = "2021"')}`, '"0.0.0"'],
    ["an inline table", 'package = { name = "urx-device-transport", version = "0.0.0" }\n', '"0.0.0"'],
    ["the [project] table", CRATE.replace("[package]", "[project]").replace('edition = "2021"', 'version = "0.23.0"\nedition = "2021"'), '"0.23.0"'],
    ["the [project] table inheriting", CRATE.replace("[package]", "[project]").replace('edition = "2021"', 'version.workspace = true\nedition = "2021"'), '{"workspace":true}'],
  ])("reports a crate version written with %s", (_, crate, shown) => {
    expect(problems(scratchRoot({ crate }))).toEqual([
      `crates/transport/Cargo.toml: carries version ${shown}; the root package.json version is the only one`,
    ]);
  });

  it("reports a root version that is not a release version, alongside the manifests", () => {
    const root = scratchRoot({ version: "0.1", control: { ...CONTROL, version: "0.1" } });
    expect(problems(root)).toEqual([
      'package.json: root package.json version must be MAJOR.MINOR.PATCH, got "0.1"',
      'packages/control/package.json: carries version "0.1"; the root package.json version is the only one',
    ]);
  });

  it("rejects a non-release canonical version", () => {
    expect(canonicalVersion('{"version":"0.1.0"}')).toBe("0.1.0");
    expect(() => canonicalVersion('{"version":"0.1"}')).toThrow(/MAJOR.MINOR.PATCH/);
    expect(() => canonicalVersion("{}")).toThrow(/MAJOR.MINOR.PATCH/);
    expect(canonicalVersion('{"version":"10.0.20"}')).toBe("10.0.20");
    for (const version of ["00.24.0", "0.024.0", "0.24.00"]) {
      expect(() => canonicalVersion(JSON.stringify({ version }))).toThrow(/MAJOR.MINOR.PATCH/);
    }
  });

  it("reads a package version only where it is given", () => {
    expect(jsonVersion('{"name":"x"}')).toBeUndefined();
    expect(jsonVersion('{"name":"x","version":"1.2.3"}')).toBe("1.2.3");
  });

  it("reads only the package table's version in Cargo.toml", () => {
    const text = ["[workspace.package]", 'version = "1.0.0"', "", "[package]", 'name = "x"', "", "[dependencies]", 'y = { version = "2" }', "", "[dependencies.z]", 'version = "3"'].join("\n");
    expect(cargoVersion(text)).toBeUndefined();
    expect(cargoVersion(text.replace('name = "x"', 'name = "x"\nversion = "0.4.0"'))).toBe("0.4.0");
    expect(cargoVersion('[workspace]\nmembers = ["a"]\n')).toBeUndefined();
    expect(cargoVersion('[project]\nname = "x"\n')).toBeUndefined();
  });
});
