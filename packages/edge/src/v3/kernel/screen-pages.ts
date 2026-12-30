// `access/screen-calls`: the pages that show a Screen now, over the live connections that they have. Nothing is stored: when
// a call comes, kitshn asks each page who used it last, and whoever does not answer in time is not there.
import {
  type FromScreen,
  SCREEN_DEVICES,
  SCREEN_RESULTS,
  type CardId,
  type MemberId,
  type ScreenOutcome,
  type ToScreen,
} from "@kitshn/core";
import { Option, Schema } from "effect";

/** The tag of a live connection whose page shows a Screen. A colon cannot be part of a Member ID of a person. */
export const SCREEN_TAG = "kitshn:screen";
/** A page answers at once, unless its device sleeps. */
export const WHO_MS = 1_500;
/** The same for what it did. A yes of its person is no part of that: the page then says that it waits. */
export const DO_MS = 4_000;

const Text = Schema.String.check(Schema.isMaxLength(300));
const decode = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("screen.here"),
      call: Text,
      screen: Text,
      device: Schema.Literals(SCREEN_DEVICES),
      inFront: Schema.Boolean,
      idleMs: Schema.Number,
    }),
    Schema.Struct({
      type: Schema.Literal("screen.did"),
      call: Text,
      result: Schema.Literals(SCREEN_RESULTS),
      why: Schema.optionalKey(Text),
    }),
  ]),
) as (value: unknown) => Option.Option<FromScreen>;

type Here = Extract<FromScreen, { readonly type: "screen.here" }>;
/** A page that is there now. */
export interface ScreenPage extends Omit<Here, "type" | "call"> {
  readonly person: MemberId;
  readonly socket: WebSocket;
}
type Do = Omit<Extract<ToScreen, { readonly type: "screen.do" }>, "type" | "call">;

export class ScreenPages {
  /** The calls that wait for pages, by a random name that only those pages got. */
  private readonly waiting = new Map<string, (socket: WebSocket, said: FromScreen) => void>();
  constructor(
    private readonly state: Pick<DurableObjectState, "getWebSockets">,
    private readonly personOf: (socket: WebSocket) => MemberId | undefined,
  ) {}

  /** What a page said. Whoever got no question answers none. */
  heard(socket: WebSocket, data: string | ArrayBuffer): void {
    if (this.waiting.size === 0 || typeof data !== "string" || data.length > 2_000) return;
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return;
    }
    const said = Option.getOrNull(decode(value));
    if (said) this.waiting.get(said.call)?.(socket, said);
  }

  private ask<T extends FromScreen["type"]>(
    sockets: readonly WebSocket[],
    message: Extract<ToScreen, { type: "screen.who" }> | Extract<ToScreen, { type: "screen.do" }>,
    type: T,
    ms: number,
  ): Promise<ReadonlyMap<WebSocket, Extract<FromScreen, { type: T }>>> {
    const answers = new Map<WebSocket, Extract<FromScreen, { type: T }>>();
    const open = new Set(sockets);
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        this.waiting.delete(message.call);
        resolve(answers);
      };
      const timer = setTimeout(end, ms);
      this.waiting.set(message.call, (socket, said) => {
        if (said.type !== type || !open.delete(socket)) return;
        answers.set(socket, said as Extract<FromScreen, { type: T }>);
        if (open.size === 0) end();
      });
      const text = JSON.stringify(message);
      for (const socket of sockets)
        try {
          socket.send(text);
        } catch {
          // It closes now.
          open.delete(socket);
        }
      if (open.size === 0) end();
    });
  }

  /** The pages of these people, or of everybody, with the one first that somebody used last. */
  async open(people: ReadonlySet<MemberId> | "all"): Promise<readonly ScreenPage[]> {
    const sockets = this.state.getWebSockets(SCREEN_TAG).filter((socket) => {
      const person = this.personOf(socket);
      return person !== undefined && (people === "all" || people.has(person));
    });
    if (sockets.length === 0) return [];
    const who = { type: "screen.who", call: crypto.randomUUID() } as const;
    const answers = await this.ask(sockets, who, "screen.here", WHO_MS);
    return [...answers]
      .map(([socket, { screen, device, inFront, idleMs }]) => ({
        socket,
        person: this.personOf(socket)!,
        screen,
        device,
        inFront,
        idleMs,
      }))
      .sort((a, b) => Number(b.inFront) - Number(a.inFront) || a.idleMs - b.idleMs);
  }

  /** null: the page did not answer, so nobody knows whether it opened. */
  async do(page: ScreenPage, what: Do & { readonly screen: CardId }): Promise<ScreenOutcome | null> {
    const message = { type: "screen.do", call: crypto.randomUUID(), ...what } as const;
    const said = (await this.ask([page.socket], message, "screen.did", DO_MS)).get(page.socket);
    return said ? { result: said.result, ...(said.why === undefined ? {} : { why: said.why }) } : null;
  }
}
