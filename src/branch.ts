import type { BranchSource } from "./types.js";

/**
 * How a fix branch is chosen when `autoCreatePR` is false and the SDK's
 * `git.branches` list is empty.
 *
 * 1. An SDK branch is used as-is.
 * 2. Otherwise a `cursor/` branch whose tip is newer than the run start and
 *    ahead of the incident branch. Several matches prefer the name in the
 *    agent's text.
 * 3. Otherwise a `cursor/` name parsed from that text, and only if GitHub
 *    already confirmed it exists. Text alone is never a branch. A name the
 *    scan already showed is not ahead of the incident branch is skipped.
 */
export interface ScannedBranch {
  name: string;
  /** ISO-8601 committer date of the branch tip. */
  committedAt: string;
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
  /** Names from the agent text that GitHub confirmed exist. */
  verifiedNames: readonly string[];
}): { branch?: string; source?: BranchSource } {
  const sdkBranch = input.sdkBranch?.trim();
  if (sdkBranch) return { branch: sdkBranch, source: "sdk" };

  const names = branchNamesFromText(input.text);
  const fresh = input.scanned.filter((branch) =>
    branch.name.startsWith("cursor/") &&
    branch.name !== input.incidentBranch &&
    isBranchName(branch.name) &&
    branch.aheadBy > 0 &&
    isAfter(branch.committedAt, input.runStartedAt),
  );

  const only = fresh[0];
  if (fresh.length === 1 && only) return { branch: only.name, source: "github_scan" };
  if (fresh.length > 1) {
    const preferred = preferNamed(fresh.map((branch) => branch.name), names);
    if (preferred) return { branch: preferred, source: "github_scan" };
  }

  const verified = new Set(input.verifiedNames);
  if (names.explicit) {
    if (acceptableTextName(names.explicit, input.incidentBranch, verified, input.scanned)) {
      return { branch: names.explicit, source: "text_verified" };
    }
    return {};
  }
  const mentioned = names.mentioned.filter((name) =>
    acceptableTextName(name, input.incidentBranch, verified, input.scanned),
  );
  const mentionedOnly = mentioned[0];
  if (mentioned.length === 1 && mentionedOnly) return { branch: mentionedOnly, source: "text_verified" };
  return {};
}

function preferNamed(matches: string[], names: TextBranchNames): string | undefined {
  if (names.explicit && matches.includes(names.explicit)) return names.explicit;
  const hits = matches.filter((name) => names.mentioned.includes(name));
  return hits.length === 1 ? hits[0] : undefined;
}

function acceptableTextName(
  name: string,
  incidentBranch: string,
  verified: Set<string>,
  scanned: readonly ScannedBranch[],
): boolean {
  if (!name.startsWith("cursor/") || name === incidentBranch || !isBranchName(name) || !verified.has(name)) {
    return false;
  }
  // Existence is required. When the scan already measured this tip, a branch
  // that is not ahead of the incident branch is not a fix.
  const seen = scanned.find((branch) => branch.name === name);
  return !seen || seen.aheadBy > 0;
}

function isAfter(committedAt: string, runStartedAt: string): boolean {
  const commit = Date.parse(committedAt);
  const start = Date.parse(runStartedAt);
  if (Number.isNaN(commit) || Number.isNaN(start)) return false;
  return commit > start;
}

function cleanRef(value: string): string | undefined {
  const name = value.replace(/[`.,;:*]+$/g, "");
  return isBranchName(name) ? name : undefined;
}
