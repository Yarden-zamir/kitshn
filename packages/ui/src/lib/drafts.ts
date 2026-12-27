// What somebody typed for a card and did not save yet. It lies in the storage of this tab, so it outlives a closed card.
const PREFIX = "kitshn.ui.about.";
export const draftKey = (viewer: string, cardId: string) => `${PREFIX}${viewer}.${cardId}`;

/** Clears the drafts of everybody, or of everybody but `viewer`. */
export function forgetDrafts(viewer?: string): void {
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith(PREFIX) && (viewer === undefined || !key.startsWith(draftKey(viewer, ""))))
        sessionStorage.removeItem(key);
  } catch {
    // Blocked storage holds none.
  }
}
