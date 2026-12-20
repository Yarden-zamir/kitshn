import type { KitshnSites } from "kitshn";
import { createSite } from "kitshn/site";
import { createHooks } from "kitshn/react";

const board = createSite<KitshnSites["board"]>();
export const { useMe, useCollection, useMutation } = createHooks(board);
export const notes = board.collection("notes");
