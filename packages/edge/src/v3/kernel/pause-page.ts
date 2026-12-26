// What the request to pause kitshn says. Whoever approves it cannot take it back by approving something else.
import { line, type AskLine, type OpInput } from "@kitshn/core";

type Pause = Pick<OpInput<"pause.set">, "paused" | "lockdown">;

export const pauseHeadline = ({ paused, lockdown }: Pause): string =>
  !paused ? "Resume kitshn" : lockdown ? "Put kitshn in lockdown" : "Pause kitshn";

export const pauseLines = ({ lockdown }: Pause): readonly AskLine[] => [
  // What an approver would not expect of a Pause.
  line.final(
    "What rests on approvals ends: open terminals and ports, unused codes, and what runs by itself.",
  ),
  line.detail(
    "It also ends the hour in which somebody may read the logs or the data of an app after an approval.",
  ),
  line.change("Changes and new requests wait."),
  line.change(lockdown ? "Public sites need a login too." : "Public sites stay up."),
  line.change("Only somebody who controls all of kitshn alone can resume. Nobody can ask for it."),
];
