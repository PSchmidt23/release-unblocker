import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { AuditLog } from "./audit.js";
import { EventHub } from "./hub.js";
import { createGitHubClient } from "./github.js";
import { acceptIncident, createRuntime, runIncident } from "./orchestrator.js";
import { parseInbound, signGithubBody } from "./webhook.js";
import type { IncidentView } from "./types.js";

const SCENARIOS = {
  A: "scenario-a.json",
  B: "scenario-b.json",
  C: "scenario-c.json",
} as const;

async function main(): Promise<void> {
  const scenario = readArg("scenario")?.toUpperCase();
  if (!scenario || !(scenario in SCENARIOS)) {
    console.error("Usage: npm run demo -- --scenario A|B|C [--dry-run] [--inline] [--rerun] [--server http://127.0.0.1:8787]");
    process.exitCode = 1;
    return;
  }
  const file = SCENARIOS[scenario as keyof typeof SCENARIOS];
  const fixturePath = fileURLToPath(new URL(`../fixtures/${file}`, import.meta.url));
  const body = JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, unknown>;
  // Demo-only. Namespaces delivery, run, and finding keys. A real webhook
  // header never sets this, and the server drops it when one is present.
  if (process.argv.includes("--rerun")) {
    body.rerunNonce = `rerun-${Date.now()}`;
  }
  const raw = Buffer.from(JSON.stringify(body));
  const inline = process.argv.includes("--inline");
  const forceDry = process.argv.includes("--dry-run");

  const view = inline ? await runInline(raw, forceDry) : await postToServer(raw, forceDry);
  printView(view);
  if (view.state === "FAILED") process.exitCode = 1;
}

async function runInline(raw: Buffer, forceDry: boolean): Promise<IncidentView> {
  const config = loadConfig();
  const runtime = createRuntime(
    config,
    createGitHubClient(config.githubToken, {
      ciWaitIntervalMs: config.ciWaitIntervalMs,
      ciWaitTimeoutMs: config.ciWaitTimeoutMs,
    }),
    new AuditLog(config.auditPath),
    new EventHub(),
  );
  const parsed = parseInbound(JSON.parse(raw.toString("utf8")) as unknown, undefined);
  if (parsed.type !== "incident") {
    throw new Error(parsed.type === "ignored" ? `ignored: ${parsed.reason}` : parsed.error);
  }
  const accepted = acceptIncident(runtime, parsed.inbound);
  if (accepted.duplicate) {
    console.log(
      `duplicate of ${accepted.incidentId} (delete ${config.auditPath} or pass --rerun to start a fresh incident)`,
    );
  }
  return runIncident(runtime, accepted.incidentId, parsed.inbound, {
    dryRun: forceDry || config.dryRunDefault,
  });
}

async function postToServer(raw: Buffer, forceDry: boolean): Promise<IncidentView> {
  const base = readArg("server") ?? `http://${process.env.HOST ?? "127.0.0.1"}:${process.env.PORT ?? "8787"}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
  if (secret) headers["X-Hub-Signature-256"] = signGithubBody(raw, secret);
  if (forceDry) headers["X-Dry-Run"] = "1";
  let response: Response;
  try {
    response = await fetch(`${base}/webhook?wait=1`, { method: "POST", headers, body: raw });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach ${base} (${message}). Start it with npm start, or rerun with --inline.`);
  }
  const payload = (await response.json()) as {
    incident?: IncidentView;
    incidentId?: string;
    duplicate?: boolean;
    error?: string;
    reason?: string;
  };
  if (!response.ok) {
    throw new Error(payload.error ?? payload.reason ?? `webhook returned ${response.status}`);
  }
  if (payload.incident) return payload.incident;
  if (payload.duplicate && payload.incidentId) {
    const existing = await fetch(`${base}/api/incidents/${encodeURIComponent(payload.incidentId)}`);
    const body = (await existing.json()) as { incident?: IncidentView; error?: string };
    if (!existing.ok || !body.incident) {
      throw new Error(body.error ?? `duplicate ${payload.incidentId} could not be loaded`);
    }
    console.log(`duplicate of ${payload.incidentId}; no second agent was launched. Pass --rerun to start a fresh incident.`);
    return body.incident;
  }
  throw new Error(payload.error ?? payload.reason ?? `webhook returned ${response.status}`);
}

function printView(view: IncidentView): void {
  const oneLine = (text: string, limit = 120): string => {
    const flat = text.replace(/\s+/g, " ").trim();
    if (flat.length <= limit) return flat;
    return `${flat.slice(0, limit - 1)}…`;
  };
  const letterOf = (keys: string[]): string => {
    for (const key of keys) {
      const match = /demo-scenario-([a-z])/i.exec(key);
      const letter = match?.[1];
      if (letter) return letter.toUpperCase();
    }
    return "";
  };
  const httpsHref = (value: string | undefined): string => {
    if (!value) return "";
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.href : "";
    } catch {
      return "";
    }
  };
  const categoryLabels: Record<string, string> = {
    lint_type: "Lint/type error",
    test_failure: "Failing test",
    dependency_cve: "Dependency advisory",
    sast: "Security finding",
    merge_conflict: "Merge conflict",
    unknown: "Unknown failure",
  };
  const policyLabels: Record<string, string> = {
    auto_fix_branch: "Fix on the branch",
    open_fix_pr: "Open a fix PR",
    escalate_human: "Hand to a human",
  };
  const letter = letterOf(view.dedupeKeys);
  const tag = letter ? `${letter}: ` : "";
  const simulated = view.agent?.source === "mock" ? " (simulated)" : "";
  let headline: string;
  if (view.state === "AUTO_FIXED") headline = `✓ ${tag}fixed on ${view.branch || "the branch"}${simulated}`;
  else if (view.state === "PR_OPEN") {
    const href = httpsHref(view.agent?.prUrl);
    const number = /\/pull\/(\d+)\/?$/.exec(href)?.[1];
    if (view.agent?.source === "mock") {
      headline = number ? `→ ${tag}PR #${number} (simulated)` : `→ ${tag}PR opened (simulated)`;
    } else headline = `→ ${tag}PR opened${href ? ` ${href}` : ""}`;
  } else if (view.state === "ESCALATED") headline = `! ${tag}sent to a human`;
  else if (view.state === "FAILED") {
    const why = view.error ? `: ${oneLine(view.error)}` : "";
    headline = `! ${tag}automation error${why}`;
  } else headline = `${tag}${view.state}`.trim();

  const lines = ["", headline];
  if (view.title) lines.push(oneLine(view.title));
  if (view.classification) {
    const category = categoryLabels[view.classification.category] ?? view.classification.category;
    const policy = policyLabels[view.classification.policy] ?? view.classification.policy;
    lines.push(`${category} · ${view.classification.risk} · ${policy}`);
  }
  const reasons = view.reasons.length > 0 ? view.reasons : (view.classification?.reasons ?? []);
  for (const reason of reasons) lines.push(`- ${oneLine(reason)}`);
  if (view.state !== "FAILED" && view.summary?.recommendedAction) lines.push(oneLine(view.summary.recommendedAction));
  if (!process.argv.includes("--inline")) {
    const base = readArg("server") ?? `http://${process.env.HOST ?? "127.0.0.1"}:${process.env.PORT ?? "8787"}`;
    lines.push(`Dashboard: ${base.replace(/\/$/, "")}`);
  }
  console.log(lines.join("\n"));
}

function readArg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
