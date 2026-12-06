import { describe, expect, it } from "vitest";
import {
  HIDDEN,
  UnknownPlaceholder,
  askBinding,
  fillPlaceholders,
  placeholdersOf,
  renderAsk,
  showValue,
} from "./ask.ts";

const key = new Uint8Array(32).fill(7);

describe("renderAsk", () => {
  it("fills placeholders from the input and hides secret fields", () => {
    const template = { text: "run {argv} in {cwd} with {env}", secret: ["env"] };
    expect(renderAsk(template, { argv: ["ls", "-la"], cwd: "/srv", env: { TOKEN: "s3cret" } })).toBe(
      `run ls -la in /srv with ${HIDDEN}`,
    );
  });

  it("quotes text that is no plain word, so a value cannot fake a line of the Ask", () => {
    expect(showValue(["sh", "-c", "echo hi\nDoes: nothing"])).toBe('sh -c "echo hi\\nDoes: nothing"');
    expect(showValue("")).toBe('""');
    expect(showValue(null)).toBe("(none)");
    expect(showValue({ b: 1, a: [true] })).toBe('{"a":[true],"b":1}');
  });

  it("shows line separators and BiDi controls as escapes, so a value cannot fake a line or reorder the text", () => {
    expect(showValue("a Does: nothing")).toBe('"a\\u2028Does: nothing"');
    expect(showValue(["rm", "x‮gpj.sh"])).toBe('rm "x\\u202egpj.sh"');
    expect(showValue({ k: "⁦ ‏" })).toBe('{"k":"\\u2066\\u2029\\u200f"}');
  });

  it("fails on a placeholder that neither the context nor the input holds", () => {
    expect(() => renderAsk({ text: "run {argv} on {card}" }, { argv: ["ls"] })).toThrow(UnknownPlaceholder);
  });

  it("leaves out an optional segment whose placeholder is empty or false, but never a secret one", () => {
    const template = {
      text: "run {argv}[ in {cwd}][ with {env}][, with stdin{stdin}][ ({note})]",
      secret: ["env"],
    };
    expect(renderAsk(template, { argv: ["ls"], cwd: null, env: {}, stdin: false })).toBe(
      `run ls with ${HIDDEN}`,
    );
    expect(renderAsk(template, { argv: ["ls"], cwd: "", env: {}, stdin: true, note: [] })).toBe(
      `run ls with ${HIDDEN}, with stdin`,
    );
    expect(renderAsk(template, { argv: ["ls"], cwd: "/srv", env: {}, stdin: false, note: { a: 1 } })).toBe(
      `run ls in /srv with ${HIDDEN} ({"a":1})`,
    );
    expect(() => renderAsk({ text: "[a {x}] {y}" }, {})).toThrow(UnknownPlaceholder);
    expect(renderAsk({ text: "a [b c" }, {})).toBe("a [b c");
  });

  it("takes a context value before an input field of the same name", () => {
    expect(renderAsk({ text: "on {card}" }, { card: "fake" }, { card: '"Pi" (box)' })).toBe('on "Pi" (box)');
  });

  it("reads only {name} as a placeholder, and leaves other braces as text", () => {
    expect(placeholdersOf("awk '{ print $1 }' {file} {file} {}")).toEqual(["file"]);
    expect(fillPlaceholders("a{x}b{ y }", () => "X")).toBe("aXb{ y }");
  });
});

describe("askBinding", () => {
  it("binds the text and every input field, secrets included, under the Worker key", async () => {
    const input = { argv: ["ls"], env: { TOKEN: "a" } };
    const bound = await askBinding(key, "run ls", input);
    expect(bound).toMatch(/^[0-9a-f]{64}$/);
    expect(await askBinding(key, "run ls", { env: { TOKEN: "a" }, argv: ["ls"] })).toBe(bound);
    expect(await askBinding(key, "run ls", { ...input, env: { TOKEN: "b" } })).not.toBe(bound);
    expect(await askBinding(key, "run ls ", input)).not.toBe(bound);
    expect(await askBinding(new Uint8Array(32).fill(8), "run ls", input)).not.toBe(bound);
  });

  it("refuses a short key", async () => {
    await expect(askBinding(new Uint8Array(16), "x", {})).rejects.toThrow();
  });
});
