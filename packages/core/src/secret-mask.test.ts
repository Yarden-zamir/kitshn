import { describe, expect, it } from "vitest";
import {
  createSecretByteScrubber,
  createSecretScrubber,
  expandSecretVariants,
  ghAddMaskLines,
  scrubSecrets,
  secretValuesOf,
} from "./secret-mask.ts";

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

  it("ignores values under 4 characters besides white space, and dedupes", () => {
    expect(expandSecretVariants(["abc", "", "x", "    ", "\t\t\t\t", " ab "])).toEqual([]);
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

  it("masks a value as a shell prints it without quotes, with one space for each run of white space", () => {
    const variants = expandSecretVariants(["  correct  horse\tbattery ", "a  b"]);
    expect(scrubSecrets("it is correct horse battery, a b", variants)).toBe("it is [secret], a b");
  });

  it("masks the lines of a multiline secret when a log prints them apart", () => {
    const variants = expandSecretVariants(["line-one\nline-two"]);
    expect(scrubSecrets("got line-two then line-one", variants)).toBe("got [secret] then [secret]");
    expect(scrubSecrets("all: line-one\nline-two.", variants)).toBe("all: [secret].");
  });

  it("masks overlapping secrets as one range, so no part of either stays", () => {
    const variants = expandSecretVariants(["abcd", "bcd-secretvalue"]);
    expect(scrubSecrets("token=abcd-secretvalue", variants)).toBe("token=[secret]");
    expect(scrubSecrets("x abcd y bcd-secretvalue z", variants)).toBe("x [secret] y [secret] z");
    const text = "token=abcd-secretvalue end";
    for (let cut = 0; cut <= text.length; cut += 1)
      expect(streamed(["abcd", "bcd-secretvalue"], [text.slice(0, cut), text.slice(cut)])).toBe(
        "token=[secret] end",
      );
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

  it("holds back only a tail that may still grow into a secret", () => {
    const scrubber = createSecretScrubber(["abcdef"]);
    expect(scrubber.push("x".repeat(100))).toBe("x".repeat(100));
    expect(scrubber.push("prompt> abc")).toBe("prompt> ");
    expect(scrubber.push("x")).toBe("abcx");
    expect(scrubber.push("token: abcde")).toBe("token: ");
    expect(scrubber.flush()).toBe("abcde");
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

describe("the byte scrubber", () => {
  it("masks UTF-8 secrets split at any byte and keeps bytes that are no UTF-8", () => {
    const secret = "pässwörd-42";
    const encoder = new TextEncoder();
    const input = new Uint8Array([0xff, 0x00, 0x80, ...encoder.encode(` x ${secret} y `), 0xc3]);
    const expected = new Uint8Array([0xff, 0x00, 0x80, ...encoder.encode(" x [secret] y "), 0xc3]);
    for (let cut = 0; cut <= input.byteLength; cut += 1) {
      const scrubber = createSecretByteScrubber([secret]);
      const parts = [
        scrubber.push(input.subarray(0, cut)),
        scrubber.push(input.subarray(cut)),
        scrubber.flush(),
      ];
      expect(Buffer.concat(parts)).toEqual(Buffer.from(expected));
    }
  });

  it("passes chunks through with no secrets", () => {
    const chunk = new Uint8Array([1, 2, 3]);
    expect(createSecretByteScrubber([]).push(chunk)).toBe(chunk);
  });

  it("goes on in another scrubber with what it held back, as if the stream had never changed hands", () => {
    // The shorter secret is whole at some cuts, and `flush` would then show the rest of the longer one.
    const secrets = ["open", "open-sesame"];
    const text = "say open-sesame and open now";
    const bytes = new TextEncoder().encode(text);
    const whole = createSecretScrubber(secrets);
    const expected = whole.push(text) + whole.flush();
    for (let cut = 0; cut <= bytes.length; cut++) {
      const [first, second] = [createSecretByteScrubber(secrets), createSecretByteScrubber(secrets)];
      const parts = [
        first.push(bytes.subarray(0, cut)),
        second.push(first.held()),
        second.push(bytes.subarray(cut)),
        second.flush(),
      ];
      expect(parts.map((part) => new TextDecoder().decode(part)).join("")).toBe(expected);
    }
  });
});

describe("the values to mask", () => {
  it("takes only the values of the secret keys", () => {
    expect(secretValuesOf({ TOKEN: "s3cret", PORT: "8080", DEBUG: "true" }, ["TOKEN", "MISSING"])).toEqual([
      "s3cret",
    ]);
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
