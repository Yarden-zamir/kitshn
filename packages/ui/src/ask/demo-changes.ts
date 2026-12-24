// Deploys of `?demo=1` to an app that runs already: the page says what changes against the running version.
// packages/edge/src/v3/kernel/ask-demo.test.ts holds what each version sends and checks these texts against the Worker.
import { line } from "@kitshn/core/client";
import { asksOf, type Call } from "./demo-calls.ts";
import type { AskView } from "./model.ts";

const CHANGES: readonly Call[] = [
  [
    "ask-worker-changes",
    "cf-app.deploy",
    "control",
    ["shop", "Shop"],
    "Reviews replace the wish list.",
    "cf-app.deploy control on card:shop",
    {
      headline: null,
      lines: [
        line.decides(
          "The code or its files change. The runs were started for these commits, and kitshn does not know whether the files are really those: https://github.com/example/shop/compare/4f0c2ab91d37e6c05b8f2a7de1934c60a5b7f812...b81d3c5e0f2a49675d1e8c3b7a90f4d26e5c1b08",
        ),
        line.decides("Code (kitshn does not show its content): 32 B (before: 17 B)"),
        line.decides('New · Starts by itself (UTC): "0 15 * * *"'),
        line.decides("Variables (values hidden): new FEATURE_REVIEWS; gone FEATURE_WISHLIST"),
        line.decides("Compatibility date: 2026-12-01 (before: 2026-10-20)"),
        line.detail("Address: shop.example.com"),
        line.detail('Starts by itself (UTC): "0 3 * * *"'),
        line.detail(
          "Variables (values hidden): API_URL, CACHE_TTL, CURRENCY, DEFAULT_LANGUAGE, FEATURE_CARDS, FEATURE_GIFTS, FEATURE_REVIEWS, IMAGE_HOST, LOG_LEVEL, MAIL_FROM, MAX_CART_ITEMS, PAGE_SIZE, PAYMENT_MODE, REGION, RETURN_DAYS, SEARCH_URL, SHIPPING_ZONES, SUPPORT_MAIL, TAX_REGION, THEME",
        ),
        line.detail("Secrets (values hidden): MAIL_PASSWORD, PAYMENT_KEY, SESSION_KEY"),
        line.detail("It has no files of its own."),
        line.detail("KV stores: CARTS"),
        line.detail("Durable Objects: (none)"),
      ],
      undo: "call",
      access: "none",
    },
  ],
  [
    "ask-worker-same",
    "cf-app.deploy",
    "control",
    ["shop", "Shop"],
    "Runs the deploy again after the outage.",
    "cf-app.deploy control on card:shop",
    {
      headline: null,
      lines: [
        line.decides("Nothing changes against the running version."),
        line.detail("Code (kitshn does not show its content): 17 B"),
        line.detail("Address: shop.example.com"),
        line.detail('Starts by itself (UTC): "0 3 * * *"'),
        line.detail(
          "Variables (values hidden): API_URL, CACHE_TTL, CURRENCY, DEFAULT_LANGUAGE, FEATURE_CARDS, FEATURE_GIFTS, FEATURE_WISHLIST, IMAGE_HOST, LOG_LEVEL, MAIL_FROM, MAX_CART_ITEMS, PAGE_SIZE, PAYMENT_MODE, REGION, RETURN_DAYS, SEARCH_URL, SHIPPING_ZONES, SUPPORT_MAIL, TAX_REGION, THEME",
        ),
        line.detail("Secrets (values hidden): MAIL_PASSWORD, PAYMENT_KEY, SESSION_KEY"),
        line.detail("It has no files of its own."),
        line.detail("KV stores: CARTS"),
        line.detail("Durable Objects: (none)"),
        line.detail("Compatibility date: 2026-10-20"),
        line.detail("The code and its files stay the same."),
      ],
      undo: "call",
      access: "none",
    },
  ],
];
export const demoChangeAsks = (now: number): AskView[] => asksOf(CHANGES, now);
