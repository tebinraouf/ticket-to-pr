import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { Ticket } from "./types.js";

/**
 * Loads a ticket from JSON ({ id, title, body, acceptanceCriteria? }) or
 * Markdown. In Markdown the first "# heading" is the title, an optional
 * "id: X" line sets the id (otherwise the file name), and "- [ ]" items
 * become acceptance criteria.
 */
export async function loadTicket(file: string): Promise<Ticket> {
  const text = await readFile(file, "utf8");
  if (extname(file) === ".json") {
    const t = JSON.parse(text) as Partial<Ticket>;
    if (!t.id || !t.title || !t.body) throw new Error(`${file}: ticket needs id, title and body`);
    return { id: t.id, title: t.title, body: t.body, acceptanceCriteria: t.acceptanceCriteria };
  }
  return parseMarkdownTicket(text, basename(file, extname(file)));
}

export function parseMarkdownTicket(text: string, fallbackId: string): Ticket {
  const lines = text.split("\n");
  let id = fallbackId;
  let title = "";
  const body: string[] = [];
  const criteria: string[] = [];
  for (const line of lines) {
    const idMatch = line.match(/^id:\s*(\S+)/i);
    if (idMatch && !title) {
      id = idMatch[1]!;
      continue;
    }
    const heading = line.match(/^#\s+(.+)/);
    if (heading && !title) {
      title = heading[1]!.trim();
      continue;
    }
    const check = line.match(/^\s*-\s*\[[ xX]\]\s+(.+)/);
    if (check) criteria.push(check[1]!.trim());
    else body.push(line);
  }
  if (!title) throw new Error("ticket markdown needs a '# Title' heading");
  return {
    id,
    title,
    body: body.join("\n").trim(),
    acceptanceCriteria: criteria.length ? criteria : undefined,
  };
}

/**
 * A GitHub issue as a ticket. The id carries the repo name so the same issue
 * number in two repos gives two runs. Checklist items in the issue body
 * become acceptance criteria, as in a Markdown ticket.
 */
export function issueToTicket(issue: { number: number; title: string; body?: string; url: string }): Ticket {
  const repo = issue.url.match(/\/([^/]+)\/issues\/\d+/)?.[1] ?? "issue";
  const parsed = parseMarkdownTicket(`# ${issue.title}\n${issue.body ?? ""}`, `${repo}-${issue.number}`);
  return { ...parsed, url: issue.url };
}
