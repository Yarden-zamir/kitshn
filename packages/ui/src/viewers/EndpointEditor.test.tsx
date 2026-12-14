import { capabilityCard } from "../rooms/capability-card.ts";
import { buildGraph, type CardId, type GraphInput, type MemberId } from "@kitshn/core/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PluginOpRefused } from "../lib/plugin-op.ts";
import { demoGraph } from "../rooms/demo.ts";
import { EndpointEditor } from "./EndpointEditor.tsx";
import type { EndpointsSource } from "./endpoint.ts";

function renderEditor(
  cardId: string,
  {
    viewer = "you",
    edit = (input: GraphInput) => input,
    configure = vi.fn<EndpointsSource["configure"]>(async () => {}),
  } = {},
) {
  const now = Date.now();
  const graph = buildGraph(edit(demoGraph(now)));
  const card = graph.cards.get(cardId as CardId)!;
  render(
    <EndpointEditor
      card={card}
      graph={graph}
      viewer={viewer as MemberId}
      now={now}
      endpoints={{ configure }}
      gateOptions={{ complete: true, pauseMode: "off" }}
    />,
  );
  return { configure, form: screen.getByRole("form", { name: "Proxy config" }) };
}

/** The demo map with a new, unconfigured endpoint card `ep-new` in Home lab. */
const withNewEndpoint = (input: GraphInput): GraphInput => ({
  ...input,
  cards: [
    ...input.cards,
    // A proxy card that is not configured yet: it holds the capability with no config.
    capabilityCard({
      id: "ep-new",
      roomId: input.cards.find((card) => card.id === "secrets")!.roomId,
      name: "Weather API",
      capabilities: { proxy: {} },
    }),
  ],
});

describe("Proxy editor", () => {
  it("shows where callers reach a configured endpoint and the config, without any secret value", () => {
    const { form } = renderEditor("anthropic-7f3a1b");
    expect(screen.getByText("Configured")).toBeTruthy();
    expect(screen.getByText(`${window.location.origin}/proxy/anthropic-7f3a1b/<path>`)).toBeTruthy();
    expect(screen.getByText("http://anthropic-api-7f3a1b.kitshn.localhost:4783")).toBeTruthy();
    expect((within(form).getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://api.anthropic.com",
    );
    expect(within(form).getByRole("button", { name: "Card with the key: secrets" })).toBeTruthy();
    expect((within(form).getByLabelText("Key name") as HTMLInputElement).value).toBe("ANTHROPIC_API_KEY");
    expect((within(form).getByLabelText("Header 1 value") as HTMLInputElement).value).toBe("2023-06-01");
    expect((within(form).getByRole("checkbox", { name: "POST" }) as HTMLInputElement).checked).toBe(true);
    expect((within(form).getByRole("checkbox", { name: "PUT" }) as HTMLInputElement).checked).toBe(false);
    expect(document.body.textContent).not.toContain("sk-ant-demo-key");
  });

  it("configures a new proxy through proxy.configure with the key from the secrets of a card", async () => {
    const { configure, form } = renderEditor("ep-new", { edit: withNewEndpoint });
    expect(screen.getByText("Not configured")).toBeTruthy();
    const save = within(form).getByRole("button", { name: "Save proxy" }) as HTMLButtonElement;
    await userEvent.type(within(form).getByLabelText("Base URL"), "http://api.weather.example/v2/");
    expect(within(form).getByText("kitshn calls https APIs only.")).toBeTruthy();
    expect(save.disabled).toBe(true);

    await userEvent.clear(within(form).getByLabelText("Base URL"));
    await userEvent.type(within(form).getByLabelText("Base URL"), "https://api.weather.example/v2/");
    await userEvent.click(within(form).getByRole("button", { name: /^Card with the key/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "secrets" }));
    await userEvent.type(within(form).getByLabelText("Key name"), "WEATHER_KEY");
    await userEvent.clear(within(form).getByLabelText("Header"));
    await userEvent.type(within(form).getByLabelText("Header"), "authorization");
    await userEvent.type(within(form).getByLabelText("Prefix (optional)"), "Bearer ");
    for (const method of ["PUT", "PATCH", "DELETE"])
      await userEvent.click(within(form).getByRole("checkbox", { name: method }));
    await userEvent.click(within(form).getByRole("button", { name: "Add header" }));
    await userEvent.type(within(form).getByLabelText("Header 1 name"), "accept");
    await userEvent.type(within(form).getByLabelText("Header 1 value"), "application/json");
    await userEvent.click(save);

    expect(configure).toHaveBeenCalledWith("ep-new", {
      baseUrl: "https://api.weather.example/v2/",
      auth: { storeId: "secrets", key: "WEATHER_KEY", header: "authorization", prefix: "Bearer " },
      headers: { accept: "application/json" },
      methods: ["GET", "HEAD", "POST"],
    });
    expect(await screen.findByText("Saved.")).toBeTruthy();
    // After save (before the live snapshot refreshes card.body), the saved values stay in place instead of snapping back.
    expect(screen.getByText("Configured")).toBeTruthy();
    expect((within(form).getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://api.weather.example/v2/",
    );
    expect(screen.getByText("http://weather-api-epnew.kitshn.localhost:4783")).toBeTruthy();
  });

  it("keeps the form editable when the viewer controls the card but may not read the key of the chosen store", async () => {
    const { form } = renderEditor("anthropic-7f3a1b", {
      viewer: "erin",
      edit: (input) => ({
        ...input,
        members: [
          ...input.members,
          {
            id: "erin" as MemberId,
            name: "Erin",
            kind: "leaf",
            verifier: "person",
            externalId: "erin@example.com",
          },
        ],
        wires: [
          ...input.wires,
          {
            id: "w-erin-ep" as GraphInput["wires"][number]["id"],
            targetKind: "card",
            targetId: "anthropic-7f3a1b" as CardId,
            who: "erin" as MemberId,
            level: "control",
            ops: null,
            needsPasskey: false,
            asks: null,
            endsAt: null,
          },
          {
            id: "w-erin-sec-view" as GraphInput["wires"][number]["id"],
            targetKind: "card",
            targetId: "secrets" as CardId,
            who: "erin" as MemberId,
            // `use` reads no secret: proxy.configure needs control with secrets.read.<KEY> on the store.
            level: "use",
            ops: null,
            needsPasskey: false,
            asks: null,
            endsAt: null,
          },
        ],
      }),
    });
    // Erin controls the endpoint card, so fields stay enabled even though she only has use on `secrets`.
    expect((within(form).getByLabelText("Base URL") as HTMLInputElement).disabled).toBe(false);
    expect(within(form).getByText(/pick another card or turn the API key off/)).toBeTruthy();
    expect(within(form).getAllByText("secrets.read.ANTHROPIC_API_KEY").length).toBeGreaterThan(0);
    expect((within(form).getByRole("button", { name: "Save proxy" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    // Turning the API key off unblocks Save.
    await userEvent.click(
      within(form).getByRole("switch", { name: "Send an API key from the secrets of a card" }),
    );
    expect((within(form).getByRole("button", { name: "Save proxy" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("offers the proxy card itself as the card that holds its key", async () => {
    const { configure, form } = renderEditor("ep-new", { edit: withNewEndpoint });
    await userEvent.type(within(form).getByLabelText("Base URL"), "https://api.weather.example/v2/");
    await userEvent.click(within(form).getByRole("button", { name: /^Card with the key/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "This card · Weather API" }));
    await userEvent.type(within(form).getByLabelText("Key name"), "WEATHER_KEY");
    await userEvent.click(within(form).getByRole("button", { name: "Save proxy" }));
    expect(configure).toHaveBeenCalledWith(
      "ep-new",
      expect.objectContaining({ auth: expect.objectContaining({ storeId: "ep-new", key: "WEATHER_KEY" }) }),
    );
  });

  it("says that every joined machine runs the loopback mesh on port 4783 by default", () => {
    renderEditor("anthropic-7f3a1b");
    expect(document.body.textContent).toContain("loopback mesh on port 4783 by default");
    expect(document.body.textContent).not.toContain("KITSHN_MESH_PORT");
  });

  it("refuses a fixed header that the key header already sets, and a fixed authorization header", async () => {
    const { form } = renderEditor("anthropic-7f3a1b");
    await userEvent.click(within(form).getByRole("button", { name: "Add header" }));
    await userEvent.type(within(form).getByLabelText("Header 2 name"), "X-Api-Key");
    expect(within(form).getByText("The API key already sets x-api-key.")).toBeTruthy();
    await userEvent.clear(within(form).getByLabelText("Header 2 name"));
    await userEvent.type(within(form).getByLabelText("Header 2 name"), "Authorization");
    expect(within(form).getByText(/A fixed header is no secret/)).toBeTruthy();
    expect((within(form).getByRole("button", { name: "Save proxy" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("shows the refusal of endpoint.configure, such as a missing use on the store", async () => {
    const configure = vi.fn<EndpointsSource["configure"]>(async () => {
      throw new PluginOpRefused("Refused: needs use on card:secrets.");
    });
    const { form } = renderEditor("anthropic-7f3a1b", { configure });
    await userEvent.click(within(form).getByRole("checkbox", { name: "PUT" }));
    await userEvent.click(within(form).getByRole("button", { name: "Save proxy" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Refused: needs use on card:secrets.");
  });

  it("is read-only for a viewer with no control on the card", () => {
    // dana views Home lab's Room through the family set's use Wire, and holds no control there.
    const { configure, form } = renderEditor("anthropic-7f3a1b", { viewer: "dana" });
    expect(within(form).getByText(/Only control on the card changes it/)).toBeTruthy();
    expect((within(form).getByLabelText("Base URL") as HTMLInputElement).disabled).toBe(true);
    expect((within(form).getByRole("button", { name: "Add header" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((within(form).getByRole("button", { name: "Save proxy" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(configure).not.toHaveBeenCalled();
  });
});
