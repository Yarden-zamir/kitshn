import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { getCfObject, putCfObject } from "../src/v3/db/store.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import type { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { machine } from "./machine.ts";
import { dev, kernel, op } from "./worker.ts";

beforeEach(() => stubAccessCerts());

const id = "opening-box";
const host = `kitshn-s-${id}.example.com`;
const record = () => runInDurableObject(kernel(), (_, { storage }) => getCfObject(storage.sql, "dns", host));

/** An account in memory that answers the write of the DNS record only once `release` ran. */
class SlowCloudflare extends FakeCloudflare {
  release = () => {};
  readonly released = new Promise<void>((resolve) => (this.release = resolve));
  override async put(...[request, target]: Parameters<FakeCloudflare["put"]>) {
    if (request.kind === "dns" && request.key === host) await this.released;
    return super.put(request, target);
  }
}
const reconciles = (client: FakeCloudflare | null) =>
  runInDurableObject(kernel(), (instance: ProductionKitshnV3) => {
    const inner = instance as unknown as { createCloudflare(): unknown; cloudflareOnce: unknown };
    inner.createCloudflare = () =>
      client && {
        client,
        zoneId: "zone-1",
        edgeScript: "kitshn",
        tunnelOf: (place: string) => `tun-${place}`,
        teamName: "team",
        zone: "example.com",
        reservedHosts: new Set(),
      };
    inner.cloudflareOnce = undefined;
  });

it("says from the first moment of a new machine until its DNS record is there that no Session gets through", async () => {
  const cloudflare = new SlowCloudflare();
  const box = await machine(id);
  await reconciles(cloudflare);
  const says = async () => {
    const run = await op("exec.run", { cardId: id, argv: ["ls"], key: "A".repeat(43) });
    const state = (await op("state.read", {})) as unknown as {
      data: { places: { placeId: string; opening?: boolean }[] };
    };
    const map = (await (await dev("/api/state")).json()) as { waits?: { address?: Record<string, unknown> } };
    return {
      grant: run.ok ? (run["data"] as { opening?: boolean }).opening === true : run.error?.code,
      place: state.data.places.find(({ placeId }) => placeId === id)?.opening === true,
      card: map.waits?.address?.[id] !== undefined,
    };
  };
  expect(await says()).toEqual({ grant: "offline", place: false, card: false });

  const daemon = await box.daemon(V3_PROTOCOL);
  // It is connected, and has not said yet where its Sessions come in.
  expect(await says()).toEqual({ grant: true, place: true, card: true });
  daemon.socket.send(
    JSON.stringify({
      type: "exposures",
      plugin: "exec",
      exposures: [{ kind: "tunnel", cardId: id, hostname: host, service: { kind: "port", port: 4000 } }],
    }),
  );
  await daemon.until("exposure-result");
  // The host is on its way, however long that takes.
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  expect(await says()).toEqual({ grant: true, place: true, card: true });
  vi.restoreAllMocks();

  cloudflare.release();
  await runAlarm(kernel());
  await vi.waitFor(async () => expect((await record())?.applied).toBeTruthy());
  expect(await says()).toEqual({ grant: false, place: false, card: false });

  // What Cloudflare refused is no wait, and neither is a kitshn that writes nothing there.
  await runInDurableObject(kernel(), (_, { storage }) =>
    putCfObject(storage.sql, { ...getCfObject(storage.sql, "dns", host)!, applied: null, error: "refused" }),
  );
  expect(await says()).toEqual({ grant: false, place: false, card: false });
  await runInDurableObject(kernel(), (_, { storage }) =>
    putCfObject(storage.sql, { ...getCfObject(storage.sql, "dns", host)!, error: null }),
  );
  expect((await says()).grant).toBe(true);
  await reconciles(null);
  expect(await says()).toEqual({ grant: false, place: false, card: false });
});
