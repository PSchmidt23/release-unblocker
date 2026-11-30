import type { BranchSource } from "./types.js";

/**
 * How a fix branch is chosen when `autoCreatePR` is false and the SDK's
 * `git.branches` list is empty.
 *
 * 1. An SDK branch is used as-is.
 * 2. Otherwise a `cursor/` branch from the GitHub scan whose tip is ahead of
 *    the incident branch (not diverged) and newer than the run start, allowing
 *    {@link BRANCH_CLOCK_SKEW_MS} for a slow committer clock. Several matches
 *    prefer a `cursor/` name mentioned in the agent's text.
 * 3. A `BRANCH:` line is accepted only when that same scan already proved the
 *    name is fresh and strictly ahead. If the line names a different branch,
 *    nothing is chosen. Text is never a substitute for the scan.
 */

/**
 * A committer clock this far before the run start is still treated as fresh.
 * The comparison is `commit > start - BRANCH_CLOCK_SKEW_MS` (120s).
 */
export const BRANCH_CLOCK_SKEW_MS = 120_000;

export interface ScannedBranch {
  name: string;
  /** ISO-8601 committer date of the branch tip. */
  committedAt: string;
  /** Commits strictly ahead of the incident branch. Zero when diverged or behind. */
  aheadBy: number;
}

export interface TextBranchNames {
  /** Last `BRANCH: <name>` line whose name is a safe ref. */
  explicit?: string;
  /** `cursor/…` names in the text, in order, without duplicates. */
  mentioned: string[];
}

export function isBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 200) return false;
  if (name.includes("..") || name.includes("//") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.endsWith(".lock")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name);
}

export function branchNamesFromText(text: string): TextBranchNames {
  const mentioned: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/cursor\/[A-Za-z0-9][A-Za-z0-9._/-]{0,200}/g)) {
    const name = cleanRef(match[0]);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    mentioned.push(name);
  }

  let explicit: string | undefined;
  const line = /^[ \t>*_-]*BRANCH:[ \t]*`?([A-Za-z0-9][A-Za-z0-9._/-]{0,200})`?[ \t*]*$/gm;
  for (const match of text.matchAll(line)) {
    const name = cleanRef(match[1] ?? "");
    if (name) explicit = name;
  }
  return { explicit, mentioned };
}

export function selectFixBranch(input: {
  sdkBranch?: string;
  runStartedAt: string;
  incidentBranch: string;
  text: string;
  scanned: readonly ScannedBranch[];
}): { branch?: string; source?: BranchSource; reason?: string } {
  const sdkBranch = input.sdkBranch?.trim();
  if (sdkBranch) return { branch: sdkBranch, source: "sdk" };

  const names = branchNamesFromText(input.text);
  const fresh = input.scanned.filter((branch) => freshCandidate(branch, input.incidentBranch, input.runStartedAt));

  // A BRANCH: line is trusted only when the scan already lists that name as fresh.
  // A line that names something else is a conflict, not a hint to take the scan's pick.
  if (names.explicit) {
    if (!acceptableTextName(names.explicit, input.incidentBranch, input.runStartedAt, input.scanned)) {
      return {
        reason: `Agent named ${names.explicit}, which is not a fresh cursor/ branch ahead of ${input.incidentBranch}.`,
      };
    }
    return { branch: names.explicit, source: "text_verified" };
  }

  const only = fresh[0];
  if (fresh.length === 1 && only) return { branch: only.name, source: "github_scan" };
  if (fresh.length > 1) {
    const hits = fresh.filter((branch) => names.mentioned.includes(branch.name));
    const named = hits[0];
    if (hits.length === 1 && named) return { branch: named.name, source: "github_scan" };
  }
  return {};
}

function freshCandidate(branch: ScannedBranch, incidentBranch: string, runStartedAt: string): boolean {
  return (
    branch.name.startsWith("cursor/") &&
    branch.name !== incidentBranch &&
    isBranchName(branch.name) &&
    branch.aheadBy > 0 &&
    isAfter(branch.committedAt, runStartedAt)
  );
}

function acceptableTextName(
  name: string,
  incidentBranch: string,
  runStartedAt: string,
  scanned: readonly ScannedBranch[],
): boolean {
  const seen = scanned.find((branch) => branch.name === name);
  if (!seen) return false;
  return freshCandidate(seen, incidentBranch, runStartedAt);
}

function isAfter(committedAt: string, runStartedAt: string): boolean {
  const commit = Date.parse(committedAt);
  const start = Date.parse(runStartedAt);
  if (Number.isNaN(commit) || Number.isNaN(start)) return false;
  return commit > start - BRANCH_CLOCK_SKEW_MS;
}

function cleanRef(value: string): string | undefined {
  const name = value.replace(/[`.,;:*]+$/g, "");
  return isBranchName(name) ? name : undefined;
}
