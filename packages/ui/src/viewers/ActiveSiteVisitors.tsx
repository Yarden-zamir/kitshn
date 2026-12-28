// The Visitors section of a Site for anyone who signs in: who left something here, by ID, Block and Unblock, and the
// contact that a person reads while sign-in is closed. How much visitors can write (`visitorLimits`). Only control sees it.
import {
  signInClosedText,
  siteContactProblem,
  visitorLimitsOf,
  DEFAULT_VISITOR_LIMITS,
  MAX_CONTACT_CHARS,
  MAX_VISITOR_LIMIT,
  noDayLimit,
  VISITOR_LIMITS,
  VISITORS_TOGETHER,
  machinePlace,
  type BuiltinOutput,
  type Card,
  type CardId,
  type VisitorLimit,
} from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { useDraftHold } from "../lib/reload.ts";
import { BACKGROUND, type ReadCall } from "../lib/plugin-op.ts";
import { ago } from "../panels/history.ts";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { withKey, type ActiveConfig, type SitesSource, type SiteVisitors } from "./active-site.ts";
import type { Save } from "./ActiveSiteParts.tsx";
import type { SiteGates } from "./ActiveSitePanel.tsx";

type Visitor = BuiltinOutput<"site.visitors">["visitors"][number];

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const count = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
const leftText = ({ rows, files, today }: Visitor) =>
  [
    ...(rows > 0 || files === 0 ? [count(rows, "row")] : []),
    ...(files > 0 ? [count(files, "file")] : []),
    ...(today > 0 ? [`${count(today, "change")} today`] : []),
  ].join(" · ");

/** Block and Unblock, with the same words wherever a visitor shows. `done`: runs after a change that is complete. */
export function useBlock(
  sites: SitesSource,
  cardId: CardId,
  onNotice: (message: string) => void,
  done: (id: string, blocked: boolean) => void,
) {
  const [busy, setBusy] = useState(false);
  const change = async (id: string, block: boolean) => {
    setBusy(true);
    try {
      const closed = block ? await sites.blockVisitor(cardId, id) : await sites.unblockVisitor(cardId, id);
      onNotice(
        !block
          ? "Unblocked. This visitor can open the Site again."
          : closed
            ? "Blocked. The Site is closed for this visitor."
            : "Blocked. A page that this visitor has open may still get updates. Press Block again.",
      );
      // The visitor stays as they are, so that Block can be pressed again.
      if (closed !== false) done(id, block);
    } catch (error) {
      onNotice(message(error));
    } finally {
      setBusy(false);
    }
  };
  return { busy, change };
}

export function BlockButton(props: {
  readonly id: string;
  readonly blocked: boolean;
  readonly disabled: boolean;
  readonly change: (id: string, block: boolean) => Promise<void>;
}) {
  const { id, blocked } = props;
  const word = blocked ? "Unblock" : "Block";
  return (
    <Button
      size="sm"
      {...(blocked ? {} : { variant: "danger" as const })}
      disabled={props.disabled}
      aria-label={`${word} ${id}`}
      onClick={() => void props.change(id, !blocked)}
    >
      {word}
    </Button>
  );
}

export function ActiveSiteVisitors({
  card,
  config,
  now,
  editable,
  save,
  sites,
  gates,
  signedIn,
  onNotice,
}: {
  readonly card: Card;
  readonly config: ActiveConfig;
  readonly now: number;
  readonly editable: boolean;
  readonly save: Save;
  readonly sites: SitesSource;
  readonly gates: Pick<SiteGates, "control" | "reads">;
  /** Anyone who signs in can open the Site. Only such visitors have an ID and find a closed sign-in. */
  readonly signedIn: boolean;
  readonly onNotice: (message: string) => void;
}) {
  const onEdge = machinePlace(card) === null;
  const [list, setList] = useState<SiteVisitors | { readonly problem: string } | null>(null);
  const load = (call?: ReadCall) =>
    sites.visitors(card.id, call).then(setList, (error: unknown) => setList({ problem: message(error) }));
  useEffect(() => {
    if (gates.reads.kind === "allow" && (signedIn || onEdge)) void load(BACKGROUND);
  }, []);
  const { busy, change } = useBlock(sites, card.id, onNotice, () => void load());
  const item = (visitor: Visitor, blockedAt: number | null) => (
    <li key={visitor.id} className="as-item as-visitor">
      <div className="as-item-main">
        <span className="as-item-name mono">{visitor.id}</span>
        <span className="muted">
          {leftText(visitor)}
          {blockedAt === null ? "" : ` · blocked ${ago(blockedAt, now)}`}
        </span>
      </div>
      <BlockButton
        id={visitor.id}
        blocked={blockedAt !== null}
        disabled={busy || gates.control.kind === "deny"}
        change={change}
      />
    </li>
  );
  return (
    <div className="as-section">
      {signedIn && (
        <section className="as-group" aria-label="Visitors">
          <div className="as-group-head">
            <span className="label">Visitors</span>
            <span className="grow" />
            <GateTag gate={gates.reads} />
            <Button size="sm" disabled={busy} onClick={() => void load()}>
              {list === null ? "Load" : "Refresh"}
            </Button>
          </div>
          <p className="muted as-hint">
            People who are no Members and left something here, the busiest first. kitshn shows an ID and never
            an address. Block closes the Site for one of them, and their rows stay. A blocked person can come
            back with another email address.
          </p>
          {list !== null && "problem" in list && (
            <p className="as-problem" role="alert">
              {list.problem}
            </p>
          )}
          {list !== null && !("problem" in list) && (
            <>
              {list.visitors.length === 0 ? (
                <p className="muted">
                  {list.blocked.length === 0
                    ? "No visitor left anything yet. Somebody who only reads does not show here."
                    : "No other visitor left anything yet."}
                </p>
              ) : (
                <ul className="as-list" aria-label="Visitors">
                  {list.visitors.map((visitor) => item(visitor, null))}
                </ul>
              )}
              {list.blocked.length > 0 && (
                <>
                  <span className="label">Blocked</span>
                  <ul className="as-list" aria-label="Blocked visitors">
                    {list.blocked.map((visitor) => item(visitor, visitor.at))}
                  </ul>
                </>
              )}
              {list.more && <p className="muted">There are more. This list holds at most 50 of each.</p>}
            </>
          )}
        </section>
      )}
      <Limits
        config={config}
        editable={editable}
        save={save}
        onEdge={onEdge}
        today={list !== null && !("problem" in list) ? list.today : null}
      />
      {signedIn && <Contact config={config} editable={editable} save={save} />}
    </div>
  );
}

const LIMIT_LABELS: Readonly<Record<VisitorLimit, string>> = {
  perMinute: "One visitor, a minute",
  perVisitorPerDay: "One visitor, a day",
  perDay: "All visitors, a day",
};
const LIMIT_ORDER = Object.keys(LIMIT_LABELS) as VisitorLimit[];
const digits = (n: number) => n.toLocaleString("en-US");
const textsOf = (config: ActiveConfig) => {
  const limits = visitorLimitsOf(config);
  const text = (which: VisitorLimit) => (limits[which] === false ? "" : String(limits[which]));
  return Object.fromEntries(VISITOR_LIMITS.map((which) => [which, text(which)])) as Record<
    VisitorLimit,
    string
  >;
};
/** An empty field is no limit. */
const limitProblem = (text: string) =>
  text.trim() === "" || (/^\d+$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= MAX_VISITOR_LIMIT)
    ? null
    : `A whole number from 1 to ${digits(MAX_VISITOR_LIMIT)}, or nothing for no limit.`;

/** The limits with their values, also while nobody changed them. */
function Limits({
  config,
  editable,
  save,
  onEdge,
  today,
}: {
  readonly config: ActiveConfig;
  readonly editable: boolean;
  readonly save: Save;
  readonly onEdge: boolean;
  /** The writes of today, or null while nobody knows them. */
  readonly today: number | null;
}) {
  const saved = textsOf(config);
  const [texts, setTexts] = useState(saved);
  const key = JSON.stringify(saved);
  useDraftHold(JSON.stringify(texts), key);
  useEffect(() => setTexts(saved), [key]);
  const problems = LIMIT_ORDER.map((which) => limitProblem(texts[which]));
  const wrong = problems.some((problem) => problem !== null);
  const changed = LIMIT_ORDER.filter((which) => texts[which].trim() !== saved[which]);
  return (
    <section className="as-group" aria-label="Writes of visitors">
      <div className="label">Writes of visitors</div>
      <p className="muted as-hint">
        How much people who are no Members can write, with or without a login. An empty field sets no limit.
        All visitors together get {VISITORS_TOGETHER} times the number for a minute. A day ends at midnight
        UTC.
      </p>
      <form
        className="as-row"
        onSubmit={(event) => {
          event.preventDefault();
          if (wrong || changed.length === 0) return;
          const next = changed.map((which) => {
            const text = texts[which].trim();
            return [which, text === "" ? false : Number(text)] as const;
          });
          void save({ ...config, visitorLimits: { ...config.visitorLimits, ...Object.fromEntries(next) } });
        }}
      >
        {LIMIT_ORDER.map((which, i) => {
          const usual = DEFAULT_VISITOR_LIMITS[which];
          const unset = config.visitorLimits?.[which] === undefined;
          return (
            <Field
              key={which}
              label={`${LIMIT_LABELS[which]} (default${unset || usual === false ? "" : ` ${digits(usual)}`})`}
              inputMode="numeric"
              value={texts[which]}
              placeholder="No limit"
              error={problems[i] ?? null}
              disabled={!editable}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setTexts((all) => ({ ...all, [which]: value }));
              }}
            />
          );
        })}
        <Button
          size="sm"
          type="submit"
          className="as-row-end"
          disabled={!editable || wrong || changed.length === 0}
        >
          Save limits
        </Button>
      </form>
      {today !== null && (
        <p className="as-stat">
          Today: {digits(today)}
          {saved.perDay === "" ? "" : ` of ${digits(Number(saved.perDay))}`} writes
        </p>
      )}
      {!onEdge && (
        <p className="muted as-hint">
          Its machine counts the writes of today. kitshn counts hooks and notifications apart, with the same
          limits.
        </p>
      )}
      {onEdge && texts.perDay.trim() === "" && (
        <p className="everyone-danger" role="note">
          {noDayLimit.text}
        </p>
      )}
    </section>
  );
}

function Contact({
  config,
  editable,
  save,
}: {
  readonly config: ActiveConfig;
  readonly editable: boolean;
  readonly save: Save;
}) {
  const saved = config.contact ?? "";
  const [text, setText] = useState(saved);
  useDraftHold(text, saved);
  useEffect(() => setText(saved), [saved]);
  const contact = text.trim();
  const problem = contact === "" ? null : siteContactProblem(contact);
  return (
    <section className="as-group" aria-label="When sign-in is closed">
      <div className="label">When sign-in is closed</div>
      <p className="muted as-hint">
        Your Cloudflare account has few sign-in seats. When they run out, a new person reads this at the
        login:
      </p>
      <p className="as-quote">{signInClosedText(contact === "" || problem !== null ? undefined : contact)}</p>
      <form
        className="as-row"
        onSubmit={(event) => {
          event.preventDefault();
          if (problem === null) void save(withKey(config, "contact", contact === "" ? undefined : contact));
        }}
      >
        <Field
          label="Contact (optional)"
          value={text}
          maxLength={MAX_CONTACT_CHARS}
          placeholder="Email address or https:// link"
          error={problem}
          disabled={!editable}
          onChange={(event) => setText(event.currentTarget.value)}
        />
        <Button
          size="sm"
          type="submit"
          className="as-row-end"
          disabled={!editable || problem !== null || contact === saved}
        >
          Save contact
        </Button>
      </form>
    </section>
  );
}
