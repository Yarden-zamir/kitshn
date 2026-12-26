// `kitshn address <page> <hostname>`: another address for a page that exists. It changes one field of the settings of the
// page, with `card.set_capability`, and only while they are the ones that it read. So nothing that somebody changes
// meanwhile gets lost, and the same command after an approval or a lost answer finishes the same change.
import {
  ASK_RECOVERY_LIMIT,
  configHostnames,
  refusalText,
  withHostnames,
  type JsonObject,
  type ReleaseProgress,
} from "@kitshn/core/client";
import { fail } from "../cli-error.ts";
import { approvals, stoppedText } from "./approval.ts";
import { askLink } from "./client.ts";
import { EXIT, askStaysOpen, callData, dataOf, nameWithId, safeText, usage } from "./common.ts";
import { findPage, noPage } from "./publish.ts";
import { configOf, readState, type CardRef, type Remote } from "./remote.ts";

export interface AddressOptions {
  readonly json: boolean;
  readonly approvalMs: number | null;
}

const OP = "card.set_capability";
const CHANGED = refusalText({ reason: "settings-changed" }, () => null).message;
/** The seconds before each look whether the new address connects. */
const LOOKS = [1, 2, 4, 8];
/** The app key that `kitshn publish` and a drop on the map give a page. Any other one is an app of a recipe. */
const PAGE_KEY = "site";

function hostOfInput(text: string): string {
  const host = /^https?:\/\//i.test(text) ? (URL.canParse(text) ? new URL(text) : null) : null;
  if (host && (host.pathname !== "/" || host.search || host.port))
    return usage(`An address has no path and no port: ${safeText(host.hostname)}`);
  const name = (host?.hostname ?? text).toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)
    ? name
    : usage(`Give the whole address, such as report.example.com, and not ${safeText(text)}.`);
}

/** Why the page keeps its address, before anybody is asked. What only kitshn knows, it refuses itself. */
async function problem(remote: Remote, page: CardRef, host: string, cards: readonly CardRef[]) {
  const name = nameWithId(page.title, page.id);
  const { appKey, repoId } = configOf(page, "workload");
  if (repoId !== undefined || (appKey !== undefined && appKey !== PAGE_KEY))
    return `${name} comes from a recipe, and its next deploy would set the old address again. Change the address in the recipe, then deploy it.`;
  const holder = cards.find(
    (card) =>
      card.id !== page.id &&
      Object.values(card.configs).some((config) => configHostnames(config).includes(host)),
  );
  if (holder) return `${host} is the address of ${nameWithId(holder.title, holder.id)} already.`;
  // An address that fails to connect can go. Only what is on its way has to arrive first.
  if (page.connecting === "failed") return null;
  const input = { cardId: page.id };
  const releases = (await callData(remote.client, "release.inspect", input)) as ReleaseProgress[];
  if (page.connecting || releases.some(({ state }) => state === "routing"))
    return `kitshn still connects the last change of ${name}. Try again in a minute. If it stays like this, publish the page once more first.`;
  return null;
}

export async function address(
  remote: Remote,
  wanted: string,
  hostname: string,
  options: AddressOptions,
): Promise<number> {
  const { client, io } = remote;
  const host = hostOfInput(hostname);
  const say = (line: string) => io.err(safeText(line));
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const waiting = (askId: string, lost: boolean) => {
    say(`Waiting for approval: ${askLink(client.server, askId)}`);
    if (lost) say(ASK_RECOVERY_LIMIT);
  };
  const next = options.approvalMs === null ? null : approvals(remote, { ms: options.approvalMs, waiting });
  let previous: string | null = null;
  let changed = false;
  let raced = false;
  const approved = new Set<string>();
  for (;;) {
    const state = await readState(client);
    const at = (card: CardRef) => configHostnames(card.configs["workload"]);
    const found = findPage(state.cards, wanted);
    // After the change, nothing has the old address any more. So a page with the new one is the one that was meant.
    const page = found ?? state.cards.find((card) => card.look === "site" && at(card).includes(host));
    if (!page) return usage(noPage(wanted));
    const { id, title } = page;
    const room = state.rooms.find((each) => each.id === page.roomId)?.name ?? page.roomId;
    const report = (phase: string, more: object = {}) => {
      if (options.json)
        io.out(
          JSON.stringify({
            state: phase,
            change: changed ? "updated" : "none",
            page: { id, name: title, room },
            address: `https://${host}`,
            previous: previous === null ? null : `https://${previous}`,
            ...more,
          }),
        );
    };
    if (at(page).includes(host)) {
      let { connecting } = page;
      for (const seconds of changed ? LOOKS : []) {
        if (!connecting) break;
        await sleep(seconds * 1000);
        connecting = (await readState(client)).cards.find((card) => card.id === id)?.connecting;
      }
      report(connecting ? "starting" : "live");
      if (!options.json) io.out(`https://${host}`);
      if (!found) say(noPage(wanted));
      const name = JSON.stringify(title);
      say(
        !changed
          ? `The page ${name} has this address already.`
          : `The page ${name} has a new address.${previous === null ? "" : ` https://${previous} no longer answers.`}`,
      );
      if (connecting === "waiting") say("kitshn still connects the address. It can take a minute.");
      if (connecting === "failed")
        say(
          "kitshn could not connect the address yet, and tries again by itself. Health on the map says why.",
        );
      return EXIT.ok;
    }
    const why = await problem(remote, page, host, state.cards);
    if (why !== null) return fail(why);
    const [first, ...others] = at(page);
    previous = first ?? null;
    const config = withHostnames(configOf(page, "workload") as JsonObject, [host, ...others]);
    const input = { cardId: id, capability: "workload", config, version: page.versions["workload"] };
    const answer = await client.call(OP, input);
    if (answer.ok) {
      changed = true;
      continue;
    }
    if (!("askId" in answer)) {
      const { message } = answer.error;
      if (message.startsWith(CHANGED)) {
        if (raced)
          return fail(
            `Somebody keeps changing the page ${nameWithId(title, id)}. Its address stays as it is.`,
          );
        raced = true;
        continue;
      }
      if (/\bneeds\b.*\bcard:zone-/.test(message))
        return fail(
          `You have no right to use names of the domain of ${host}, so nobody was asked. An owner of this kitshn can give you Use on the Card of that domain. A new page with kitshn publish --name <name> can still ask for its address.`,
        );
      return dataOf(client, OP, answer) as never;
    }
    let { askId } = answer;
    let unread: string | undefined;
    // One approval that does not run the change never starts a loop.
    if (next === null || answer.identityRequest || approved.has(askId))
      waiting(askId, answer.requestRecovery === "unavailable");
    else {
      const step = await next(OP, askId, answer.requestRecovery === "unavailable");
      // `verify`: the approval was used, so the change may be there. Either way the page says what is left to do.
      if (step.stopped === null || (step.stopped === "verify" && !approved.has(askId))) {
        if (step.stopped !== null || !step.again) approved.add(askId);
        continue;
      }
      if (step.stopped === "denied" || step.stopped === "expired" || step.stopped === "resubmit")
        return fail(stoppedText("the new address", step.stopped));
      ({ askId, problem: unread } = step as { askId: string; problem?: string });
    }
    if (unread !== undefined) say(askStaysOpen(unread));
    say(
      `The page ${JSON.stringify(title)} keeps its address until then. Run the same command again after the approval.`,
    );
    report("waiting", {
      askId,
      askUrl: askLink(client.server, askId) + (answer.identityRequest ? "?request=1" : ""),
    });
    return EXIT.asked;
  }
}
