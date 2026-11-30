import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { pollIncident, takeInlineIncident } from "../src/demo.js";
import { parseInbound } from "../src/webhook.js";
import { tempRuntime } from "./helpers.js";
import type { IncidentView } from "../src/types.js";

function loadInbound(name: string) {
  const path = fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
  const parsed = parseInbound(JSON.parse(readFileSync(path, "utf8")) as unknown, undefined);
  if (parsed.type !== "incident") throw new Error("fixture did not parse");
  return parsed.inbound;
}

function view(state: string): IncidentView {
  return {
    id: "inc_poll",
    dedupeKeys: [],
    state: state as IncidentView["state"],
    createdAt: "2026-11-30T23:00:00.000Z",
    updatedAt: "2026-11-30T23:00:00.000Z",
    title: "CI failed",
    gates: [],
    reasons: [],
    timeline: [],
    stream: [],
  };
}

async function listen(handler: (url: string) => { status: number; body: unknown; raw?: boolean }): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const answered = handler(req.url ?? "");
    const payload = answered.raw ? String(answered.body) : JSON.stringify(answered.body);
    res.writeHead(answered.status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

describe("demo follow", () => {
  it("prints each new state and stops when the incident is finished", async () => {
    const states = ["RECEIVED", "CLASSIFIED", "AGENT_RUNNING", "PR_OPEN"];
    let calls = 0;
    const open = await listen(() => {
      const state = states[Math.min(calls, states.length - 1)] ?? "PR_OPEN";
      calls += 1;
      return { status: 200, body: { incident: view(state) } };
    });
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const clock = { time: 0 };
    const result = await pollIncident(open.base, "inc_poll", {
      intervalMs: 2_000,
      timeoutMs: 60_000,
      now: () => clock.time,
      sleep: async (ms) => {
        clock.time += ms;
      },
    });
    spy.mockRestore();
    await open.close();
    expect(result.state).toBe("PR_OPEN");
    expect(lines).toEqual(["  … RECEIVED", "  … CLASSIFIED", "  … AGENT_RUNNING", "  … PR_OPEN"]);
    expect(clock.time).toBe(6_000);
  });

  it("stops with a clear message instead of claiming the server is down", async () => {
    const open = await listen(() => ({ status: 200, body: { incident: view("AGENT_RUNNING") } }));
    const clock = { time: 0 };
    await expect(pollIncident(open.base, "inc_poll", {
      intervalMs: 2_000,
      timeoutMs: 5_000,
      now: () => clock.time,
      sleep: async (ms) => {
        clock.time += ms;
      },
    })).rejects.toThrow(/Stopped waiting for inc_poll after 5s\. The incident is still running/);
    await open.close();
  });

  it("does not run a duplicate inline incident a second time", async () => {
    const runtime = tempRuntime();
    const inbound = loadInbound("scenario-a.json");
    const first = await takeInlineIncident(runtime, inbound, { dryRun: true });
    expect(first.state).toBe("AUTO_FIXED");
    const records = runtime.audit.readAll().length;
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const again = await takeInlineIncident(runtime, inbound, { dryRun: true });
    spy.mockRestore();
    expect(again.id).toBe(first.id);
    expect(again.state).toBe("AUTO_FIXED");
    expect(runtime.audit.readAll().length).toBe(records);
    expect(lines.some((line) => line.includes(`duplicate of ${first.id}`))).toBe(true);
    expect(runtime.audit.readAll().filter((record) => record.state === "CLASSIFIED")).toHaveLength(1);
  });

  it("keeps polling through a few failed checks", async () => {
    let calls = 0;
    const open = await listen(() => {
      calls += 1;
      if (calls < 4) return { status: 500, body: { error: "busy" } };
      return { status: 200, body: { incident: view("PR_OPEN") } };
    });
    const clock = { time: 0 };
    const result = await pollIncident(open.base, "inc_poll", {
      intervalMs: 1,
      timeoutMs: 60_000,
      now: () => clock.time,
      sleep: async (ms) => {
        clock.time += ms;
      },
    });
    await open.close();
    expect(result.state).toBe("PR_OPEN");
    expect(calls).toBe(4);
  });

  it("stops after five failed checks", async () => {
    const open = await listen(() => ({ status: 500, body: { error: "busy" } }));
    const clock = { time: 0 };
    await expect(pollIncident(open.base, "inc_poll", {
      intervalMs: 1,
      timeoutMs: 60_000,
      now: () => clock.time,
      sleep: async (ms) => {
        clock.time += ms;
      },
    })).rejects.toThrow(/after 5 failed checks/);
    await open.close();
  });

  it("treats a non-JSON response as a failed check", async () => {
    const open = await listen(() => ({ status: 200, body: "nope", raw: true }));
    const clock = { time: 0 };
    await expect(pollIncident(open.base, "inc_poll", {
      intervalMs: 1,
      timeoutMs: 60_000,
      now: () => clock.time,
      sleep: async (ms) => {
        clock.time += ms;
      },
    })).rejects.toThrow(/not JSON/);
    await open.close();
  });

  it("says the incident was not found on a 404", async () => {
    let calls = 0;
    const open = await listen(() => {
      calls += 1;
      return { status: 404, body: { error: "incident not found" } };
    });
    await expect(pollIncident(open.base, "inc_missing", {
      intervalMs: 1,
      timeoutMs: 60_000,
      now: () => 0,
      sleep: async () => {},
    })).rejects.toThrow(/Incident inc_missing was not found/);
    await open.close();
    expect(calls).toBe(1);
  });

  it("prints how long the agent has been working", async () => {
    let calls = 0;
    const open = await listen(() => {
      calls += 1;
      return { status: 200, body: { incident: view(calls < 3 ? "AGENT_RUNNING" : "PR_OPEN") } };
    });
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const clock = { time: 0 };
    await pollIncident(open.base, "inc_poll", {
      intervalMs: 30_000,
      timeoutMs: 120_000,
      now: () => clock.time,
      sleep: async (ms) => {
        clock.time += ms;
      },
    });
    spy.mockRestore();
    await open.close();
    expect(lines).toEqual([
      "  … AGENT_RUNNING",
      "  … still AGENT_RUNNING after 30s",
      "  … PR_OPEN",
    ]);
  });
});
