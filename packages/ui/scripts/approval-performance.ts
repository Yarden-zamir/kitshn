// After the production build, run pnpm --filter @kitshn/ui exec node scripts/approval-performance.ts.
// Exercise the built approval page with a local decision and redacted consequences.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";
import { identityAnswer, requestBody } from "../src/lib/kernel-fixture.ts";

const request = requestBody();
const readable = request.decision!.lines[1]!.text;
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
  if (path === "/ask/ask-1")
    return reply(
      dist("ask.html").toString().replace("<head>", '<head><meta name="kitshn-identity" content="1">'),
      "text/html",
    );
  if (path === "/favicon.svg") return reply(dist("favicon.svg"), "image/svg+xml");
  if (path.startsWith("/assets/") && !path.includes(".."))
    return reply(dist(path.slice(1)), path.endsWith(".css") ? "text/css" : "text/javascript");
  if (req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (/\/(answer|respond)$/.test(path)) {
      decisions.push(JSON.parse(body).response);
      const rows = request.rows.map((row) => ({ ...row, answered: true, actions: [], nonce: null }));
      Object.assign(request, { state: "consumed", rows });
    }
    const answer = identityAnswer("http://" + req.headers.host, path, request);
    if (answer) return reply(JSON.stringify(answer));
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
  for (const mobile of [true, false]) {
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
        if (button && !button.disabled && visible(button) && !performance.getEntriesByName("decision").length)
          performance.mark("decision");
        if (
          performance.getEntriesByType("mark").filter((m) => ["readable", "decision"].includes(m.name))
            .length < 2
        )
          requestAnimationFrame(mark);
      };
      requestAnimationFrame(mark);
    }, readable);
    await page.goto(origin + "/ask/ask-1");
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
    const key = mobile ? "react-mobile" : "react-desktop";
    if (process.env["ASK_CAPTURE"])
      await page.screenshot({ path: process.env["ASK_CAPTURE"] + "/" + key + ".png", fullPage: true });
    const cold = { key, bytes, requests: requests + sockets, sockets, ...metrics };
    await page.getByRole("button", { name: /Approve/ }).click();
    await page.getByRole("button", { name: /Approve/ }).waitFor({ state: "detached", timeout: 12000 });
    // The button says at once that it sends. The answer arrives after that.
    for (let turn = 0; decisions.length === 0 && turn < 600; turn += 1) await page.waitForTimeout(20);
    const completeMs = await page.evaluate(() => Math.round(performance.now()));
    if (process.env["ASK_CAPTURE"])
      await page.screenshot({
        path: process.env["ASK_CAPTURE"] + "/" + key + "-confirmed.png",
        fullPage: true,
      });
    console.log({ ...cold, completeMs });
    assert.deepEqual(decisions.splice(0), [
      { requestId: "ask-1", rowId: "ana", nonce: "one", action: "approve" },
    ]);
    Object.assign(request, requestBody());
    assert.deepEqual(failures, []);
    assert.equal(sockets, 1);
    assert(!metrics.overflow);
    assert(
      cold.bytes > 0 &&
        cold.bytes < 180000 &&
        cold.requests <= 20 &&
        metrics.readableMs < 6000 &&
        metrics.decisionMs < 6000 &&
        completeMs < 14000,
    );
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
