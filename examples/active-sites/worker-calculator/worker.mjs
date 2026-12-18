import { calculate } from "./site/calculator.js";

export default {
  async fetch(request) {
    if (new URL(request.url).pathname !== "/calculate") return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
      return new Response(null, { status: 415 });
    const envelope = await request.json().catch(() => null);
    if (envelope?.hook !== "calculate") return new Response(null, { status: 400 });
    // The actor in the envelope is descriptive. This calculation needs no visitor privileges.
    try {
      return Response.json(calculate(envelope.payload));
    } catch {
      return Response.json({ error: "Invalid quantities" }, { status: 422 });
    }
  },
};
