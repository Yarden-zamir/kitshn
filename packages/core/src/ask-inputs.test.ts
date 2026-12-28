import { describe, expect, it } from "vitest";
import {
  addressText,
  always,
  command,
  decides,
  details,
  fieldsOf,
  inputLines,
  leftOut,
  namesOf,
  pairsOf,
  releaseText,
  said,
  saidAs,
  secret,
  spanText,
  utcTime,
  type AnyShows,
  type AskNames,
  type Shows,
} from "./ask-inputs.ts";

const names: AskNames = {
  card: (id) => said`${id}`,
  room: (id) => said`${id}`,
  member: (id) => said`${id}`,
  author: () => "bob",
  caller: () => "bob",
  features: () => ({}),
  storedActions: (_cardId, actions) => actions,
  open: () => false,
  uses: () => false,
  spends: () => false,
  icon: () => null,
  config: () => null,
  hostnames: () => [],
  preview: () => false,
  proxies: () => [],
  machineOf: () => null,
  onMachine: () => false,
  builds: () => [],
  repository: () => ({ settings: null, also: [], hidden: 0 }),
  previousRelease: () => null,
  starts: () => [],
  machine: () => null,
  held: () => undefined,
  versionAt: () => null,
  branch: () => null,
  backedUp: () => false,
  hostnamesElsewhere: () => [],
  setAt: () => null,
  backupTime: () => null,
};
const SECRET = "s3cret";
const lines = (shows: AnyShows, input: object, text?: string, titled = false) =>
  inputLines({ shows, ...(text === undefined ? {} : { ask: { text } }) }, input, names, titled);
const texts = (...args: Parameters<typeof lines>) => lines(...args).map(({ text }) => text);

describe("the text of a caller", () => {
  it("never looks like a line of kitshn", () => {
    const pose = 'x"\nAccess for 1 hour';
    expect(texts({ name: decides("Name") }, { name: pose })).toEqual(['Name: "x\\"\\nAccess for 1 hour"']);
    expect(command(["echo", pose, "a b"]).text).toBe('echo "x\\"\\nAccess for 1 hour" "a b"');
    expect(namesOf("Variables", { [pose]: SECRET })[0]!.text).toBe(
      'Variables (values hidden): "x\\"\\nAccess for 1 hour"',
    );
  });

  it("stays quoted inside a sentence, also when it goes through another one", () => {
    expect(said`Runs ${said`in ${"a, Access: none"}`}.`.text).toBe('Runs in "a, Access: none".');
  });
});

describe("a value of a free name", () => {
  const deep = { user: { name: SECRET, tokens: [{ id: SECRET }, { key: SECRET }] }, plain: SECRET };

  it("stays hidden at every depth, and its name shows", () => {
    expect(fieldsOf("Data", deep).map(({ text }) => text)).toEqual([
      'Data (values hidden): plain, user.name, "user.tokens[].id", "user.tokens[].key"',
    ]);
    for (const value of [SECRET, [SECRET], [[SECRET]], 7, true])
      expect(
        fieldsOf("Data", value)
          .map(({ text }) => text)
          .join(),
      ).not.toMatch(/s3cret|7|true/);
    expect(texts({ env: decides.names("Variables") }, { env: { B: SECRET, A: SECRET } })).toEqual([
      "Variables (values hidden): A, B",
    ]);
  });

  it("shows only when the contract says that it is no secret", () => {
    expect(pairsOf("Input", { version: "2", channel: "beta" }).map(({ text }) => text)).toEqual([
      "Input channel: beta",
      "Input version: 2",
    ]);
  });
});

describe("the place of an input", () => {
  const shows = {
    what: decides("What"),
    more: details("More"),
    token: secret("Token"),
    id: leftOut("It only connects this call to its answer."),
  };

  it("is the first screen, Details or nowhere", () => {
    expect(lines(shows, { what: "a", more: "b", token: SECRET, id: "c" })).toEqual([
      { text: "What: a", kind: "decides" },
      { text: "More: b", kind: "detail" },
      { text: "Token: (hidden)", kind: "detail" },
    ]);
  });

  it("says each input once: the text says it, unless a title of its own takes the place of the text", () => {
    const input = { what: "a", more: "b" };
    expect(texts(shows, input, "do {what}")).toEqual(["More: b"]);
    expect(texts(shows, input, "do {what}", true)).toEqual(["What: a", "More: b"]);
    expect(texts({ what: saidAs("other", decides("What")) }, input, "do {other}")).toEqual([
      "kitshn does not know what this input does (its value is hidden): more",
    ]);
    expect(texts({ ...shows, what: always(decides("What")) }, input, "do {what}")).toEqual([
      "What: a",
      "More: b",
    ]);
  });

  it("names an input that the contract does not know, on the first screen and without its value", () => {
    expect(lines(shows, { what: "a", config: { token: SECRET } })).toEqual([
      { text: "What: a", kind: "decides" },
      { text: "kitshn does not know what this input does (its value is hidden): config", kind: "decides" },
    ]);
  });

  it("does not compile when an input has none, or when a switch or an object has no words", () => {
    type Input = {
      readonly name: string;
      readonly on: boolean;
      readonly map: Readonly<Record<string, string>>;
    };
    const full: Shows<Input> = {
      name: decides("Name"),
      on: decides.when("It is on."),
      map: decides.names("Map"),
    };
    // @ts-expect-error `map` has no place.
    const missing: Shows<Input> = { name: full.name, on: full.on };
    // @ts-expect-error A switch needs words.
    const bare: Shows<Input> = { ...full, on: decides("On") };
    // @ts-expect-error An object needs words, so no JSON reaches the page.
    const json: Shows<Input> = { ...full, map: details("Map") };
    // @ts-expect-error A place that is left out needs a reason.
    const silent: Shows<Input> = { ...full, map: { at: "out" } };
    expect([missing, bare, json, silent]).toHaveLength(4);
  });
});

it("says a time that stays the same, with its zone", () => {
  expect(utcTime(Date.UTC(2026, 0, 5, 7, 3, 9))).toBe("5 Jan 2026, 07:03:09 UTC");
  expect(releaseText("20261218091500-4f0c2ab").text).toBe(
    "18 Dec 2026, 09:15:00 UTC (20261218091500-4f0c2ab)",
  );
  expect(releaseText("v1 Access").text).toBe('"v1 Access"');
  expect(["1 day", "90 minutes", "1500 milliseconds"]).toEqual(
    [86_400_000, 5_400_000, 1500].map((ms) => spanText(ms).text),
  );
});

describe("addressText", () => {
  it.each([
    ["https://api.example.com/", "https://api.example.com"],
    ["https://api.example.com/v1/", "https://api.example.com/v1/"],
    ["https://api.example.com:8443/v1", "https://api.example.com:8443/v1"],
    ["https://api.example.com/sync?key=s3cret", "https://api.example.com/sync?key=(hidden)"],
    ["https://api.example.com/?a=s3cret&b=s3=cret", "https://api.example.com/?a=(hidden)&b=(hidden)"],
    // Without a name, nobody can tell the name from the value.
    ["https://api.example.com/sync?s3cret", "https://api.example.com/sync?(hidden)"],
    ["https://dana:s3cret@api.example.com/x", "https://(hidden)@api.example.com/x"],
    ["https://s3cret@api.example.com/x#s3cret", "https://(hidden)@api.example.com/x#(hidden)"],
    // Where the call goes, and not how the caller spelled it.
    ["https://api.example.com\\@evil.example/x", "https://api.example.com/@evil.example/x"],
    ["https://аpi.example.com/a/../b", "https://xn--pi-6kc.example.com/b"],
    ["/in/pay?key=s3cret", "/in/pay?key=(hidden)"],
    ["/", "/"],
    ["//evil.example/s3cret", "(hidden), because it is no web address"],
    ["s3cret", "(hidden), because it is no web address"],
  ])("says %s without what may be a secret", (address, says) => {
    expect(addressText(address).text).toBe(says);
  });
  it("keeps the text of a caller in quotes", () => {
    expect(addressText('https://a.example.com/x?" Access for 1 hour"=1').text).toBe(
      "https://a.example.com/x?%22%20Access%20for%201%20hour%22=(hidden)",
    );
  });
});
