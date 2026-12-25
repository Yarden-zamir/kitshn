// A press moves every button down and up again, and tilts it a little, each time another way. The styles only know that a
// button is held, and a quick tap is over before anybody sees that.

/** How far an end of the button moves by the tilt, so a wide one tilts less. */
const TILT_PX = 3;
const MAX_DEGREES = 4;

/** Between half and all of the tilt that this width takes, to either side. */
export function tiltOf(width: number, random = Math.random): number {
  const most = Math.min(MAX_DEGREES, (Math.atan2(TILT_PX, width / 2) * 180) / Math.PI);
  return most * (0.5 + random() / 2) * (random() < 0.5 ? -1 : 1);
}

function press(button: HTMLElement): () => void {
  // Added to what the styles do, so a button that they moved or turned stays there.
  const options = { composite: "add", fill: "forwards" } as const;
  const down = { translate: "0 2px", rotate: `${tiltOf(button.offsetWidth)}deg` };
  const rest = { translate: "0 0", rotate: "0deg" };
  const pressed = button.animate([rest, down], { ...options, duration: 70, easing: "ease-out" });
  return () =>
    void pressed.finished.then(
      () => {
        pressed.cancel();
        button.animate([down, rest], {
          ...options,
          fill: "none",
          duration: 320,
          easing: "cubic-bezier(0.34, 1.9, 0.5, 1)",
        });
      },
      () => {},
    );
}

const buttonOf = (event: Event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLElement>("button, a.btn") : null;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  return button === null || button.matches(":disabled") || still ? null : button;
};

/** Once for each page. */
export function animatePresses(root: Document = document) {
  let release: (() => void) | null = null;
  const up = () => {
    release?.();
    release = null;
  };
  root.addEventListener(
    "pointerdown",
    (event) => {
      up();
      const button = event.button === 0 ? buttonOf(event) : null;
      if (button) release = press(button);
    },
    true,
  );
  for (const end of ["pointerup", "pointercancel", "dragend"]) root.addEventListener(end, up, true);
  // The keyboard presses without a pointer.
  root.addEventListener(
    "click",
    (event) => {
      const button = event.isTrusted && event.detail === 0 ? buttonOf(event) : null;
      if (button) press(button)();
    },
    true,
  );
}
