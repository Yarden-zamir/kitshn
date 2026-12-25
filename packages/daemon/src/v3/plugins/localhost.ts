// The `localhost` machine plugin: shares a local server (`local-port` card) through a temporary tunnel exposure.
// The card goes offline while nothing listens on the port and comes back when the server starts again.
import type { CardId } from "@kitshn/core/client";
import { connect } from "node:net";
import { join } from "node:path";
import { loopback } from "../apphost.ts";
import type { GrantTable } from "../grants.ts";
import type { MachinePlugin } from "../plugin.ts";
import type { Exposure } from "../protocol.ts";
import { cardOf, decode, readJson, writeJson } from "./common.ts";
import { MachineShareInput } from "../driver-contracts.ts";

interface Shared {
  readonly cardId: CardId;
  readonly hostname: string;
  readonly port: number;
  /** Several people approved it until then. */
  readonly approved?: { readonly request: string; readonly until: number };
  /** The policy gave its card the address. Approvals that end take it back, and the port closes. */
  readonly served?: true;
}

/** Whether something accepts a TCP connection on the loopback port within one second. */
export const probeLoopback = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(loopback(port));
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

export interface LocalhostOptions {
  readonly data: string;
  readonly probe?: (port: number) => Promise<boolean>;
}

export function localhostPlugin({ data, probe = probeLoopback }: LocalhostOptions) {
  const file = join(data, "localhost.json");
  // A file of its own: a daemon from before knows no end, so it must not find these.
  const approvedFile = join(data, "localhost-approved.json");
  const shared = () => [
    ...readJson<Shared[]>(file, []),
    ...readJson<Shared[]>(approvedFile, []).filter(({ approved }) => Date.now() < approved!.until),
  ];
  const keep = (entries: readonly Shared[]) => {
    writeJson(
      file,
      entries.filter(({ approved }) => !approved),
    );
    writeJson(
      approvedFile,
      entries.filter(({ approved }) => approved),
    );
  };
  const plugin = {
    name: "localhost",
    capability: { workload: ["local-port"] },
    version: "3.0.0",
    services: () =>
      shared().map((entry) => ({
        cardId: entry.cardId,
        service: { kind: "port" as const, port: entry.port },
      })),
    exposures: (): Exposure[] =>
      shared().map((entry) => ({
        kind: "tunnel",
        cardId: entry.cardId,
        hostname: entry.hostname,
        service: { kind: "port", port: entry.port },
        // A dev server such as Vite refuses a name that it does not know, and each one knows this one (K-1105).
        httpHostHeader: "localhost",
        ...(entry.approved ? { approved: entry.approved.request } : {}),
      })),
    ops: {
      /** `kitshn share <port>` places the card; this op starts its exposure. */
      "localhost.share": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "localhost.share");
          const input = decode(MachineShareInput, context.input);
          const before = shared();
          // The same call again, on the same approvals: the policy with the address came already.
          const served = before.some(
            (entry) =>
              entry.cardId === cardId && entry.served && entry.approved?.request === input.approved?.request,
          );
          keep([
            ...before.filter((entry) => entry.cardId !== cardId),
            { cardId, ...input, ...(served ? { served } : {}) },
          ]);
          return { online: await probe(input.port) };
        },
      },
      "localhost.stop": {
        mode: "call",
        level: "control",
        async run(context) {
          const cardId = cardOf(context, "localhost.stop");
          const before = shared();
          if (!before.some((entry) => entry.cardId === cardId))
            throw new Error(`${cardId} is not shared on this machine`);
          keep(before.filter((entry) => entry.cardId !== cardId));
          return null;
        },
      },
    },
  } satisfies MachinePlugin;
  return {
    ...plugin,
    /** Closes each approved port whose address the policy took back, such as after End. Says whether one closed. */
    closeEnded(grants: Pick<GrantTable, "get">): boolean {
      const before = shared();
      const after = before.flatMap((entry): Shared[] => {
        if (!entry.approved) return [entry];
        if (grants.get(entry.cardId)?.tunnelHosts?.includes(entry.hostname.toLowerCase()))
          return [entry.served ? entry : { ...entry, served: true }];
        // A port that just opened waits for the first policy with its address.
        return entry.served ? [] : [entry];
      });
      if (after.some((entry, i) => entry !== before[i]) || after.length < before.length) keep(after);
      return after.length < before.length;
    },
  };
}
