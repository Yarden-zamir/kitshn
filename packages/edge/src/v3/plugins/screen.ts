// `access/screen-calls`: opens something on a page in front of a person, for an agent, the command line, an Action or an
// event. The page opens it with the rights of its person, so nobody sees more by it than before. A Wire on the card of the
// Screen says who may do that.
import {
  cardTarget,
  type AskNames,
  type CardId,
  decides,
  type Graph,
  kernelOps,
  type MemberId,
  type QuietWay,
  READS,
  refusalSentence,
  roomTarget,
  said,
  type Said,
  SCREEN_DEVICES,
  SCREEN_RESULTS,
  type ScreenDoes,
  screenOf,
  startScreen,
  type ScreenThing,
  TARGET,
  type Target,
} from "@kitshn/core";
import { Schema } from "effect";
import { cardTitle } from "../kernel/graph.ts";
import type { ScreenPage, ScreenPages } from "../kernel/screen-pages.ts";
import { callOp, CardIdSchema, type Need, type OpContext, type Plugin, PluginError } from "./contract.ts";

const { memberId: MemberIdSchema } = kernelOps["member.delete"].input.fields;
const { roomId: RoomIdSchema } = kernelOps["room.delete"].input.fields;
const { askId: AskIdSchema } = kernelOps["ask.cancel"].input.fields;

const Thing = Schema.Union([
  Schema.Struct({ cardId: CardIdSchema }),
  Schema.Struct({ memberId: MemberIdSchema }),
  Schema.Struct({ askId: AskIdSchema }),
  Schema.Struct({
    history: Schema.Union([
      Schema.Struct({ cardId: CardIdSchema }),
      Schema.Struct({ roomId: RoomIdSchema }),
      Schema.Literal("all"),
    ]),
  }),
  Schema.Struct({ address: CardIdSchema }),
]);
const Answer = Schema.Struct({
  /** Missing: no page was there. */
  device: Schema.optionalKey(Schema.Literals(SCREEN_DEVICES)),
  /** false: another window or tab covers the page. */
  inFront: Schema.optionalKey(Schema.Boolean),
  result: Schema.Literals(SCREEN_RESULTS),
  why: Schema.optionalKey(Schema.String),
});
type Answer = typeof Answer.Type;
/** How many pages one call reaches. */
const MOST_PAGES = 50;

export interface ScreenPluginConfig {
  readonly graph: () => Graph;
  readonly pages: ScreenPages;
  /** Every login of the person whom this caller belongs to. null: nobody, such as a machine or a repository. */
  readonly personOf: (caller: MemberId) => ReadonlySet<MemberId> | null;
  readonly nameOf: (memberId: MemberId) => string;
  readonly seesTarget: (viewer: MemberId, target: Target) => boolean;
  readonly seesMember: (viewer: MemberId, memberId: MemberId) => boolean;
  /** The ways in which this person stops the questions of this caller. */
  readonly quiet: (
    person: MemberId,
    caller: MemberId,
    need: Need & { readonly op: string },
  ) => readonly QuietWay[];
}

const DEVICE = { phone: "phone", tablet: "tablet", computer: "computer", display: "display" } as const;

/** What it opens, for the page of a request. */
function thing(open: ScreenThing, names: AskNames): Said {
  if ("cardId" in open) return names.card(open.cardId);
  if ("memberId" in open) return names.member(open.memberId);
  if ("askId" in open) return said`a request in the Inbox`;
  if ("address" in open) return said`the address of ${names.card(open.address)}`;
  const { history } = open;
  if (history === "all") return said`the History of everything`;
  return said`the History of ${"cardId" in history ? names.card(history.cardId) : names.room(history.roomId)}`;
}
const opens = decides("Opens", (open: ScreenThing, _input: unknown, names) => thing(open, names));

export function screenPlugin(config: ScreenPluginConfig): Plugin {
  const missing = (what: string) => new PluginError("not-found", `No ${what}.`);

  /** Nobody opens for somebody else what they do not see themselves. What its reader sees is up to their page. */
  function check(caller: MemberId, screen: CardId, does: ScreenDoes): void {
    const { cards } = config.graph();
    const card = cards.get(screen);
    // A person needs no share on their own page. So this comes before everything else that could tell a card that they do
    // not see from one that is not there. Everybody has the Screen that a page starts with.
    if (!card || (startScreen(cards.values()) !== card && !config.seesTarget(caller, cardTarget(screen))))
      throw missing(`card ${screen}`);
    if (screenOf(card) === null)
      throw new PluginError("invalid", `Card ${screen} is no Screen. A Screen has the capability screen.`);
    const sees = (target: Target) => {
      if (!config.seesTarget(caller, target)) throw missing(`${target.targetKind} ${target.targetId}`);
    };
    if ("select" in does) does.select.forEach((id) => sees(cardTarget(id)));
    if (!("open" in does)) return;
    const { open } = does;
    if ("cardId" in open) sees(cardTarget(open.cardId));
    if ("address" in open) sees(cardTarget(open.address));
    if ("history" in open && open.history !== "all")
      sees("cardId" in open.history ? cardTarget(open.history.cardId) : roomTarget(open.history.roomId));
    if ("memberId" in open && !config.seesMember(caller, open.memberId))
      throw missing(`member ${open.memberId}`);
  }

  /** Who opens it, for the line on the page of `person`, and whom **Pause** there stops. */
  function fromOf({ memberId, cause, pressed }: OpContext["caller"], person: MemberId) {
    // The button of a Site runs as whoever pressed it, who would read their own name and pause themselves.
    if (pressed) {
      const site = config.graph().cards.get(pressed.site);
      const seen = site && config.seesTarget(person, cardTarget(pressed.site));
      return { id: pressed.site as string as MemberId, name: seen ? cardTitle(site) : "An app" };
    }
    // An event runs as its subscriber, who would read their own name too.
    return { id: memberId, name: cause ? "An event" : config.nameOf(memberId) };
  }

  async function show(
    { caller, asksAtPage }: Pick<OpContext, "caller" | "asksAtPage">,
    { person, device, inFront, ...page }: ScreenPage,
    screen: CardId,
    does: ScreenDoes,
    need: Need & { readonly op: string },
  ): Promise<Answer> {
    const from = fromOf(caller, person);
    const asks = asksAtPage ? { quiet: config.quiet(person, caller.memberId, need) } : null;
    const outcome = (await config.pages.do(
      { person, device, inFront, ...page },
      { screen, from, does, asks },
    )) ?? {
      result: "refused" as const,
      why: `The page on the ${DEVICE[device]} did not answer. Look there, because it can have opened anyway.`,
    };
    return { device, inFront, ...outcome } as Answer;
  }

  function personOf(memberId: MemberId): ReadonlySet<MemberId> {
    const person = config.personOf(memberId);
    if (person === null) throw new PluginError("refused", refusalSentence({ reason: "caller-has-no-page" }));
    return person;
  }
  /** Before anybody is asked for it, so nobody approves what cannot work. */
  const checkOwn = (memberId: MemberId, screen: CardId, does: ScreenDoes) => {
    personOf(memberId);
    check(memberId, screen, does);
  };

  /** The page of the caller's own person that shows this Screen, and that they used last. */
  async function own(context: OpContext, screen: CardId, does: ScreenDoes, op: string): Promise<Answer> {
    const { memberId } = context.caller;
    checkOwn(memberId, screen, does);
    const pages = await config.pages.open(personOf(memberId));
    const page = pages.find((each) => each.screen === screen);
    if (!page) {
      const why = refusalSentence({ reason: pages.length === 0 ? "no-page-open" : "page-on-other-screen" });
      // An event comes at any time, so it is no failure of its subscription that nobody looks.
      if (context.caller.cause) return { result: "refused", why };
      throw new PluginError("refused", why);
    }
    return show(context, page, screen, does, { ...cardTarget(screen), level: "use", op });
  }

  const onScreen = (level: "use" | "control") => ({
    level,
    requires: ({ cardId }: { readonly cardId: CardId }): readonly Need[] => [
      { ...cardTarget(cardId), level },
    ],
  });
  const mine = { read: "rule", ownPage: true, reachesPage: true, after: READS, ...onScreen("use") } as const;

  return {
    kind: "screen",
    ops: {
      open: callOp({
        ...mine,
        description:
          "Open something in front of your person: a card, a Member, a request (askId), the History, or the address of a card. It reaches the page of kitshn that they used last and that shows this Screen (cardId). The answer says which kind of device that was, and whether it opened or waits for a press there. If they have no page open, it is refused, and nothing waits.",
        input: Schema.Struct({ cardId: CardIdSchema, open: Thing }),
        output: Answer,
        ask: { text: "open {open}[ on the Screen {card}]" },
        shows: { cardId: TARGET, open: opens },
        beforeAsk: ({ cardId, open }, memberId) => checkOwn(memberId, cardId, { open }),
        run: (context, { cardId, open }) => own(context, cardId, { open }, "screen.open"),
      }),
      open_any: callOp({
        read: "rule",
        reachesPage: true,
        after: READS,
        ...onScreen("control"),
        description:
          "The same as screen.open for somebody else: on the page that this person used last, or on every page that shows this Screen now, such as a kitchen display.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          on: Schema.Union([Schema.Struct({ person: MemberIdSchema }), Schema.Literal("all")]),
          open: Thing,
        }),
        output: Schema.Struct({
          pages: Schema.Array(
            // `person` is missing where the caller does not see that Member.
            Schema.Struct({ ...Answer.fields, person: Schema.optionalKey(MemberIdSchema) }),
          ),
        }),
        ask: { text: "open {open}[ on the Screen {card}] for {on}" },
        shows: {
          cardId: TARGET,
          open: opens,
          on: decides("In front of", (on: "all" | { readonly person: string }, _input: unknown, names) =>
            on === "all" ? said`everybody who has this Screen open` : names.member(on.person),
          ),
        },
        beforeAsk: ({ cardId: screen, open }, memberId) => check(memberId, screen, { open }),
        async run(context, { cardId: screen, on, open }) {
          const { memberId } = context.caller;
          check(memberId, screen, { open });
          const people = on === "all" ? on : config.personOf(on.person);
          if (on !== "all" && (people === null || !config.seesMember(memberId, on.person)))
            throw missing(`person ${on.person}`);
          const there = (await config.pages.open(people!)).filter((page) => page.screen === screen);
          if (there.length === 0)
            throw new PluginError("refused", refusalSentence({ reason: "nobody-has-screen-open" }));
          const need = { ...cardTarget(screen), level: "control", op: "screen.open_any" } as const;
          const pages = await Promise.all(
            there.slice(0, on === "all" ? MOST_PAGES : 1).map(async (page) => ({
              ...(config.seesMember(memberId, page.person) ? { person: page.person } : {}),
              ...(await show(context, page, screen, { open }, need)),
            })),
          );
          return { pages };
        },
      }),
      select: callOp({
        ...mine,
        description:
          "Select cards on the page of your person, as screen.open opens something. An empty list selects nothing.",
        input: Schema.Struct({
          cardId: CardIdSchema,
          cardIds: Schema.Array(CardIdSchema).check(Schema.isMaxLength(200)),
        }),
        output: Answer,
        ask: { text: "select {cardIds}[ on the Screen {card}]" },
        shows: {
          cardId: TARGET,
          cardIds: decides(
            "Selects",
            (ids: readonly string[], _input: unknown, names) => said`${ids.map((id) => names.card(id))}`,
          ),
        },
        beforeAsk: ({ cardId: screen, cardIds }, memberId) => checkOwn(memberId, screen, { select: cardIds }),
        run: (context, { cardId: screen, cardIds }) =>
          own(context, screen, { select: cardIds }, "screen.select"),
      }),
      search: callOp({
        ...mine,
        description:
          "Put a text into the search of the page of your person, as screen.open opens something. An empty text clears it.",
        input: Schema.Struct({ cardId: CardIdSchema, text: Schema.String.check(Schema.isMaxLength(200)) }),
        output: Answer,
        ask: { text: "search for {text}[ on the Screen {card}]" },
        shows: { cardId: TARGET, text: decides("Searches for") },
        beforeAsk: ({ cardId: screen, text }, memberId) => checkOwn(memberId, screen, { search: text }),
        run: (context, { cardId: screen, text }) => own(context, screen, { search: text }, "screen.search"),
      }),
    },
  };
}
