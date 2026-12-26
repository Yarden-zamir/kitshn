import { defineApps, site } from "kitshn";

// One shared design: the state document holds the settings, each stroke is a row. People paint on the page; an agent
// paints with `site.rows_mutate` and changes the settings with `site.kv_patch`, under the same Wires and rules.
export default defineApps({
  tiles: site({
    output: "site",
    hostname: true,
    state: true,
    live: true,
    collections: {
      strokes: {
        shape: {
          fields: {
            x: { type: "number" },
            y: { type: "number" },
            color: { type: "string" },
            epoch: { type: "number" },
          },
        },
        // Anyone with `use` paints; a stroke stays as it is, and its author or a controller takes it back.
        rules: { read: "view", create: "use", update: "none", delete: "author | control" },
        compoundIndexes: [{ where: ["epoch"], sort: "createdAt" }],
      },
    },
  }),
});
