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
const GATED = "b".repeat(40);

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
  listError?: Error;
  promoteError?: Error;
  headNow?: string;
  /** When set, the diff reports this commit. Defaults to GATED. Pass "" to omit it. */
  headSha?: string;
}): {
  client: GitHubClient;
  pulls: FixPullSpec[];
  diffs: Array<{ base: string; head: string }>;
  promotions: Array<{ branch: string; toRef: string }>;
  bodies: string[];
  listed: number;
  existed: string[];
} {
  const pulls: FixPullSpec[] = [];
  const diffs: Array<{ base: string; head: string }> = [];
  const promotions: Array<{ branch: string; toRef: string }> = [];
  const bodies: string[] = [];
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
      return {
        ci: input.ci,
        note: input.note,
        files: [smallFix],
        ...(input.headSha === "" ? {} : { headSha: input.headSha ?? GATED }),
      };
    },
    async ensureFixPull(spec) {
      pulls.push(spec);
      const url = spec.existingPrUrl ?? "https://github.com/PSchmidt23/demo-commercial-app/pull/2";
      return {
        url,
        number: 2,
        base: spec.base,
        action: spec.existingPrUrl ? "retargeted" : "created",
        ...(input.headNow && spec.toRef ? { movedFrom: spec.toRef, headNow: input.headNow } : {}),
      };
    },
    async updatePullBody(_prUrl, body) {
      bodies.push(body);
    },
    async listCursorBranches() {
      listed += 1;
      if (input.listError) throw input.listError;
      return input.branches ?? [];
    },
    async branchExists(_repoUrl, name) {
      existed.push(name);
      return (input.existing ?? []).includes(name);
    },
    async promoteBranch(spec) {
      promotions.push({ branch: spec.branch, toRef: spec.toRef });
      if (input.promoteError) throw input.promoteError;
      return { sha: "f".repeat(40) };
    },
  };
  return {
    client,
    pulls,
    diffs,
    promotions,
    bodies,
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
    expect(github.pulls).toEqual([]);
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
    expect(github.pulls[0]?.toRef).toBe(GATED);
    expect(github.bodies.at(-1)).toContain("## Release Unblocker");
    expect(github.bodies.at(-1)).toContain(`_Gates checked ${GATED}._`);
    expect(view.state).toBe("PR_OPEN");
    expect(view.agent?.prUrl).toBe("https://github.com/PSchmidt23/demo-commercial-app/pull/2");
    expect(view.stream.some((event) => event.text.includes("base ci-fail-test"))).toBe(true);
    expect(view.timeline.some((step) => step.state === "WAITING_FOR_CI")).toBe(true);
  });

  it("keeps the pull request link when its head is no longer the gated commit", async () => {
    const runtime = tempRuntime();
    const headNow = "c".repeat(40);
    const github = fakeGithub({ ci: "success", headNow });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const url = "https://github.com/PSchmidt23/demo-commercial-app/pull/2";
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "cursor/fix-quote-rounding"),
    });
    expect(view.state).toBe("ESCALATED");
    expect(view.agent?.prUrl).toBe(url);
    expect(view.reasons).toContain(
      `Pull request ${url} head is ${headNow}, but the gates checked ${GATED}. Left open for a human; it is not gated.`,
    );
    expect(github.bodies.at(-1)).toContain(`_Gates checked ${GATED}._`);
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

  it("fast-forwards the incident branch only after the gates pass", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success" });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const seen: AgentRequest[] = [];
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => {
        seen.push(request);
        return sdkResult(request, "cursor/fix-lint-type");
      },
    });
    expect(seen[0]?.workOnCurrentBranch).toBe(false);
    expect(github.pulls).toEqual([]);
    expect(github.diffs).toEqual([{ base: "ci-fail-lint-type", head: "cursor/fix-lint-type" }]);
    expect(github.promotions).toEqual([{ branch: "ci-fail-lint-type", toRef: GATED }]);
    expect(view.state).toBe("AUTO_FIXED");
    expect(view.stream.some((event) => event.text.includes("Fast-forwarded ci-fail-lint-type"))).toBe(true);
  });

  it("does not fast-forward when the gates fail", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "pending", note: "CI did not finish within 300s" });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "cursor/fix-lint-type"),
    });
    expect(github.promotions).toEqual([]);
    expect(view.state).toBe("ESCALATED");
  });

  it("fast-forwards a live A branch found by the scan when the SDK list is empty", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({
      ci: "success",
      branches: [{ name: "cursor/fix-lint-type", committedAt: FRESH, aheadBy: 1 }],
    });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined),
    });
    expect(github.listed).toBe(1);
    expect(view.agent?.branch).toBe("cursor/fix-lint-type");
    expect(view.agent?.branchSource).toBe("github_scan");
    expect(view.agent?.source).toBe("sdk");
    expect(github.promotions).toEqual([{ branch: "ci-fail-lint-type", toRef: GATED }]);
    expect(view.state).toBe("AUTO_FIXED");
  });

  it("promotes the commit the gates checked when the branch tip would otherwise move", async () => {
    const runtime = tempRuntime();
    const checked = "c".repeat(40);
    const github = fakeGithub({ ci: "success", headSha: checked });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "cursor/fix-lint-type"),
    });
    expect(github.promotions).toEqual([{ branch: "ci-fail-lint-type", toRef: checked }]);
    expect(github.promotions[0]?.toRef).not.toBe("cursor/fix-lint-type");
    expect(view.state).toBe("AUTO_FIXED");
  });

  it("escalates a live run when the gates have no commit to promote", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success", headSha: "" });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "cursor/fix-lint-type"),
    });
    expect(view.state).toBe("ESCALATED");
    expect(github.promotions).toEqual([]);
    expect(view.reasons).toContain("The gates did not record the commit they checked, so nothing was promoted.");
  });

  it("says to revert manually when the agent pushed the incident branch itself", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success" });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "ci-fail-lint-type"),
    });
    expect(view.state).toBe("ESCALATED");
    expect(github.promotions).toEqual([]);
    expect(view.reasons).toContain("Agent pushed directly to the incident branch. Nothing promoted, revert manually.");
  });

  it("escalates live A with a clear reason when the scan has no fresh branch", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success", branches: [] });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined),
    });
    expect(view.state).toBe("ESCALATED");
    expect(view.reasons).toContain("Agent did not push a fix branch distinct from the incident branch.");
    expect(github.promotions).toEqual([]);
  });

  it("escalates live A when the branch scan fails", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success", listError: new Error("GitHub compare 503") });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined),
    });
    expect(view.state).toBe("ESCALATED");
    expect(view.reasons).toContain("Branch scan failed: GitHub compare 503");
    expect(view.reasons.join(" ")).not.toContain("did not push a fix branch");
  });

  it.each([403, 422])("escalates when the fast-forward is refused with %s", async (status) => {
    const runtime = tempRuntime();
    const github = fakeGithub({
      ci: "success",
      promoteError: new Error(`GitHub fast-forward ${status}`),
    });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-a.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, "cursor/fix-lint-type"),
    });
    expect(view.state).toBe("ESCALATED");
    expect(view.error).toBeUndefined();
    expect(view.reasons).toContain(`GitHub fast-forward ${status}`);
  });

  it("kept the compare helper for an in-place range", async () => {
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
    expect(prompt).toContain("whose name starts with cursor/");
    expect(prompt).toContain("promotes it to ci-fail-test only if its checks pass");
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

  it("accepts a BRANCH line only when the scan already lists that fresh branch", async () => {
    const runtime = tempRuntime();
    const name = "cursor/fix-jpy-discount-conversion-cfa1";
    const github = fakeGithub({
      ci: "success",
      branches: [{ name, committedAt: FRESH, aheadBy: 1 }],
    });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const text = "The discount now rounds half-up.\nBRANCH: cursor/fix-jpy-discount-conversion-cfa1";
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined, undefined, text),
    });
    expect(github.existed).toEqual([]);
    expect(view.agent?.branch).toBe(name);
    expect(view.agent?.branchSource).toBe("text_verified");
    expect(view.state).toBe("PR_OPEN");
  });

  it("rejects a stale scanned branch named in the BRANCH line", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({
      ci: "success",
      branches: [{ name: "cursor/fix-jpy-discount-conversion-cfa1", committedAt: STALE, aheadBy: 2 }],
    });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined, undefined, "BRANCH: cursor/fix-jpy-discount-conversion-cfa1"),
    });
    expect(view.state).toBe("ESCALATED");
    expect(view.agent?.branch).toBeUndefined();
    expect(github.pulls).toEqual([]);
    expect(view.reasons).toContain(
      "Agent named cursor/fix-jpy-discount-conversion-cfa1, which is not a fresh cursor/ branch ahead of ci-fail-test.",
    );
  });

  it("puts a GitHub scan failure in the escalation reason", async () => {
    const runtime = tempRuntime();
    const github = fakeGithub({ ci: "success", listError: new Error("GitHub compare 503") });
    runtime.github = github.client;
    const inbound = loadInbound("scenario-b.json");
    const view = await runIncident(runtime, acceptIncident(runtime, inbound).incidentId, inbound, {
      dryRun: false,
      agent: async (request) => sdkResult(request, undefined, undefined, "BRANCH: cursor/fix-jpy-discount-conversion-cfa1"),
    });
    expect(view.state).toBe("ESCALATED");
    expect(view.reasons).toContain("Branch scan failed: GitHub compare 503");
    expect(view.reasons.join(" ")).not.toContain("did not push a fix branch");
    expect(github.pulls).toEqual([]);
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
    expect(view.reasons).toContain(
      "Agent named cursor/fix-missing, which is not a fresh cursor/ branch ahead of ci-fail-test.",
    );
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
