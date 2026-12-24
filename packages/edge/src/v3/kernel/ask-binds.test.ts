// Every operation that can ask says what its request is bound to (issue #786).
import { statsOps } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { contracts } from "../../../scripts/operations.ts";
import { BINDS } from "./ask-binds.ts";

const all = contracts({} as never).all as unknown as Readonly<
  Record<string, { readonly after?: unknown; readonly gate?: string; readonly body?: string }>
>;
/** As in ask-shows.test.ts. */
const asking = Object.entries(all)
  .filter(([name, op]) => op.after !== undefined || op.gate === "handler" || Object.hasOwn(statsOps, name))
  .map(([name]) => name);

describe("what a request is bound to", () => {
  it("is stated for every operation that can ask, and for nothing else", () => {
    expect(asking.filter((name) => !Object.hasOwn(BINDS, name))).toEqual([]);
    expect(Object.keys(BINDS).filter((name) => !asking.includes(name))).toEqual([]);
  });

  it("covers the bytes of every upload, which no request holds", () => {
    // The input names the SHA-256 (`drop_offline`, `upload_add`), or the approved plan of the deploy does.
    expect(
      Object.keys(all)
        .filter((name) => all[name]!.body === "bytes")
        .sort(),
    ).toEqual(["cf-app.assets_upload", "files.drop_offline", "release.upload", "site.upload_add"]);
  });
});
