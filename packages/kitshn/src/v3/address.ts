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
import { KITSHN2_PLUGIN } from "@kitshn/core/plugin-names";
import { fail } from "../cli-error.ts";
import { approvals, stoppedText } from "./approval.ts";
import {
  EXIT,
  askStaysOpen,
  askUrlOf,
  callData,
  dataOf,
  nameWithId,
  safeText,
  usage,
  waitsText,
} from "./common.ts";
import { findPage, noPage } from "./publish.ts";
import { configOf, readState, type CardRef, type Remote } from "./remote.ts";

export interface AddressOptions {
  readonly json: boolean;
}

const OP = "card.set_capability";
const CHANGED = refusalText({ reason: "settings-changed" }, () => null).message;
/** The seconds before each look whether the new address connects. */
const LOOKS = [1, 2, 4, 8];
/** The app key that `kitshn publish` and a drop on the map give a page. Any other one is an app of a recipe. */
export const PAGE_KEY = "site";

const isName = (host: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host);
const urlOf = (text: string) => (/^https?:\/\//i.test(text) && URL.canParse(text) ? new URL(text) : null);

function hostOfInput(text: string): string {
  const host = urlOf(text);
  if (host && (host.pathname !== "/" || host.search || host.port))
    return usage(`An address has no path and no port: ${safeText(host.hostname)}`);
  const name = (host?.hostname ?? text).toLowerCase();
  return isName(name)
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
  const kept = Object.entries(page.configs).find(
    ([key, config]) => key.startsWith("external:") && configHostnames(config).length > 0,
  );
  if (kept) {
    const [key, config] = [kept[0].slice("external:".length), kept[1]];
    const from = key === KITSHN2_PLUGIN ? "its import from kitshn 2" : `the capability ${key}`;
    return `${name} holds ${configHostnames(config).join(" and ")} also through ${from}, so that address would not stop. Open its Card on the map, remove the capability ${key} there, then run the same command again.`;
  }
  // A version whose address fails to connect waits for ever, and another address can help it.
  if (page.connecting === "failed") return null;
  const input = { cardId: page.id };
  const releases = (await callData(remote.client, "release.inspect", input)) as ReleaseProgress[];
  if (releases.some(({ state }) => state === "routing"))
    return `kitshn still connects the last version of ${name}. Try again in a minute. If it stays like this, look at Health on the map first. If it names no problem, publish the page once more.`;
  return null;
}

const at = (card: CardRef) => configHostnames(card.configs["workload"]);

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
  let identityRequest: true | undefined;
  const requestUrl = (askId: string) => askUrlOf(client.server, { askId, identityRequest });
  const waiting = (askId: string, lost: boolean) => {
    say(`Waiting for approval: ${requestUrl(askId)}`);
    if (lost) say(ASK_RECOVERY_LIMIT);
  };
  const next = remote.approvalMs === null ? null : approvals(remote, { ms: remote.approvalMs, waiting });
  /** The address that the first look found, which this command replaces. */
  let previous: string | null | undefined;
  /** The page that the first look found. The command never takes another one, whatever its name is later. */
  let id: string | null = null;
  let missing = false;
  let changed = false;
  /** The version that went out before an approval of which kitshn cannot say whether the change ran on it. */
  let unsure: { readonly version: number | undefined } | null = null;
  let raced = false;
  const approved = new Set<string>();
  for (;;) {
    const state = await readState(client);
    const has = (card: CardRef | undefined) => card !== undefined && at(card).includes(host);
    let page: CardRef | null | undefined;
    if (id !== null) page = state.cards.find((card) => card.id === id);
    else if ((page = findPage(state.cards, wanted)) === null) {
      // After the change, nothing has the old address any more. So a page with the new one can be the one that was meant.
      if (isName((urlOf(wanted)?.hostname ?? wanted).toLowerCase())) page = findPage(state.cards, host);
      if (!page || !has(page)) return usage(noPage(wanted));
      missing = true;
    }
    if (!page) return fail(`The page ${id} is gone, or you can no longer see it.`);
    const { title } = page;
    id = page.id;
    const replaced = () =>
      fail(
        `The page ${nameWithId(title, page.id)} does not have the address ${host} now: somebody changed the page in the meantime. This command changes nothing more. If you still want this address, run the same command again.`,
      );
    const room = state.rooms.find((each) => each.id === page.roomId)?.name ?? page.roomId;
    const report = (phase: string, more: object = {}) => {
      if (options.json)
        io.out(
          JSON.stringify({
            state: phase,
            change: changed ? "updated" : "none",
            page: { id, name: title, room },
            ...(missing ? { notFound: wanted } : {}),
            address: `https://${host}`,
            previous: previous ? `https://${previous}` : null,
            ...more,
          }),
        );
    };
    if (has(page)) {
      let { connecting } = page;
      for (const seconds of changed ? LOOKS : []) {
        if (!connecting) break;
        await sleep(seconds * 1000);
        const now = (await readState(client)).cards.find((card) => card.id === id);
        if (!has(now)) return replaced();
        connecting = now?.connecting;
      }
      report(connecting ? "starting" : "live");
      if (!options.json) io.out(`https://${host}`);
      if (missing) say(noPage(wanted));
      const name = JSON.stringify(title);
      say(
        !changed
          ? `The page ${name} has this address already.`
          : `The page ${name} has a new address.${!previous ? "" : ` https://${previous} no longer answers.`}`,
      );
      if (connecting === "waiting")
        say(
          "kitshn still connects the address. If it takes longer than a minute, Health on the map says why.",
        );
      if (connecting === "failed")
        say(
          "kitshn could not connect the address yet, and tries again by itself. Health on the map says why.",
        );
      return EXIT.ok;
    }
    const version = page.versions["workload"];
    const [first = null, ...others] = at(page);
    // After its own change nothing goes out again, and never over an address that somebody set since the first look. An
    // approval for a time answers like a used one, and there the version says whether the change ran.
    if (changed || (unsure && unsure.version !== version) || (previous !== undefined && previous !== first))
      return replaced();
    const why = await problem(remote, page, host, state.cards);
    if (why !== null) return fail(why);
    previous = first;
    const config = withHostnames(configOf(page, "workload") as JsonObject, [host, ...others]);
    const input = { cardId: id, capability: "workload", config, version };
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
    ({ identityRequest } = answer);
    let unread: string | undefined;
    // One approval that does not run the change never starts a loop.
    if (next === null || approved.has(askId)) waiting(askId, answer.requestRecovery === "unavailable");
    else {
      const step = await next(OP, askId, answer.requestRecovery === "unavailable");
      if (step.stopped === null) {
        if (!step.again) approved.add(askId);
        // Until its end, such an approval also covers the same change over what somebody else sets meanwhile.
        if (step.lasting) unsure = { version };
        continue;
      }
      if (step.stopped === "verify") {
        approved.add(askId);
        unsure = { version };
        continue;
      }
      if (step.stopped === "denied" || step.stopped === "expired" || step.stopped === "resubmit")
        return fail(stoppedText("the new address", { ...step, stopped: step.stopped }));
      ({ askId, problem: unread } = step as { askId: string; problem?: string });
    }
    if (unread !== undefined) say(askStaysOpen(unread));
    say(
      `The page ${JSON.stringify(title)} keeps its address until then. Run the same command again after the approval.`,
    );
    report("waiting", {
      askId,
      askUrl: requestUrl(askId),
    });
    say(waitsText(false));
    return EXIT.asked;
  }
}
