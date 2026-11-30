import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { IncidentMachine } from "../src/state.js";
import { buildAgentCreateOptions } from "../src/agent.js";
import { runMockAgent } from "../src/mock-agent.js";
import { acceptIncident, promotionCompareBase, runIncident } from "../src/orchestrator.js";
import { parseInbound } from "../src/webhook.js";
import { loadConfig } from "../src/config.js";
import { buildFixPrompt, buildShrinkPrompt } from "../src/prompt.js";
import { tempRuntime } from "./helpers.js";
import type { AgentRequest } from "../src/agent-request.js";
import type { CursorBranchTip, FixPullSpec, GitHubClient } from "../src/github.js";
import type { AgentResult, DiffFile, InboundIncident } from "../src/types.js";

const SHA_B = "e6308e4295e9e1406009341891b7a741111df136";
const SHA_A = "f8ff3454deed00601422cc582d99ca4bb315a20d";

function loadInbound(name: string): InboundIncident {
  const path = fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
  const parsed = parseInbound(JSON.parse(readFileSync(path, "utf8")) as unknown, undefined);
  if (parsed.type !== "incident") throw new Error("fixture did not parse");
  return parsed.inbound;
}

function sdkResult(request: AgentRequest, branch: string | undefined, prUrl?: string, text?: string): AgentResult {
  return {
    source: "sdk",
    agentId: "bc-live",
    runId: "run-1",
    mode: request.mode,
    status: "finished",
    text: text ?? "fixed the rounding",
    branch,
    prUrl,
    repoUrl: request.repoUrl,
  };
}

const smallFix: DiffFile = {
  filename: "src/proposals/calculator.ts",
  status: "modified",
  additions: 1,
  deletions: 3,
  patch: "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n",
};

function fakeGithub(input: {
  ci: "success" | "pending";
  note?: string;
  signalPending?: boolean;
  configured?: boolean;
  branches?: CursorBranchTip[];
  existing?: string[];
}): {
  client: GitHubClient;
  pulls: FixPullSpec[];
  diffs: Array<{ base: string; head: string }>;
  listed: number;
  existed: string[];
} {
  const pulls: FixPullSpec[] = [];
  const diffs: Array<{ base: string; head: string }> = [];
  const existed: string[] = [];
  let listed = 0;
  const client: GitHubClient = {
    configured: input.configured !== false,
    async fetchEvidence() {
      return { failedJobs: [], logSnippets: [] };
    },
    async loadAgentDiff(spec) {
      diffs.push({ base: spec.base, head: spec.head });
      if (input.signalPending) {
        spec.onCiPending?.({ ref: spec.head, attempt: 1, elapsedMs: 0 });
      }
      return { ci: input.ci, note: input.note, files: [smallFix] };
    },
    async ensureFixPull(spec) {
      pulls.push(spec);
      return {
        url: spec.existingPrUrl ?? "https://github.com/PSchmidt23/demo-commercial-app/pull/2",
        number: 2,
        base: spec.base,
        action: spec.existingPrUrl ? "retargeted" : "created",
      };
    },
    async updatePullBody() {},
    async listCursorBranches() {
      listed += 1;
      return input.branches ?? [];
    },
    async branchExists(_repoUrl, name) {
      existed.push(name);
      return (input.existing ?? []).includes(name);
    },
  };
  return {
    client,
    pulls,
    diffs,
    existed,
    get listed() {
      return listed;
    },
  };
}

describe("startingRef", () => {
  it("starts the agent on the branch and keeps the SHA in metadata", async () => {
    const runtime = tempRuntime();
    const seen: AgentRequest[] = [];
    const started = Date.now();
    const view = await runIncident(runtime, acceptIncident(runtime, loadInbound("scenario-b.json")).incidentId, loadInbound("scenario-b.json"), {
      dryRun: true,
      agent: async (request, hooks) => {
        seen.push(request);
        return runMockAgent(request, hooks);
      },
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(seen[0]?.startingRef).toBe("ci-fail-test");
    expect(seen[0]?.startingRef).not.toBe(SHA_B);
    expect(seen[0]?.startingSha).toBe(SHA_B);
    expect(seen[0]?.autoCreatePR).toBe(false);
    expect(view.sha).toBe(SHA_B);
    expect(view.state).toBe("PR_OPEN");
    expect(view.timeline.some((step) => step.state === "WAITING_FOR_CI")).toBe(false);

    const options = buildAgentCreateOptions({ ...seen[0]!, apiKey: "cursor_test" });
    expect(options.cloud?.repos?.[0]?.startingRef).toBe("ci-fail-test");
    expect(options.cloud?.metadata).toMatchObject({ sha: SHA_B, incidentId: view.id });
  });

  it("falls back to the SHA only when the branch is missing", async () => {
    const runtime = tempRuntime();
    const inbound = loadInbound("scenario-a.json");
    inbound.branch = "unknown";
    const seen: AgentRequest[] = [];
    await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: true,
      agent: async (request, hooks) => {
        seen.push(request);
        return runMockAgent(request, hooks);
      },
    });
    expect(seen[0]?.startingRef).toBe(SHA_A);
    expect(seen[0]?.startingSha).toBe(SHA_A);

    const empty = tempRuntime();
    const missing = loadInbound("scenario-a.json");
    missing.branch = "unknown";
    missing.sha = undefined;
    const failed = await runIncident(empty, acceptIncident(empty, missing).incidentId, missing, { dryRun: true });
    expect(failed.state).toBe("FAILED");
    expect(failed.error).toMatch(/No branch or SHA/);
  });
});

describe("CI wait before gates", () => {
  it("allows WAITING_FOR_CI between the agent and the gates", () => {
    const machine = new IncidentMachine("AGENT_RUNNING");
    machine.transition("WAITING_FOR_CI");
    machine.transition("GATES");
    machine.transition("ESCALATED");
    expect(machine.state).toBe("ESCALATED");
  });

  it("records WAITING_FOR_CI and fails ci_green when CI does not finish", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({
      ci: "pending",
      note: "CI did not finish within 300s",
      signalPending: true,
    });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const started = Date.now();
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "cursor/fix-quote-rounding"),
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(view.state).toBe("ESCALATED");
    expect(view.reasons).toContain("CI did not finish within 300s");
    expect(view.gates[0]?.checks.find((check) => check.id === "ci_green")?.reason).toBe(
      "CI did not finish within 300s",
    );
    expect(view.timeline.filter((step) => step.type === "transition").map((step) => step.state)).toEqual([
      "RECEIVED",
      "CLASSIFIED",
      "AGENT_RUNNING",
      "WAITING_FOR_CI",
      "GATES",
      "ESCALATED",
    ]);
    expect(view.stream.some((event) => event.text.startsWith("WAITING_FOR_CI"))).toBe(true);
    expect(github.diffs).toEqual([{ base: "ci-fail-test", head: "cursor/fix-quote-rounding" }]);
  });
});

describe("fix PR base", () => {
  it("compares and opens the pull against the incident branch, not main", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success" });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const seen: AgentRequest[] = [];
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => {
        seen.push(request);
        return sdkResult(request, "cursor/fix-quote-rounding");
      },
    });
    expect(seen[0]?.startingRef).toBe("ci-fail-test");
    expect(seen[0]?.autoCreatePR).toBe(false);
    expect(github.diffs).toEqual([{ base: "ci-fail-test", head: "cursor/fix-quote-rounding" }]);
    expect(github.diffs[0]?.base).not.toBe("main");
    expect(github.pulls).toHaveLength(1);
    expect(github.pulls[0]).toMatchObject({
      base: "ci-fail-test",
      head: "cursor/fix-quote-rounding",
    });
    expect(github.pulls[0]?.existingPrUrl).toBeUndefined();
    expect(view.state).toBe("PR_OPEN");
    expect(view.agent?.prUrl).toBe("https://github.com/PSchmidt23/demo-commercial-app/pull/2");
    expect(view.stream.some((event) => event.text.includes("base ci-fail-test"))).toBe(true);
    expect(view.timeline.some((step) => step.state === "WAITING_FOR_CI")).toBe(true);
  });

  it("retargets a pull the agent already opened", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success" });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const existing = "https://github.com/PSchmidt23/demo-commercial-app/pull/9";
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "cursor/fix-quote-rounding", existing),
    });
    expect(github.pulls[0]?.existingPrUrl).toBe(existing);
    expect(github.pulls[0]?.base).toBe("ci-fail-test");
    expect(view.state).toBe("PR_OPEN");
    expect(view.agent?.prUrl).toBe(existing);
  });

  it("keeps an in-place fix on startingSha...branch and does not open a pull", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success" });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "ci-fail-lint-type"),
    });
    expect(github.pulls).toEqual([]);
    expect(github.diffs).toEqual([{ base: SHA_A, head: "ci-fail-lint-type" }]);
    expect(view.state).toBe("AUTO_FIXED");
    expect(promotionCompareBase({
      incidentBranch: "ci-fail-test",
      incidentSha: SHA_B,
      agentBranch: "cursor/fix-quote-rounding",
      workOnCurrentBranch: false,
    })).toBe("ci-fail-test");
  });

  it("tells the agent not to open the pull itself", () => {
    const prompt = buildFixPrompt(
      {
        source: "workflow_run",
        repoUrl: "https://github.com/PSchmidt23/demo-commercial-app",
        branch: "ci-fail-test",
        sha: SHA_B,
        evidence: { failedJobs: [], logSnippets: [] },
      },
      {
        category: "test_failure",
        risk: "medium",
        policy: "open_fix_pr",
        reasons: [],
        suspectedPaths: [],
        protectedPaths: [],
      },
    );
    expect(prompt).toContain("Do not open a pull request");
    expect(prompt).toContain("against ci-fail-test");
    expect(prompt).toContain("BRANCH: <name>");
    expect(buildShrinkPrompt({ passed: false, checks: [] })).toContain("BRANCH: <name>");
  });
});

const FRESH = "2099-01-01T00:00:00.000Z";
const STALE = "2000-01-01T00:00:00.000Z";

describe("pushed branch when the SDK omits it", () => {
  it("keeps an SDK branch and does not scan GitHub", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success", branches: [{ name: "cursor/other", committedAt: FRESH, aheadBy: 1 }] });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "cursor/from-sdk"),
    });
    expect(github.listed).toBe(0);
    expect(view.agent?.branch).toBe("cursor/from-sdk");
    expect(view.agent?.branchSource).toBe("sdk");
    expect(view.state).toBe("PR_OPEN");
    expect(github.pulls[0]?.head).toBe("cursor/from-sdk");
  });

  it("uses the cursor branch pushed after the run started", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({
      ci: "success",
      branches: [
        { name: "cursor/old-fix", committedAt: STALE, aheadBy: 4 },
        { name: "cursor/fix-jpy-discount-conversion-cfa1", committedAt: FRESH, aheadBy: 1 },
        { name: "cursor/not-ahead", committedAt: FRESH, aheadBy: 0 },
      ],
    });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined, undefined, "fixed it"),
    });
    expect(github.listed).toBe(1);
    expect(view.agent?.branch).toBe("cursor/fix-jpy-discount-conversion-cfa1");
    expect(view.agent?.branchSource).toBe("github_scan");
    expect(view.state).toBe("PR_OPEN");
    expect(github.diffs).toEqual([{ base: "ci-fail-test", head: "cursor/fix-jpy-discount-conversion-cfa1" }]);
    expect(view.stream.some((event) => event.text === "branch cursor/fix-jpy-discount-conversion-cfa1 via github_scan")).toBe(true);
    const running = runtime.audit.readAll().find((record) => record.state === "AGENT_RUNNING");
    expect(running?.detail).toMatchObject({ runStartedAt: expect.any(String) });
  });

  it("prefers the branch named in the agent text when several cursor branches qualify", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({
      ci: "success",
      branches: [
        { name: "cursor/fix-other", committedAt: FRESH, aheadBy: 1 },
        { name: "cursor/fix-jpy-discount-conversion-cfa1", committedAt: FRESH, aheadBy: 2 },
      ],
    });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const text = "Pushed the fix.\n**Branch pushed:** `cursor/fix-jpy-discount-conversion-cfa1`";
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined, undefined, text),
    });
    expect(view.agent?.branch).toBe("cursor/fix-jpy-discount-conversion-cfa1");
    expect(view.agent?.branchSource).toBe("github_scan");
    expect(github.existed).toEqual([]);
  });

  it("accepts a BRANCH line only after GitHub confirms the branch", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({
      ci: "success",
      branches: [],
      existing: ["cursor/fix-jpy-discount-conversion-cfa1"],
    });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const text = "The discount now rounds half-up.\nBRANCH: cursor/fix-jpy-discount-conversion-cfa1";
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined, undefined, text),
    });
    expect(github.existed).toEqual(["cursor/fix-jpy-discount-conversion-cfa1"]);
    expect(view.agent?.branch).toBe("cursor/fix-jpy-discount-conversion-cfa1");
    expect(view.agent?.branchSource).toBe("text_verified");
    expect(view.state).toBe("PR_OPEN");
  });

  it("does not trust a branch name that GitHub does not have", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success", branches: [], existing: [] });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined, undefined, "BRANCH: cursor/fix-missing"),
    });
    expect(view.agent?.branch).toBeUndefined();
    expect(view.state).toBe("ESCALATED");
    expect(view.reasons).toContain("Agent did not push a fix branch distinct from the incident branch.");
    expect(github.pulls).toEqual([]);
  });
});

describe("CI wait config", () => {
  it("defaults to a 10s interval and a 5 minute timeout", () => {
    const config = loadConfig({});
    expect(config.ciWaitIntervalMs).toBe(10_000);
    expect(config.ciWaitTimeoutMs).toBe(300_000);
    expect(loadConfig({ CI_POLL_ATTEMPTS: "3", CI_POLL_INTERVAL_MS: "4000" }).ciWaitTimeoutMs).toBe(12_000);
    expect(loadConfig({ CI_WAIT_INTERVAL_MS: "10000", CI_WAIT_TIMEOUT_MS: "90000", CI_POLL_ATTEMPTS: "3" }).ciWaitTimeoutMs).toBe(90_000);
  });
});
