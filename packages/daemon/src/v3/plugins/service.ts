// The apps without Docker of a version before 3.0 (`service()`). Nothing starts one any more. One that runs goes along
// with each update (kept.ts) and keeps its address, until it ends or a person ends it. Health and its card name it.
// Nobody keeps its output any more, but somebody has to read it: an app whose pipe is full stops in the middle of a write.
import { CARD_ISSUE_DETAIL_MAX, type CardId, type CardIssue } from "@kitshn/core/client";
import { closeSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Program, childOf, isLeaving, stopsForGood, takePrograms } from "../../kept.ts";
import { appFolderOf } from "../apphost.ts";
import type { MachinePlugin } from "../plugin.ts";
import { KILL_GRACE_MS } from "../run.ts";
import { readEach, readJson } from "./common.ts";

/** What such a version kept on disk (`apps/<cardId>/service.json`). */
interface OldService {
  readonly cardId: CardId;
  readonly port: number | null;
  readonly hostnames: readonly string[];
}
interface Running {
  /** What the version before handed over. An older version that comes back goes on with it. */
  readonly program: Program;
  readonly child: ReturnType<typeof childOf>;
  readonly over: Promise<void>;
}

const recordOf = (data: string, cardId: CardId) => join(appFolderOf(data, cardId), "service.json");

async function drain(files: readonly number[], ended: Promise<unknown>) {
  const readers = files.map((fd) => Bun.file(fd).stream().getReader());
  const reading = readers.map(async (reader) => {
    while (!(await reader.read()).done);
  });
  await ended;
  // Another process that it started can hold them open.
  for (const reader of readers) void reader.cancel().catch(() => {});
  await Promise.allSettled(reading);
  for (const fd of files) closeSync(fd);
}

/**
 * What ends the program `pid`, for a person to run. The number can belong to another program by the time that somebody
 * runs it, also to one of the same name, such as `node`. So it looks at the name and at who started it: this daemon,
 * whose own number stays over an update. `ps` shows no arguments here, because they can hold a secret.
 */
export function stopCommand(machine: string, pid: number): string {
  const { stdout } = Bun.spawnSync(["ps", "-p", String(pid), "-o", "comm="], { stderr: "ignore" });
  const name = /[\w.-]+$/.exec(stdout.toString().trim())?.[0] ?? "";
  const ps = `ps -p ${pid} -o ppid=,comm=`;
  const own = `^ *${process.pid} .*${name}$`;
  return `kitshn run ${machine} --sh '${name === "" ? ps : `${ps} | grep -q "${own}" && kill ${pid}`}'`;
}

/** A detail that is too long would not arrive, so then the person puts in the name of the machine. */
const detailOf = (text: (machine: string) => string, machine: string) => {
  const whole = text(machine);
  return whole.length <= CARD_ISSUE_DETAIL_MAX ? whole : text("<machine>");
};

export function oldServices({ data, onEnd = () => {} }: { readonly data: string; onEnd?: () => void }) {
  const running = new Map<CardId, Running>();
  const handOver = ({ program: { files, info }, child }: Running): Program => ({
    pid: child.pid,
    files,
    info: { ...(info as object), code: child.ended(), held: [] },
  });
  for (const program of takePrograms(() => [...running.values()].map(handOver))) {
    const { pid, files, info } = program;
    if (pid === null) continue;
    const { cardId, code } = info as { readonly cardId: CardId; readonly code?: number | null };
    const child = childOf(pid, code);
    const over = drain(files, child.exited)
      .catch(() => {})
      .then(() => {
        running.delete(cardId);
        onEnd();
      });
    running.set(cardId, { program, child, over });
  }
  const records = () =>
    readEach(join(data, "apps"), (id) => readJson<OldService | null>(recordOf(data, id as CardId), null));
  /** Those that run and listen on a port of the machine. */
  const listening = () =>
    records().flatMap(({ cardId, port, hostnames }) =>
      port !== null && running.has(cardId)
        ? [{ cardId, hostnames, service: { kind: "port" as const, port } }]
        : [],
    );
  const plugin: MachinePlugin = {
    name: "service",
    // It serves no card with an op.
    capability: { targets: ["place"] },
    version: "3.0.0",
    ops: {},
    services: () => listening(),
    exposures: () =>
      listening().flatMap(({ cardId, hostnames, service }) =>
        hostnames.map((hostname) => ({ kind: "tunnel" as const, cardId, hostname, service })),
      ),
    backup: (cardId) =>
      Promise.resolve(
        readJson(recordOf(data, cardId), null) === null
          ? null
          : { paths: [{ name: "data", folder: join(appFolderOf(data, cardId), "data") }] },
      ),
  };
  return Object.assign(plugin, {
    /** What Health and each card say. `machine`: the card of this machine, for the command that ends the app. */
    issues: (machine: CardId): ReadonlyMap<CardId, CardIssue> =>
      new Map(
        records().map(({ cardId }) => {
          const pid = running.get(cardId)?.child.pid;
          return [
            cardId,
            {
              kind: "machine_no_docker",
              severity: "warning",
              since: Math.floor(statSync(recordOf(data, cardId)).mtimeMs),
              detail:
                pid === undefined
                  ? "It ran without Docker, and kitshn does not start it any more."
                  : detailOf(
                      (name) => `It runs without Docker. To stop it: ${stopCommand(name, pid)}`,
                      machine,
                    ),
            },
          ];
        }),
      ),
    /** An update takes them along. Any other end of the daemon ends them, as before. */
    async stopAll() {
      if (isLeaving() && !stopsForGood()) return;
      await Promise.all(
        [...running.values()].map(async ({ child, over }) => {
          child.kill("SIGTERM");
          const kill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
          await over;
          clearTimeout(kill);
        }),
      );
    },
  });
}
