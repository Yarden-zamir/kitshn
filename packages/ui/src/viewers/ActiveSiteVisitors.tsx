// The Visitors section of a Site for anyone who signs in: who left something here, by ID, Block and Unblock, and the
// contact that a person reads while sign-in is closed. Only control sees it.
import {
  signInClosedText,
  siteContactProblem,
  MAX_CONTACT_CHARS,
  type BuiltinOutput,
  type Card,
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
  readonly gates: Pick<SiteGates, "control">;
  readonly onNotice: (message: string) => void;
}) {
  const [list, setList] = useState<SiteVisitors | { readonly problem: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = (call?: ReadCall) =>
    sites.visitors(card.id, call).then(setList, (error: unknown) => setList({ problem: message(error) }));
  useEffect(() => {
    if (gates.control.kind === "allow") void load(BACKGROUND);
  }, []);
  const change = async (id: string, blocked: boolean) => {
    setBusy(true);
    try {
      if (blocked) {
        const closed = await sites.blockVisitor(card.id, id);
        onNotice(
          closed
            ? "Blocked. The Site is closed for this visitor."
            : "Blocked. A page that this visitor has open may still get updates. Press Block again.",
        );
        // The visitor stays in the list, so that Block can be pressed again.
        if (!closed) return;
      } else {
        await sites.unblockVisitor(card.id, id);
        onNotice("Unblocked. This visitor can open the Site again.");
      }
      await load();
    } catch (error) {
      onNotice(message(error));
    } finally {
      setBusy(false);
    }
  };
  const item = (visitor: Visitor, blockedAt: number | null) => (
    <li key={visitor.id} className="as-item as-visitor">
      <div className="as-item-main">
        <span className="as-item-name mono">{visitor.id}</span>
        <span className="muted">
          {leftText(visitor)}
          {blockedAt === null ? "" : ` · blocked ${ago(blockedAt, now)}`}
        </span>
      </div>
      <Button
        size="sm"
        {...(blockedAt === null ? { variant: "danger" as const } : {})}
        disabled={busy || gates.control.kind === "deny"}
        aria-label={`${blockedAt === null ? "Block" : "Unblock"} ${visitor.id}`}
        onClick={() => void change(visitor.id, blockedAt === null)}
      >
        {blockedAt === null ? "Block" : "Unblock"}
      </Button>
    </li>
  );
  return (
    <div className="as-section">
      <section className="as-group" aria-label="Visitors">
        <div className="as-group-head">
          <span className="label">Visitors</span>
          <span className="grow" />
          <GateTag gate={gates.control} />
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
