import { envValueProblem, type AppEnvCheck, type KeyCheck } from "@kitshn/edge/store-env";
import { describe, expect, it } from "vitest";
import {
  alias,
  attach,
  checklist,
  detach,
  generateSecret,
  impactOf,
  impactWords,
  similarKeys,
} from "./env-model.ts";

const key = (name: string, status: KeyCheck["status"]): KeyCheck => ({
  key: name,
  kind: "secret",
  constraint: "secret",
  status,
  previewStatus: status,
  message: null,
  previewMessage: null,
  source: null,
  candidates: [],
});
const check = (keys: KeyCheck[]): AppEnvCheck => ({
  cardId: "notes",
  appKey: "web",
  bindings: {},
  keys,
  blocksDeploy: [],
  breaksPreviews: [],
});

describe("env model", () => {
  it("names what a change of bindings fixes, breaks and makes ambiguous", () => {
    const before = check([key("A", "missing"), key("B", "valid"), key("C", "valid"), key("D", "optional")]);
    const after = check([
      key("A", "valid"),
      key("B", "missing"),
      key("C", "ambiguous"),
      key("D", "optional"),
    ]);
    const impact = impactOf(before, after);
    expect(impact).toEqual({ fixes: ["A"], breaks: ["B"], ambiguous: ["C"] });
    expect(impactWords(impact)).toEqual(["fixes 1", "breaks 1", "makes 1 ambiguous"]);
  });

  it("detaches a wired store, and turns the convention stores off for one found by name", () => {
    const bindings = attach({ stores: ["flags"] }, "shared");
    expect(bindings.stores).toEqual(["flags", "shared"]);
    expect(detach(bindings, "shared")).toEqual({ stores: ["flags"] });
    expect(detach(bindings, "notes-secrets")).toEqual({ ...bindings, noConvention: true });
    expect(alias({}, "MAIL_PASS", "shared", "SMTP_PASS").aliases).toEqual({
      MAIL_PASS: { storeId: "shared", key: "SMTP_PASS" },
    });
  });

  it("generates a secret that passes the Worker's own check, or none when no shape fits", () => {
    const hex = { kind: "secret", pattern: "^[0-9a-f]{64}$" } as const;
    const long = { kind: "secret", minLength: 80 } as const;
    expect(envValueProblem(hex, generateSecret(hex)!.value)).toBeNull();
    expect(generateSecret(long)!.value.length).toBe(80);
    expect(generateSecret({ kind: "secret", pattern: "^sk_live_" })).toBeNull();
  });

  it("checks each rule of a key on its own while the viewer types", () => {
    const spec = { kind: "secret", minLength: 8, pattern: "^[a-z]+$" } as const;
    expect(checklist(spec, "").map((line) => line.state)).toEqual(["idle", "idle"]);
    expect(checklist(spec, "abc").map((line) => line.state)).toEqual(["bad", "ok"]);
    expect(checklist({ kind: "value", type: "int", min: 1, max: 9 }, "12")[0]!.state).toBe("bad");
  });

  it("finds store keys that share a word with a missing key", () => {
    expect(similarKeys("MAIL_PASS", ["SMTP_PASS", "SMTP_USER", "MAIL_PASS"])).toEqual(["SMTP_PASS"]);
  });
});
