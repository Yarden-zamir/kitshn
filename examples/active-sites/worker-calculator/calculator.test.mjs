import assert from "node:assert/strict";
import test from "node:test";
import { calculate, requestTotal } from "./site/calculator.js";
import worker from "./worker.mjs";

const receive = (payload) =>
  worker.fetch(
    new Request("https://calculator.invalid/calculate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cardId: "board",
        hook: "calculate",
        actor: { principalId: null, name: null, kind: "visitor", sets: [] },
        at: new Date().toISOString(),
        payload,
      }),
    }),
  );

test("the Site reads the Worker's integer result from a sync hook reply", async () => {
  const kitshn = {
    async hook(name, input) {
      assert.equal(name, "calculate");
      const response = await receive(input);
      assert.equal(response.status, 200);
      return { status: "delivered", upstreamStatus: response.status, body: await response.text() };
    },
  };
  assert.equal(await requestTotal(kitshn, { quantities: [2, 0, 3] }), 5);
  assert.equal(await requestTotal(kitshn, { quantities: Array(50).fill(1000) }), 50000);
});

test("the receiver independently refuses malformed input", async () => {
  for (const quantities of [null, [], [null], ["1"], [-1], [0.1], [1001], Array(51).fill(0)]) {
    assert.equal((await receive({ quantities })).status, 422);
  }
  assert.throws(() => calculate({ quantities: [Infinity] }));
  assert.equal((await worker.fetch(new Request("https://calculator.invalid/calculate"))).status, 405);
});

test("an error, partial reply or malformed result cannot appear as a total", async () => {
  for (const overrides of [
    { status: "queued" },
    { upstreamStatus: 503 },
    { truncated: true },
    { body: "{" },
    { body: '{"total":3}'.padEnd(2048) },
    { body: '{"total":"3"}' },
    { body: '{"total":1001}' },
  ]) {
    const hook = async () => ({
      status: "delivered",
      upstreamStatus: 200,
      body: '{"total":3}',
      ...overrides,
    });
    await assert.rejects(requestTotal({ hook }, { quantities: [3] }), /calculator/);
  }
});
