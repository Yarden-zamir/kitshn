import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // People and agents share a computer. Vitest would take one worker for each processor.
    ...(process.env.CI ? {} : { maxWorkers: 4 }),
  },
});
