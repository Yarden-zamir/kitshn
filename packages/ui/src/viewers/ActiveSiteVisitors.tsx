// The Visitors section of a Site for anyone who signs in: who left something here, by ID, Block and Unblock, and the
// contact that a person reads while sign-in is closed. Only control sees it.
import {
  signInClosedText,
  siteContactProblem,
  MAX_CONTACT_CHARS,
  type BuiltinOutput,
  type Card,
  type CardId,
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
  onNotice,
}: {
  readonly card: Card;
  readonly config: ActiveConfig;
  readonly now: number;
  readonly editable: boolean;
  readonly save: Save;
  readonly sites: SitesSource;
  readonly gates: Pick<SiteGates, "control" | "reads">;
  readonly onNotice: (message: string) => void;
}) {
  const [list, setList] = useState<SiteVisitors | { readonly problem: string } | null>(null);
  const load = (call?: ReadCall) =>
    sites.visitors(card.id, call).then(setList, (error: unknown) => setList({ problem: message(error) }));
  useEffect(() => {
    if (gates.reads.kind === "allow") void load(BACKGROUND);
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
      <Contact config={config} editable={editable} save={save} />
    </div>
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
