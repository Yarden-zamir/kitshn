// The `localhost` machine plugin: shares a local server (`local-port` card) through a temporary tunnel exposure.
// The card goes offline while nothing listens on the port and comes back when the server starts again.
import type { CardId } from "@kitshn/core/client";
import { connect } from "node:net";
import { join } from "node:path";
import { loopback } from "../apphost.ts";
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
  const shared = () =>
    readJson<Shared[]>(file, []).filter(
      ({ approved }) => approved === undefined || Date.now() < approved.until,
    );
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
          writeJson(file, [...shared().filter((entry) => entry.cardId !== cardId), { cardId, ...input }]);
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
          writeJson(
            file,
            before.filter((entry) => entry.cardId !== cardId),
          );
          return null;
        },
      },
    },
  } satisfies MachinePlugin;
  return plugin;
}
