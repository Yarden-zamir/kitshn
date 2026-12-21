import type { IconName } from "./Icons.tsx";

// A stable pick keeps the same identity recognizable across clients. Names remain authoritative.
const hair = [
  "M11 15C2 4 13 7 17 4q4-3 9 0Q38 0 35 11Q31 15 21 12l-6 2-1 5Z",
  "M9 16Q13 3 24 5q12 3 11 12l-9-6q-2 7-15 8Z",
  "M10 17Q2 13 8 9Q7 4 15 5Q23-1 26 5Q35 0 36 9Q42 16 30 16L25 13q-3 4-10 2l-2 5Z",
  "M10 15q0-12 13-11t12 10L21 10l-6 9Z",
  "M10 16Q6 1 27 4L37 2Q34 15 17 12l-4 7Z",
  "M9 16Q9 3 22 4Q37 4 35 16l-10-1-2-6-2 6Z",
  "M10 16Q0 6 16 6Q26-2 34 7L26 5Q13 7 14 19Z",
  "M10 17Q4 5 17 4Q26 1 37 10L33 16L29 10Q22 17 15 15L13 20Z",
  "M9 17Q7 4 21 4Q34 3 35 13l-5-3-4 3-4-2-8 8Z",
  "M10 17C0 13 7 2 16 6Q25-3 31 5Q41 9 32 14l-4-4-4 4-6-2-4 7Z",
];
const colors = ["#c4b5fd", "#ff9fb2", "#6ee7a0", "#ffd23f", "#86d8ff"];
export function portraitIndex(id: string) {
  let hash = 0;
  for (const c of id) hash = (Math.imul(hash, 31) + c.charCodeAt(0)) >>> 0;
  return [1, 3, 4, 5, 2, 6, 7, 0, 8, 9][hash % hair.length]!;
}
export function Portrait({
  id,
  kind = "person",
  size = 44,
}: {
  id: string;
  kind?: IconName | undefined;
  size?: number;
}) {
  const n = portraitIndex(id);
  const person = kind === "person" || kind === "key";
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 44 44"
      style={{
        flex: "none",
        borderRadius: "22%",
        border: "1.5px solid #19191b",
        background: colors[n % 5],
        verticalAlign: "middle",
      }}
      stroke="#19191b"
      strokeWidth="1.8"
      strokeLinejoin="round"
      strokeLinecap="round"
      fill="none"
    >
      {person ? (
        <>
          {[1, 5, 7].includes(n) && <path fill="#19191b" d="M6 33Q7-2 25 6Q39 7 38 34Z" />}
          {n === 3 && <circle fill="#19191b" cx="10" cy="9" r="7" />}
          <path d="M4 47q3-16 18-16t19 16" fill={colors[(n + 3) % 5]} />
          <path
            fill="#fff"
            d="M17 32q-7-3-6-10C4 18 8 13 12 16Q12 6 23 7q11 0 11 14Q34 31 24 32l1 2q-6 5-10 0Z"
          />
          <path fill="#19191b" d={hair[n]} />
          {n === 8 && <path fill="#ff9fb2" d="M8 14Q7 2 23 2q13 0 13 10l-18 1Z M18 13l21-1q1 5-21 1" />}
          <path d="M21 19v1.8M29 19v1.8" strokeWidth="2.6" />
          <path d="M22 26q3 3 6-1" />
          {[0, 4, 7].includes(n) && (
            <>
              <path d="M15 19h1m9 0h1" />
              <circle cx="20.6" cy="19.5" r="4.5" />
              <circle cx="30.2" cy="19.5" r="4.5" />
            </>
          )}
        </>
      ) : kind === "people" ? (
        <>
          <path fill="#c4b5fd" d="M15 45q1-21 15-21t16 21" />
          <path fill="#fff" d="M20 15q0-10 10-10t9 11q5-1 2 5l-3 1q-2 6-9 6-10-1-9-13Z" />
          <path fill="#19191b" d="M19 14Q16 3 29 4q13-1 10 12l-4 1-4-8q-4 5-12 5Z" />
          <path d="M27 16v1m6-1v1m-6 4q2 3 5 0" strokeWidth="2.2" />
          <path fill="#ffd23f" d="M-2 45q2-14 15-14t16 14" />
          <path fill="#fff" d="M5 24q0-11 10-11t10 11q0 10-10 10-7 0-9-6-6-3-1-4Z" />
          <path fill="#19191b" d="M5 24Q0 21 5 16q-1-6 7-5 4-3 8 1 5 0 4 7-4 2-7-3-2 6-9 5l-1 4Z" />
          <path d="M13 23v1m7-1v1m-6 4q3 3 5 0" strokeWidth="2.2" />
        </>
      ) : kind === "branch" ? (
        <g strokeWidth="3">
          <path d="M12 9v26m0-3c0-15 20-3 20-19" strokeWidth="4" />
          <circle cx="12" cy="9" r="5" fill="#fff" />
          <circle cx="12" cy="35" r="5" fill="#fff" />
          <circle cx="32" cy="12" r="6" fill="#ffd23f" />
        </g>
      ) : (
        <>
          {kind === "globe" ? (
            <circle fill="white" cx="22" cy="22" r="17" />
          ) : (
            <>
              <path d={kind === "machine" ? "M22 30v6m-8 0h16" : "M22 6v7M5 22H3m36 0h2"} />
              <rect x="6" y="11" width="32" height="20" rx="5" fill="#fff" />
            </>
          )}
          <path d="M18 20v2m10-2v2m-7 3q2 3 5 0" strokeWidth="2.4" />
        </>
      )}
    </svg>
  );
}
