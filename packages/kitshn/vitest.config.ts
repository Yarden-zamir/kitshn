import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // As in the other packages: a computer of GitHub can stand still for some seconds.
    testTimeout: 20_000,
    // People and agents share a computer. Vitest would take one worker for each processor.
    ...(process.env.CI ? {} : { maxWorkers: 4 }),
  },
});
