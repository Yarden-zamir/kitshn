import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { ack, defineApps, site, subscribe } from "kitshn";

// Enable only after the setup and isolation checks in docs/user/ci-macs.md.
// The daemon loads this same recipe from the deployed revision on each delivery.
const ENABLE_CI_MACS = false;
const REPO_CARD = "app-kitshn-1252467602-site-prod";

const ci = subscribe({
  on: "github.pr_synced",
  where: { subject: REPO_CARD, match: { fork: false } },
  runOn: "CI Macs",
  concurrency: { mode: "cancel-previous", key: "pr" },
  timeout: "30m",
  run: async (event, ctx) => {
    const { headSha } = event.data;
    // The daemon renews the lease and stops the whole process group on cancellation.
    const child = spawn("bash", ["scripts/ci-mac.sh", headSha], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: "1" },
      stdio: "ignore",
    });
    const [code] = await once(child, "close");
    if ((await ctx.heartbeat()) !== "ok") return;

    // Report only the final outcome. A canceled attempt leaves no pending check or public machine log.
    const input = {
      cardId: event.subject,
      name: "CI",
      headSha,
      status: "completed",
      conclusion: code === 0 ? "success" : "failure",
    };
    execFileSync(process.execPath, ["op", "--as-machine", "github.set_check_run", "--input", "-"], {
      input: JSON.stringify(input),
      stdio: ["pipe", "ignore", "ignore"],
    });
    return ack();
  },
  fallback: {
    when: "all-offline",
    op: "github.dispatch",
    input: {
      cardId: REPO_CARD,
      workflow: "ci-fallback.yml",
      inputs: { pr: "{event.pr}", sha: "{event.headSha}" },
    },
  },
});

// The kitshn site (site/), served as it is on kitshn-site.<zone> and kitshn.com. Its previews go to the default
// address kitshn-site-pr-<n>.<zone>.
export default defineApps({
  site: site({
    output: "site",
    hostname: ["kitshn-site", "kitshn.com"],
    previews: true,
    ...(ENABLE_CI_MACS ? { subscriptions: { ci } } : {}),
  }),
});
