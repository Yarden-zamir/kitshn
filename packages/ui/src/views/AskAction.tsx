// What a person can do about an Ask that waits: answer it, or ask the one who can.
import type { Graph, MemberId } from "@kitshn/core/client";
import type { HistoryAskItem } from "@kitshn/core/history";
import { requestHref } from "../panels/history.ts";
import { memberName } from "../rooms/face.ts";

export function AskAction({
  item,
  graph,
  viewer,
}: {
  readonly item: HistoryAskItem;
  readonly graph: Graph;
  readonly viewer: MemberId;
}) {
  // `readable` is true for its caller and for everybody who may answer it.
  const answers = item.approverId === viewer || (item.readable && item.actorId !== viewer);
  return answers ? (
    <a className="btn sm primary" href={requestHref(item)} target="_blank" rel="noreferrer">
      Review
    </a>
  ) : (
    <span className="row-ask">Ask {memberName(graph, item.approverId, item.approverName)}</span>
  );
}
