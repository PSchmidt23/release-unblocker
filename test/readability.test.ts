import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { summaryToMarkdown } from "../src/summarize.js";
import type { IncidentSummary } from "../src/types.js";

const root = fileURLToPath(new URL("..", import.meta.url));

function summary(overrides: Partial<IncidentSummary> = {}): IncidentSummary {
  return {
    source: "template",
    whatBroke: "CI failed.",
    likelyCause: "A lint step failed.",
    whatTheAgentDid: "Removed an unused import.",
    gateResults: "Gates did not run.",
    recommendedAction: "Review the commit.",
    ...overrides,
  };
}

describe("summaryToMarkdown", () => {
  it("renders pass and fail gates as a short checklist", () => {
    const markdown = summaryToMarkdown(summary({
      gateResults: "pass: CI on the agent commit is green. fail: Diff is 90 changed lines, over the limit of 80.",
    }));
    expect(markdown).toContain("## Release Unblocker");
    expect(markdown).toContain("**What broke.** CI failed.");
    expect(markdown).toContain("**Safety checks.**");
    expect(markdown).toContain("- ✓ CI on the agent commit is green.");
    expect(markdown).toContain("- ✗ Diff is 90 changed lines, over the limit of 80.");
    expect(markdown).not.toContain("pass:");
    expect(markdown).not.toContain("fail:");
  });

  it("keeps a prose safety-check line when the gates did not run", () => {
    const markdown = summaryToMarkdown(summary({
      gateResults: "Gates skipped: diagnosis only, no diff.",
      note: "template used",
    }));
    expect(markdown).toContain("**Safety checks.** Gates skipped: diagnosis only, no diff.");
    expect(markdown).not.toContain("✓");
    expect(markdown).toContain("_Summary source: template. template used._");
  });
});

describe("demo printView", () => {
  it("prints a one-line headline, short reasons, and the dashboard URL", () => {
    const dir = mkdtempSync(join(tmpdir(), "ru-demo-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AUDIT_PATH: join(dir, "audit.jsonl"),
      MOCK_STREAM_DELAY_MS: "0",
      DRY_RUN: "1",
    };
    delete env.XAI_API_KEY;
    delete env.CURSOR_API_KEY;
    delete env.GITHUB_TOKEN;
    delete env.GITHUB_WEBHOOK_SECRET;
    delete env.HOST;
    delete env.PORT;

    const run = (scenario: string) => spawnSync(
      join(root, "node_modules/.bin/tsx"),
      ["src/demo.ts", "--scenario", scenario, "--inline", "--dry-run"],
      { cwd: root, env, encoding: "utf8" },
    );

    const a = run("A");
    expect(a.stderr || a.stdout, a.stderr).not.toMatch(/Error|Cannot find/);
    expect(a.status, a.stderr).toBe(0);
    expect(a.stdout).toContain("✓ A: fixed on ci-fail-lint-type (simulated)");
    expect(a.stdout).not.toContain("Dashboard:");
    const aReasons = a.stdout.split("\n").filter((line) => line.startsWith("- "));
    expect(aReasons.length).toBeGreaterThan(0);
    for (const line of aReasons) expect(line.length).toBeLessThanOrEqual(122);

    const b = run("B");
    expect(b.status, b.stderr).toBe(0);
    expect(b.stdout).toContain("→ B: PR #481 (simulated)");
    expect(b.stdout).not.toContain("https://");

    const c = run("C");
    expect(c.status, c.stderr).toBe(0);
    expect(c.stdout).toContain("! C: sent to a human");
    const cReasons = c.stdout.split("\n").filter((line) => line.startsWith("- "));
    expect(cReasons.some((line) => line.includes("…"))).toBe(true);
    for (const line of cReasons) expect(line.length).toBeLessThanOrEqual(122);
  });
});

describe("dashboard copy", () => {
  const html = readFileSync(fileURLToPath(new URL("../src/dashboard.html", import.meta.url)), "utf8");

  it("follows the screen-share brief", () => {
    expect(html).toContain("Rehearsal mode: new runs are simulated, nothing is pushed.");
    expect(html).toContain("Live: real Cursor cloud agent on ");
    expect(html).toContain("Simulated run");
    expect(html).toContain("Real run");
    expect(html).toContain("Received…");
    expect(html).toContain("Diagnosing…");
    expect(html).toContain("Agent is working…");
    expect(html).toContain("Waiting for CI on the fix…");
    expect(html).toContain("Running safety checks…");
    expect(html).toContain("4 Waiting for CI · simulated");
    expect(html).toContain("Starting the cloud computer…");
    expect(html).toContain("1 Received");
    expect(html).toContain("2 Diagnosed");
    expect(html).toContain("3 Agent working");
    expect(html).toContain("4 Waiting for CI");
    expect(html).toContain("5 Safety checks");
    expect(html).toContain("Cloud agents usually take 2-5 minutes.");
    expect(html).toContain("CI passes on the fix");
    expect(html).toContain("Small change (≤ 80 lines)");
    expect(html).toContain("Few files (≤ 4)");
    expect(html).toContain("Doesn't touch auth / migrations / infra");
    expect(html).toContain("No tests deleted or skipped");
    expect(html).toContain("Fix on the branch");
    expect(html).toContain("Open a fix PR");
    expect(html).toContain("Hand to a human");
    expect(html).toContain("touches protected code");
    expect(html).toContain("Technical details");
    expect(html).toContain("First try (too big)");
    expect(html).toContain("Second try");
    expect(html).toContain("Lint/type error");
    expect(html).toContain("Failing test");
    expect(html).toContain("Security finding");
    expect(html).toContain("Fixed on branch");
    expect(html).toContain('font: 17px/1.5');
    expect(html).toContain("font-size: 30px");
    expect(html).toContain("max-width: 1100px");
    expect(html).toContain("max-height: 200px");
    expect(html).toContain("const REFRESH_MS = 300");
    expect(html).toContain('protocol !== "https:"');
    expect(html).toContain("const detailsOpen = new Set()");
    expect(html).toContain("scrollTop");
    expect(html).toContain("function esc(");
    expect(html).toContain("reasons[1]");
  });
});
