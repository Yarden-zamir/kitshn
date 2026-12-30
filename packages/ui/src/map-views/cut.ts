// What a view may read, in one place.
import type { ViewState } from "@kitshn/core/client";

/**
 * The state that the view `view` gets. For now each view gets what the person at the page may see, because a view has no
 * Wires of its own yet (https://github.com/Yarden-zamir/kitshn/issues/1219). They cut `rooms`, `cards`, `facts` and
 * `searchText` here, and nowhere else.
 */
export const cutFor = (_view: string, state: ViewState): ViewState => state;
