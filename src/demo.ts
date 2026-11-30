import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { AuditLog } from "./audit.js";
import { EventHub } from "./hub.js";
import { createGitHubClient } from "./github.js";
import { findIncident } from "./incidents.js";
import { acceptIncident, createRuntime, runIncident, type Runtime } from "./orchestrator.js";
import { parseInbound, signGithubBody } from "./webhook.js";
import { isTerminal, type IncidentView, type InboundIncident } from "./types.js";

/** How often the CLI asks the server how the incident is doing. */
export const DEMO_POLL_INTERVAL_MS = 2_000;
/** Stop waiting and say so. A cloud agent plus CI can run well past Node's 5 minute header timeout. */
export const DEMO_WAIT_TIMEOUT_MS = 20 * 60 * 1000;
/** A single dropped response is not the end of a long run. */
export const DEMO_POLL_FAILURES = 5;
/** Print a heartbeat while the agent or CI is still working. */
export const DEMO_PROGRESS_MS = 30_000;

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
  return takeInlineIncident(runtime, parsed.inbound, { dryRun: forceDry || config.dryRunDefault });
}

/** A duplicate is the incident already on disk. It is not run again. */
export async function takeInlineIncident(
  runtime: Runtime,
  inbound: InboundIncident,
  options: { dryRun: boolean },
): Promise<IncidentView> {
  const accepted = acceptIncident(runtime, inbound);
  if (accepted.duplicate) {
    console.log(
      `duplicate of ${accepted.incidentId} (delete ${runtime.config.auditPath} or pass --rerun to start a fresh incident)`,
    );
    const existing = findIncident(runtime.audit.readAll(), accepted.incidentId);
    if (!existing) throw new Error(`duplicate ${accepted.incidentId} is missing from the audit log`);
    return existing;
  }
  return runIncident(runtime, accepted.incidentId, inbound, options);
}

async function postToServer(raw: Buffer, forceDry: boolean): Promise<IncidentView> {
  const base = readArg("server") ?? `http://${process.env.HOST ?? "127.0.0.1"}:${process.env.PORT ?? "8787"}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
  if (secret) headers["X-Hub-Signature-256"] = signGithubBody(raw, secret);
  if (forceDry) headers["X-Dry-Run"] = "1";
  let response: Response;
  try {
    // Do not use ?wait=1. Node's fetch cancels a request that sends no headers for 300s,
    // and a live agent plus CI often takes longer than that.
    response = await fetch(`${base}/webhook`, { method: "POST", headers, body: raw });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach ${base} (${message}). Start it with npm start, or rerun with --inline.`);
  }
  const payload = (await response.json()) as {
    incidentId?: string;
    duplicate?: boolean;
    error?: string;
    reason?: string;
  };
  if (!response.ok || !payload.incidentId) {
    throw new Error(payload.error ?? payload.reason ?? `webhook returned ${response.status}`);
  }
  if (payload.duplicate) {
    console.log(`duplicate of ${payload.incidentId}; no second agent was launched. Pass --rerun to start a fresh incident.`);
  }
  return pollIncident(base, payload.incidentId);
}

export async function pollIncident(
  base: string,
  id: string,
  options?: {
    intervalMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): Promise<IncidentView> {
  const intervalMs = options?.intervalMs ?? DEMO_POLL_INTERVAL_MS;
  const timeoutMs = options?.timeoutMs ?? DEMO_WAIT_TIMEOUT_MS;
  const sleep = options?.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options?.now ?? Date.now;
  const started = now();
  let last = "";
  let lastProgress = started;
  let failures = 0;
  const giveUp = async (message: string): Promise<void> => {
    failures += 1;
    if (failures >= DEMO_POLL_FAILURES) {
      throw new Error(`Stopped reading incident ${id} after ${DEMO_POLL_FAILURES} failed checks. Last error: ${message}`);
    }
    await sleep(intervalMs);
  };
  for (;;) {
    if (now() - started > timeoutMs) {
      const seconds = Math.round(timeoutMs / 1000);
      throw new Error(
        `Stopped waiting for ${id} after ${seconds}s. The incident is still running on the server. Open the dashboard to watch it.`,
      );
    }
    let response: Response;
    try {
      response = await fetch(`${base}/api/incidents/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await giveUp(`Could not read incident ${id} (${message}).`);
      continue;
    }
    if (response.status === 404) {
      throw new Error(`Incident ${id} was not found.`);
    }
    let body: { incident?: IncidentView; error?: string };
    try {
      body = (await response.json()) as { incident?: IncidentView; error?: string };
    } catch {
      await giveUp(`Incident ${id} returned a response that was not JSON.`);
      continue;
    }
    if (!response.ok || !body.incident) {
      await giveUp(body.error ?? `Incident ${id} could not be loaded (${response.status}).`);
      continue;
    }
    failures = 0;
    if (body.incident.state !== last) {
      last = body.incident.state;
      console.log(`  … ${last}`);
    }
    const working = body.incident.state === "AGENT_RUNNING" || body.incident.state === "WAITING_FOR_CI";
    if (working && now() - lastProgress >= DEMO_PROGRESS_MS) {
      const seconds = Math.round((now() - started) / 1000);
      console.log(`  … still ${body.incident.state} after ${seconds}s`);
      lastProgress = now();
    }
    if (isTerminal(body.incident.state)) return body.incident;
    await sleep(intervalMs);
  }
}

function printView(view: IncidentView): void {
  const lines = [
    "",
    `${view.id}  ${view.state}`,
    view.title,
    view.classification
      ? `${view.classification.category}  ${view.classification.risk}  ${view.classification.policy}`
      : "unclassified",
  ];
  if (view.agent?.prUrl) lines.push(`PR ${view.agent.prUrl}${view.agent.source === "mock" ? " (simulated)" : ""}`);
  if (view.agent?.branch) lines.push(`branch ${view.agent.branch}`);
  if (view.reasons.length) lines.push(...view.reasons.map((reason) => `- ${reason}`));
  if (view.summary) {
    lines.push("", view.summary.whatBroke, view.summary.recommendedAction, `(summary: ${view.summary.source})`);
  }
  if (view.error) lines.push(view.error);
  console.log(lines.join("\n"));
}

function readArg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
