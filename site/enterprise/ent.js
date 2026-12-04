// kitshn for enterprise: the rule evaluator, an Ask of an agent, and the copy button. Plain script, no build, like the rest of the site. Without it, each part shows its first state.

// Each table cell learns its column's name, for the stacked rows of a phone (ent.css).
for (const table of document.querySelectorAll(".ent-table")) {
  const names = [...table.querySelectorAll("thead th")].map((th) => th.textContent);
  for (const row of table.querySelectorAll("tbody tr")) {
    [...row.children].forEach((cell, i) => (cell.dataset.column = names[i] ?? ""));
  }
}

// The button copies its text, and says so for a moment.
for (const button of document.querySelectorAll("[data-copy]")) {
  const label = button.textContent;
  let timer = 0;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      button.textContent = "Copied ✓";
    } catch {
      button.textContent = "Copy failed. See all install steps";
    }
    clearTimeout(timer);
    timer = setTimeout(() => (button.textContent = label), 2000);
  });
}

// Access: the one rule (docs/v3/architecture.md section 2.2). Each lane is one Wire. A lane passes when every chip of
// it holds. A passing Wire with no approver allows; a passing Wire that asks a Member makes an Ask; no Wire denies.
// The agent Wire holds `ops: ["cf-app.deploy"]`, so it never covers a visit (`op: null` needs `ops: null`).
const gate = document.getElementById("gate");
if (gate) {
  const verdict = gate.querySelector(".gate-verdict");
  const why = gate.querySelector(".gate-why");
  const request = gate.querySelector(".gate-request");
  const pick = (name) => gate.querySelector(`input[name="${name}"]:checked`).value;
  const answer = () => {
    const who = pick("who");
    const deploy = pick("act") === "deploy";
    const rules = {
      "eng-member": who === "dana",
      "eng-level": true, // control covers view and every op of the card
      "eng-key": pick("key") === "yes",
      "lee-member": who === "lee",
      "lee-level": !deploy, // view covers a visit, not a deploy, which needs control
      "lee-date": pick("day") === "now",
      "agent-member": who === "agent",
      "agent-op": deploy,
    };
    for (const [rule, ok] of Object.entries(rules)) {
      const el = gate.querySelector(`[data-rule="${rule}"]`);
      el.classList.toggle("ok", ok);
      el.classList.toggle("no", !ok);
    }
    let allowedBy = null;
    let askedBy = null;
    for (const lane of gate.querySelectorAll(".lane")) {
      const passes = lane.querySelector("li.no") === null;
      const asks = lane.dataset.asks ?? null;
      lane.classList.toggle("passes", passes && asks === null);
      lane.classList.toggle("asks", passes && asks !== null);
      const name = lane.querySelector(".lane-name b").textContent;
      if (passes && asks === null) allowedBy ??= name;
      if (passes && asks !== null) askedBy ??= asks;
    }
    request.textContent = deploy ? "cf-app.deploy · docs" : "view · docs.acme.com";
    const [state, word, reason] =
      allowedBy !== null
        ? ["yes", "Allow", `by the ${allowedBy} Wire`]
        : askedBy !== null
          ? ["ask", "Ask", `waits for ${askedBy} on /ask`]
          : [
              "no",
              "Deny",
              rules["eng-member"] && !rules["eng-key"] ? "a passkey would allow it" : "no Wire covers it",
            ];
    verdict.textContent = word;
    for (const name of ["yes", "ask", "no"]) verdict.classList.toggle(name, name === state);
    why.textContent = reason;
  };
  gate.addEventListener("change", answer);
  answer();
}

// AI agents: one Ask on its /ask page. The approver picks Once or a timed Wire, then approves with a passkey (the
// Engineering Wire needs one, K-1723). Deny needs no proof, because it lowers access.
const ask = document.getElementById("ask");
if (ask) {
  const state = ask.querySelector(".ask-top .sticker");
  const result = ask.querySelector(".ask-result");
  const approve = ask.querySelector('[data-ask="approve"]');
  const spans = [...ask.querySelectorAll("[data-span]")];
  const SPOKEN = { once: "Once", "15m": "15 minutes", "1h": "1 hour", "24h": "24 hours" };
  let span = "once";
  const choose = (next) => {
    span = next;
    for (const button of spans) button.setAttribute("aria-checked", String(button.dataset.span === span));
    approve.textContent = span === "once" ? "🔑 Approve · Once" : `🔑 Approve · ${span} Wire`;
  };
  const approved = () =>
    span === "once"
      ? "✓ dana@acme.com approved it once with a passkey. kitshn ran the deploy one time, and the next deploy asks again. History names the thread “Invoice rounding”."
      : `✓ dana@acme.com approved it with a passkey and made a Wire: compose.deploy on billing-api for this agent, for ${SPOKEN[span]}. Until it ends, the agent deploys with no Ask.`;
  const reset = () => {
    ask.classList.remove("done");
    result.hidden = true;
    state.className = "sticker wait";
    state.textContent = "waiting";
  };
  ask.addEventListener("click", (event) => {
    const spanButton = event.target.closest("[data-span]");
    if (spanButton && !ask.classList.contains("done")) return choose(spanButton.dataset.span);
    const button = event.target.closest("[data-ask]");
    if (!button) return;
    const kind = button.dataset.ask;
    if (kind === "again") return reset();
    ask.classList.add("done");
    state.className = kind === "approve" ? "sticker ok" : "sticker";
    state.textContent = kind === "approve" ? "approved" : "denied";
    result.className = `ask-result ${kind === "approve" ? "ok" : "no"}`;
    result.textContent =
      (kind === "approve"
        ? approved()
        : "✕ dana@acme.com denied it. The agent's call gets the answer “denied”, and nothing runs.") + " ";
    const again = document.createElement("button");
    again.type = "button";
    again.className = "btn";
    again.dataset.ask = "again";
    again.textContent = "Ask again";
    result.append(again);
    result.hidden = false;
  });
  // Arrow keys move the duration choice, as in a radio group.
  ask.querySelector(".ask-span").addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (step === undefined || ask.classList.contains("done")) return;
    event.preventDefault();
    const index =
      (spans.findIndex((button) => button.dataset.span === span) + step + spans.length) % spans.length;
    choose(spans[index].dataset.span);
    spans[index].focus();
  });
}
