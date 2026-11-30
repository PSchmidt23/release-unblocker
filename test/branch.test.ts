import { describe, expect, it } from "vitest";
import { BRANCH_CLOCK_SKEW_MS, branchNamesFromText, selectFixBranch, type ScannedBranch } from "../src/branch.js";

const START = "2026-11-30T23:00:00.000Z";
const FRESH = "2026-11-30T23:10:00.000Z";
const STALE = "2026-11-30T22:00:00.000Z";

function tip(name: string, committedAt: string, aheadBy: number): ScannedBranch {
  return { name, committedAt, aheadBy };
}

function missed(name: string) {
  return { reason: `Agent named ${name}, which is not a fresh cursor/ branch ahead of ci-fail-test.` };
}

const base = {
  runStartedAt: START,
  incidentBranch: "ci-fail-test",
  text: "",
  scanned: [] as ScannedBranch[],
};

describe("selectFixBranch", () => {
  it("uses the SDK branch and ignores the scan", () => {
    const picked = selectFixBranch({
      ...base,
      sdkBranch: "cursor/from-sdk",
      scanned: [tip("cursor/other", FRESH, 3)],
      text: "BRANCH: cursor/other",
    });
    expect(picked).toEqual({ branch: "cursor/from-sdk", source: "sdk" });
  });

  it("picks the single cursor branch that is new and ahead", () => {
    const picked = selectFixBranch({
      ...base,
      scanned: [
        tip("cursor/old-fix", STALE, 4),
        tip("cursor/not-ahead", FRESH, 0),
        tip("cursor/fix-jpy-discount-conversion-cfa1", FRESH, 1),
      ],
    });
    expect(picked).toEqual({
      branch: "cursor/fix-jpy-discount-conversion-cfa1",
      source: "github_scan",
    });
  });

  it("prefers the name in the agent text when several branches qualify", () => {
    const text = "**Branch pushed:** `cursor/fix-jpy-discount-conversion-cfa1`";
    const picked = selectFixBranch({
      ...base,
      text,
      scanned: [
        tip("cursor/fix-other", FRESH, 1),
        tip("cursor/fix-jpy-discount-conversion-cfa1", FRESH, 2),
      ],
    });
    expect(picked).toEqual({
      branch: "cursor/fix-jpy-discount-conversion-cfa1",
      source: "github_scan",
    });
    expect(branchNamesFromText(text).mentioned).toEqual(["cursor/fix-jpy-discount-conversion-cfa1"]);
  });

  it("does not guess when several branches qualify and the text names none", () => {
    const picked = selectFixBranch({
      ...base,
      text: "I pushed a branch.",
      scanned: [tip("cursor/one", FRESH, 1), tip("cursor/two", FRESH, 1)],
    });
    expect(picked).toEqual({});
  });

  it("accepts a BRANCH line only when the scan shows that branch is fresh and ahead", () => {
    const text = "Done.\nBRANCH: cursor/fix-jpy-discount-conversion-cfa1";
    const name = "cursor/fix-jpy-discount-conversion-cfa1";
    expect(selectFixBranch({ ...base, text })).toEqual(missed(name));
    expect(selectFixBranch({
      ...base,
      text,
      scanned: [tip(name, STALE, 2)],
    })).toEqual(missed(name));
    expect(selectFixBranch({
      ...base,
      text,
      scanned: [tip(name, FRESH, 0)],
    })).toEqual(missed(name));
    expect(selectFixBranch({
      ...base,
      text,
      scanned: [tip(name, FRESH, 1)],
    })).toEqual({ branch: name, source: "text_verified" });
  });

  it("rejects a stale leftover even when the BRANCH line names it", () => {
    expect(selectFixBranch({
      ...base,
      text: "BRANCH: cursor/fix-jpy-discount-conversion-cfa1",
      scanned: [tip("cursor/fix-jpy-discount-conversion-cfa1", STALE, 3)],
    })).toEqual(missed("cursor/fix-jpy-discount-conversion-cfa1"));
  });

  it("accepts a tip inside the 120s clock-skew window and rejects the boundary", () => {
    const startMs = Date.parse(START);
    const inside = new Date(startMs - BRANCH_CLOCK_SKEW_MS + 1).toISOString();
    const boundary = new Date(startMs - BRANCH_CLOCK_SKEW_MS).toISOString();
    expect(BRANCH_CLOCK_SKEW_MS).toBe(120_000);
    expect(selectFixBranch({
      ...base,
      text: "BRANCH: cursor/fix-skew",
      scanned: [tip("cursor/fix-skew", inside, 1)],
    })).toEqual({ branch: "cursor/fix-skew", source: "text_verified" });
    expect(selectFixBranch({
      ...base,
      scanned: [tip("cursor/fix-skew", inside, 1)],
    })).toEqual({ branch: "cursor/fix-skew", source: "github_scan" });
    expect(selectFixBranch({
      ...base,
      scanned: [tip("cursor/fix-skew", boundary, 1)],
    })).toEqual({});
  });

  it("does not take the only fresh branch when BRANCH names a different one", () => {
    expect(selectFixBranch({
      ...base,
      text: "BRANCH: cursor/fix-other",
      scanned: [tip("cursor/fix-real", FRESH, 1)],
    })).toEqual(missed("cursor/fix-other"));
  });

  it("does not accept a verified name the scan already showed is not ahead", () => {
    expect(selectFixBranch({
      ...base,
      text: "BRANCH: cursor/not-ahead",
      scanned: [tip("cursor/not-ahead", FRESH, 0)],
    })).toEqual(missed("cursor/not-ahead"));
  });

  it("does not accept a verified name outside the cursor namespace", () => {
    expect(selectFixBranch({
      ...base,
      text: "BRANCH: main",
      scanned: [tip("main", FRESH, 1)],
    })).toEqual(missed("main"));
    expect(branchNamesFromText("BRANCH: <name>").explicit).toBeUndefined();
  });

  it("keeps an explicit BRANCH line ahead of other mentions", () => {
    const text = "See cursor/fix-other\nBRANCH: cursor/fix-named";
    expect(selectFixBranch({
      ...base,
      text,
      scanned: [tip("cursor/fix-other", FRESH, 1), tip("cursor/fix-named", FRESH, 1)],
    })).toEqual({ branch: "cursor/fix-named", source: "text_verified" });
  });

  it("does not fall back to another fresh branch when the BRANCH line is missing on GitHub", () => {
    const text = "See cursor/fix-other\nBRANCH: cursor/fix-missing";
    expect(selectFixBranch({
      ...base,
      text,
      scanned: [tip("cursor/fix-other", FRESH, 1)],
    })).toEqual(missed("cursor/fix-missing"));
  });
});
