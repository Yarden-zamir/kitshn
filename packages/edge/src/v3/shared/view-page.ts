// The rule for the page of a view that kitshn serves (`access/card-view`): in a frame, it loads from its own address and
// from the websites that the view names, and sends nothing elsewhere. A limit against mistakes and trackers, not against
// a page that means harm: a browser still lets it open WebRTC, so the request for its share says that it can send away
// what it reads.
import { type Card, cardView, VIEW_SCRIPT, viewPolicy } from "@kitshn/core/client";

/** What a Site adds to its answers when its card brings a view: the websites of it. */
export const viewOf = (card: Card) => {
  const view = cardView(card);
  return view === null ? {} : { view: view.loads };
};

/** `loads`: undefined for a Site that is no view. A page in a tab of its own keeps its own rules. */
export function framedView(
  request: Request,
  response: Response,
  loads: readonly string[] | undefined,
): Response {
  if (loads === undefined) return response;
  const framed = new Response(response.body, response);
  // A browser keeps a page from before, and the page in a tab has no such rule.
  framed.headers.append("vary", "Sec-Fetch-Dest");
  if (!["iframe", "frame"].includes(request.headers.get("sec-fetch-dest") ?? "")) return framed;
  framed.headers.append("content-security-policy", viewPolicy(loads));
  framed.headers.set("referrer-policy", "no-referrer");
  return framed;
}

export const viewScript = (request: Request) =>
  new Response(request.method === "HEAD" ? null : VIEW_SCRIPT, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
    },
  });
