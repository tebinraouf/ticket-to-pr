import { globToRegExp } from "./guardrails.js";

/** One file's part of a unified diff. */
export interface FileDiff {
  file: string;
  added: string[];
  removed: string[];
  deleted: boolean;
  /** The new side of each hunk, unchanged lines included, so a comment opened on one of those is still seen. */
  hunks: { text: string; added: boolean }[][];
}

/** Splits `git diff` output per file. Paths come from the "+++ b/" and "--- a/" headers. */
export function splitDiff(diff: string): FileDiff[] {
  const out: FileDiff[] = [];
  let cur: FileDiff | undefined;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = { file: line.replace(/^diff --git a\/.* b\//, ""), added: [], removed: [], deleted: false, hunks: [] };
      out.push(cur);
      inHunk = false;
    } else if (!cur) {
      continue;
    } else if (line.startsWith("@@")) {
      inHunk = true;
      cur.hunks.push([]);
    } else if (!inHunk) {
      if (line.startsWith("deleted file mode")) cur.deleted = true;
    } else if (line.startsWith("+")) {
      cur.added.push(line.slice(1));
      cur.hunks.at(-1)!.push({ text: line.slice(1), added: true });
    } else if (line.startsWith("-")) {
      cur.removed.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      cur.hunks.at(-1)!.push({ text: line.slice(1), added: false });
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

const DOCS = /\.(?:mdx?|txt|rst)$/i;

/**
 * Whole words only, tested after splitWords, so "sign" matches signToken but
 * not design. The optional third pattern is tested on the path alone.
 */
const RISKY: [RegExp, string, RegExp?][] = [
  [
    /\b(?:o?auth[nz]?|(?:un|re|de)?(?:authenticat|authori[sz])(?:e[ds]?|ing|ions?|ors?|ers?)|log[io]ns?|signin|sessions?|tokens?|passwords?|permissions?|acls?|jwts?)\d*\b/i,
    "access control",
  ],
  [
    /\b(?:(?:re|pre)?pay(?:s|ing|ments?|ers?|ees?|outs?|able|roll|pal)?|billing|invoic(?:e[ds]?|ing)|refund(?:s|ed|ing|able)?|money|pric(?:e[ds]?|ing)|ledgers?|(?:re|sur)?charg(?:e[ds]?|ing|ebacks?))\d*\b/i,
    "money",
  ],
  [/\b(?:migrat(?:e[ds]?|ing|ions?|ors?)|schemas?|schemata)\d*\b/i, "data migration", /\.sql$/i],
  // "secrets" counts in a path only: in code it is as often a list of scan results as a credential.
  [
    /\b(?:\w*crypt(?!ic\b)\w*|secret|(?:un|pre|co)?sign(?:s|ed|ers?|ing|atures?)?|(?:re)?hash(?:e[ds]|ers?|ing)?)\d*\b/i,
    "cryptography or secrets",
    /\bsecrets\b/i,
  ],
  [/\b(?:(?:re|un)?deploy(?:s|ed|ers?|ing|ments?)?|infra(?:structure)?|docker\w*|terraform|k8s|helm)\d*\b/i, "deployment"],
];

/** Puts spaces between the words of camelCase and snake_case names. "JWTs" stays one word. */
function splitWords(text: string): string {
  return text.replace(/[a-z0-9](?=[A-Z])|[A-Z](?=[A-Z](?!s\b)[a-z])/g, "$& ").replace(/_/g, " ");
}

const SLASH_FILES = /\.(?:[cm]?[jt]sx?|java|kts?|go|rs|[ch]|cc|cpp|hpp|cs|swift|php|scala|dart|groovy|gradle|s?css|less|vue|svelte|html?|proto|sol|prisma)$/i;
const HASH_FILES = /(?:\.(?:pyi?|rb|sh|bash|zsh|ya?ml|toml|tf|hcl|exs?|r|pl)|(?:^|\/)(?:Dockerfile|Makefile)[^/]*)$/i;
// Both match strings first, so "/*" or "#" inside a string does not hide the code after it.
const SLASH_COMMENT = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[^]|[^`\\])*`|(?<![:\\])(?:\/\*[^]*?(?:\*\/|$)|\/\/.*)|<!--[^]*?(?:-->|$)/g;
const HASH_COMMENT = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(?<!\S)#.*/g;
/** A hunk that starts with " * text" lines starts inside a block comment. */
const COMMENT_TAIL = /^(?:[ \t]*\*(?:[ \t/].*)?(?:\n|$))+/;

/**
 * The added lines without their comments. A file type not listed above keeps
 * its comments: a file listed for no reason beats a risky one left out.
 */
function addedCode(f: FileDiff): string[] {
  const slash = SLASH_FILES.test(f.file);
  if (!slash && !HASH_FILES.test(f.file)) return f.added;
  const blank = (comment: string) => comment.replace(/./g, " ");
  return f.hunks.flatMap((hunk) => {
    let text = hunk.map((l) => l.text).join("\n");
    if (slash) text = text.replace(COMMENT_TAIL, blank);
    text = text.replace(slash ? SLASH_COMMENT : HASH_COMMENT, (m) => (/^["'`]/.test(m) ? m : blank(m)));
    return text.split("\n").filter((_, i) => hunk[i]?.added);
  });
}

/**
 * The same risks on every changed line and path, comments, tests and removed
 * lines included. For deciding what may merge without a person, where a
 * false alarm costs a look and a miss costs far more.
 */
export function riskyAnywhere(files: FileDiff[]): string[] {
  return files.flatMap((f) => {
    const path = splitWords(f.file);
    const text = [path, ...[...f.added, ...f.removed].map(splitWords)].join("\n");
    return RISKY.filter(([words, , inPath]) => words.test(text) || inPath?.test(path)).map(([, why]) => `${f.file}: ${why}`);
  });
}

/**
 * Where a human should look first. Review time is the scarce thing, so the
 * PR says which files carry the most risk and why, instead of leaving the
 * reader to start at the top of the diff.
 */
export function readingOrder(files: FileDiff[], testGlobs: string[]): string[] {
  const testsChanged = files.some((f) => isTestFile(f.file, testGlobs) && f.added.length > 0);
  return files
    .filter((f) => !isTestFile(f.file, testGlobs) && !DOCS.test(f.file))
    .map((f) => {
      const path = splitWords(f.file);
      const text = [path, ...addedCode(f).map(splitWords)].join("\n");
      const reasons = RISKY.filter(([words, , inPath]) => words.test(text) || inPath?.test(path)).map(([, why]) => why);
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
