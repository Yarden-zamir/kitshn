import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { ack, defineApps, site, subscribe, type EventEnvelope, type HandlerContext } from "kitshn";

/** The card that `github.link_repo` links to Yarden-zamir/kitshn: the GitHub events of the repo are about it. */
const REPO_CARD = "app-kitshn-1252467602-site-prod";
/** The Member set of the machines that run the checks (docs/user/ci-macs.md). */
const CI_MACS = "CI Macs";

// The kitshn site (site/), served as it is on kitshn-site.<zone> and kitshn.com. Its previews go to the default
// address kitshn-site-pr-<n>.<zone>.
export default defineApps({
  site: site({
    output: "site",
    hostname: ["kitshn-site", "kitshn.com"],
    previews: true,
    subscriptions: {
      // A pull request of a trusted author: scripts/ci-check.sh on a CI Mac, reported as the Check Run "CI". When no
      // CI Mac is online, kitshn starts ci-fallback.yml on GitHub's machines instead. An untrusted pull request never
      // reaches a Mac (trustedAuthorsOnly); edge.yml checks a fork on GitHub's own pull_request trigger.
      ci: subscribe({
        on: "github.pr_synced",
        where: { subject: REPO_CARD },
        runOn: CI_MACS,
        concurrency: { mode: "cancel-previous", key: "pr" },
        timeout: "30m",
        run: (event, ctx) => checkOnMac(event, ctx, { name: "CI", command: "bash scripts/ci-check.sh" }),
        fallback: {
          when: "all-offline",
          op: "github.dispatch",
          input: {
            cardId: REPO_CARD,
            workflow: "ci-fallback.yml",
            inputs: { pr: "{event.pr}", sha: "{event.headSha}" },
          },
        },
      }),
    },
  }),
});

// The helpers below are the same in the recipe of Yarden-zamir/t3code. Limit: a copy in each repo; move them into the
// kitshn package when a third repo needs them.

/** The longest log tail that fits the 64 KB text of a Check Run, with room for its fence. */
const LOG_TAIL = 60_000;

/**
 * Runs `check.command` in the checkout of the pull request on this CI Mac and reports it on the commit as the Check Run
 * `check.name`, on the repo card that the event is about. It reports as the machine (`--as-machine`), which needs
 * `github.set_check_run` on that card. A failed check is a result, so the delivery acks; only a report that fails
 * throws, and kitshn runs the delivery again.
 */
async function checkOnMac(
  event: EventEnvelope<"github.pr_synced">,
  ctx: HandlerContext,
  check: { readonly name: string; readonly command: string },
) {
  const { headSha } = event.data;
  const started = await kitshnOp("github.set_check_run", {
    cardId: event.subject,
    name: check.name,
    headSha,
    status: "in_progress",
    title: `Running on ${hostname()}`,
  });
  const run = await runLogged(check.command, ctx);
  // Fenced or canceled, such as by a newer push to the pull request: that run reports instead.
  if (run === null) return;
  await kitshnOp("github.set_check_run", {
    cardId: event.subject,
    checkRunId: started.checkRunId,
    name: check.name,
    status: "completed",
    conclusion: run.code === 0 ? "success" : "failure",
    title: `${run.code === 0 ? "Passed" : `Failed (exit ${run.code})`} on ${hostname()}`,
    text: `\`\`\`\`text\n${run.log}\n\`\`\`\``,
  });
  return ack();
}

/**
 * Runs a command line in a login shell, so the tools of the Mac's user are on the PATH, and keeps
 * the tail of its output. It sends a heartbeat each 30 s; when kitshn answers `fenced` or `canceled`, it stops the
 * command and resolves with null.
 */
function runLogged(command: string, ctx: HandlerContext): Promise<{ code: number; log: string } | null> {
  return new Promise((resolve, reject) => {
    const shell = process.platform === "darwin" ? "/bin/zsh" : "bash";
    const child = spawn(shell, ["-lc", command], { env: { ...process.env, CI: "1" } });
    let log = "";
    const keep = (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-LOG_TAIL);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let stopped = false;
    const beat = setInterval(() => {
      ctx.heartbeat().then((answer) => {
        if (answer === "ok") return;
        stopped = true;
        child.kill("SIGKILL");
      }, reject);
    }, 30_000);
    child.on("error", (error) => {
      clearInterval(beat);
      reject(error);
    });
    child.on("close", (code) => {
      clearInterval(beat);
      resolve(stopped ? null : { code: code ?? 1, log });
    });
  });
}

/** Calls one op as this machine with the kitshn binary that runs the callback, and resolves with its JSON answer. */
function kitshnOp(op: string, input: Record<string, unknown>): Promise<{ readonly checkRunId: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["op", "--as-machine", op, "--input", "-"]);
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(JSON.parse(out))
        : reject(new Error(`kitshn op ${op} failed (exit ${code}): ${err}`)),
    );
    child.stdin.end(JSON.stringify(input));
  });
}
