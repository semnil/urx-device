import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const { jobs } = load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
const gate = jobs["ci-required"];
const [step] = gate.steps;
const platforms = ["macos", "windows"];

it("always judges the two Rust jobs separately under the required check name", () => {
  expect(gate.name ?? "ci-required").toBe("ci-required");
  expect(gate.if).toBe("always()");
  expect(gate.needs.toSorted()).toEqual(["coverage", "rust-macos", "rust-windows", "typescript"]);
  expect(gate["continue-on-error"]).toBeUndefined();
  expect(step.if).toBeUndefined();
  expect(step["continue-on-error"]).toBeUndefined();
  expect(step.env.NEEDS).toBe("${{ toJSON(needs) }}");
  expect(step.shell).toBe("bash");
});

it.each(platforms)("requires a runner marker before checkout and all Rust checks on %s", (os) => {
  const job = jobs[`rust-${os}`];
  expect(job["runs-on"]).toBe(`${os}-latest`);
  expect(job.strategy).toBeUndefined();
  expect(job.if).toBeUndefined();
  expect(job["continue-on-error"]).toBeUndefined();
  expect(job.outputs.ran).toBe("${{ steps.ran.outputs.ran }}");
  expect(job.steps[0]).toEqual({ id: "ran", shell: "bash", run: 'echo "ran=true" >> "$GITHUB_OUTPUT"' });
  expect(job.steps[1].uses).toMatch(/^actions\/checkout@/);
  expect(job.steps.slice(2).map((s) => s.run)).toEqual([
    "rustup toolchain install --no-self-update",
    "cargo fmt --all --check",
    "cargo clippy --workspace --all-targets --locked -- -D warnings",
    "cargo test --workspace --locked",
  ]);
  for (const check of job.steps) {
    expect(check.if).toBeUndefined();
    expect(check["continue-on-error"]).toBeUndefined();
  }
});

// A local checkout may lack the workflow's tools. CI must always run the verdict tests.
const has = (tool) => spawnSync(tool, ["--version"], { timeout: 5000 }).status === 0;
const available = has("bash") && has("jq");
it("has bash and jq on CI", () => {
  if (!available) expect(process.env.CI, "bash or jq missing on CI").toBeFalsy();
});

const success = { result: "success" };
const ran = { ran: "true" };
const passed = {
  typescript: success,
  "rust-macos": { ...success, outputs: ran },
  "rust-windows": { ...success, outputs: ran },
  coverage: success,
};

// Execute the actual gate with the same two inputs the runner supplies.
function verdict(event, changes = {}) {
  const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, GITHUB_EVENT_NAME: event, NEEDS: JSON.stringify({ ...passed, ...changes }) },
  });
  if (proc.error) throw proc.error;
  expect(proc.stderr).toBe("");
  return { status: proc.status, log: proc.stdout };
}

describe.skipIf(!available).each(["pull_request", "push"])("ci-required on %s", (event) => {
  it("passes when both platforms ran and all jobs succeeded", () => {
    expect(verdict(event).status).toBe(0);
  });

  it("requires TypeScript even if coverage is skipped", () => {
    const { status, log } = verdict(event, { typescript: { result: "failure" }, coverage: { result: "skipped" } });
    expect(status).toBe(1);
    expect(log).toMatch(/::error::.*typescript/);
  });

  it("rejects a missing TypeScript result even if coverage passed", () => {
    expect(verdict(event, { typescript: {} }).status).toBe(1);
  });

  it.each(["failure", "cancelled", "skipped", undefined])("requires coverage only on PRs (result %s)", (result) => {
    expect(verdict(event, { coverage: { result } }).status).toBe(event === "pull_request" ? 1 : 0);
  });

  describe.each(platforms)("rust-%s", (os) => {
    const job = `rust-${os}`;
    it.each([
      ["no runner", { result: "abandoned", outputs: {} }],
      ["abandoned despite a marker", { result: "abandoned", outputs: ran }],
      ["missing job", undefined],
      ["missing result", { outputs: ran }],
      ["missing outputs", success],
      ["missing marker", { ...success, outputs: {} }],
      ["false marker", { ...success, outputs: { ran: "false" } }],
      ["failure", { result: "failure", outputs: ran }],
      ["cancellation", { result: "cancelled", outputs: ran }],
      ["unexpected skip", { result: "skipped", outputs: {} }],
    ])("rejects %s while the other platform passes", (_, entry) => {
      const { status, log } = verdict(event, { [job]: entry });
      expect(status).toBe(1);
      expect(log).toContain(`::error::CI did not pass: ${job}\n`);
      expect(log).toContain(`${job}: result='${entry?.result ?? ""}' ran='${entry?.outputs?.ran ?? ""}'`);
    });
  });
});
