import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "packages/*/test/**/*.test.ts", "scripts/**/*.test.mjs"],
    // `pnpm test:coverage` (CI) writes coverage/lcov.info, which ci.yml uploads to Codecov.
    // The set is the packages' TypeScript sources; the Rust transport crate is not measured.
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      include: ["packages/*/src/**/*.ts"],
      exclude: ["packages/*/src/**/*.test.ts", "packages/*/src/**/*.d.ts"],
    },
  },
});
