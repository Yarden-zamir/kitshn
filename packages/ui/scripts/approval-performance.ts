// After the production build, run pnpm --filter @kitshn/ui exec node scripts/approval-performance.ts.
// A local authority fixture supplies the same decision and redacted consequences to both pages.
// The HTML prototype covers one-shot approval only. It never handles real credentials or real changes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";
import { askBody } from "../src/lib/kernel-fixture.ts";

const effects = ["Dashboard → Studio", "Family gains view via Family on Studio"];
const requirements = [
  { targetKind: "card", targetId: "riffle", level: "control", op: "card.move" },
  { targetKind: "room", targetId: "studio", level: "control", op: "card.move" },
];
const ask = {
  ...askBody(),
  requirements,
  pending: requirements.map((requirement) => ({ requirement, needsPasskey: false })),
  intent: "Share the dashboard with Family.",
  op: "card.move",
  cardName: "Dashboard",
  requestedDuration: "once",
  review: "review-1",
  text: "Move Dashboard to Studio",
  effects,
  needsPasskey: false,
  expiresAt: Date.now() + 60_000,
};
const expected = {
  askId: ask.id,
  answer: "approve",
  duration: "once",
  targetScope: "card",
  opScope: "op",
  review: ask.review,
};
const escape = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
const html = () => `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<title>kitshn · Review</title>
<style>body{font:17px system-ui;max-width:28rem;margin:1rem auto;padding:1rem;background:#fbfbf9;color:#19191b}main,button{padding:1rem;border:2px solid;border-radius:8px;box-shadow:3px 3px;background:white}button{background:#ffd23f;font:inherit;font-weight:bold}button:first-of-type{background:#ff7a6b}li{margin:.5rem 0}</style>
<main><strong>kitshn · Review</strong><h2>${escape(ask.text)}</h2>
<p>${escape(ask.callerName)} asks ${escape(ask.approverName)}</p>
<ul>${effects.map((text) => `<li>${escape(text)}</li>`).join("")}</ul>
<blockquote>${escape(ask.intent)}</blockquote>
<form method="post" action="/decision">
${Object.entries(expected)
  .filter(([key]) => key !== "answer")
  .map(([key, value]) => `<input type="hidden" name="${key}" value="${escape(value)}">`)
  .join("")}
<button name="answer" value="deny">Deny</button> <button name="answer" value="approve">Approve · Once</button></form>
<output></output></main>
<script>document.forms[0].onsubmit=async event=>{
 event.preventDefault();
 const body=new URLSearchParams(new FormData(event.target,event.submitter));
 const output=document.querySelector("output");
 event.target.inert=true;
 output.textContent="Pending";
 try{const response=await fetch("/decision",{method:"POST",body});output.textContent=response.ok?await response.text():"Unconfirmed"}catch{output.textContent="Unconfirmed"}
}</script>`;

const dist = (file: string) => readFileSync(new URL("../dist/" + file, import.meta.url));
const decisions: unknown[] = [];
const server = createServer(async (req, res) => {
  const path = req.url!;
  const reply = (content: string | Buffer, type = "application/json") => {
    const body = gzipSync(content);
    res.writeHead(200, {
      "Content-Type": type + "; charset=utf-8",
      "Content-Encoding": "gzip",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    });
    res.end(body);
  };
  if (path.startsWith("/ask/") && path.endsWith("?demo=1")) return reply(dist("ask.html"), "text/html");
  if (path === "/ask/ask-1") return reply(dist("ask.html"), "text/html");
  if (path === "/prototype") return reply(html(), "text/html");
  if (path === "/api/asks/ask-1") return reply(JSON.stringify(ask));
  if (path === "/api/asks/pending") return reply(JSON.stringify({ asks: [ask] }));
  if (path === "/favicon.svg") return reply(dist("favicon.svg"), "image/svg+xml");
  if (path.startsWith("/assets/") && !path.includes(".."))
    return reply(dist(path.slice(1)), path.endsWith(".css") ? "text/css" : "text/javascript");
  if (req.method === "POST" && (path === "/op/ask.answer" || path === "/decision")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    decisions.push(path === "/decision" ? Object.fromEntries(new URLSearchParams(body)) : JSON.parse(body));
    return path === "/decision"
      ? reply("APPROVED", "text/plain")
      : reply(JSON.stringify({ ok: true, data: {} }));
  }
  res.writeHead(404).end();
});
server.on("upgrade", (req, socket) => {
  const accept = createHash("sha1")
    .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
      accept +
      "\r\n\r\n",
  );
  socket.on("data", () => socket.end());
});
const browser = await chromium.launch();
try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  for (const mobile of [true, false])
    for (const react of [true, false]) {
      const page = await browser.newPage({
        isMobile: mobile,
        hasTouch: mobile,
        viewport: mobile ? { width: 375, height: 812 } : { width: 1280, height: 900 },
        colorScheme: mobile ? "light" : "dark",
      });
      const session = await page.context().newCDPSession(page);
      await session.send("Network.enable");
      await session.send("Network.setCacheDisabled", { cacheDisabled: true });
      if (mobile) {
        await session.send("Network.emulateNetworkConditions", {
          offline: false,
          latency: 150,
          downloadThroughput: 750000 / 8,
          uploadThroughput: 250000 / 8,
        });
        await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      }
      let bytes = 0,
        requests = 0,
        sockets = 0;
      const failures: string[] = [];
      session.on("Network.loadingFinished", (event) => (bytes += event.encodedDataLength));
      session.on("Network.requestWillBeSent", () => requests++);
      session.on("Network.webSocketCreated", () => sockets++);
      session.on(
        "Network.webSocketHandshakeResponseReceived",
        (event) => (bytes += Buffer.byteLength(event.response.headersText ?? "")),
      );
      page.on("response", (response) => {
        if (!response.ok()) failures.push(response.url());
      });
      page.on("pageerror", (error) => failures.push(error.message));
      await page.addInitScript((line) => {
        const mark = () => {
          const item = Array.from(document.querySelectorAll("li")).find((el) => el.textContent === line);
          const button = Array.from(document.querySelectorAll("button")).find((el) =>
            el.textContent?.includes("Approve"),
          );
          const visible = (element: Element) => {
            const box = element.getBoundingClientRect();
            return (
              box.height > 0 &&
              box.top >= 0 &&
              box.bottom <= innerHeight &&
              element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
            );
          };
          if (item && visible(item) && !performance.getEntriesByName("readable").length)
            performance.mark("readable");
          if (
            button &&
            !button.disabled &&
            visible(button) &&
            !performance.getEntriesByName("decision").length
          )
            performance.mark("decision");
          if (
            performance.getEntriesByType("mark").filter((m) => ["readable", "decision"].includes(m.name))
              .length < 2
          )
            requestAnimationFrame(mark);
        };
        requestAnimationFrame(mark);
      }, effects[1]!);
      await page.goto(origin + (react ? "/ask/ask-1" : "/prototype"));
      await page.waitForFunction(
        () => ["readable", "decision"].every((name) => performance.getEntriesByName(name).length),
        undefined,
        { timeout: 10000 },
      );
      const metrics = await page.evaluate(() => ({
        readableMs: Math.round(performance.getEntriesByName("readable")[0]!.startTime),
        decisionMs: Math.round(performance.getEntriesByName("decision")[0]!.startTime),
        overflow: document.body.scrollWidth > innerWidth,
      }));
      const key = (react ? "react" : "html") + (mobile ? "-mobile" : "-desktop");
      if (process.env["ASK_CAPTURE"])
        await page.screenshot({ path: process.env["ASK_CAPTURE"] + "/" + key + ".png", fullPage: true });
      const cold = { key, bytes, requests: requests + sockets, sockets, ...metrics };
      await page.getByRole("button", { name: /Approve/ }).click();
      await page.getByText("APPROVED", { exact: true }).first().waitFor({ timeout: 12000 });
      const completeMs = await page.evaluate(() => Math.round(performance.now()));
      if (process.env["ASK_CAPTURE"])
        await page.screenshot({
          path: process.env["ASK_CAPTURE"] + "/" + key + "-confirmed.png",
          fullPage: true,
        });
      console.log({ ...cold, completeMs });
      assert.deepEqual(decisions.splice(0), [expected]);
      assert.deepEqual(failures, []);
      assert.equal(sockets, react ? 1 : 0);
      assert(!metrics.overflow);
      assert(
        cold.bytes > 0 &&
          cold.bytes < 180000 &&
          cold.requests <= 14 &&
          metrics.readableMs < 6000 &&
          metrics.decisionMs < 6000 &&
          completeMs < 14000,
      );
      await page.close();
    }
  {
    const demo = await browser.newPage({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
    });
    await demo.goto(origin + "/ask/ask-first-deploy?demo=1");
    await demo
      .getByRole("button", { name: /Approve/ })
      .first()
      .waitFor();
    assert(await demo.evaluate(() => document.body.scrollWidth <= innerWidth));
    if (process.env["ASK_CAPTURE"])
      await demo.screenshot({ path: process.env["ASK_CAPTURE"] + "/deploy.png", fullPage: true });
    await demo.close();
  }
  const plain = await browser.newPage({ javaScriptEnabled: false });
  await plain.goto(origin + "/prototype");
  await plain.getByRole("button", { name: /Approve/ }).click();
  await plain.getByText("APPROVED").waitFor();
  assert.deepEqual(decisions, [expected]);
} finally {
  await browser.close();
  server.close();
}
