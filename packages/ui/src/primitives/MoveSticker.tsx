// How something that waits to move shows, in every view: `⏳ → Home lab` where it still is, and `⏳ You asked` or `✋ Approve?`
// where it will be. Blue: this viewer asked. Yellow: this viewer must answer.
import type { HTMLAttributes } from "react";
import { cx } from "./cx.ts";

/** The words of a request at the place where it wants to go. */
export const WaitTag = ({ mine }: { readonly mine: boolean }) => (
  <>
    <span className="wait-sign">{mine ? "⏳ " : "✋ "}</span>
    {mine ? "You asked" : "Approve?"}
  </>
);

export function MoveSticker({
  to,
  mine,
  passkey = false,
  brief = false,
  className,
  ...rest
}: {
  /** Where it goes. null: only the words of the request, for the place where it wants to go. */
  readonly to: string | null;
  readonly mine: boolean;
  /** It waits for the passkey of this viewer. */
  readonly passkey?: boolean;
  /** Only its sign, beside a name that needs the room. The caller says the words to a screen reader. */
  readonly brief?: boolean;
} & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span {...rest} className={cx("pending-sticker", mine && "mine", className)}>
      {brief ? (
        mine ? (
          passkey ? (
            "🔑"
          ) : (
            "⏳"
          )
        ) : (
          "✋"
        )
      ) : to === null ? (
        <WaitTag mine={mine} />
      ) : (
        <>
          {passkey ? "🔑" : "⏳"}
          <span className="pending-to">
            {" "}
            → <span className="clip">{to}</span>
          </span>
        </>
      )}
    </span>
  );
}
