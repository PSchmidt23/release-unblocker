import { describe, expect, it } from "vitest";
import { createGitHubClient, type FixPullSpec } from "../src/github.js";

const REPO = "https://github.com/PSchmidt23/demo-commercial-app";
const TIP = "a".repeat(40);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function clockedClient(input: {
  intervalMs: number;
  timeoutMs: number;
  routes: (url: string, init?: RequestInit) => Response;
}) {
  const clock = { time: 0 };
  const sleeps: number[] = [];
  const calls: string[] = [];
  const github = createGitHubClient("token", {
    ciWaitIntervalMs: input.intervalMs,
    ciWaitTimeoutMs: input.timeoutMs,
    now: () => clock.time,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.time += ms;
    },
    fetchImpl: async (url, init) => {
      const href = String(url);
      calls.push(`${init?.method ?? "GET"} ${href}`);
      return input.routes(href, init);
    },
  });
  return { github, sleeps, calls, clock };
}

function diffRoutes(ci: (poll: number) => { checks: unknown; status: unknown }): (url: string, init?: RequestInit) => Response {
  let polls = 0;
  return (url) => {
    if (url.includes("/compare/")) {
      return json({
        files: [{ filename: "src/proposals/calculator.ts", status: "modified", additions: 1, deletions: 1 }],
      });
    }
    if (url.includes("/commits/cursor%2Ffix") && !url.includes("check-runs") && !url.includes("/status")) {
      return json({ sha: TIP });
    }
    if (url.includes("/check-runs") || url.endsWith("/status")) {
      if (url.includes("/check-runs")) polls += 1;
      const sample = ci(polls);
      if (url.includes("/check-runs")) return json(sample.checks);
      return json(sample.status);
    }
    return json({ message: "missing" }, 404);
  };
}

describe("CI wait", () => {
  it("polls check runs until the fix commit is not pending, without wall-clock sleep", async () => {
    const pending: number[] = [];
    const { github, sleeps } = clockedClient({
      intervalMs: 10_000,
      timeoutMs: 50_000,
      routes: diffRoutes((poll) => ({
        checks: {
          check_runs: [{ status: poll < 3 ? "in_progress" : "completed", conclusion: poll < 3 ? null : "success" }],
        },
        status: { state: "pending", total_count: 0, statuses: [] },
      })),
    });
    const started = Date.now();
    const diff = await github.loadAgentDiff({
      repoUrl: REPO,
      base: "ci-fail-test",
      head: "cursor/fix",
      onCiPending: (info) => pending.push(info.elapsedMs),
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(diff.ci).toBe("success");
    expect(diff.note).toBeUndefined();
    expect(sleeps).toEqual([10_000, 10_000]);
    expect(pending).toEqual([0, 10_000]);
    expect(diff.files.map((file) => file.filename)).toEqual(["src/proposals/calculator.ts"]);
  });

  it("prefers a green check run over an empty combined status", async () => {
    const { github, sleeps, calls } = clockedClient({
      intervalMs: 10_000,
      timeoutMs: 30_000,
      routes: diffRoutes(() => ({
        checks: { check_runs: [{ status: "completed", conclusion: "success" }] },
        status: { state: "pending", total_count: 0, statuses: [] },
      })),
    });
    const diff = await github.loadAgentDiff({ repoUrl: REPO, base: "ci-fail-test", head: "cursor/fix" });
    expect(diff.ci).toBe("success");
    expect(sleeps).toEqual([]);
    expect(calls.some((call) => call.includes(`/compare/ci-fail-test...${TIP}`))).toBe(true);
    expect(calls.some((call) => call.includes("/compare/main"))).toBe(false);
    expect(calls.some((call) => call.includes(`/commits/${TIP}/check-runs`))).toBe(true);
  });

  it("uses combined status when the commit has no check runs", async () => {
    const { github } = clockedClient({
      intervalMs: 10_000,
      timeoutMs: 30_000,
      routes: diffRoutes(() => ({
        checks: { total_count: 0, check_runs: [] },
        status: { state: "failure", total_count: 1, statuses: [{ state: "failure" }] },
      })),
    });
    const diff = await github.loadAgentDiff({ repoUrl: REPO, base: "ci-fail-test", head: "cursor/fix" });
    expect(diff.ci).toBe("failure");
  });

  it("fails closed with the timeout sentence and does not sleep past the deadline", async () => {
    const { github, sleeps } = clockedClient({
      intervalMs: 10_000,
      timeoutMs: 30_000,
      routes: diffRoutes(() => ({
        checks: { check_runs: [{ status: "queued", conclusion: null }] },
        status: { state: "pending", total_count: 1, statuses: [] },
      })),
    });
    const started = Date.now();
    const diff = await github.loadAgentDiff({ repoUrl: REPO, base: "ci-fail-test", head: "cursor/fix" });
    expect(Date.now() - started).toBeLessThan(500);
    expect(diff.ci).toBe("pending");
    expect(diff.note).toBe("CI did not finish within 30s");
    expect(sleeps).toEqual([10_000, 10_000, 10_000]);
  });

  it("does not sleep when the interval is 0", async () => {
    const { github, sleeps } = clockedClient({
      intervalMs: 0,
      timeoutMs: 300_000,
      routes: diffRoutes(() => ({
        checks: { check_runs: [{ status: "in_progress", conclusion: null }] },
        status: { state: "pending", total_count: 0 },
      })),
    });
    const started = Date.now();
    const diff = await github.loadAgentDiff({ repoUrl: REPO, base: "ci-fail-test", head: "cursor/fix" });
    expect(Date.now() - started).toBeLessThan(500);
    expect(sleeps).toEqual([]);
    expect(diff.ci).toBe("pending");
    expect(diff.note).toBeUndefined();
  });
});

describe("fix pull base", () => {
  it("creates the pull against the incident branch", async () => {
    const bodies: unknown[] = [];
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url, init) => {
        if (url.includes("/pulls?") && (init?.method ?? "GET") === "GET") return json([]);
        if (url.endsWith("/pulls") && init?.method === "POST") {
          bodies.push(JSON.parse(String(init.body)));
          return json({
            html_url: "https://github.com/PSchmidt23/demo-commercial-app/pull/7",
            number: 7,
            base: { ref: "ci-fail-test" },
          });
        }
        return json({ message: "missing" }, 404);
      },
    });
    const spec: FixPullSpec = {
      repoUrl: REPO,
      base: "ci-fail-test",
      head: "cursor/fix-quote-rounding",
      title: "Discount the rounded quote-currency subtotal",
      body: "base is the failing branch",
    };
    const pull = await github.ensureFixPull(spec);
    expect(pull).toMatchObject({ number: 7, base: "ci-fail-test", action: "created" });
    expect(bodies[0]).toMatchObject({ base: "ci-fail-test", head: "cursor/fix-quote-rounding" });
  });

  it("retargets a pull that was opened against main", async () => {
    const patches: unknown[] = [];
    const { github, calls } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url, init) => {
        if (url.endsWith("/pulls/2") && (init?.method ?? "GET") === "GET") {
          return json({
            html_url: "https://github.com/PSchmidt23/demo-commercial-app/pull/2",
            number: 2,
            base: { ref: "main" },
          });
        }
        if (url.endsWith("/pulls/2") && init?.method === "PATCH") {
          patches.push(JSON.parse(String(init.body)));
          return json({
            html_url: "https://github.com/PSchmidt23/demo-commercial-app/pull/2",
            number: 2,
            base: { ref: "ci-fail-test" },
          });
        }
        return json({ message: "missing" }, 404);
      },
    });
    const pull = await github.ensureFixPull({
      repoUrl: REPO,
      base: "ci-fail-test",
      head: "cursor/fix-quote-rounding",
      title: "fix",
      body: "retarget",
      existingPrUrl: "https://github.com/PSchmidt23/demo-commercial-app/pull/2",
    });
    expect(pull).toMatchObject({ number: 2, base: "ci-fail-test", action: "retargeted" });
    expect(patches).toEqual([{ base: "ci-fail-test" }]);
    expect(calls.some((call) => call.includes("/pulls?"))).toBe(false);
  });

  it("leaves a pull alone when its base is already the incident branch", async () => {
    const { github, calls } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url) => {
        if (url.endsWith("/pulls/2")) {
          return json({
            html_url: "https://github.com/PSchmidt23/demo-commercial-app/pull/2",
            number: 2,
            base: { ref: "ci-fail-test" },
          });
        }
        return json({ message: "missing" }, 404);
      },
    });
    const pull = await github.ensureFixPull({
      repoUrl: REPO,
      base: "ci-fail-test",
      head: "cursor/fix-quote-rounding",
      title: "fix",
      body: "same",
      existingPrUrl: "https://github.com/PSchmidt23/demo-commercial-app/pull/2",
    });
    expect(pull.action).toBe("unchanged");
    expect(calls.some((call) => call.startsWith("PATCH"))).toBe(false);
  });
});

describe("cursor branch scan", () => {
  const TIP = "b".repeat(40);
  const OLD = "c".repeat(40);

  it("reads cursor tips, committer dates, and how far each branch is ahead", async () => {
    const { github, calls } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url) => {
        if (url.includes("/git/matching-refs/heads/cursor/")) {
          return json([
            { ref: "refs/heads/cursor/fix-jpy", object: { type: "commit", sha: TIP } },
            { ref: "refs/heads/cursor/old", object: { type: "commit", sha: OLD } },
            { ref: "refs/heads/main", object: { type: "commit", sha: TIP } },
            { ref: "refs/heads/cursor/not-a-commit", object: { type: "tag", sha: TIP } },
          ]);
        }
        if (url.endsWith(`/commits/${TIP}`)) {
          return json({ sha: TIP, commit: { committer: { date: "2099-01-01T00:00:00Z" }, author: { date: "2000-01-01T00:00:00Z" } } });
        }
        if (url.endsWith(`/commits/${OLD}`)) {
          return json({ sha: OLD, commit: { author: { date: "2001-01-01T00:00:00Z" } } });
        }
        if (url.includes("/compare/ci-fail-test...cursor%2Ffix-jpy")) {
          return json({ status: "ahead", ahead_by: 1, behind_by: 0 });
        }
        if (url.includes("/compare/ci-fail-test...cursor%2Fold")) {
          return json({ status: "identical", ahead_by: 0, behind_by: 0 });
        }
        return json({ message: "missing" }, 404);
      },
    });
    const tips = await github.listCursorBranches({ repoUrl: REPO, aheadOf: "ci-fail-test" });
    expect(tips).toEqual([
      { name: "cursor/fix-jpy", committedAt: "2099-01-01T00:00:00Z", aheadBy: 1 },
      { name: "cursor/old", committedAt: "2001-01-01T00:00:00Z", aheadBy: 0 },
    ]);
    expect(calls.some((call) => call.includes("/git/matching-refs/heads/cursor/"))).toBe(true);
  });

  it("does not treat a diverged branch as ahead", async () => {
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url) => {
        if (url.includes("/git/matching-refs/heads/cursor/")) {
          return json([{ ref: "refs/heads/cursor/diverged", object: { type: "commit", sha: TIP } }]);
        }
        if (url.endsWith(`/commits/${TIP}`)) {
          return json({ sha: TIP, commit: { committer: { date: "2099-01-01T00:00:00Z" } } });
        }
        if (url.includes("/compare/")) {
          return json({ status: "diverged", ahead_by: 2, behind_by: 1 });
        }
        return json({ message: "missing" }, 404);
      },
    });
    const tips = await github.listCursorBranches({ repoUrl: REPO, aheadOf: "ci-fail-test" });
    expect(tips).toEqual([{ name: "cursor/diverged", committedAt: "2099-01-01T00:00:00Z", aheadBy: 0 }]);
  });

  it("throws on a compare error other than 404", async () => {
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url) => {
        if (url.includes("/git/matching-refs/heads/cursor/")) {
          return json([{ ref: "refs/heads/cursor/fix-jpy", object: { type: "commit", sha: TIP } }]);
        }
        if (url.endsWith(`/commits/${TIP}`)) {
          return json({ sha: TIP, commit: { committer: { date: "2099-01-01T00:00:00Z" } } });
        }
        if (url.includes("/compare/")) return json({ message: "unavailable" }, 503);
        return json({ message: "missing" }, 404);
      },
    });
    await expect(github.listCursorBranches({ repoUrl: REPO, aheadOf: "ci-fail-test" })).rejects.toThrow(/GitHub compare 503/);
  });

  it("throws when the commit lookup is forbidden", async () => {
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url) => {
        if (url.includes("/git/matching-refs/heads/cursor/")) {
          return json([{ ref: "refs/heads/cursor/fix-jpy", object: { type: "commit", sha: TIP } }]);
        }
        if (url.includes("/commits/")) return json({ message: "forbidden" }, 403);
        return json({ message: "missing" }, 404);
      },
    });
    await expect(github.listCursorBranches({ repoUrl: REPO, aheadOf: "ci-fail-test" })).rejects.toThrow(/GitHub commit 403/);
  });

  it("treats a missing ref list as no cursor branches", async () => {
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: () => json({ message: "not found" }, 404),
    });
    await expect(github.listCursorBranches({ repoUrl: REPO, aheadOf: "ci-fail-test" })).resolves.toEqual([]);
  });

  it("confirms a branch exists and rejects a name that is not a ref", async () => {
    const { github, calls } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url) => {
        if (url.includes("/branches/cursor%2Ffix-jpy")) return json({ name: "cursor/fix-jpy" });
        return json({ message: "missing" }, 404);
      },
    });
    await expect(github.branchExists(REPO, "cursor/fix-jpy")).resolves.toBe(true);
    await expect(github.branchExists(REPO, "cursor/missing")).resolves.toBe(false);
    await expect(github.branchExists(REPO, "cursor/../../etc")).resolves.toBe(false);
    expect(calls.some((call) => call.includes(".."))).toBe(false);
    expect(calls.some((call) => call.includes("/branches/cursor%2Ffix-jpy"))).toBe(true);
  });

  it("fast-forwards with force left off", async () => {
    const sha = "d".repeat(40);
    const bodies: unknown[] = [];
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url, init) => {
        if (url.includes("/commits/cursor%2Ffix-lint-type")) return json({ sha });
        if (url.includes("/git/refs/heads/ci-fail-lint-type") && init?.method === "PATCH") {
          bodies.push(JSON.parse(String(init.body)));
          return json({ ref: "refs/heads/ci-fail-lint-type", object: { sha } });
        }
        return json({ message: "missing" }, 404);
      },
    });
    const moved = await github.promoteBranch({
      repoUrl: REPO,
      branch: "ci-fail-lint-type",
      toRef: "cursor/fix-lint-type",
    });
    expect(moved.sha).toBe(sha);
    expect(bodies).toEqual([{ sha, force: false }]);
  });

  it.each([403, 422])("throws when the fast-forward is refused with %s", async (status) => {
    const sha = "d".repeat(40);
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url, init) => {
        if (url.includes("/commits/cursor%2Ffix-lint-type")) return json({ sha });
        if (init?.method === "PATCH") return json({ message: "refused" }, status);
        return json({ message: "missing" }, 404);
      },
    });
    await expect(github.promoteBranch({
      repoUrl: REPO,
      branch: "ci-fail-lint-type",
      toRef: "cursor/fix-lint-type",
    })).rejects.toThrow(new RegExp(`GitHub fast-forward ${status}`));
  });

  it("includes the status when a commit lookup fails", async () => {
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: () => json({ message: "missing" }, 404),
    });
    await expect(github.promoteBranch({
      repoUrl: REPO,
      branch: "ci-fail-lint-type",
      toRef: "cursor/missing",
    })).rejects.toThrow(/GitHub commit 404/);
  });
});

describe("gated commit", () => {
  const gated = "a".repeat(40);
  const moved = "b".repeat(40);

  it("keeps the commit CI waited on when the branch tip moves during the wait", async () => {
    let branchReads = 0;
    const patches: unknown[] = [];
    const pulls: string[] = [];
    const compares: string[] = [];
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url, init) => {
        if (url.includes("/compare/")) {
          compares.push(url);
          return json({ files: [{ filename: "src/pricing/currency.ts", status: "modified", additions: 1, deletions: 1 }] });
        }
        if (url.includes("/commits/cursor%2Ffix") && !url.includes("check-runs") && !url.includes("/status")) {
          branchReads += 1;
          return json({ sha: branchReads === 1 ? gated : moved });
        }
        if (url.includes("/check-runs")) {
          return json({ check_runs: [{ status: "completed", conclusion: "success" }] });
        }
        if (url.endsWith("/status")) return json({ state: "pending", total_count: 0, statuses: [] });
        if (url.includes("/git/refs/heads/") && init?.method === "PATCH") {
          patches.push(JSON.parse(String(init.body)));
          return json({ object: { sha: gated } });
        }
        if (url.endsWith("/pulls") && init?.method === "POST") {
          pulls.push(String(init.body));
          return json({ html_url: "https://github.com/PSchmidt23/demo-commercial-app/pull/8", number: 8, base: { ref: "ci-fail-lint-type" } });
        }
        return json({ message: "missing" }, 404);
      },
    });
    const diff = await github.loadAgentDiff({ repoUrl: REPO, base: "ci-fail-lint-type", head: "cursor/fix" });
    expect(diff.headSha).toBe(gated);
    expect(branchReads).toBe(1);
    expect(compares.some((url) => url.includes(`${"ci-fail-lint-type"}...${gated}`))).toBe(true);
    const promoted = await github.promoteBranch({
      repoUrl: REPO,
      branch: "ci-fail-lint-type",
      toRef: diff.headSha ?? "",
    });
    expect(promoted.sha).toBe(gated);
    expect(patches).toEqual([{ sha: gated, force: false }]);
    expect(patches).not.toContainEqual({ sha: moved, force: false });
    await expect(github.ensureFixPull({
      repoUrl: REPO,
      base: "ci-fail-lint-type",
      head: "cursor/fix",
      title: "fix",
      body: "checked commit",
      toRef: diff.headSha,
    })).rejects.toThrow(new RegExp(`gates checked ${gated}`));
    expect(pulls).toEqual([]);
  });

  it("leaves a pull request open when its head is no longer the gated commit", async () => {
    const posts: unknown[] = [];
    const { github } = clockedClient({
      intervalMs: 0,
      timeoutMs: 0,
      routes: (url, init) => {
        if (url.includes("/commits/cursor%2Ffix") && !url.includes("check-runs") && !url.includes("/status")) {
          return json({ sha: gated });
        }
        if (url.includes("/pulls?") && (init?.method ?? "GET") === "GET") return json([]);
        if (url.endsWith("/pulls") && init?.method === "POST") {
          posts.push(JSON.parse(String(init.body)));
          return json({
            html_url: "https://github.com/PSchmidt23/demo-commercial-app/pull/8",
            number: 8,
            base: { ref: "ci-fail-test" },
            head: { sha: gated },
          });
        }
        if (url.endsWith("/pulls/8")) {
          return json({
            html_url: "https://github.com/PSchmidt23/demo-commercial-app/pull/8",
            number: 8,
            base: { ref: "ci-fail-test" },
            head: { sha: moved },
          });
        }
        return json({ message: "missing" }, 404);
      },
    });
    const opened = await github.ensureFixPull({
      repoUrl: REPO,
      base: "ci-fail-test",
      head: "cursor/fix",
      title: "fix",
      body: "opened",
      toRef: gated,
    });
    expect(posts).toHaveLength(1);
    expect(opened.url).toBe("https://github.com/PSchmidt23/demo-commercial-app/pull/8");
    expect(opened.movedFrom).toBe(gated);
    expect(opened.headNow).toBe(moved);
  });
});
