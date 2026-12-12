import { describe, expect, it } from "vitest";
import { issueToTicket, parseMarkdownTicket } from "../src/ticket.js";
import { parseVerdict } from "../src/review.js";

describe("parseMarkdownTicket", () => {
  it("reads id, title, body and checklist items", () => {
    const t = parseMarkdownTicket(
      ["id: PAY-42", "# Refunds round the wrong way", "", "Refunds of odd cents lose a penny.", "", "- [ ] Round half up", "- [x] Add a test"].join("\n"),
      "fallback",
    );
    expect(t).toEqual({
      id: "PAY-42",
      title: "Refunds round the wrong way",
      body: "Refunds of odd cents lose a penny.",
      acceptanceCriteria: ["Round half up", "Add a test"],
    });
  });

  it("falls back to the file name for the id", () => {
    expect(parseMarkdownTicket("# Title\nBody", "ABC-1").id).toBe("ABC-1");
  });
});

describe("parseVerdict", () => {
  it("reads a JSON verdict, even with surrounding text", () => {
    expect(parseVerdict('Here you go: {"verdict":"approve","issues":[]}')).toEqual({ verdict: "approve", issues: [] });
  });

  it("fails closed on anything it cannot parse", () => {
    expect(parseVerdict("looks good to me!").verdict).toBe("request_changes");
    expect(parseVerdict('{"verdict":"ship it"}').verdict).toBe("request_changes");
  });
});

describe("issueToTicket", () => {
  it("names the run after the repo and number, and keeps the link and checklist", () => {
    const t = issueToTicket({
      number: 42,
      title: "Refunds lose a cent",
      body: "id: EVIL-1\nOdd amounts.\n\n- [ ] Parts add up",
      url: "https://github.com/acme/payments-api/issues/42",
    });
    expect(t.id).toBe("payments-api-42");
    expect(t.title).toBe("Refunds lose a cent");
    expect(t.acceptanceCriteria).toEqual(["Parts add up"]);
    expect(t.url).toBe("https://github.com/acme/payments-api/issues/42");
  });
});
