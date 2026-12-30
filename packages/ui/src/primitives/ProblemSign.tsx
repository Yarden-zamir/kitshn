// The small "!" that stands wherever something is wrong and somebody can do something about it. A press says what.
import { cx } from "./cx.ts";
import "./problem-sign.css";

export type ProblemTone = "coral" | "warning";

export const ProblemSign = ({
  tone,
  text,
  onPress,
}: {
  readonly tone: ProblemTone;
  /** What is wrong, for a screen reader. */
  readonly text: string;
  readonly onPress: () => void;
}) => (
  <button
    type="button"
    className={cx("problem-mark", tone)}
    aria-haspopup="dialog"
    aria-label={`What to do: ${text}`}
    onClick={onPress}
  >
    <span>!</span>
  </button>
);
