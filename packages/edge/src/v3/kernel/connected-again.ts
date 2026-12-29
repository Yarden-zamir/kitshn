// A yes for good to a service holds for one computer. After a new join code nobody knows whether its machine is still that
// one, so the next deploy asks again, as builds do. Whoever says yes gives this one app its right there once more.
import {
  DEFAULT_DEPLOY_REFS,
  askBinding,
  isRecord,
  line,
  machinePlace,
  said,
  type CardId,
} from "@kitshn/core";
import { putWire } from "../db/store.ts";
import { isHttpAction } from "../../../../kitshn/src/v3/recipe.ts";
import { actionsOf } from "./exec.ts";
import { buttonsSay, forGood, onceSays, pushersSay, runsSay, severalSay } from "../plugins/deploy-shows.ts";
import { appWires, lostComputer } from "./app-rights.ts";
import { repoRunOf } from "./asks.ts";
import { appOf, ownerSaidNo } from "./first-deploy.ts";
import { cardTitle, loadGraph } from "./graph.ts";
import { clientOf } from "./machine-client.ts";
import { AskPendingSignal, OpFailure, type Caller, type PluginRun } from "./op.ts";
import { computerOf } from "./same-computer.ts";

const STARTS: ReadonlySet<string> = new Set(["service.publish", "service.apply"]);
const DAY = 24 * 60 * 60_000;

/** Runs before the call is checked. It throws while somebody has to answer, and after a yes the call goes on. */
export async function askForComputer(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  caller: Caller,
  name: string,
  input: unknown,
  now: number,
  { askKey, combined: several }: Pick<PluginRun, "askKey" | "combined">,
): Promise<void> {
  if (!STARTS.has(name) || !isRecord(input) || typeof input["cardId"] !== "string") return;
  if (caller.preview || caller.plugin !== null || caller.cause || caller.siteButton || caller.siteAction)
    return;
  const combined = several?.();
  if (!combined) return;
  const { sql } = storage;
  const graph = loadGraph(sql);
  const app = input["cardId"] as CardId;
  const card = graph.cards.get(app);
  const place = card && machinePlace(card);
  const { memberId } = caller;
  // While the machine is cut off, there is no computer to say yes to.
  if (!place || clientOf(graph, place) === undefined) return;
  const need = lostComputer(graph, memberId, place, app, now);
  if (need === null) return;
  await combined.prepare();
  const computer = computerOf(graph, place);
  const run = repoRunOf(graph, caller);
  const asked = await askBinding(askKey, "service.publish again", { app, computer });
  const key = run && appOf(run.repoId, `${app} on ${place}`);
  if (run && key) {
    const held = ownerSaidNo(sql, memberId, {
      key,
      run,
      dispatched: caller.oidcEvent === "workflow_dispatch",
      asked,
      creates: app,
      text: app,
    });
    if (held !== null) throw new OpFailure("refused", held);
  }
  const readers = combined.readers(memberId, [need]);
  const commands = Object.values(actionsOf(card)).flatMap((action) =>
    isHttpAction(action) || action.service !== undefined ? [] : [action.title],
  );
  const gated = combined.gate(caller, {
    op: "service.publish",
    hash: asked,
    requirements: [need],
    ...(computer ? { computer } : {}),
    text: `Let ${app} run on ${place} again`,
    headline: (names) => said`Let ${names.card(app)} run on ${names.card(place)} again`.text,
    after: { undo: "call", access: "forever" },
    ...(run ? { restartsRun: true as const } : {}),
    ...(readers === null ? { asksOwner: true as const } : {}),
    ...(run && key
      ? {
          asked: {
            key,
            asked,
            runId: run.runId,
            attempt: run.attempt ?? 1,
            what: `Let ${cardTitle(card)} run on ${cardTitle(graph.cards.get(place)!)} again.`,
          },
        }
      : {}),
    inputs: (names) => {
      const who = names.member(memberId);
      return [
        line.power(
          said`The machine ${names.card(place)} was connected again since somebody approved this. kitshn cannot know whether it is the same computer.`
            .text,
        ),
        ...(new Set(readers).size > 1 ? [severalSay(who)] : []),
        runsSay(run ? who : null, names.card(place)),
        buttonsSay(commands),
        ...(run
          ? [pushersSay(who, said`change what runs there`, caller.deploysFrom ?? DEFAULT_DEPLOY_REFS)]
          : []),
        forGood,
        onceSays("lets one deploy go live within a day"),
      ];
    },
  });
  if (!gated) return;
  if (gated.kind === "ask") {
    const { result } = gated.outcome;
    if (run && "askId" in result) combined.askedAgain(result.askId, run.attempt ?? 1);
    throw new AskPendingSignal(gated.outcome);
  }
  storage.transactionSync(() => {
    const at = Date.now();
    gated.use(at);
    const endsAt = combined.once(gated.id) ? at + DAY : null;
    for (const wire of appWires(loadGraph(sql), memberId, app, { machines: [place], keys: [] }, endsAt))
      putWire(sql, wire);
  });
}
