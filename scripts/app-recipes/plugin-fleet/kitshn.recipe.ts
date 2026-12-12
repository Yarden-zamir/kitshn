import { defineApps, plugin } from "kitshn";

export default defineApps({
  mac: plugin("claude-proxy", { release: "latest" }, { card: "gateway-mac" }),
  vps: plugin("claude-proxy", { release: "latest" }, { card: "gateway-vps" }),
});
