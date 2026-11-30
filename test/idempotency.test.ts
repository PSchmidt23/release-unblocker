import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { IdempotencyStore, dedupeKeys } from "../src/idempotency.js";
import { parseInbound, signGithubBody, verifyGithubSignature } from "../src/webhook.js";
import { createApp } from "../src/app.js";
import { foldIncidents } from "../src/incidents.js";
import { tempRuntime } from "./helpers.js";
import type { AddressInfo } from "node:net";
import type { Runtime } from "../src/orchestrator.js";

function fixture(name: string): Buffer {
  const path = fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
  return Buffer.from(readFileSync(path));
}

async function listen(runtime: Runtime): Promise<{ base: string; close: () => Promise<void> }> {
  const server = createApp(runtime);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

describe("idempotency", () => {
  it("treats delivery, run, and finding ids as the same incident", () => {
    const store = new IdempotencyStore([]);
    const keys = dedupeKeys({
      kind: "workflow_run",
      deliveryId: "d-1",
      runId: 1001,
      repoUrl: "https://github.com/PSchmidt23/demo-commercial-app",
      repoFullName: "PSchmidt23/demo-commercial-app",
      branch: "ci-fail-lint-type",
      title: "CI failed",
    });
    store.remember(keys, "inc_a");
    expect(store.find(["delivery:d-1"])).toBe("inc_a");
    expect(store.find(["run:PSchmidt23/demo-commercial-app:1001"])).toBe("inc_a");
    expect(store.find(["finding:other"])).toBeUndefined();

    const rebuilt = new IdempotencyStore([
      {
        v: 1,
        ts: new Date().toISOString(),
        incidentId: "inc_a",
        state: "RECEIVED",
        type: "transition",
        dedupeKeys: keys,
      },
    ]);
    expect(rebuilt.find(["run:PSchmidt23/demo-commercial-app:1001"])).toBe("inc_a");
  });

  it("namespaces every key with a demo rerun nonce and leaves real keys alone", () => {
    const inbound = {
      kind: "workflow_run" as const,
      deliveryId: "d-1",
      runId: 1001,
      repoUrl: "https://github.com/PSchmidt23/demo-commercial-app",
      repoFullName: "PSchmidt23/demo-commercial-app",
      branch: "ci-fail-test",
      title: "CI failed",
    };
    const plain = dedupeKeys(inbound);
    const rerun = dedupeKeys({ ...inbound, rerunNonce: "rerun-1" });
    expect(plain).toEqual([
      "delivery:d-1",
      "run:PSchmidt23/demo-commercial-app:1001",
    ]);
    expect(rerun).toEqual([
      "rerun:rerun-1:delivery:d-1",
      "rerun:rerun-1:run:PSchmidt23/demo-commercial-app:1001",
    ]);
    const store = new IdempotencyStore([]);
    store.remember(plain, "inc_old");
    expect(store.find(rerun)).toBeUndefined();
    expect(dedupeKeys({
      kind: "security_finding",
      finding: { id: "SAST-1042", title: "audience" },
      repoUrl: "https://github.com/PSchmidt23/demo-commercial-app",
      branch: "main",
      title: "audience",
      rerunNonce: "rerun-2",
    })).toEqual(["rerun:rerun-2:finding:SAST-1042"]);
  });

  it("keeps rerunNonce off a real GitHub event and on the demo body", () => {
    const body = JSON.parse(fixture("scenario-b.json").toString("utf8")) as Record<string, unknown>;
    body.rerunNonce = "rerun-9";
    const demo = parseInbound(body, undefined);
    const webhook = parseInbound(body, "workflow_run");
    if (demo.type !== "incident" || webhook.type !== "incident") throw new Error("fixture did not parse");
    expect(demo.inbound.rerunNonce).toBe("rerun-9");
    expect(webhook.inbound.rerunNonce).toBeUndefined();
    expect(dedupeKeys(webhook.inbound).some((key) => key.startsWith("rerun:"))).toBe(false);
    expect(dedupeKeys(demo.inbound).every((key) => key.startsWith("rerun:rerun-9:"))).toBe(true);

    body.rerunNonce = "not a nonce";
    const rejected = parseInbound(body, undefined);
    if (rejected.type !== "incident") throw new Error("fixture did not parse");
    expect(rejected.inbound.rerunNonce).toBeUndefined();
  });

  it("verifies GitHub signatures and rejects a mismatched length", () => {
    const body = Buffer.from('{"ok":true}');
    const secret = "shh";
    const signature = signGithubBody(body, secret);
    expect(verifyGithubSignature(body, signature, secret)).toBe(true);
    expect(verifyGithubSignature(body, signature, "other")).toBe(false);
    expect(verifyGithubSignature(body, "sha256=abc", secret)).toBe(false);
    expect(verifyGithubSignature(body, undefined, secret)).toBe(false);
  });

  it("dedupes a repeated webhook and refuses a bad signature", async () => {
    const open = await listen(tempRuntime());
    const body = fixture("scenario-a.json");
    const first = await fetch(`${open.base}/webhook?wait=1`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    const firstBody = (await first.json()) as { incidentId: string; duplicate: boolean; state: string };
    expect(first.status).toBe(200);
    expect(firstBody.duplicate).toBe(false);
    expect(firstBody.state).toBe("AUTO_FIXED");

    const second = await fetch(`${open.base}/webhook?wait=1`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GitHub-Delivery": "another-delivery" },
      body,
    });
    const secondBody = (await second.json()) as { incidentId: string; duplicate: boolean };
    expect(secondBody.duplicate).toBe(true);
    expect(secondBody.incidentId).toBe(firstBody.incidentId);

    const parallelBody = fixture("scenario-b.json");
    const [left, right] = await Promise.all([
      fetch(`${open.base}/webhook?wait=1`, { method: "POST", headers: { "Content-Type": "application/json" }, body: Buffer.from(parallelBody) }),
      fetch(`${open.base}/webhook?wait=1`, { method: "POST", headers: { "Content-Type": "application/json" }, body: Buffer.from(parallelBody) }),
    ]);
    const leftJson = (await left.json()) as { incidentId: string; duplicate: boolean };
    const rightJson = (await right.json()) as { incidentId: string; duplicate: boolean };
    expect(leftJson.incidentId).toBe(rightJson.incidentId);
    expect([leftJson.duplicate, rightJson.duplicate].filter(Boolean)).toHaveLength(1);

    await open.close();
  });

  it("does not record an incident when the signature is wrong", async () => {
    const runtime = tempRuntime({ GITHUB_WEBHOOK_SECRET: "top-secret" });
    const open = await listen(runtime);
    const body = fixture("scenario-c.json");
    const missing = await fetch(`${open.base}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(missing.status).toBe(401);

    const signed = await fetch(`${open.base}/webhook?wait=1`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": signGithubBody(body, "top-secret"),
      },
      body,
    });
    expect(signed.status).toBe(200);
    const incidents = foldIncidents(runtime.audit.readAll());
    expect(incidents).toHaveLength(1);
    expect(incidents[0]?.state).toBe("ESCALATED");
    await open.close();
  });

  it("starts a fresh incident for a demo nonce and ignores that field on a GitHub delivery", async () => {
    const open = await listen(tempRuntime());
    const original = JSON.parse(fixture("scenario-b.json").toString("utf8")) as Record<string, unknown>;
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${open.base}/webhook?wait=1`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    const first = (await (await post(original)).json()) as { incidentId: string; duplicate: boolean };
    expect(first.duplicate).toBe(false);

    const second = (await (await post({ ...original, rerunNonce: "rerun-1" })).json()) as {
      incidentId: string;
      duplicate: boolean;
    };
    expect(second.duplicate).toBe(false);
    expect(second.incidentId).not.toBe(first.incidentId);

    const spoofedEvent = (await (await post(
      { ...original, rerunNonce: "rerun-2" },
      { "X-GitHub-Event": "workflow_run" },
    )).json()) as { incidentId: string; duplicate: boolean };
    expect(spoofedEvent.duplicate).toBe(true);
    expect(spoofedEvent.incidentId).toBe(first.incidentId);

    const spoofedDelivery = (await (await post(
      { ...original, rerunNonce: "rerun-3" },
      { "X-GitHub-Delivery": "another-delivery" },
    )).json()) as { incidentId: string; duplicate: boolean };
    expect(spoofedDelivery.duplicate).toBe(true);
    expect(spoofedDelivery.incidentId).toBe(first.incidentId);

    await open.close();
  });
});
