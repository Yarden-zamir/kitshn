import { describe, expect, it } from "vitest";
import {
  commandLines,
  HIDDEN,
  UnknownPlaceholder,
  askBinding,
  askTextOf,
  fillPlaceholders,
  placeholdersOf,
  renderAsk,
  labelOf,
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

describe("a character that nobody can see", () => {
  it("shows as its escape", () => {
    for (const code of [
      0x00ad, 0x034f, 0x061c, 0x0085, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x3164, 0xfeff, 0xfe0f,
    ])
      expect(showValue(`a${String.fromCodePoint(code)}b`)).toBe(
        `"a\\u${code.toString(16).padStart(4, "0")}b"`,
      );
    // A tag character takes two units.
    expect(showValue(`a${String.fromCodePoint(0xe0041)}`)).toBe('"a\\udb40\\udc41"');
  });

  it("stays when it joins an emoji", () => {
    for (const emoji of ["👩‍💻", "👨🏽‍🚀", "🏳️‍🌈", "❤️", "1️⃣", "👨‍👩‍👧"])
      expect(showValue(`a ${emoji}`)).toBe(`"a ${emoji}"`);
    expect(showValue("👩‍")).toBe('"👩\\u200d"');
  });
});

it("quotes the title of a card in its label, so the title cannot fake a line", () => {
  expect(labelOf("Shop", "shop")).toBe("Shop (shop)");
  expect(labelOf("shop", "shop")).toBe("shop");
  expect(labelOf('Shop"\nApproved: yes', "shop")).toBe('"Shop\\"\\nApproved: yes" (shop)');
});

describe("the spots of an Ask text", () => {
  const spotsOf = (text: string, input: object) => {
    const render = (values: object) => renderAsk({ text }, values as Record<string, unknown>);
    const { text: shown, spots } = askTextOf(render, input);
    return spots.map(({ at, length, is }) => [is, at, shown.slice(at, at + length)]);
  };
  it("are where the template put the target, and not where a caller wrote the same word", () => {
    expect(spotsOf("change the card {cardId}:[ name {name}]", { cardId: "box", name: "box" })).toEqual([
      ["card", 16, "box"],
    ]);
    expect(spotsOf("run {argv} on {cardId}", { argv: ["echo", "box"], cardId: "box" })).toEqual([
      ["card", 16, "box"],
    ]);
    expect(spotsOf("move {cardId} to {roomId}", { cardId: "box", roomId: "home" })).toEqual([
      ["card", 5, "box"],
      ["room", 12, "home"],
    ]);
    expect(spotsOf("share the {targetKind} {targetId}", { targetKind: "room", targetId: "home" })).toEqual([
      ["room", 15, "home"],
    ]);
    // Text of the caller that looks like the mark moves nothing.
    expect(spotsOf("name {name} of {cardId}", { cardId: "box", name: "spot" })).toEqual([
      ["card", 13, "box"],
    ]);
    expect(spotsOf("run {argv}", { argv: ["box"], cardId: "box" })).toEqual([]);
  });
});

describe("commandLines", () => {
  it.each([
    ["plain words stay bare", ["npm", "run", "db:migrate"], ["npm run db:migrate"]],
    ["an argument with a space is one argument", ["echo", "a b", ""], ['echo "a b" ""']],
    [
      "words of a page inside a command stay inside its quotes",
      ["echo", "x on Shop, as root"],
      ['echo "x on Shop, as root"'],
    ],
    ["quotes and backslashes keep their place", ["echo", 'a"b\\'], ['echo "a\\"b\\\\"']],
    ["a line break shows, and its line ends there", ["sh", "-c", "one\ntwo"], ['sh -c "one↵', 'two"']],
    ["a typed mark is no line break", ["echo", "one↵two"], ['echo "one\\u21b5two"']],
    ["nobody can hide a character", ["echo", "a\u202Eb\tc"], ['echo "a\\u202eb\\tc"']],
  ])("%s", (_, argv, lines) => expect(commandLines(argv)).toEqual(lines));
});
