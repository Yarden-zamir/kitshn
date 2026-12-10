import { describe, expect, it } from "vitest";
import { createSecretScrubber, expandSecretVariants, ghAddMaskLines, scrubSecrets } from "./secret-mask.ts";

const SECRET = "s3cr3t-T0ken/+=&?";

const streamed = (secrets: readonly string[], chunks: readonly string[]) => {
  const scrubber = createSecretScrubber(secrets);
  return chunks.map((chunk) => scrubber.push(chunk)).join("") + scrubber.flush();
};

describe("the variants of a secret", () => {
  it("holds the raw, URL-encoded, base64 and JSON-escaped forms, longest first", () => {
    const variants = expandSecretVariants(['ab"cd\\ef']);
    expect(variants).toContain('ab"cd\\ef');
    expect(variants).toContain(encodeURIComponent('ab"cd\\ef'));
    expect(variants).toContain(btoa('ab"cd\\ef'));
    expect(variants).toContain('ab\\"cd\\\\ef');
    expect([...variants].sort((a, b) => b.length - a.length)).toEqual(variants);
  });

  it("encodes base64 from UTF-8 and skips it for values under 6 characters", () => {
    expect(expandSecretVariants(["pässwörd"])).toContain(
      btoa(String.fromCharCode(...new TextEncoder().encode("pässwörd"))),
    );
    expect(expandSecretVariants(["abcde"])).toEqual(["abcde"]);
  });

  it("ignores values under 4 characters and dedupes", () => {
    expect(expandSecretVariants(["abc", "", "x"])).toEqual([]);
    expect(expandSecretVariants(["abcd", "abcd"])).toEqual(["abcd"]);
  });

  it("adds each line of 4 or more characters of a multiline secret", () => {
    const variants = expandSecretVariants(["-----BEGIN KEY-----\r\nMIIEabc\nxy\n-----END KEY-----"]);
    expect(variants).toContain("-----BEGIN KEY-----");
    expect(variants).toContain("MIIEabc");
    expect(variants).toContain("-----END KEY-----");
    expect(variants).not.toContain("xy");
  });
});

describe("scrubbing text", () => {
  it("masks every form of a secret and leaves short values alone", () => {
    const variants = expandSecretVariants([SECRET, "abc"]);
    const text = `raw=${SECRET} url=${encodeURIComponent(SECRET)} b64=${btoa(SECRET)} abc`;
    expect(scrubSecrets(text, variants)).toBe("raw=[secret] url=[secret] b64=[secret] abc");
  });

  it("masks the lines of a multiline secret when a log prints them apart", () => {
    const variants = expandSecretVariants(["line-one\nline-two"]);
    expect(scrubSecrets("got line-two then line-one", variants)).toBe("got [secret] then [secret]");
    expect(scrubSecrets("all: line-one\nline-two.", variants)).toBe("all: [secret].");
  });

  it("returns the text unchanged with no variants", () => {
    expect(scrubSecrets("plain", [])).toBe("plain");
  });
});

describe("the streaming scrubber", () => {
  it("masks a secret split at every chunk boundary", () => {
    const text = `before ${SECRET} middle ${btoa(SECRET)} after`;
    const expected = "before [secret] middle [secret] after";
    for (let cut = 0; cut <= text.length; cut += 1) {
      expect(streamed([SECRET], [text.slice(0, cut), text.slice(cut)])).toBe(expected);
    }
    expect(streamed([SECRET], [...text])).toBe(expected);
  });

  it("holds back no more than the longest variant minus one character", () => {
    const scrubber = createSecretScrubber(["abcdef"]);
    const longest = expandSecretVariants(["abcdef"])[0]!.length;
    const out = scrubber.push("x".repeat(100));
    expect(out.length).toBe(100 - (longest - 1));
    expect(scrubber.flush()).toBe("x".repeat(longest - 1));
  });

  it("never splits a surrogate pair between pushes", () => {
    const scrubber = createSecretScrubber(["abcd"]);
    const outs = ["xx😀", "yyyyyyyy"].map((chunk) => scrubber.push(chunk));
    outs.push(scrubber.flush());
    for (const out of outs) expect(out).not.toMatch(/[\uD800-\uDBFF]$/u);
    expect(outs.join("")).toBe("xx😀yyyyyyyy");
  });

  it("passes chunks straight through with no secrets", () => {
    const scrubber = createSecretScrubber(["ab"]);
    expect(scrubber.push("ab ab")).toBe("ab ab");
    expect(scrubber.flush()).toBe("");
  });
});

describe("the GitHub Actions masks", () => {
  it("writes one add-mask line per variant, multiline values line by line, % escaped", () => {
    const lines = ghAddMaskLines(["first-line\nsecond-line", "100%sure"]);
    expect(lines).toContain("::add-mask::first-line");
    expect(lines).toContain("::add-mask::second-line");
    expect(lines).toContain("::add-mask::100%25sure");
    expect(lines).toContain(`::add-mask::${encodeURIComponent("100%sure").replaceAll("%", "%25")}`);
    for (const line of lines) expect(line).not.toMatch(/[\r\n]/u);
  });

  it("writes nothing for short values", () => {
    expect(ghAddMaskLines(["abc"])).toEqual([]);
  });
});
