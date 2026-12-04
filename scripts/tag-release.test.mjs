// Pins when .github/workflows/tag-release.yml tags a commit on main: only when CI passed on a
// push, and only when that push moved the root package.json version, with the tag
// `v<version>` at the commit CI tested, never moving one that names another commit.
//
// It RUNS the workflow's own `run:` block in a scratch clone whose `origin` is a bare
// repository on disk, so the tag the block pushes, or does not, is read back from that remote.

import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { runBlock } from "./workflow-block.test-util.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW = ".github/workflows/tag-release.yml";
const TEXT = readFileSync(join(ROOT, WORKFLOW), "utf8").replace(/\r\n/g, "\n");
const BLOCK = runBlock(TEXT, "HEAD_SHA:");

// Skipped where the tools are absent, and the skip is named rather than silent. On CI they are
// present, so there the skip is refused outright.
const has = (command) => !spawnSync(command, ["--version"], { encoding: "utf8" }).error;
const toolsAvailable = has("bash") && has("jq") && has("git");

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd, ...args) {
  const proc = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (proc.status !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout.trim();
}

// A clone with a bare `origin`, holding one commit for each package.json text in `versions`
// (a string is the version, anything else the whole file), pushed to origin's main.
function repository(versions) {
  const dir = mkdtempSync(join(tmpdir(), "urx-device-tag-release-"));
  dirs.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(dir, "init", "--quiet", "--initial-branch=main", work);
  git(work, "config", "user.name", "test");
  git(work, "config", "user.email", "test@example.invalid");
  git(work, "config", "commit.gpgsign", "false");
  git(work, "config", "tag.gpgsign", "false");
  git(work, "remote", "add", "origin", origin);
  const commits = versions.map((version, i) => {
    const text = typeof version === "string" ? `${JSON.stringify({ name: "urx-device", version }, null, 2)}\n` : version.text;
    writeFileSync(join(work, "package.json"), text);
    writeFileSync(join(work, "change.txt"), `${i}\n`);
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", `commit ${i}`);
    return git(work, "rev-parse", "HEAD");
  });
  git(work, "push", "--quiet", "origin", "main");
  return { origin, work, commits };
}

function run(work, headSha) {
  const path = join(work, "..", "block.sh");
  writeFileSync(path, BLOCK);
  const proc = spawnSync("bash", ["-e", path], { cwd: work, encoding: "utf8", env: { ...process.env, HEAD_SHA: headSha } });
  return { status: proc.status, out: proc.stdout + proc.stderr };
}

const tagsOf = (origin) =>
  git(origin, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/tags")
    .split("\n")
    .filter(Boolean);

it("names the tools it needs", () => {
  if (!toolsAvailable) expect(process.env.CI, "bash, jq and git are missing on CI").toBeFalsy();
});

describe("the trigger", () => {
  const workflow = load(TEXT);
  it("waits for CI on main and tags only after a passing push run", () => {
    expect(workflow.on).toEqual({ workflow_run: { workflows: ["CI"], types: ["completed"], branches: ["main"] } });
    expect(workflow.jobs.tag.if).toBe(
      "github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push'",
    );
    expect(workflow.permissions).toEqual({ contents: "write" });
    expect(workflow.jobs.tag.steps[0].with.ref).toBe("${{ github.event.workflow_run.head_sha }}");
  });
});

describe.skipIf(!toolsAvailable)("the tag", () => {
  it("tags the tested commit when the push moved the version", () => {
    const { origin, work, commits } = repository(["0.1.0", "0.2.0"]);
    const result = run(work, commits[1]);
    expect(result.status, result.out).toBe(0);
    expect(tagsOf(origin)).toEqual([`v0.2.0 ${commits[1]}`]);
  });

  it("tags a version whose numbers are 0 or carry several digits", () => {
    const { origin, work, commits } = repository(["0.9.9", "10.0.20"]);
    const result = run(work, commits[1]);
    expect(result.status, result.out).toBe(0);
    expect(tagsOf(origin)).toEqual([`v10.0.20 ${commits[1]}`]);
  });

  it("tags the commit CI tested, not a later tip of main", () => {
    const { origin, work, commits } = repository(["0.1.0", "0.2.0", "0.2.0"]);
    const result = run(work, commits[1]);
    expect(result.status, result.out).toBe(0);
    expect(tagsOf(origin)).toEqual([`v0.2.0 ${commits[1]}`]);
  });

  it("tags nothing when the version did not move", () => {
    const { origin, work, commits } = repository(["0.1.0", "0.1.0"]);
    const result = run(work, commits[1]);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain("version unchanged at 0.1.0");
    expect(tagsOf(origin)).toEqual([]);
  });

  it("tags nothing for a root commit", () => {
    const { origin, work, commits } = repository(["0.1.0"]);
    const result = run(work, commits[0]);
    expect(result.status, result.out).toBe(0);
    expect(tagsOf(origin)).toEqual([]);
  });

  it("leaves a tag that already names the tested commit as it is", () => {
    const { origin, work, commits } = repository(["0.1.0", "0.2.0"]);
    git(work, "tag", "v0.2.0", commits[1]);
    git(work, "push", "--quiet", "origin", "refs/tags/v0.2.0");
    const result = run(work, commits[1]);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain(`v0.2.0 already names ${commits[1]}`);
    expect(tagsOf(origin)).toEqual([`v0.2.0 ${commits[1]}`]);
  });

  it("fails, moving nothing, when the tag names another commit", () => {
    const { origin, work, commits } = repository(["0.1.0", "0.2.0", "0.1.1", "0.2.0"]);
    git(work, "tag", "v0.2.0", commits[1]);
    git(work, "push", "--quiet", "origin", "refs/tags/v0.2.0");
    const result = run(work, commits[3]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("the version was released before");
    expect(tagsOf(origin)).toEqual([`v0.2.0 ${commits[1]}`]);
  });

  it("reads an annotated tag by the commit it names", () => {
    const { origin, work, commits } = repository(["0.1.0", "0.2.0"]);
    git(work, "tag", "-a", "-m", "release", "v0.2.0", commits[1]);
    git(work, "push", "--quiet", "origin", "refs/tags/v0.2.0");
    const result = run(work, commits[1]);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain(`v0.2.0 already names ${commits[1]}`);
  });

  it.each([
    ["a version that is not MAJOR.MINOR.PATCH", "0.2.0-rc.1", "is not MAJOR.MINOR.PATCH"],
    ["a leading zero in the major number", "00.2.0", "is not MAJOR.MINOR.PATCH"],
    ["a leading zero in the minor number", "0.02.0", "is not MAJOR.MINOR.PATCH"],
    ["a leading zero in the patch number", "0.2.00", "is not MAJOR.MINOR.PATCH"],
    ["a version that is missing", { text: '{ "name": "urx-device" }\n' }, "is not MAJOR.MINOR.PATCH"],
  ])("fails, tagging nothing, on %s", (_, version, message) => {
    const { origin, work, commits } = repository(["0.1.0", version]);
    const result = run(work, commits[1]);
    expect(result.status).toBe(1);
    expect(result.out).toContain(message);
    expect(tagsOf(origin)).toEqual([]);
  });

  it("fails, tagging nothing, when the previous version cannot be read", () => {
    const { origin, work, commits } = repository([{ text: '{ "name": "urx-device" }\n' }, "0.2.0"]);
    const result = run(work, commits[1]);
    expect(result.status).toBe(1);
    expect(result.out).toContain("could not read the version");
    expect(tagsOf(origin)).toEqual([]);
  });
});
