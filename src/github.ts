import { isBranchName } from "./branch.js";
import type { CiConclusion, CiEvidence, DiffFile, DiffStatus, FailedJob } from "./types.js";

export interface AgentDiff {
  files: DiffFile[];
  ci: CiConclusion;
  /** Present when the bounded CI wait expires while the commit is still pending. */
  note?: string;
  /** Commit the diff and the CI wait were both evaluated against. */
  headSha?: string;
}

export interface CiPendingInfo {
  ref: string;
  attempt: number;
  elapsedMs: number;
}

export interface FixPullSpec {
  repoUrl: string;
  /** Incident branch. Never the repository default unless that is the incident. */
  base: string;
  /** Branch the agent pushed. */
  head: string;
  title: string;
  body: string;
  /** When the agent already opened a PR, retarget it instead of creating another. */
  existingPrUrl?: string;
  /**
   * Commit the gates checked. The pull request is opened only when `head`
   * still points at this commit.
   */
  toRef?: string;
}

export interface FixPull {
  url: string;
  number: number;
  base: string;
  action: "created" | "retargeted" | "unchanged";
  /** Set when the open pull request does not point at the commit the gates checked. */
  movedFrom?: string;
  headNow?: string;
}

/** A `cursor/` branch tip. The caller decides which one the agent pushed. */
export interface CursorBranchTip {
  name: string;
  /** ISO-8601 committer date of the tip, author date when committer is missing. */
  committedAt: string;
  /**
   * Commits this branch is strictly ahead of `aheadOf` (`status === "ahead"`
   * and `behind_by === 0`). Zero when the branch is diverged, behind, or missing.
   */
  aheadBy: number;
}

export interface GitHubClient {
  readonly configured: boolean;
  fetchEvidence(repoUrl: string, runId: number): Promise<CiEvidence>;
  loadAgentDiff(input: {
    repoUrl: string;
    /** Three-dot base: incident branch, or the starting SHA for an in-place commit. */
    base: string;
    /** Agent branch (or the incident branch when the agent committed in place). */
    head: string;
    /** When false, sample CI once and do not sleep. Defaults to true. */
    wait?: boolean;
    onCiPending?: (info: CiPendingInfo) => void;
  }): Promise<AgentDiff>;
  ensureFixPull(spec: FixPullSpec): Promise<FixPull>;
  updatePullBody(prUrl: string, body: string): Promise<void>;
  /**
   * `cursor/` branches on the repo, each with its tip date and how far it is
   * strictly ahead of `aheadOf`. A missing ref list is an empty result.
   * A 404 on one branch is skipped. Any other GitHub error throws.
   */
  listCursorBranches(input: { repoUrl: string; aheadOf: string }): Promise<CursorBranchTip[]>;
  /** True when GitHub has the branch. A 404 is false. Other errors throw. */
  branchExists(repoUrl: string, name: string): Promise<boolean>;
  /**
   * Fast-forward `branch` to `toRef`. `force: false`, so GitHub refuses when
   * the branch has moved. Needs contents:write on the token.
   */
  promoteBranch(input: { repoUrl: string; branch: string; toRef: string }): Promise<{ sha: string }>;
}

export interface GitHubOptions {
  ciWaitIntervalMs: number;
  ciWaitTimeoutMs: number;
  /** Test seam. Production sleeps with setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam. Production uses Date.now. A fake clock must advance inside `sleep`. */
  now?: () => number;
  fetchImpl?: typeof fetch;
}

const API = "https://api.github.com";

export function parseRepo(repoUrl: string): { owner: string; repo: string } | undefined {
  const cleaned = repoUrl.trim().replace(/\.git$/, "").replace(/\/$/, "");
  const match = /github\.com[/:]([^/]+)\/([^/]+)$/.exec(cleaned);
  if (!match?.[1] || !match[2]) return undefined;
  return { owner: match[1], repo: match[2] };
}

export function parsePullNumber(prUrl: string): { owner: string; repo: string; number: number } | undefined {
  const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(prUrl);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}

const INTERESTING = /error|FAIL|TS\d{3,}|AssertionError|CONFLICT|eslint/i;
const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function snippetsFromLog(log: string): string[] {
  const lines = log
    .slice(0, 200_000)
    .split("\n")
    .map(cleanLogLine)
    .filter((line) => line.length > 0);
  const hits: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || !INTERESTING.test(line)) continue;
    const previous = lines[index - 1];
    if (previous && /(?:^|\/)(?:src|auth|migrations|infra)\//.test(previous) && !INTERESTING.test(previous)) {
      hits.push(previous.slice(0, 400));
    }
    hits.push(line.slice(0, 400));
  }
  return hits.slice(0, 30);
}

function cleanLogLine(line: string): string {
  return line
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, "")
    .replace(/^##\[(?:error|warning|group|endgroup)\]/, "")
    .replace(ansi, "")
    .trim();
}

function mapStatus(status: string): DiffStatus {
  if (status === "added" || status === "removed" || status === "renamed" || status === "modified") {
    return status;
  }
  return "modified";
}

export function filesFromCompare(payload: unknown): DiffFile[] {
  if (!payload || typeof payload !== "object") return [];
  const files = (payload as { files?: unknown }).files;
  if (!Array.isArray(files)) return [];
  const mapped: DiffFile[] = [];
  for (const file of files) {
    if (!file || typeof file !== "object") continue;
    const row = file as {
      filename?: unknown;
      status?: unknown;
      additions?: unknown;
      deletions?: unknown;
      patch?: unknown;
    };
    if (typeof row.filename !== "string") continue;
    if (row.status === "unchanged") continue;
    mapped.push({
      filename: row.filename,
      status: mapStatus(typeof row.status === "string" ? row.status : "modified"),
      additions: typeof row.additions === "number" ? row.additions : 0,
      deletions: typeof row.deletions === "number" ? row.deletions : 0,
      patch: typeof row.patch === "string" ? row.patch : undefined,
    });
  }
  return mapped;
}

function mapCombinedState(state: string | undefined): CiConclusion {
  if (state === "success") return "success";
  if (state === "pending") return "pending";
  if (state === "failure" || state === "error") return "failure";
  return "unknown";
}

export function createGitHubClient(token: string | undefined, options: GitHubOptions): GitHubClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "release-unblocker",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  async function get(path: string): Promise<Response> {
    return fetchImpl(`${API}${path}`, { headers, signal: AbortSignal.timeout(20_000) });
  }

  async function send(path: string, method: string, body?: unknown): Promise<Response> {
    return fetchImpl(`${API}${path}`, {
      method,
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  }

  return {
    configured: Boolean(token),

    async fetchEvidence(repoUrl, runId) {
      const repo = requireRepo(repoUrl);
      const jobsResponse = await get(`/repos/${repo.owner}/${repo.repo}/actions/runs/${runId}/jobs?per_page=100`);
      if (!jobsResponse.ok) {
        throw new Error(`GitHub jobs ${jobsResponse.status} for run ${runId}`);
      }
      const body = (await jobsResponse.json()) as { jobs?: unknown };
      const failedJobs = parseJobs(body.jobs).filter((job) => job.conclusion === "failure");
      const snippets: string[] = [];
      for (const job of failedJobs) {
        if (job.id === undefined) continue;
        const logs = await get(`/repos/${repo.owner}/${repo.repo}/actions/jobs/${job.id}/logs`);
        if (!logs.ok) continue;
        snippets.push(...snippetsFromLog(await logs.text()));
      }
      return { failedJobs, logSnippets: snippets.slice(0, 30) };
    },

    async loadAgentDiff({ repoUrl, base, head, wait, onCiPending }) {
      const repo = requireRepo(repoUrl);
      const headSha = isCommitSha(head) ? head : await resolveCommitSha(get, repo, head);
      const comparePath = `/repos/${repo.owner}/${repo.repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(headSha)}`;
      const compareResponse = await get(comparePath);
      if (!compareResponse.ok) {
        throw new Error(`GitHub compare ${compareResponse.status} for ${base}...${headSha}`);
      }
      const files = filesFromCompare(await compareResponse.json());
      const ci = await waitForCommitCi({
        get,
        repo,
        ref: headSha,
        wait: wait !== false,
        intervalMs: options.ciWaitIntervalMs,
        timeoutMs: options.ciWaitTimeoutMs,
        sleep,
        now,
        onCiPending,
      });
      return { files, ci: ci.ci, note: ci.note, headSha };
    },

    async ensureFixPull(spec) {
      const repo = requireRepo(spec.repoUrl);
      if (spec.head === spec.base) {
        throw new Error(`Refusing to open a pull request with head and base both ${spec.base}.`);
      }
      if (spec.toRef) {
        const tip = isCommitSha(spec.head) ? spec.head : await resolveCommitSha(get, repo, spec.head);
        if (tip !== spec.toRef) {
          throw new Error(
            `Refusing to open a pull request: ${spec.head} is ${tip}, but the gates checked ${spec.toRef}.`,
          );
        }
      }
      if (spec.existingPrUrl) {
        return finishPull(get, await retargetPull(get, send, spec.existingPrUrl, spec.base), spec.toRef);
      }
      const existing = await findOpenPull(get, repo, spec.head);
      if (existing) return finishPull(get, await retargetPull(get, send, existing.url, spec.base), spec.toRef);
      const created = await send(`/repos/${repo.owner}/${repo.repo}/pulls`, "POST", {
        title: spec.title.slice(0, 240),
        head: spec.head,
        base: spec.base,
        body: spec.body,
      });
      if (created.status === 422) {
        const again = await findOpenPull(get, repo, spec.head);
        if (again) return finishPull(get, await retargetPull(get, send, again.url, spec.base), spec.toRef);
      }
      if (!created.ok) {
        throw new Error(`GitHub pull create ${created.status}${await errorSuffix(created)}`);
      }
      const pull = asPull(await created.json());
      if (!pull) throw new Error("GitHub pull create returned no pull URL");
      if (pull.base !== spec.base) {
        return finishPull(get, await retargetPull(get, send, pull.url, spec.base), spec.toRef);
      }
      return finishPull(get, { ...pull, action: "created" }, spec.toRef);
    },

    async updatePullBody(prUrl, body) {
      const pull = parsePullNumber(prUrl);
      if (!pull) throw new Error(`Not a GitHub pull URL: ${prUrl}`);
      const response = await send(`/repos/${pull.owner}/${pull.repo}/pulls/${pull.number}`, "PATCH", { body });
      if (!response.ok) {
        throw new Error(`GitHub pull update ${response.status}`);
      }
    },

    async listCursorBranches({ repoUrl, aheadOf }) {
      const repo = requireRepo(repoUrl);
      const response = await get(`/repos/${repo.owner}/${repo.repo}/git/matching-refs/heads/cursor/`);
      if (response.status === 404) return [];
      if (!response.ok) {
        throw new Error(`GitHub refs ${response.status}${await errorSuffix(response)}`);
      }
      const refs = cursorRefsFromPayload(await response.json());
      const tips: CursorBranchTip[] = [];
      for (const ref of refs) {
        const committedAt = await readCommitterDate(get, repo, ref.sha);
        if (!committedAt) continue;
        const aheadBy = await readAheadBy(get, repo, aheadOf, ref.name);
        tips.push({ name: ref.name, committedAt, aheadBy });
      }
      return tips;
    },

    async branchExists(repoUrl, name) {
      if (!isBranchName(name)) return false;
      const repo = requireRepo(repoUrl);
      const response = await get(`/repos/${repo.owner}/${repo.repo}/branches/${encodeURIComponent(name)}`);
      if (response.status === 404) return false;
      if (!response.ok) {
        throw new Error(`GitHub branch ${response.status} for ${name}`);
      }
      return true;
    },

    async promoteBranch({ repoUrl, branch, toRef }) {
      const repo = requireRepo(repoUrl);
      const sha = isCommitSha(toRef) ? toRef : await resolveCommitSha(get, repo, toRef);
      if (!isCommitSha(sha)) {
        throw new Error(`GitHub did not resolve ${toRef} to a commit.`);
      }
      const ref = branch.split("/").map((part) => encodeURIComponent(part)).join("/");
      const response = await send(`/repos/${repo.owner}/${repo.repo}/git/refs/heads/${ref}`, "PATCH", {
        sha,
        force: false,
      });
      if (!response.ok) {
        throw new Error(`GitHub fast-forward ${response.status}${await errorSuffix(response)}`);
      }
      return { sha };
    },
  };
}

function cursorRefsFromPayload(payload: unknown): Array<{ name: string; sha: string }> {
  if (!Array.isArray(payload)) return [];
  const refs: Array<{ name: string; sha: string }> = [];
  for (const item of payload) {
    if (!item || typeof item !== "object") continue;
    const row = item as { ref?: unknown; object?: { sha?: unknown; type?: unknown } };
    if (typeof row.ref !== "string" || !row.ref.startsWith("refs/heads/cursor/")) continue;
    const name = row.ref.slice("refs/heads/".length);
    if (!isBranchName(name)) continue;
    const sha = row.object?.sha;
    const type = row.object?.type;
    if (typeof sha !== "string" || sha.length === 0) continue;
    if (type !== undefined && type !== "commit") continue;
    refs.push({ name, sha });
  }
  return refs;
}

async function readCommitterDate(
  get: (path: string) => Promise<Response>,
  repo: { owner: string; repo: string },
  sha: string,
): Promise<string | undefined> {
  const response = await get(`/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(sha)}`);
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new Error(`GitHub commit ${response.status} for ${sha}${await errorSuffix(response)}`);
  }
  const body = (await response.json()) as {
    commit?: { committer?: { date?: unknown }; author?: { date?: unknown } };
  };
  const committer = body.commit?.committer?.date;
  const author = body.commit?.author?.date;
  if (typeof committer === "string" && committer) return committer;
  if (typeof author === "string" && author) return author;
  return undefined;
}

async function readAheadBy(
  get: (path: string) => Promise<Response>,
  repo: { owner: string; repo: string },
  base: string,
  head: string,
): Promise<number> {
  const path = `/repos/${repo.owner}/${repo.repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  const response = await get(path);
  if (response.status === 404) return 0;
  if (!response.ok) {
    throw new Error(`GitHub compare ${response.status} for ${base}...${head}${await errorSuffix(response)}`);
  }
  const body = (await response.json()) as { status?: unknown; ahead_by?: unknown; behind_by?: unknown };
  // "diverged" can be 2 ahead and 1 behind. That is not a clean fix on the incident branch.
  if (body.status !== "ahead" || body.behind_by !== 0) return 0;
  return typeof body.ahead_by === "number" && body.ahead_by > 0 ? body.ahead_by : 0;
}

function requireRepo(repoUrl: string): { owner: string; repo: string } {
  const repo = parseRepo(repoUrl);
  if (!repo) throw new Error(`Cannot parse GitHub repo from ${repoUrl}`);
  return repo;
}

function parseJobs(value: unknown): Array<FailedJob & { id?: number }> {
  if (!Array.isArray(value)) return [];
  const jobs: Array<FailedJob & { id?: number }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const job = item as { id?: unknown; name?: unknown; conclusion?: unknown; steps?: unknown };
    if (typeof job.name !== "string") continue;
    const steps = Array.isArray(job.steps)
      ? job.steps.flatMap((step) => {
          if (!step || typeof step !== "object") return [];
          const row = step as { name?: unknown; conclusion?: unknown };
          if (typeof row.name !== "string") return [];
          return [{ name: row.name, conclusion: typeof row.conclusion === "string" ? row.conclusion : null }];
        })
      : [];
    jobs.push({
      id: typeof job.id === "number" ? job.id : undefined,
      name: job.name,
      conclusion: typeof job.conclusion === "string" ? job.conclusion : null,
      steps,
    });
  }
  return jobs;
}

type CiProbe = CiConclusion | "none";

const FAILURE_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);

function isCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref);
}

async function resolveCommitSha(
  get: (path: string) => Promise<Response>,
  repo: { owner: string; repo: string },
  ref: string,
): Promise<string> {
  const response = await get(`/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(ref)}`);
  if (!response.ok) {
    throw new Error(`GitHub commit ${response.status} for ${ref}${await errorSuffix(response)}`);
  }
  const body = (await response.json()) as { sha?: unknown };
  if (typeof body.sha !== "string" || !body.sha) {
    throw new Error(`GitHub commit for ${ref} returned no sha`);
  }
  return body.sha;
}

/**
 * Check runs are what GitHub Actions reports. The combined status API stays
 * pending (often with total_count 0) when a repo has no commit statuses, so
 * a green check run wins. Empty results stay pending until Actions registers.
 */
export function combineCiSignals(checks: CiProbe, status: CiProbe): CiConclusion {
  if (checks !== "none") return checks;
  if (status === "success" || status === "failure" || status === "pending" || status === "unknown") return status;
  return "pending";
}

export function conclusionFromCheckRuns(payload: unknown): CiProbe {
  if (!payload || typeof payload !== "object") return "none";
  const runs = (payload as { check_runs?: unknown }).check_runs;
  if (!Array.isArray(runs) || runs.length === 0) return "none";
  let sawSuccess = false;
  for (const run of runs) {
    if (!run || typeof run !== "object") return "pending";
    const row = run as { status?: unknown; conclusion?: unknown };
    const status = typeof row.status === "string" ? row.status : "";
    if (status !== "completed") return "pending";
    const conclusion = typeof row.conclusion === "string" ? row.conclusion : "";
    if (FAILURE_CONCLUSIONS.has(conclusion)) return "failure";
    if (conclusion === "success") sawSuccess = true;
  }
  return sawSuccess ? "success" : "unknown";
}

export function conclusionFromCombined(payload: unknown): CiProbe {
  if (!payload || typeof payload !== "object") return "none";
  const body = payload as { state?: unknown; total_count?: unknown };
  if (body.total_count === 0) return "none";
  const state = typeof body.state === "string" ? body.state : undefined;
  if (!state || state === "pending") return body.total_count === undefined ? "none" : "pending";
  return mapCombinedState(state);
}

async function readCommitCi(
  get: (path: string) => Promise<Response>,
  repo: { owner: string; repo: string },
  ref: string,
): Promise<CiConclusion> {
  try {
    const encoded = encodeURIComponent(ref);
    const [checksResponse, statusResponse] = await Promise.all([
      get(`/repos/${repo.owner}/${repo.repo}/commits/${encoded}/check-runs?per_page=100`),
      get(`/repos/${repo.owner}/${repo.repo}/commits/${encoded}/status`),
    ]);
    const checks = checksResponse.ok ? conclusionFromCheckRuns(await checksResponse.json()) : "none";
    const status = statusResponse.ok ? conclusionFromCombined(await statusResponse.json()) : "none";
    const combined = combineCiSignals(checks, status);
    if (combined === "unknown" && !checksResponse.ok && !statusResponse.ok) return "pending";
    return combined;
  } catch {
    return "pending";
  }
}

async function waitForCommitCi(input: {
  get: (path: string) => Promise<Response>;
  repo: { owner: string; repo: string };
  ref: string;
  wait: boolean;
  intervalMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  onCiPending?: (info: CiPendingInfo) => void;
}): Promise<{ ci: CiConclusion; note?: string }> {
  const started = input.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const ci = await readCommitCi(input.get, input.repo, input.ref);
    const elapsed = input.now() - started;
    if (ci !== "pending") return { ci };
    const timedOut = elapsed >= input.timeoutMs;
    // interval 0 is the test/mock seam: one sample, no sleep.
    if (!input.wait || input.intervalMs <= 0 || timedOut) {
      if (input.wait && timedOut) {
        const seconds = Math.round(input.timeoutMs / 1000);
        return { ci: "pending", note: `CI did not finish within ${seconds}s` };
      }
      return { ci };
    }
    input.onCiPending?.({ ref: input.ref, attempt, elapsedMs: elapsed });
    const delay = Math.min(input.intervalMs, input.timeoutMs - elapsed);
    await input.sleep(delay);
  }
}

interface PullRef {
  url: string;
  number: number;
  base: string;
  headSha?: string;
}

function asPull(value: unknown): PullRef | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as { html_url?: unknown; number?: unknown; base?: { ref?: unknown }; head?: { sha?: unknown } };
  if (typeof row.html_url !== "string" || typeof row.number !== "number") return undefined;
  return {
    url: row.html_url,
    number: row.number,
    base: typeof row.base?.ref === "string" ? row.base.ref : "",
    headSha: typeof row.head?.sha === "string" ? row.head.sha : undefined,
  };
}

async function finishPull(
  get: (path: string) => Promise<Response>,
  pull: FixPull,
  expected: string | undefined,
): Promise<FixPull> {
  if (!expected) return pull;
  const parsed = parsePullNumber(pull.url);
  if (!parsed) return { ...pull, movedFrom: expected, headNow: "unknown" };
  let response: Response;
  try {
    response = await get(`/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`);
  } catch {
    return { ...pull, movedFrom: expected, headNow: "unknown" };
  }
  if (!response.ok) return { ...pull, movedFrom: expected, headNow: "unknown" };
  let current: PullRef | undefined;
  try {
    current = asPull(await response.json());
  } catch {
    return { ...pull, movedFrom: expected, headNow: "unknown" };
  }
  const headNow = current?.headSha ?? "unknown";
  if (headNow !== expected) return { ...pull, movedFrom: expected, headNow };
  return pull;
}

async function findOpenPull(
  get: (path: string) => Promise<Response>,
  repo: { owner: string; repo: string },
  head: string,
): Promise<PullRef | undefined> {
  const response = await get(
    `/repos/${repo.owner}/${repo.repo}/pulls?state=open&per_page=20&head=${encodeURIComponent(`${repo.owner}:${head}`)}`,
  );
  if (!response.ok) return undefined;
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body)) return undefined;
  return body.map(asPull).find((pull): pull is PullRef => Boolean(pull));
}

async function retargetPull(
  get: (path: string) => Promise<Response>,
  send: (path: string, method: string, body?: unknown) => Promise<Response>,
  prUrl: string,
  base: string,
): Promise<FixPull> {
  const parsed = parsePullNumber(prUrl);
  if (!parsed) throw new Error(`Not a GitHub pull URL: ${prUrl}`);
  const path = `/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`;
  const currentResponse = await get(path);
  if (!currentResponse.ok) {
    throw new Error(`GitHub pull read ${currentResponse.status}`);
  }
  const current = asPull(await currentResponse.json());
  if (!current) throw new Error(`GitHub pull ${parsed.number} returned no URL`);
  if (current.base === base) return { ...current, action: "unchanged" };
  const patched = await send(path, "PATCH", { base });
  if (!patched.ok) {
    throw new Error(`GitHub pull retarget ${patched.status}${await errorSuffix(patched)}`);
  }
  const updated = asPull(await patched.json()) ?? { ...current, base };
  return { ...updated, action: "retargeted" };
}

async function errorSuffix(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    return text ? `: ${text.slice(0, 240)}` : "";
  } catch {
    return "";
  }
}
