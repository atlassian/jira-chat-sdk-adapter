import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "html", "json-summary"],
      // The plan's target is 80% of lines in src/. Today's numbers are higher
      // (2 Dec: 97% lines, 87% branches), so the thresholds sit a little
      // under them, to stop coverage dropping unnoticed.
      thresholds: {
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 80,
      },
    },
  },
});
