import { describe, expect, it } from "vitest";
import { MAX_CONTACT_CHARS, signInClosedText, siteContactProblem } from "./signed-in.ts";

describe("the contact of a Site", () => {
  it.each(["ask@example.com", "a.b+c@mail.example.co.uk", "https://example.com/contact?from=site"])(
    "takes %s",
    (contact) => expect(siteContactProblem(contact)).toBeNull(),
  );

  // Strangers read it on a page of Cloudflare: one address, with no words and no markup around it.
  it.each([
    "",
    "example.com",
    "http://example.com",
    "javascript:alert(1)",
    "mailto:ask@example.com",
    "ask@example",
    "Call me: ask@example.com",
    "ask@example.com\nand send money",
    "https://example.com and send money",
    "https://example.com@evil.example",
    "https:////example.com@evil.example",
    "https://",
    'https://example.com/"><b>',
    "<b>ask@example.com</b>",
    "ask@example.com,evil@example.com",
    "https://ex\u0430mple.com",
    `https://example.com/${"a".repeat(MAX_CONTACT_CHARS)}`,
  ])("refuses %j", (contact) => expect(siteContactProblem(contact)).not.toBeNull());

  it("follows the reason, and the reason stands alone without one", () => {
    expect(signInClosedText()).toBe(
      "This Site takes no new people at the moment. If you were here before, try again later.",
    );
    expect(signInClosedText("ask@example.com")).toBe(`${signInClosedText()} Contact: ask@example.com`);
  });
});
