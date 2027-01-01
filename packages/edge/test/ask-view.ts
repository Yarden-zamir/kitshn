import type { RequestView } from "@kitshn/core";

/** What `GET /api/asks/<id>` answers while a request is open. */
export type AskView = RequestView & Required<Pick<RequestView, "decision">>;
