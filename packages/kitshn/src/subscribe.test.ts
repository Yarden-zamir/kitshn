import {
  BUILT_IN_EVENTS,
  EVENT_TYPES,
  type EventEnvelope as CoreEnvelope,
  type EventPayload,
  type EventType as CoreEventType,
  type Outcome as CoreOutcome,
  type SubscriptionSpec,
} from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  ack,
  defineApps,
  notHere,
  retry,
  service,
  snooze,
  subscribe,
  term,
  type Callback,
  type EventEnvelope,
  type EventPayloads,
  type EventType,
  type Inputs,
  type LocalEventType,
  type Outcome,
  type Recipe,
  type SubscriptionOptions,
} from "./index.ts";
import { validateRecipe } from "./v3/recipe.ts";

// src/index.ts imports nothing (K-801), so its events are a copy of the core registry. These types prove that the copy
// is equal: the names, the payload fields with their types (ids unbranded), the envelope and the outcome. The package
// typecheck runs this file; the `local` flag is checked at run time below.
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Plain<V> = V extends string ? string : V extends number ? number : V;
type Loose<T> = { readonly [K in keyof T]: Plain<T[K]> };
const sameNames: Equals<EventType, CoreEventType> = true;
const samePayloads: Equals<
  { readonly [E in EventType]: Loose<EventPayloads[E]> },
  { readonly [E in EventType]: Loose<EventPayload<E>> }
> = true;
const sameEnvelope: Equals<
  Loose<Omit<EventEnvelope, "type" | "data">>,
  Loose<Omit<CoreEnvelope, "type" | "data">>
> = true;
const sameOutcome: Equals<Outcome, CoreOutcome> = true;
// Every field of a core spec has its option, but the handler (`run`) and the marker that a deploy sets.
const sameOptions: Equals<
  Exclude<keyof SubscriptionOptions<EventType>, "run">,
  Exclude<keyof SubscriptionSpec, "handler" | "recipe">
> = true;
const LOCAL = ["place.login", "place.wake", "place.boot"] as const satisfies readonly LocalEventType[];
const allLocal: Equals<(typeof LOCAL)[number], LocalEventType> = true;

const inputs: Inputs = {
  zone: "example.com",
  zones: ["example.com"],
  repo: { owner: "o", name: "dotfiles", slug: "dotfiles" },
};
const symbol = (name: string) => Symbol.for(name);
const compile = (recipe: Recipe) =>
  (recipe as unknown as Record<symbol, (inputs: Inputs, files: object) => unknown>)[symbol("kitshn.recipe")]!(
    inputs,
    { exists: () => false },
  );
const callbackOf = (recipe: Recipe, name: string) =>
  (recipe as unknown as Record<symbol, (inputs: Inputs, name: string) => Callback | null>)[
    symbol("kitshn.recipe.callback")
  ]!(inputs, name);

const recipe = defineApps({
  box: service({
    command: ["sleep", "1d"],
    card: "box-svc",
    subscriptions: {
      mail: subscribe({ on: "place.login", runOn: "mac-1", offline: true, run: "open -a Mail" }),
      build: subscribe({
        on: "github.pushed",
        where: { subject: "repo-1", match: { ref: "refs/heads/main" } },
        runOn: ["mac-1", "Docker"],
        debounce: { key: "ref", period: "30s" },
        startTimeout: "1h",
        timeout: "20m",
        secrets: ["v-1"],
        run: async (event, context) => {
          return context.attempt > 1 ? ack() : notHere(`no room for ${event.data.sha}`);
        },
      }),
      ping: subscribe({
        on: "service.crashed",
        where: { subject: { room: "r-home" } },
        throttle: { limit: 2, period: "10m" },
        run: { op: "notify.send", input: { text: "crashed" } },
      }),
    },
  }),
});

describe("subscribe (section 1.6)", () => {
  it("keeps the copy of the events equal to the core registry", () => {
    expect([sameNames, samePayloads, sameEnvelope, sameOutcome, sameOptions, allLocal]).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect([...LOCAL].sort()).toEqual(
      EVENT_TYPES.filter((type) => BUILT_IN_EVENTS[type].local === true).sort(),
    );
  });

  it("compiles a command, a function and an op to their handlers, with durations in milliseconds", () => {
    const compiled = compile(recipe);
    expect(compiled).toEqual({
      box: {
        service: { command: ["sleep", "1d"] },
        card: "box-svc",
        subscriptions: {
          mail: {
            on: "place.login",
            where: {},
            runOn: "mac-1",
            offline: true,
            handler: { kind: "command", run: "open -a Mail" },
          },
          build: {
            on: "github.pushed",
            where: { subject: "repo-1", match: { ref: "refs/heads/main" } },
            runOn: ["mac-1", "Docker"],
            secrets: ["v-1"],
            handler: { kind: "recipe", export: "build" },
            debounce: { key: "ref", period: 30_000 },
            startTimeout: 3_600_000,
            timeout: 1_200_000,
          },
          ping: {
            on: "service.crashed",
            where: { subject: { room: "r-home" } },
            handler: { kind: "op", op: "notify.send", input: { text: "crashed" } },
            throttle: { limit: 2, period: 600_000 },
          },
        },
      },
    });
    expect(validateRecipe(JSON.parse(JSON.stringify(compiled)))).toEqual([]);
  });

  it("keeps each function reachable by its subscription name, for the machine that runs it", async () => {
    const build = callbackOf(recipe, "build")!;
    const context = (attempt: number) => ({
      attempt,
      checkpoint: null,
      heartbeat: async () => "ok" as const,
    });
    const event = { data: { sha: "abc1234" } } as EventEnvelope<"github.pushed">;
    expect(await build(event, context(1))).toEqual({ _tag: "not-here", why: "no room for abc1234" });
    expect(await build(event, context(2))).toEqual({ _tag: "ack" });
    expect(callbackOf(recipe, "mail")).toBeNull();
    expect(callbackOf(recipe, "nope")).toBeNull();
  });

  it("makes outcomes, and refuses a duration with no unit", () => {
    expect([snooze("1m"), retry(), retry("2m"), term("bad input")]).toEqual([
      { _tag: "snooze", delay: 60_000 },
      { _tag: "retry" },
      { _tag: "retry", delay: 120_000 },
      { _tag: "term", reason: "bad input" },
    ]);
    // @ts-expect-error: a duration has a unit.
    expect(() => snooze("90")).toThrow("is no duration such as 30s");
  });

  it("types match, keys and offline by the event", () => {
    subscribe({
      on: "github.pushed",
      // @ts-expect-error: ref is a string.
      where: { match: { ref: 1 } },
      // @ts-expect-error: github.pushed has no field nope.
      debounce: { key: "nope", period: "1m" },
      // @ts-expect-error: only a machine event runs offline.
      offline: true,
      run: "true",
    });
    // A function builds the commit of a GitHub event: it returns or throws, or says `notHere`.
    const on = "github.tagged";
    subscribe({ on, files: ["a"], fallback: "b.yml", run: ({ data }) => (data.tag ? notHere("x") : ack()) });
    // @ts-expect-error: the same commit gives the same result.
    subscribe({ on, run: async () => retry() });
    // @ts-expect-error: a build does not wait.
    subscribe({ on, run: () => snooze("10s") });
    // @ts-expect-error: a build starts from nothing on each machine.
    subscribe({ on, run: async (_event, context) => void (await context.heartbeat({ step: 1 })) });
    // @ts-expect-error: only a build has a next machine to go to.
    subscribe({ on: "job.ended", run: () => notHere("x") });
    subscribe({ on: "job.ended", run: async (_event, { heartbeat }) => void (await heartbeat({ step: 1 })) });
  });
});
