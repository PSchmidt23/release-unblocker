import { describe, expect, it } from "vitest";
import { branchNamesFromText, selectFixBranch, type ScannedBranch } from "../src/branch.js";

const START = "2026-11-30T23:00:00.000Z";
const FRESH = "2026-11-30T23:10:00.000Z";
const STALE = "2026-11-30T22:00:00.000Z";

function tip(name: string, committedAt: string, aheadBy: number): ScannedBranch {
  return { name, committedAt, aheadBy };
}

const base = {
  runStartedAt: START,
  incidentBranch: "ci-fail-test",
  text: "",
  scanned: [] as ScannedBranch[],
  verifiedNames: [] as string[],
};

describe("selectFixBranch", () => {
  it("uses the SDK branch and ignores the scan", () => {
    const picked = selectFixBranch({
      ...base,
      sdkBranch: "cursor/from-sdk",
      scanned: [tip("cursor/other", FRESH, 3)],
      text: "BRANCH: cursor/other",
      verifiedNames: ["cursor/other"],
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

  it("accepts a BRANCH line only when that cursor branch was verified", () => {
    const text = "Done.\nBRANCH: cursor/fix-jpy-discount-conversion-cfa1";
    expect(selectFixBranch({ ...base, text, verifiedNames: [] })).toEqual({});
    expect(selectFixBranch({
      ...base,
      text,
      verifiedNames: ["cursor/fix-jpy-discount-conversion-cfa1"],
    })).toEqual({
      branch: "cursor/fix-jpy-discount-conversion-cfa1",
      source: "text_verified",
    });
  });

  it("does not accept a verified name the scan already showed is not ahead", () => {
    expect(selectFixBranch({
      ...base,
      text: "BRANCH: cursor/not-ahead",
      scanned: [tip("cursor/not-ahead", FRESH, 0)],
      verifiedNames: ["cursor/not-ahead"],
    })).toEqual({});
  });

  it("does not accept a verified name outside the cursor namespace", () => {
    expect(selectFixBranch({
      ...base,
      text: "BRANCH: main",
      verifiedNames: ["main"],
    })).toEqual({});
    expect(branchNamesFromText("BRANCH: <name>").explicit).toBeUndefined();
  });

  it("keeps an explicit BRANCH line ahead of other mentions", () => {
    const text = "See cursor/fix-other\nBRANCH: cursor/fix-named";
    expect(selectFixBranch({
      ...base,
      text,
      verifiedNames: ["cursor/fix-other", "cursor/fix-named"],
    })).toEqual({ branch: "cursor/fix-named", source: "text_verified" });
  });

  it("does not fall back to a mention when the BRANCH line does not exist", () => {
    const text = "See cursor/fix-other\nBRANCH: cursor/fix-missing";
    expect(selectFixBranch({
      ...base,
      text,
      verifiedNames: ["cursor/fix-other"],
    })).toEqual({});
  });
});
