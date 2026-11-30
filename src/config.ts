export interface AppConfig {
  port: number;
  host: string;
  cursorApiKey?: string;
  cursorModel: string;
  githubToken?: string;
  githubWebhookSecret?: string;
  xaiApiKey?: string;
  xaiModel: string;
  auditPath: string;
  demoRepoUrl: string;
  /** True when live agents must not be launched. */
  dryRunDefault: boolean;
  /** Pause between CI polls before the gates run. */
  ciWaitIntervalMs: number;
  /** Give up on a still-pending fix commit after this long. */
  ciWaitTimeoutMs: number;
  mockStreamDelayMs: number;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function intFrom(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cursorApiKey = emptyToUndefined(env.CURSOR_API_KEY);
  const forceDry = env.DRY_RUN === "1" || env.DRY_RUN === "true";
  return {
    port: intFrom(env.PORT, 8787),
    host: emptyToUndefined(env.HOST) ?? "127.0.0.1",
    cursorApiKey,
    cursorModel: emptyToUndefined(env.CURSOR_MODEL) ?? "composer-2.5",
    githubToken: emptyToUndefined(env.GITHUB_TOKEN),
    githubWebhookSecret: emptyToUndefined(env.GITHUB_WEBHOOK_SECRET),
    xaiApiKey: emptyToUndefined(env.XAI_API_KEY),
    xaiModel: emptyToUndefined(env.XAI_MODEL) ?? "grok-4.7",
    auditPath: emptyToUndefined(env.AUDIT_PATH) ?? "data/audit.jsonl",
    demoRepoUrl:
      emptyToUndefined(env.DEMO_REPO_URL) ?? "https://github.com/PSchmidt23/demo-commercial-app",
    dryRunDefault: forceDry || !cursorApiKey,
    ...ciWaitFrom(env),
    mockStreamDelayMs: intFrom(env.MOCK_STREAM_DELAY_MS, 40),
  };
}

/**
 * Defaults are demo-friendly: poll every 10s, stop at 5 minutes.
 * CI_POLL_ATTEMPTS and CI_POLL_INTERVAL_MS still apply when the new names
 * are unset, so an existing short loop keeps its old budget.
 */
function ciWaitFrom(env: NodeJS.ProcessEnv): { ciWaitIntervalMs: number; ciWaitTimeoutMs: number } {
  const intervalMs = Math.max(
    0,
    env.CI_WAIT_INTERVAL_MS !== undefined && env.CI_WAIT_INTERVAL_MS !== ""
      ? intFrom(env.CI_WAIT_INTERVAL_MS, 10_000)
      : intFrom(env.CI_POLL_INTERVAL_MS, 10_000),
  );
  const timeoutMs = Math.max(
    0,
    env.CI_WAIT_TIMEOUT_MS !== undefined && env.CI_WAIT_TIMEOUT_MS !== ""
      ? intFrom(env.CI_WAIT_TIMEOUT_MS, 300_000)
      : env.CI_POLL_ATTEMPTS !== undefined && env.CI_POLL_ATTEMPTS !== ""
        ? intFrom(env.CI_POLL_ATTEMPTS, 3) * intervalMs
        : 300_000,
  );
  return { ciWaitIntervalMs: intervalMs, ciWaitTimeoutMs: timeoutMs };
}
