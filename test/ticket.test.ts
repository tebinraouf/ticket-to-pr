import { describe, expect, it } from "vitest";
import { parseMarkdownTicket } from "../src/ticket.js";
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
