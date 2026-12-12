import { expect, it } from "vitest";
import { builtinClient } from "./builtin-client.ts";
import { DRIVERS, resourceLogs } from "./drivers.ts";
import { WORKLOAD_DRIVERS } from "./card.ts";

it("selects log transport from the resource even if the Card presents as a place", () => {
  for (const driver of WORKLOAD_DRIVERS) {
    const capability = { version: 1, config: {}, grantedBy: null };
    const card = { capabilities: { place: capability, workload: { ...capability, config: { driver } } } };
    expect(resourceLogs(card)).toEqual(DRIVERS[driver].logs);
  }
});

it("binds the input, result and raw body to the operation name", async () => {
  const input = { cardId: "app", path: null, contentType: "text/plain" };
  const bytes = Uint8Array.of(1);
  const call = builtinClient(async (name, actual, body) => {
    expect({ name, input: actual, body }).toEqual({ name: "files.publish", input, body: bytes });
    return { ok: true, data: { key: "app/file" } };
  });
  const result = await call("files.publish", input, bytes);
  expect(result.ok && result.data.key).toBe("app/file");
});

function compileOnly(call: ReturnType<typeof builtinClient<Uint8Array>>) {
  // A configured queue adds this operation to the built-in catalog.
  void call(
    "files.drop_offline",
    { cardId: "machine", filename: "report", size: 1, sha256: "hash" },
    Uint8Array.of(1),
  );
  // @ts-expect-error an upload needs bytes
  void call("files.publish", { cardId: "site", path: null, contentType: "image/png" });
  // @ts-expect-error a call with JSON only takes no raw body
  void call("service.logs", { cardId: "app" }, Uint8Array.of(1));
  // @ts-expect-error this operation needs an argument vector
  void call("service.apply", { cardId: "app" });
  // @ts-expect-error dynamic manifests never become built-in contracts
  void call("external.start", { cardId: "app" });
}
void compileOnly;
