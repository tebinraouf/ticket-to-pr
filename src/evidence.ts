import { globToRegExp } from "./guardrails.js";

/** One file's part of a unified diff. */
export interface FileDiff {
  file: string;
  added: string[];
  removed: string[];
  deleted: boolean;
}

/** Splits `git diff` output per file. Paths come from the "+++ b/" and "--- a/" headers. */
export function splitDiff(diff: string): FileDiff[] {
  const out: FileDiff[] = [];
  let cur: FileDiff | undefined;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = { file: line.replace(/^diff --git a\/.* b\//, ""), added: [], removed: [], deleted: false };
      out.push(cur);
      inHunk = false;
    } else if (!cur) {
      continue;
    } else if (line.startsWith("@@")) {
      inHunk = true;
    } else if (!inHunk) {
      if (line.startsWith("deleted file mode")) cur.deleted = true;
    } else if (line.startsWith("+")) {
      cur.added.push(line.slice(1));
    } else if (line.startsWith("-")) {
      cur.removed.push(line.slice(1));
    }
  }
  return out;
}

export function isTestFile(file: string, testGlobs: string[]): boolean {
  return testGlobs.some((g) => globToRegExp(g).test(file));
}

const SKIP = /\b(?:it|test|describe)\.(?:skip|todo)\b|\bx(?:it|describe|test)\s*\(|@pytest\.mark\.skip|@unittest\.skip|\bt\.Skip\(|@Ignore\b|@Disabled\b|#\[ignore\]/;
const ASSERT = /\bexpect\s*\(|\bassert\w*\b|\bshould\b|\.toBe|\.toEqual|\brequire\.\w+\(t\b/;

/**
 * Ways a change can make tests pass without making the code right: deleting
 * a test file, skipping tests, or removing more assertions than it adds.
 * An agent told "the tests fail" will sometimes do exactly this.
 */
export function testTampering(files: FileDiff[], testGlobs: string[]): string[] {
  const problems: string[] = [];
  for (const f of files) {
    if (!isTestFile(f.file, testGlobs)) continue;
    if (f.deleted) {
      problems.push(`${f.file}: test file deleted`);
      continue;
    }
    const skipped = f.added.filter((l) => SKIP.test(l)).length - f.removed.filter((l) => SKIP.test(l)).length;
    if (skipped > 0) problems.push(`${f.file}: ${skipped} test${skipped > 1 ? "s" : ""} newly skipped`);
    const lost = f.removed.filter((l) => ASSERT.test(l)).length - f.added.filter((l) => ASSERT.test(l)).length;
    if (lost > 0) problems.push(`${f.file}: ${lost} assertion${lost > 1 ? "s" : ""} removed and not replaced`);
  }
  return problems;
}

const MANIFESTS = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|go\.mod|Cargo\.toml|Gemfile|pom\.xml|build\.gradle(\.kts)?|composer\.json)$/;

/** Dependency manifests the change touched. A person should approve anything new the code pulls in. */
export function dependencyChanges(files: FileDiff[]): string[] {
  return files.filter((f) => MANIFESTS.test(f.file) && f.added.length > 0).map((f) => f.file);
}

const RISKY: [RegExp, string][] = [
  [/auth|login|session|token|password|permission|acl|oauth|jwt/i, "access control"],
  [/pay|billing|invoice|refund|money|price|ledger|charge/i, "money"],
  [/migrat|schema|\.sql$/i, "data migration"],
  [/crypt|secret|sign|hash/i, "cryptography or secrets"],
  [/deploy|infra|docker|terraform|k8s|helm/i, "deployment"],
];

/**
 * Where a human should look first. Review time is the scarce thing, so the
 * PR says which files carry the most risk and why, instead of leaving the
 * reader to start at the top of the diff.
 */
export function readingOrder(files: FileDiff[], testGlobs: string[]): string[] {
  const testsChanged = files.some((f) => isTestFile(f.file, testGlobs) && f.added.length > 0);
  return files
    .filter((f) => !isTestFile(f.file, testGlobs))
    .map((f) => {
      const reasons = RISKY.filter(([re]) => re.test(f.file) || f.added.some((l) => re.test(l))).map(([, why]) => why);
      const size = f.added.length + f.removed.length;
      if (size > 80) reasons.push(`${size} changed lines`);
      if (!testsChanged) reasons.push("no test changed with it");
      if (f.deleted) reasons.push("file deleted");
      return { f, reasons, score: reasons.length * 100 + size };
    })
    .filter((x) => x.reasons.length > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((x) => `${x.f.file}: ${x.reasons.join(", ")}`);
}

const SECRETS: [string, RegExp][] = [
  ["private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/],
  ["API key (sk-…)", /\bsk-[A-Za-z0-9_-]{32,}/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["Stripe live key", /\b[rs]k_live_[0-9A-Za-z]{20,}/],
];

/**
 * Known credential formats on added lines, as "file: kind". The value is
 * never returned, because gate results end up in PRs and traces.
 * shortcut: matches known formats only, so a plain password passes; run a
 * dedicated scanner as a required check if that matters.
 */
export function addedSecrets(files: FileDiff[]): string[] {
  return files.flatMap((f) => SECRETS.filter(([, re]) => f.added.some((l) => re.test(l))).map(([kind]) => `${f.file}: ${kind}`));
}
