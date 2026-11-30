/**
 * Trigger → classify → agent → gates → outcome.
 * This file is the walkthrough. It does not import @cursor/sdk.
 */
import type { AppConfig } from "./config.js";
import { classify, emptyEvidence } from "./classifier.js";
import { buildDiagnosisPrompt, buildFixPrompt, buildShrinkPrompt } from "./prompt.js";
import { canAskForSmallerDiff, evaluateGates, failedReasons } from "./gates.js";
import { selectFixBranch, type ScannedBranch } from "./branch.js";
import { runReleaseAgent } from "./agent.js";
import type { AgentClient, AgentHooks, AgentRequest } from "./agent-request.js";
import { summarizeIncident, summaryToMarkdown } from "./summarize.js";
import { IncidentMachine } from "./state.js";
import { nowIso, type AuditLog } from "./audit.js";
import { dedupeKeys, IdempotencyStore, newIncidentId } from "./idempotency.js";
import { agentDetail, findIncident } from "./incidents.js";
import type { CiPendingInfo, GitHubClient } from "./github.js";
import type { EventHub } from "./hub.js";
import {
  isTerminal,
  type AgentResult,
  type AuditRecord,
  type BranchSource,
  type CiEvidence,
  type Classification,
  type ClassifyInput,
  type GateInput,
  type GateReport,
  type IncidentState,
  type IncidentSummary,
  type IncidentView,
  type InboundIncident,
} from "./types.js";

export interface Runtime {
  config: AppConfig;
  audit: AuditLog;
  idempotency: IdempotencyStore;
  github: GitHubClient;
  hub: EventHub;
}

export interface RunOptions {
  dryRun: boolean;
  mockBehavior?: AgentRequest["mockBehavior"];
  agent?: typeof runReleaseAgent;
  /** Injected SDK client. Ignored on the dry-run path. */
  client?: AgentClient;
}

export function createRuntime(config: AppConfig, github: GitHubClient, audit: AuditLog, hub: EventHub): Runtime {
  return {
    config,
    audit,
    idempotency: new IdempotencyStore(audit.readAll()),
    github,
    hub,
  };
}

export function acceptIncident(runtime: Runtime, inbound: InboundIncident): { duplicate: boolean; incidentId: string } {
  const resolved = withRepo(runtime, inbound);
  const keys = dedupeKeys(resolved);
  const existing = runtime.idempotency.find(keys);
  if (existing) return { duplicate: true, incidentId: existing };
  const incidentId = newIncidentId();
  append(runtime, {
    v: 1,
    ts: nowIso(),
    incidentId,
    state: "RECEIVED",
    type: "transition",
    dedupeKeys: keys,
    detail: {
      source: resolved.kind,
      title: resolved.title,
      repoUrl: resolved.repoUrl,
      branch: resolved.branch,
      sha: resolved.sha,
      runId: resolved.runId,
      findingId: resolved.finding?.id,
      ...(resolved.rerunNonce ? { rerunNonce: resolved.rerunNonce } : {}),
    },
  });
  runtime.idempotency.remember(keys, incidentId);
  return { duplicate: false, incidentId };
}

export async function runIncident(
  runtime: Runtime,
  incidentId: string,
  inbound: InboundIncident,
  options: RunOptions,
): Promise<IncidentView> {
  const resolved = withRepo(runtime, inbound);
  const machine = new IncidentMachine("RECEIVED");
  const agent = options.agent ?? runReleaseAgent;

  const move = (to: IncidentState, detail?: Record<string, unknown>): void => {
    machine.transition(to);
    append(runtime, {
      v: 1,
      ts: nowIso(),
      incidentId,
      state: to,
      type: "transition",
      detail,
    });
    console.log(`[release-unblocker] ${incidentId} ${to}`);
  };

  const hooks = (): AgentHooks => ({
    onStream(event) {
      append(runtime, {
        v: 1,
        ts: nowIso(),
        incidentId,
        state: machine.state,
        type: "agent_event",
        detail: { kind: event.kind, text: event.text },
      });
    },
  });

  try {
    const { evidence, evidenceNote } = await loadEvidence(runtime, resolved);
    const classifyInput: ClassifyInput = {
      source: resolved.kind,
      repoUrl: resolved.repoUrl,
      branch: resolved.branch,
      sha: resolved.sha,
      workflowName: resolved.workflowName,
      evidence,
      finding: resolved.finding,
    };
    const classification = classify(classifyInput);
    move("CLASSIFIED", {
      classification,
      evidenceNote,
      source: resolved.kind,
      title: resolved.title,
      repoUrl: resolved.repoUrl,
      branch: resolved.branch,
      sha: resolved.sha,
    });

    // Cursor cloud agent.send rejects a bare commit SHA as startingRef
    // ([validation_error] [invalid_argument]: create succeeds, send fails).
    // A branch name works. The SHA stays in the audit log and agent metadata
    // so the verdict is still tied to that commit.
    const namedBranch = resolved.branch === "unknown" ? undefined : resolved.branch;
    const startingRef = namedBranch ?? resolved.sha;
    if (!startingRef || startingRef === "unknown") {
      throw new Error("No branch or SHA to start the agent from.");
    }

    const writing = classification.policy !== "escalate_human";
    const mode = writing ? "agent" : "plan";
    const baseRequest: Omit<AgentRequest, "prompt" | "attempt" | "idempotencyKey" | "resumeAgentId"> = {
      incidentId,
      dryRun: options.dryRun,
      apiKey: runtime.config.cursorApiKey,
      modelId: runtime.config.cursorModel,
      mode,
      repoUrl: resolved.repoUrl,
      startingRef,
      startingSha: resolved.sha,
      branchName: resolved.branch,
      // @cursor/sdk 1.5.0 has no PR base field. autoCreatePR would open against
      // the default branch, so the orchestrator opens or retargets the pull.
      // The agent always pushes its own branch. Promotion happens after the gates.
      autoCreatePR: false,
      workOnCurrentBranch: false,
      category: classification.category,
      mockBehavior: options.mockBehavior,
      streamDelayMs: runtime.config.mockStreamDelayMs,
    };

    const launch = (attempt: number, prompt: string, resumeAgentId?: string) => {
      const request: AgentRequest = {
        ...baseRequest,
        attempt,
        prompt,
        resumeAgentId,
        idempotencyKey: `ru:${incidentId}:${attempt}`,
      };
      return agent(request, hooks(), options.client);
    };

    const emit = (text: string): void => {
      append(runtime, {
        v: 1,
        ts: nowIso(),
        incidentId,
        state: machine.state,
        type: "agent_event",
        detail: { kind: "status", text },
      });
    };

    let attempt = 1;
    // Captured before the launch. A cursor/ tip committed after this, and
    // ahead of the incident branch, is the agent's push when the SDK omits it.
    const runStartedAt = nowIso();
    move("AGENT_RUNNING", { attempt, mode, dryRun: options.dryRun, startingRef, sha: resolved.sha, runStartedAt });
    let result = await launch(
      attempt,
      writing ? buildFixPrompt(classifyInput, classification) : buildDiagnosisPrompt(classifyInput, classification),
    );
    if (result.status !== "finished") {
      await close(runtime, move, "FAILED", {
        error: result.error ?? `Agent run ended ${result.status}.`,
        agent: agentDetail(result, attempt),
        classification,
        resolved,
        result,
        gateText: undefined,
      });
      return mustView(runtime, incidentId);
    }

    if (!writing) {
      await closeDiagnosis(runtime, move, resolved, classification, result);
      return mustView(runtime, incidentId);
    }

    let prError: string | undefined;
    const resolveBranch = async (current: AgentResult): Promise<AgentResult> => {
      const picked = await resolvePushedBranch(runtime, resolved, classification.policy, current, runStartedAt, emit);
      if (picked.scanError) {
        prError = picked.scanError;
      } else if (liveFixWithoutBranch(classification.policy, picked.result)) {
        prError = "Agent did not push a fix branch distinct from the incident branch.";
      }
      return picked.result;
    };

    result = await resolveBranch(result);
    let report = await recordGates(runtime, move, incidentId, resolved, result, baseRequest.workOnCurrentBranch, attempt);
    if (!report.passed && canAskForSmallerDiff(report)) {
      prError = undefined;
      attempt = 2;
      move("AGENT_RUNNING", {
        attempt,
        mode,
        dryRun: options.dryRun,
        resumeAgentId: result.agentId,
        startingRef,
        sha: resolved.sha,
        runStartedAt,
      });
      result = await launch(attempt, buildShrinkPrompt(report), result.agentId);
      if (result.status !== "finished") {
        await close(runtime, move, "FAILED", {
          error: result.error ?? `Follow-up run ended ${result.status}.`,
          agent: agentDetail(result, attempt),
          classification,
          resolved,
          result,
          gateText: failedReasons(report).join(" "),
        });
        return mustView(runtime, incidentId);
      }
      result = await resolveBranch(result);
      report = await recordGates(runtime, move, incidentId, resolved, result, baseRequest.workOnCurrentBranch, attempt);
    }

    // source is the agent runtime. A branch found by the GitHub scan is still a live run.
    if (report.passed && !prError && result.source === "sdk") {
      if (classification.policy === "open_fix_pr") {
        const aligned = await alignFixPull(runtime, resolved, result, emit);
        prError = aligned.error;
        result = aligned.result;
      } else if (classification.policy === "auto_fix_branch") {
        prError = await promoteFixBranch(runtime, resolved, result, emit);
      }
    }

    const reasons = [
      ...(report.passed ? [] : failedReasons(report)),
      ...(prError ? [prError] : []),
    ];
    const promoted =
      report.passed && !prError && classification.policy === "auto_fix_branch"
        ? "AUTO_FIXED"
        : report.passed && !prError && classification.policy === "open_fix_pr"
          ? "PR_OPEN"
          : "ESCALATED";
    await close(runtime, move, promoted, {
      reasons: promoted === "ESCALATED" ? reasons : [],
      agent: agentDetail(result, attempt),
      classification,
      resolved,
      result,
      gateText: report.checks.map((check) => `${check.passed ? "pass" : "fail"}: ${check.reason}`).join(" "),
    });
    return mustView(runtime, incidentId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[release-unblocker] ${incidentId} error: ${message}`);
    if (!isTerminal(machine.state)) {
      move("FAILED", { error: message });
    }
    return mustView(runtime, incidentId);
  }
}

async function closeDiagnosis(
  runtime: Runtime,
  move: (to: IncidentState, detail?: Record<string, unknown>) => void,
  inbound: InboundIncident,
  classification: Classification,
  result: AgentResult,
): Promise<void> {
  const input = await loadGateInput(runtime, inbound, result, false, { wait: false });
  const reasons = [...classification.reasons];
  if (input.files.length > 0) {
    const report = evaluateGates(input);
    move("GATES", { gate: report, attempt: 1, agent: agentDetail(result, 1) });
    reasons.push("Diagnosis run produced a diff. Promotion is refused.");
    reasons.push(...failedReasons(report));
  }
  await close(runtime, move, "ESCALATED", {
    reasons,
    agent: agentDetail(result, 1),
    classification,
    resolved: inbound,
    result,
    gateText: input.files.length === 0 ? "Gates skipped: diagnosis only, no diff." : undefined,
  });
}

async function recordGates(
  runtime: Runtime,
  move: (to: IncidentState, detail?: Record<string, unknown>) => void,
  incidentId: string,
  inbound: InboundIncident,
  result: AgentResult,
  workOnCurrentBranch: boolean,
  attempt: number,
): Promise<GateReport> {
  const refs = gateRefs(inbound, result, workOnCurrentBranch);
  const willWait = result.source !== "mock" && runtime.github.configured && Boolean(refs.base) && Boolean(refs.head);
  if (willWait) {
    move("WAITING_FOR_CI", {
      base: refs.base,
      head: refs.head,
      intervalMs: runtime.config.ciWaitIntervalMs,
      timeoutMs: runtime.config.ciWaitTimeoutMs,
    });
  }
  const input = await loadGateInput(runtime, inbound, result, workOnCurrentBranch, {
    wait: willWait,
    onCiPending: (info) => {
      append(runtime, {
        v: 1,
        ts: nowIso(),
        incidentId,
        state: "WAITING_FOR_CI",
        type: "agent_event",
        detail: {
          kind: "status",
          text: `WAITING_FOR_CI ${info.ref} still pending after ${Math.round(info.elapsedMs / 1000)}s`,
        },
      });
    },
  });
  result.gatedSha = input.headSha;
  const report = evaluateGates(input);
  move("GATES", {
    gate: report,
    attempt,
    agent: agentDetail(result, attempt),
    diffBase: refs.base,
    diffHead: refs.head,
  });
  return report;
}

/**
 * Gates compare the agent branch to the incident branch, never to the
 * repository default. `startingSha...branch` remains when the agent committed
 * on the incident branch itself.
 */
export function promotionCompareBase(input: {
  incidentBranch: string;
  incidentSha?: string;
  agentBranch: string;
  workOnCurrentBranch: boolean;
}): string | undefined {
  const inPlace = input.workOnCurrentBranch || input.agentBranch === input.incidentBranch;
  if (inPlace) return input.incidentSha;
  if (!input.incidentBranch || input.incidentBranch === "unknown") return input.incidentSha;
  return input.incidentBranch;
}

function gateRefs(
  inbound: InboundIncident,
  result: AgentResult,
  workOnCurrentBranch: boolean,
): { base?: string; head?: string } {
  const head = result.branch ?? (workOnCurrentBranch ? inbound.branch : undefined);
  if (!head) return {};
  return {
    head,
    base: promotionCompareBase({
      incidentBranch: inbound.branch,
      incidentSha: inbound.sha,
      agentBranch: head,
      workOnCurrentBranch,
    }),
  };
}

/**
 * The SDK branch wins. When `git.branches` is empty (autoCreatePR false),
 * pick a `cursor/` branch the scan proved is strictly ahead of the incident
 * branch and fresh. A `BRANCH:` line is accepted only when it names that
 * kind of scan hit. A failed scan is reported; the text is not a fallback.
 */
async function resolvePushedBranch(
  runtime: Runtime,
  inbound: InboundIncident,
  policy: Classification["policy"],
  result: AgentResult,
  runStartedAt: string,
  emit: (text: string) => void,
): Promise<{ result: AgentResult; scanError?: string }> {
  if (result.source !== "sdk") return { result };
  if (result.branch) return { result: { ...result, branchSource: "sdk" } };
  // Live A and live B both push a cursor/ branch with autoCreatePR off, so the SDK
  // branch list is empty for both. The scan is the same either way.
  if ((policy !== "open_fix_pr" && policy !== "auto_fix_branch") || !runtime.github.configured) {
    return { result };
  }

  let scanned: ScannedBranch[] = [];
  try {
    scanned = await runtime.github.listCursorBranches({
      repoUrl: inbound.repoUrl,
      aheadOf: inbound.branch,
    });
  } catch (error) {
    const scanError = `Branch scan failed: ${error instanceof Error ? error.message : String(error)}`;
    emit(scanError);
    return { result, scanError };
  }

  const choice = selectFixBranch({
    sdkBranch: result.branch,
    runStartedAt,
    incidentBranch: inbound.branch,
    text: result.text,
    scanned,
  });
  if (choice.reason) return { result, scanError: choice.reason };
  if (!choice.branch || !choice.source) return { result };
  return { result: withBranch(result, choice.branch, choice.source, emit) };
}

async function promoteFixBranch(
  runtime: Runtime,
  inbound: InboundIncident,
  result: AgentResult,
  emit: (text: string) => void,
): Promise<string | undefined> {
  if (result.branch === inbound.branch) {
    return "Agent pushed directly to the incident branch. Nothing promoted, revert manually.";
  }
  if (!result.branch) {
    return "Agent did not push a fix branch to promote.";
  }
  if (!result.gatedSha) {
    return "The gates did not record the commit they checked, so nothing was promoted.";
  }
  if (inbound.branch === "unknown") {
    return "Incident branch is unknown, so the fix was not fast-forwarded.";
  }
  if (!runtime.github.configured) {
    return "GITHUB_TOKEN is not set, so the fix was not fast-forwarded onto the incident branch.";
  }
  try {
    const moved = await runtime.github.promoteBranch({
      repoUrl: inbound.repoUrl,
      branch: inbound.branch,
      toRef: result.gatedSha,
    });
    emit(`Fast-forwarded ${inbound.branch} to ${moved.sha.slice(0, 7)} (${result.branch})`);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function liveFixWithoutBranch(policy: Classification["policy"], result: AgentResult): boolean {
  const expectsBranch = policy === "open_fix_pr" || policy === "auto_fix_branch";
  return expectsBranch && result.source === "sdk" && !result.branch;
}

function withBranch(result: AgentResult, branch: string, source: BranchSource, emit: (text: string) => void): AgentResult {
  if (source !== "sdk") emit(`branch ${branch} via ${source}`);
  return { ...result, branch, branchSource: source };
}

async function alignFixPull(
  runtime: Runtime,
  inbound: InboundIncident,
  result: AgentResult,
  emit: (text: string) => void,
): Promise<{ result: AgentResult; error?: string }> {
  if (result.branch === inbound.branch) {
    return { result, error: "Agent pushed directly to the incident branch. Nothing promoted, revert manually." };
  }
  if (!result.branch) {
    return { result, error: "Agent did not push a fix branch distinct from the incident branch." };
  }
  if (!result.gatedSha) {
    return { result, error: "The gates did not record the commit they checked, so nothing was promoted." };
  }
  if (inbound.branch === "unknown") {
    return { result, error: "Incident branch is unknown, so the fix PR was not opened." };
  }
  if (!runtime.github.configured) {
    return { result, error: "GITHUB_TOKEN is not set, so the fix PR was not opened against the incident branch." };
  }
  try {
    const pull = await runtime.github.ensureFixPull({
      repoUrl: inbound.repoUrl,
      base: inbound.branch,
      head: result.branch,
      toRef: result.gatedSha,
      title: inbound.title,
      body: [
        `Fix for \`${inbound.branch}\`${inbound.sha ? ` @ \`${inbound.sha}\`` : ""}.`,
        "Opened by release-unblocker. The base is the failing branch.",
      ].join("\n\n"),
      existingPrUrl: result.prUrl,
    });
    emit(`PR ${pull.url} base ${pull.base} (${pull.action})`);
    if (pull.movedFrom && pull.headNow) {
      return {
        result: { ...result, prUrl: pull.url },
        error: `Pull request ${pull.url} head is ${pull.headNow}, but the gates checked ${pull.movedFrom}. Left open for a human; it is not gated.`,
      };
    }
    return { result: { ...result, prUrl: pull.url } };
  } catch (error) {
    return { result, error: error instanceof Error ? error.message : String(error) };
  }
}

async function close(
  runtime: Runtime,
  move: (to: IncidentState, detail?: Record<string, unknown>) => void,
  state: IncidentState,
  context: {
    reasons?: string[];
    error?: string;
    agent?: Record<string, unknown>;
    classification?: Classification;
    resolved: InboundIncident;
    result?: AgentResult;
    gateText?: string;
  },
): Promise<void> {
  const reasons = context.reasons ?? [];
  const summary = await summarizeIncident(
    {
      state,
      category: context.classification?.category,
      risk: context.classification?.risk,
      policy: context.classification?.policy,
      branch: context.resolved.branch,
      title: context.resolved.title,
      reasons: reasons.length ? reasons : (context.classification?.reasons ?? []),
      agentText: context.result?.text,
      gateResults: context.gateText,
      protectedPaths: context.classification?.protectedPaths,
    },
    { apiKey: runtime.config.xaiApiKey, model: runtime.config.xaiModel },
  );
  const attachment = await attachSummary(runtime, context.result, summary);
  move(state, {
    summary,
    reasons,
    error: context.error,
    agent: context.agent ? { ...context.agent, ...attachment } : undefined,
  });
}

async function attachSummary(
  runtime: Runtime,
  result: AgentResult | undefined,
  summary: IncidentSummary,
): Promise<{ summaryAttached?: boolean; summaryError?: string }> {
  if (!result?.prUrl || result.source !== "sdk" || !runtime.github.configured) return {};
  try {
    const markdown = summaryToMarkdown(summary);
    const body = result.gatedSha ? `${markdown}\n\n_Gates checked ${result.gatedSha}._` : markdown;
    await runtime.github.updatePullBody(result.prUrl, body);
    return { summaryAttached: true };
  } catch (error) {
    return {
      summaryAttached: false,
      summaryError: error instanceof Error ? error.message : String(error),
    };
  }
}

async function loadEvidence(
  runtime: Runtime,
  inbound: InboundIncident,
): Promise<{ evidence: CiEvidence; evidenceNote?: string }> {
  if (inbound.evidence) return { evidence: inbound.evidence };
  if (inbound.kind === "workflow_run" && inbound.runId !== undefined && runtime.github.configured) {
    try {
      return { evidence: await runtime.github.fetchEvidence(inbound.repoUrl, inbound.runId) };
    } catch (error) {
      return {
        evidence: emptyEvidence(),
        evidenceNote: `GitHub evidence fetch failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  if (inbound.kind === "workflow_run") {
    return {
      evidence: emptyEvidence(),
      evidenceNote: "No job logs were attached and GITHUB_TOKEN is unset, so classification used the payload only.",
    };
  }
  return { evidence: emptyEvidence() };
}

async function loadGateInput(
  runtime: Runtime,
  inbound: InboundIncident,
  result: AgentResult,
  workOnCurrentBranch: boolean,
  options: { wait: boolean; onCiPending?: (info: CiPendingInfo) => void },
): Promise<GateInput> {
  if (result.source === "mock") {
    return { ci: result.mockCi ?? "unknown", files: result.mockDiff ?? [] };
  }
  const refs = gateRefs(inbound, result, workOnCurrentBranch);
  if (!refs.head || !refs.base) {
    return {
      ci: "unknown",
      files: [],
      note: "The agent diff could not be isolated (missing branch or starting SHA).",
    };
  }
  if (!runtime.github.configured) {
    return { ci: "unknown", files: [], note: "GITHUB_TOKEN is not set, so the agent diff was not read." };
  }
  try {
    const diff = await runtime.github.loadAgentDiff({
      repoUrl: inbound.repoUrl,
      base: refs.base,
      head: refs.head,
      wait: options.wait,
      onCiPending: options.onCiPending,
    });
    return { ci: diff.ci, files: diff.files, note: diff.note, headSha: diff.headSha };
  } catch (error) {
    return {
      ci: "unknown",
      files: [],
      note: error instanceof Error ? error.message : String(error),
    };
  }
}

function withRepo(runtime: Runtime, inbound: InboundIncident): InboundIncident {
  if (inbound.repoUrl) return inbound;
  return { ...inbound, repoUrl: runtime.config.demoRepoUrl };
}

function append(runtime: Runtime, record: AuditRecord): void {
  runtime.audit.append(record);
  runtime.hub.publish({
    incidentId: record.incidentId,
    ts: record.ts,
    state: record.state,
    type: record.type,
    detail: record.detail,
  });
}

function mustView(runtime: Runtime, incidentId: string): IncidentView {
  const view = findIncident(runtime.audit.readAll(), incidentId);
  if (!view) throw new Error(`Incident ${incidentId} missing from the audit log`);
  return view;
}
