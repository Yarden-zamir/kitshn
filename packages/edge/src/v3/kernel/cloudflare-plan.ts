// The plan of the Cloudflare account. Cloudflare tells no token which one it is, so an owner says it. Until then kitshn
// takes the free plan. It changes what kitshn warns about and how many rows its events may write a day, never access.
import { always, BY_CALL, decides, KITSHN_ROOM_ID, roomTarget, said, type MemberId } from "@kitshn/core";
import { CLOUDFLARE_PLANS, type CloudflarePlan, type PlanView } from "@kitshn/core/usage";
import { Option, Schema } from "effect";
import { getMeta, putMeta } from "../db/store.ts";
import { refusedSince, type Notes } from "../plan-limit.ts";
import { callOp } from "../plugins/contract.ts";

const PLAN_KEY = "cloudflare_plan";
const Plan = Schema.Literals(CLOUDFLARE_PLANS);
/** `at`: when somebody said it. An older refusal of Cloudflare says nothing about it. */
const Stored = Schema.fromJsonString(Schema.Struct({ plan: Plan, at: Schema.Int }));
const decode = Schema.decodeUnknownOption(Stored);
const encode = Schema.encodeSync(Stored);

/** null: nobody said it, or the row does not read. */
const stored = (sql: SqlStorage) => {
  const value = getMeta(sql, PLAN_KEY);
  return value === null ? null : Option.getOrNull(decode(value));
};
export const planOf = (sql: SqlStorage): CloudflarePlan => stored(sql)?.plan ?? "free";

/** The plan, and whether Cloudflare contradicted it since. Only the paid plan asks R2 for that. */
export async function planView(sql: SqlStorage, bucket: Pick<Notes, "head"> | null): Promise<PlanView> {
  const row = stored(sql);
  if (row === null) return { plan: "free", assumed: true };
  const refusedAt = row.plan === "paid" ? await refusedSince(bucket, row.at) : null;
  return { plan: row.plan, ...(refusedAt === null ? {} : { refusedAt }) };
}

/** `diagnostics.set_plan`, beside the read that Health makes. */
export const setPlan = (
  sql: SqlStorage,
  /** Leaves a line in History and looks for work that waited for the budget of the other plan. */
  changed: (memberId: MemberId, plan: CloudflarePlan) => void,
) =>
  callOp({
    description:
      "Say which plan the Cloudflare account of this kitshn has: free or paid. Cloudflare does not tell. With paid, kitshn no longer warns about the daily limits of the free plan, and its events may write ten times as many rows a day. It changes nothing at Cloudflare.",
    input: Schema.Struct({ plan: Plan }),
    output: Schema.Struct({ plan: Plan }),
    level: "control",
    requires: () => [{ ...roomTarget(KITSHN_ROOM_ID), level: "control" as const }],
    ask: { text: "set the Cloudflare plan of this kitshn to {plan}" },
    shows: {
      // The text names the plan, and this says what it means.
      plan: always(
        decides.line((plan: CloudflarePlan) =>
          plan === "paid"
            ? said`kitshn no longer warns about the daily limits of the free plan, and its events may write ten times as many rows a day. Cloudflare can charge for that.`
            : said`kitshn warns about the daily limits of the free plan, and its events stop at 50,000 rows a day.`,
        ),
      ),
    },
    after: BY_CALL,
    run: async ({ caller, now }, { plan }) => {
      const before = planOf(sql);
      putMeta(sql, PLAN_KEY, encode({ plan, at: now }));
      if (plan !== before) changed(caller.memberId, plan);
      return { plan };
    },
  });
