// Ink-stroke icons in the tick3d style: a 16-unit box, a 1.75 stroke in `currentColor`, round caps and joins.
// They replace emoji in the UI. Decorative by default (`aria-hidden`): the control around one carries its name.
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { cx } from "./cx.ts";

const ICONS = {
  admin: <path d="M2.5 12 1.75 4.75l3.5 2.75L8 3.25l2.75 4.25 3.5-2.75L13.5 12zM2.5 14.25h11" />,
  machine: (
    <>
      <rect x="2" y="2.25" width="12" height="4.75" rx="1.25" />
      <rect x="2" y="9" width="12" height="4.75" rx="1.25" />
      <path d="M4.75 4.6h.01M4.75 11.4h.01M8 4.6h3.25M8 11.4h3.25" />
    </>
  ),
  stack: <path d="M8 1.75 14.25 5 8 8.25 1.75 5zM1.75 8 8 11.25 14.25 8M1.75 11 8 14.25 14.25 11" />,
  cloud: <path d="M4.75 12.75h6.75a3 3 0 0 0 .45-5.97 4 4 0 0 0-7.7.95 2.5 2.5 0 0 0 .5 5.02z" />,
  file: <path d="M4 1.75h5l3.5 3.5v9H4zM9 1.75v3.5h3.5M6.25 8.5h3.5M6.25 11h3.5" />,
  image: (
    <>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
      <circle cx="5.5" cy="6.25" r="1.1" />
      <path d="m2.5 12 3.75-3.25L8.5 10.5l2.5-2.5 3 2.75" />
    </>
  ),
  globe: (
    <>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M1.75 8h12.5M8 1.75c-2.4 2.4-2.4 10.1 0 12.5M8 1.75c2.4 2.4 2.4 10.1 0 12.5" />
    </>
  ),
  lock: (
    <>
      <rect x="2.75" y="7" width="10.5" height="7.25" rx="1.5" />
      <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2M8 9.75v1.75" />
    </>
  ),
  database: (
    <>
      <ellipse cx="8" cy="3.75" rx="5.25" ry="2" />
      <path d="M2.75 3.75v8.5c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2v-8.5M2.75 8c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2" />
    </>
  ),
  plug: <path d="M6 1.75v3.5M10 1.75v3.5M4 5.25h8v2.5a4 4 0 0 1-8 0zM8 11.75v2.5" />,
  game: (
    <>
      <rect x="1.75" y="4.25" width="12.5" height="7.5" rx="3" />
      <path d="M5 6.75v2.5M3.75 8h2.5M10.5 7.25h.01M11.75 8.75h.01" />
    </>
  ),
  branch: (
    <>
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="5" r="1.5" />
      <path d="M4.5 5v6M11.5 6.5c0 2.75-7 2.25-7 4.5" />
    </>
  ),
  bot: (
    <>
      <rect x="2.5" y="5" width="11" height="8.25" rx="2" />
      <path d="M8 2.25V5M6 8.75h.01M10 8.75h.01M6.25 11h3.5" />
    </>
  ),
  card: <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2" />,
  folder: (
    <path d="M1.75 4a1 1 0 0 1 1-1h3.5l1.5 1.75h5.5a1 1 0 0 1 1 1v6.75a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" />
  ),
  key: (
    <>
      <circle cx="5" cy="11" r="2.75" />
      <path d="M7 9 13.25 2.75M11 4.75l1.75 1.75M9.25 6.5l1.25 1.25" />
    </>
  ),
  clock: (
    <>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.5V8l2.5 1.5" />
    </>
  ),
  bell: <path d="M4 11.25V7a4 4 0 0 1 8 0v4.25l1.25 1.5H2.75zM6.5 14.5h3" />,
  inbox: <path d="M1.75 9.25 3.5 2.75h9l1.75 6.5v4H1.75zM1.75 9.25H5.5L6.5 11h3l1-1.75h3.75" />,
  menu: <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />,
  person: (
    <>
      <circle cx="8" cy="5" r="2.75" />
      <path d="M2.75 14.25c.5-3 2.6-4.5 5.25-4.5s4.75 1.5 5.25 4.5" />
    </>
  ),
  phone: (
    <>
      <rect x="4" y="1.75" width="8" height="12.5" rx="1.75" />
      <path d="M7 11.75h2" />
    </>
  ),
  token: <path d="M1.75 4.25h12.5v2.25a1.5 1.5 0 0 0 0 3v2.25H1.75V9.5a1.5 1.5 0 0 0 0-3zM10 4.25v7.5" />,
  people: (
    <>
      <circle cx="6" cy="5.5" r="2.25" />
      <path d="M1.75 13.75c.4-2.5 2-3.75 4.25-3.75s3.85 1.25 4.25 3.75M10.75 3.4a2.25 2.25 0 0 1 0 4.2M12 10.1c1.2.5 2 1.6 2.25 3.65" />
    </>
  ),
  out: <path d="M4 12 12 4M5.5 4H12v6.5" />,
  in: <path d="M12 4 4 12M4 5.5V12h6.5" />,
  button: (
    <path d="M3.5 4.75h9a1.25 1.25 0 0 1 1.25 1.25v4a1.25 1.25 0 0 1-1.25 1.25h-9A1.25 1.25 0 0 1 2.25 10V6A1.25 1.25 0 0 1 3.5 4.75zM5.75 8h4.5" />
  ),
  bolt: <path d="M9 1.75 3.5 9h4L7 14.25 12.5 7h-4z" />,
  eye: (
    <>
      <path d="M1.5 8S3.9 3.5 8 3.5 14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.5 10.5 3.25 3.25" />
    </>
  ),
  moon: <path d="M13.25 9.75A5.75 5.75 0 1 1 6.25 2.75a4.5 4.5 0 0 0 7 7z" />,
  sun: (
    <>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.5v1.25M8 13.25v1.25M1.5 8h1.25M13.25 8h1.25M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9" />
    </>
  ),
  auto: (
    <>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 1.75v12.5a6.25 6.25 0 0 0 0-12.5z" fill="currentColor" />
    </>
  ),
  box: <path d="M2.25 4.75 8 1.75l5.75 3v6.5L8 14.25l-5.75-3zM2.25 4.75 8 7.75l5.75-3M8 7.75v6.5" />,
  sliders: (
    <>
      <path d="M2 4h6.5M11.5 4H14M2 8h1.5M6.5 8H14M2 12h8.5M13.5 12h.5" />
      <circle cx="10" cy="4" r="1.5" />
      <circle cx="5" cy="8" r="1.5" />
      <circle cx="12" cy="12" r="1.5" />
    </>
  ),
  warn: <path d="M8 2 1.5 13.5h13zM8 6.5v3M8 11.5v.01" />,
  check: <path d="m3 8.25 3.25 3.25L13 4.5" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8.25" height="8.75" rx="1.25" />
      <path d="M10.75 3V2.75A1 1 0 0 0 9.75 1.75h-6.5a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h.25" />
    </>
  ),
  commit: (
    <>
      <circle cx="8" cy="8" r="2.5" />
      <path d="M1.75 8H5.5M10.5 8h3.75" />
    </>
  ),
  plus: <path d="M8 3v10M3 8h10" />,
  undo: <path d="M5.5 3.25 2.25 6.5 5.5 9.75M2.5 6.5h6.75a3.75 3.75 0 0 1 0 7.5H6.5" />,
  pause: <path d="M5.75 3.25v9.5M10.25 3.25v9.5" />,
  play: <path d="M4.75 2.75v10.5L12.75 8z" />,
  command: <path d="M10 4v8a2 2 0 1 0 2-2H4a2 2 0 1 0 2 2V4a2 2 0 1 0-2 2h8a2 2 0 1 0-2-2" />,
  list: <path d="M2 4h1.5M6 4h8M2 8h1.5M6 8h8M2 12h1.5M6 12h8" />,
  fit: <path d="M2.25 6V2.25H6M10 2.25h3.75V6M13.75 10v3.75H10M6 13.75H2.25V10" />,
  x: <path d="m4 4 8 8M12 4l-8 8" />,
  down: <path d="m4 6 4 4 4-4" />,
} as const satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

/** The strongest tilt in degrees, for an icon at the left or right edge of the page. */
const MAX_TILT = 12;

/** Each mounted icon, its random share (50–100%) of the tilt, and the last angle written to its style. */
const tilted = new Map<SVGSVGElement, { readonly share: number; angle: string }>();
let tiltFrame: number | null = null;
let tiltTimer: ReturnType<typeof setTimeout> | null = null;

const tiltOf = (svg: SVGSVGElement, share: number, half: number) => {
  const box = svg.getBoundingClientRect();
  const reach = Math.max(-1, Math.min(1, (box.left + box.width / 2 - half) / half));
  return `${(reach * MAX_TILT * share).toFixed(1)}deg`;
};

/** Tilts every icon again for its place now. All reads come before all writes, so layout runs once. */
function retiltNow() {
  tiltFrame = null;
  if (tiltTimer !== null) {
    clearTimeout(tiltTimer);
    tiltTimer = null;
  }
  const half = window.innerWidth / 2;
  if (half <= 0 || tilted.size === 0) return;
  const updates: Array<readonly [SVGSVGElement, { readonly share: number; angle: string }, string]> = [];
  for (const [svg, entry] of tilted) {
    const angle = tiltOf(svg, entry.share, half);
    if (angle !== entry.angle) updates.push([svg, entry, angle]);
  }
  for (const [svg, entry, angle] of updates) {
    entry.angle = angle;
    svg.style.rotate = angle;
  }
}

/** Asks for one tilt pass on the next frame, for icons that mounted or moved. */
export function retiltIcons() {
  if (tiltFrame === null) tiltFrame = requestAnimationFrame(retiltNow);
}

/** Debounces `retiltIcons` until continuous motion (pan, wheel, pinch, glide) settles, avoiding per-frame layout reads. */
export function scheduleRetilt(delayMs = 140) {
  if (tiltTimer !== null) clearTimeout(tiltTimer);
  tiltTimer = setTimeout(() => {
    tiltTimer = null;
    retiltIcons();
  }, delayMs);
}

/**
 * Every icon tilts away from the page center: left of center to the left, right of center to the right. The angle
 * grows with the distance from the center, up to `MAX_TILT`, times a random 50–100% that the icon keeps. Initial
 * mount tilts batch into one animation frame so mounting many cards does not force per-icon synchronous layouts.
 */
function useTilt() {
  const ref = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    tilted.set(svg, { share: 0.5 + Math.random() / 2, angle: "" });
    retiltIcons();
    return () => {
      tilted.delete(svg);
    };
  }, []);
  return ref;
}

export function Icon({ name, className }: { readonly name: IconName; readonly className?: string }) {
  const ref = useTilt();
  return (
    <svg
      ref={ref}
      className={cx("icon", className)}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICONS[name]}
    </svg>
  );
}

/** The kitshn pot on its yellow tile, from the logo. */
export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 128 128" aria-hidden="true" focusable="false">
      <rect x="12" y="12" width="112" height="112" rx="22" fill="#19191b" />
      <rect x="4" y="4" width="112" height="112" rx="22" fill="#ffd23f" stroke="#19191b" strokeWidth="6" />
      <g fill="#19191b" transform="translate(17 18) scale(6)">
        <rect x="6" y="1.2" width="2" height="1.6" rx="0.5" />
        <rect x="2.2" y="3.4" width="9.6" height="1.5" rx="0.75" />
        <rect x="3" y="5.6" width="8" height="6.6" rx="1.6" />
        <rect x="0.8" y="6.8" width="2.4" height="1.4" rx="0.7" />
        <rect x="10.8" y="6.8" width="2.4" height="1.4" rx="0.7" />
      </g>
    </svg>
  );
}
