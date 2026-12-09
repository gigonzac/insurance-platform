/**
 * End-to-end tests: every test drives the real app in a real browser, the way
 * a back-office user or a member would (click buttons, fill in forms, read
 * what is on screen). See README.md, "Automated tests".
 *
 * The tests WIPE the database named in TEST_DATABASE_URL before each test and
 * reload the example data, so that database must be a separate one whose name
 * contains "test" (never your real data).
 */
import { defineConfig } from "@playwright/test";

const PORT = 4790;
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/insurance_test?schema=public";

export default defineConfig({
  testDir: "./e2e",
  // One browser at a time: every test resets the shared test database.
  workers: 1,
  fullyParallel: false,
  timeout: 30_000,
  reporter: [
    ["list"],
    ["junit", { outputFile: "test-results/junit.xml" }],
    ["html", { open: "never", outputFolder: "playwright-report" }],
  ],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    screenshot: "only-on-failure",
    trace: "off",
  },
  webServer: {
    command: "node --require ts-node/register/transpile-only src/server.ts",
    url: `http://127.0.0.1:${PORT}/healthz`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: { PORT: String(PORT), DATABASE_URL: TEST_DATABASE_URL, AI_PROVIDER: process.env.AI_PROVIDER ?? "ollama" },
  },
});
