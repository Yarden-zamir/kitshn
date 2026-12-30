// The images of cards for a page in another website. Their addresses are of kitshn, and need the login of the person, so
// that page gets the image itself as a `data:` address.
import type { ViewState } from "@kitshn/core/client";
import { faviconUrl } from "../rooms/CardMark.tsx";

/** An icon that somebody uploads has 100 KB at most. */
const LARGEST = 200_000;
/** Each image as a `data:` address. null: it is on its way, or there is none. */
const known = new Map<string, string | null>();
const listeners = new Set<() => void>();
let turn = 0;
export const imageTurn = () => turn;
export function watchImages(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Whether only a page of kitshn can load this address. */
const isOwn = (address: string) => address.startsWith("/") || address.startsWith("blob:");

export function loadImage(address: string): void {
  if (known.has(address)) return;
  known.set(address, null);
  void read(address)
    .catch(() => null)
    .then((data) => {
      if (data === null) return;
      known.set(address, data);
      turn += 1;
      for (const listener of listeners) listener();
    });
}
async function read(address: string): Promise<string | null> {
  // oxlint-disable-next-line no-restricted-globals -- It reads a picture.
  const answer = await fetch(address);
  const image = await answer.blob();
  if (!answer.ok || !image.type.startsWith("image/") || image.size > LARGEST) return null;
  return new Promise((done, failed) => {
    const reader = new FileReader();
    reader.onload = () => done(reader.result as string);
    reader.onerror = () => failed(reader.error);
    reader.readAsDataURL(image);
  });
}

/** Every address of kitshn that an image of this state has. */
export const imagesOf = ({ cards, facts }: Pick<ViewState, "cards" | "facts">): readonly string[] => [
  ...new Set(
    [
      ...cards.map(({ icon }) => icon.image),
      ...Object.values(facts.pages).map(({ about }) => faviconUrl(about)),
    ].filter((each): each is string => typeof each === "string" && isOwn(each)),
  ),
];

interface Made {
  readonly cards: ViewState["cards"];
  readonly facts: ViewState["facts"];
  readonly turn: number;
  readonly shown: Pick<ViewState, "cards" | "facts">;
}
let last: Made | null = null;
/** The state with each image that is here in place of its address. The same parts stay the same, so nothing goes out twice. */
export function withImages(state: ViewState, now: number): ViewState {
  const { cards, facts } = state;
  if (last === null || last.cards !== cards || last.facts !== facts || last.turn !== now) {
    const shown = (address: string | null) =>
      address !== null && isOwn(address) ? (known.get(address) ?? null) : address;
    const some = imagesOf(state).length > 0;
    last = {
      cards,
      facts,
      turn: now,
      shown: some
        ? {
            cards: cards.map((card) =>
              card.icon.image === null
                ? card
                : { ...card, icon: { ...card.icon, image: shown(card.icon.image) } },
            ),
            facts: {
              ...facts,
              pages: Object.fromEntries(
                Object.entries(facts.pages).map(([id, page]) => [
                  id,
                  page.about === null
                    ? page
                    : {
                        ...page,
                        about: { ...page.about, faviconUrl: shown(faviconUrl(page.about) ?? null) },
                      },
                ]),
              ),
            },
          }
        : { cards, facts },
    };
  }
  return { ...state, ...last.shown };
}
