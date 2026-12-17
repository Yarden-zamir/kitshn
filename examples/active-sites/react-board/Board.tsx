import { useState } from "react";
import type { Me } from "kitshn/site";
import { notes, useCollection, useMutation } from "./client";
import "./style.css";

export function Board({ me }: { me: Me }) {
  const [pages, setPages] = useState<string[]>([]);
  const page = useCollection("notes", { limit: 5, cursor: pages.at(-1) ?? null });
  const add = useMutation(notes.add);
  const [text, setText] = useState("");
  const error = page.error ?? add.error;
  const next = page.data?.cursor;
  return (
    <main>
      <header>
        <h1>House notes</h1>
        <span>{me.level ?? "Connecting"}</span>
      </header>
      {me.canUse ? (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!text.trim() || add.loading) return;
            try {
              await add.mutate({ text: text.trim() });
              setText("");
              setPages([]);
            } catch {
              // The hook displays the error. Keep the draft for the author.
            }
          }}
        >
          <input
            aria-label="Note"
            placeholder="Leave a note"
            value={text}
            onChange={(event) => setText(event.target.value)}
            maxLength={280}
            disabled={add.loading}
          />
          <button disabled={add.loading || !text.trim()}>{add.loading ? "Adding…" : "Add note"}</button>
        </form>
      ) : (
        <p>Read only</p>
      )}
      {error && <p role="alert">{error.message}</p>}
      <section aria-live="polite" aria-label="Notes">
        {!page.data && page.loading && <p>Loading notes…</p>}
        {page.data?.rows.length === 0 && <p>No notes yet.</p>}
        {page.data?.rows.map((row) => (
          <article key={row.id}>{row.data.text}</article>
        ))}
      </section>
      <nav>
        {pages.length > 0 && <button onClick={() => setPages(pages.slice(0, -1))}>Newer</button>}
        {next && <button onClick={() => setPages([...pages, next])}>Older</button>}
      </nav>
    </main>
  );
}
