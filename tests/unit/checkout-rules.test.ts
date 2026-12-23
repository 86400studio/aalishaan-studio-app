import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// The checkout page reads the bag through one hook. Unset, it answers as the real hook; the held-order renders below
// set the bag they need, so the bag can be anything while an order holds the page. The real hook always runs (inside
// the render's BagProvider), so the hooks are called the same way whichever answer is used.
const bagOverride = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("@/components/commerce/use-bag-lines", async (importOriginal) => {
  const real = (await importOriginal()) as {
    useBagLines: (active?: boolean) => unknown;
  };
  return {
    ...real,
    useBagLines: (active?: boolean) => {
      const value = real.useBagLines(active);
      return bagOverride.current ?? value;
    },
  };
});

import {
  ATTEMPT_KEY_PATTERN,
  canonicalCheckoutPayload,
  checkoutResumeSchema,
  checkoutSubmissionSchema,
  cleanText,
  EMPTY_CHECKOUT_FIELDS,
  normaliseCheckoutFields,
  normaliseMobile,
  type CheckoutFieldValues,
} from "@/lib/schemas/checkout";
import {
  checkoutPageConfig,
  deploymentHostnames,
  salesGate,
  type SalesGateEnv,
} from "@/lib/server/checkout/gate";
import {
  attemptHash,
  confirmationTokenHash,
  deriveConfirmationToken,
  issueConfirmationToken,
  payloadMac,
  providerReceipt,
} from "@/lib/server/checkout/tokens";

import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ATTEMPT_KEY_BYTES,
  ATTEMPT_STORAGE_KEY,
  attemptKeys,
  base64Url,
  createAttemptKeys,
  holdExpired,
  launchDeadline,
  millisecondsToDeadline,
  mintAttemptKey,
  type CheckoutHold,
} from "@/components/checkout/attempt-key";
import {
  Checkout,
  type CheckoutActions,
} from "@/components/checkout/checkout-form";
import { createFormMemory } from "@/components/checkout/form-memory";
import {
  heldOrderNote,
  heldOrderOf,
  itemsOf,
  launchAmountPaise,
  orderForLaunch,
  sameItems,
  sameOrder,
  type HeldOrder,
} from "@/components/checkout/held-order";
import {
  afterWindowStep,
  fieldMessage,
  firstRefusedField,
  isNeutralNotice,
  noticeText,
  RESUME_POLL_LIMIT,
  RESUME_POLL_MS,
  resumeStep,
  settleResume,
  settleSubmit,
  submitStep,
  UNAVAILABLE_STEP,
  UNCERTAIN_STEP,
} from "@/components/checkout/outcome";
import {
  PAYMENT_WINDOW_NAME,
  paymentReportOf,
  paymentWindowOptions,
  RAZORPAY_CHECKOUT_SRC,
} from "@/components/checkout/razorpay";
import {
  TURNSTILE_ACTION as TURNSTILE_WIDGET_ACTION,
  TURNSTILE_SRC,
} from "@/components/checkout/turnstile-widget";
import { bagLines } from "@/components/commerce/bag-lines";
import { BagProvider } from "@/components/commerce/bag-provider";
import {
  CHECKOUT_CLOSED,
  CHECKOUT_FIELD_MESSAGES,
  CHECKOUT_HELD_ORDER,
  CHECKOUT_NOTICES,
  CHECKOUT_PAY,
  CHECKOUT_TEST_MODE,
} from "@/content/public/checkout";
import type { BagRow } from "@/lib/bag";
import type { BagValidationResult } from "@/lib/schemas/bag";
import { FINISH_NAMES, type FinishCode } from "@/lib/schemas/catalogue";
import type {
  CheckoutActionResult,
  CheckoutLaunch,
} from "@/lib/schemas/checkout";

/**
 * The checkout's rules that need no network — S1.6: the sales gate (src/lib/server/checkout/gate.ts), the wire
 * contract and its one normalisation (src/lib/schemas/checkout.ts) and the hashes and derived values
 * (src/lib/server/checkout/tokens.ts). Placeholder values only: nothing here is a real key.
 */

const TEST_REF = "abcdefghijklmnopqrst";
const PROD_REF = "tsrqponmlkjihgfedcba";

const OPEN_ENV: SalesGateEnv = {
  SALES_MODE: "test",
  VERCEL_ENV: "preview",
  NEXT_PUBLIC_SUPABASE_URL: `https://${TEST_REF}.supabase.co`,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_placeholder",
  SUPABASE_SECRET_KEY: "sb_secret_placeholder",
  SUPABASE_TEST_PROJECT_REF: TEST_REF,
  SUPABASE_PROD_PROJECT_REF: PROD_REF,
  NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_PLACEHOLDER0001",
  RAZORPAY_KEY_SECRET: "placeholder-key-secret",
  RAZORPAY_WEBHOOK_SECRET: "placeholder-webhook-secret",
  ORDER_TOKEN_SECRET: "A".repeat(43),
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
  TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
  UPSTASH_REDIS_REST_URL: "https://example-redis.upstash.io",
  UPSTASH_REDIS_REST_TOKEN: "placeholder-token",
  VERCEL_URL: "aalishaan-studio-app-abc123.vercel.app",
};

describe("salesGate — open only for the explicitly configured TEST flow", () => {
  it("opens on the Preview with every value in place, and hands the page nothing but the site key", () => {
    const gate = salesGate(OPEN_ENV);
    expect(gate.open).toBe(true);
    if (!gate.open) return;
    expect(gate.config.context).toBe("preview");
    expect(gate.config.projectRef).toBe(TEST_REF);
    expect(gate.config.turnstileHostnames).toEqual([
      "aalishaan-studio-app-abc123.vercel.app",
    ]);
    expect(checkoutPageConfig(OPEN_ENV)).toEqual({
      open: true,
      turnstileSiteKey: "1x00000000000000000000AA",
    });
  });

  it("opens for a local process (no VERCEL_ENV) pointed at TEST, with the loopback hostnames", () => {
    const gate = salesGate({
      ...OPEN_ENV,
      VERCEL_ENV: undefined,
      VERCEL_URL: undefined,
    });
    expect(gate.open && gate.config.context).toBe("development");
    expect(gate.open && gate.config.turnstileHostnames).toEqual([
      "localhost",
      "127.0.0.1",
    ]);
  });

  it.each([
    [undefined, "mode_off"],
    ["", "mode_off"],
    ["off", "mode_off"],
    ["live", "mode_live_not_open"],
    ["TEST", "mode_invalid"],
    ["test ", "mode_invalid"],
    ["true", "mode_invalid"],
    ["on", "mode_invalid"],
  ])("SALES_MODE=%j is closed (%s)", (mode, reason) => {
    expect(salesGate({ ...OPEN_ENV, SALES_MODE: mode })).toEqual({
      open: false,
      reason,
    });
    expect(checkoutPageConfig({ ...OPEN_ENV, SALES_MODE: mode })).toEqual({
      open: false,
    });
  });

  it("stays closed in Production whatever SALES_MODE says — even with a consistent PROD identity", () => {
    for (const mode of ["test", "live", "off", undefined]) {
      const gate = salesGate({
        ...OPEN_ENV,
        SALES_MODE: mode,
        VERCEL_ENV: "production",
        NEXT_PUBLIC_SUPABASE_URL: `https://${PROD_REF}.supabase.co`,
      });
      expect(gate.open).toBe(false);
    }
    expect(
      salesGate({
        ...OPEN_ENV,
        VERCEL_ENV: "production",
        NEXT_PUBLIC_SUPABASE_URL: `https://${PROD_REF}.supabase.co`,
      }),
    ).toEqual({ open: false, reason: "production" });
    // Production mistakenly pointed at TEST is closed as well.
    expect(salesGate({ ...OPEN_ENV, VERCEL_ENV: "production" })).toEqual({
      open: false,
      reason: "production",
    });
  });

  it.each([
    ["an unknown deployment context", { VERCEL_ENV: "staging" }],
    [
      "a Preview pointed at the PROD project",
      { NEXT_PUBLIC_SUPABASE_URL: `https://${PROD_REF}.supabase.co` },
    ],
    ["equal project refs", { SUPABASE_PROD_PROJECT_REF: TEST_REF }],
    ["a missing secret key", { SUPABASE_SECRET_KEY: undefined }],
    ["a missing TEST ref", { SUPABASE_TEST_PROJECT_REF: undefined }],
  ])("is closed for %s (identity)", (_label, change) => {
    expect(salesGate({ ...OPEN_ENV, ...change })).toEqual({
      open: false,
      reason: "identity",
    });
  });

  it.each([
    [
      "a Live key id",
      { NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_live_PLACEHOLDER0001" },
      "razorpay_key",
    ],
    [
      "a missing key id",
      { NEXT_PUBLIC_RAZORPAY_KEY_ID: undefined },
      "razorpay_key",
    ],
    [
      "a malformed key id",
      { NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_" },
      "razorpay_key",
    ],
    [
      "a missing key secret",
      { RAZORPAY_KEY_SECRET: undefined },
      "razorpay_secret",
    ],
    ["a blank key secret", { RAZORPAY_KEY_SECRET: "   " }, "razorpay_secret"],
    // S1.7: a deployment that could not verify a payment's webhook takes no payment.
    [
      "a missing webhook secret",
      { RAZORPAY_WEBHOOK_SECRET: undefined },
      "razorpay_webhook_secret",
    ],
    [
      "a webhook secret shorter than sixteen characters",
      { RAZORPAY_WEBHOOK_SECRET: "short-secret-15" },
      "razorpay_webhook_secret",
    ],
    [
      "a webhook secret with a space in it",
      { RAZORPAY_WEBHOOK_SECRET: "placeholder webhook secret" },
      "razorpay_webhook_secret",
    ],
    [
      "a missing order-link secret",
      { ORDER_TOKEN_SECRET: undefined },
      "token_secret",
    ],
    [
      "a short order-link secret",
      { ORDER_TOKEN_SECRET: "A".repeat(42) },
      "token_secret",
    ],
    [
      "an order-link secret with other characters",
      { ORDER_TOKEN_SECRET: `${"A".repeat(42)}+` },
      "token_secret",
    ],
    [
      "a missing Turnstile site key",
      { NEXT_PUBLIC_TURNSTILE_SITE_KEY: undefined },
      "turnstile",
    ],
    ["a missing Turnstile secret", { TURNSTILE_SECRET_KEY: "" }, "turnstile"],
    [
      "a missing Upstash URL",
      { UPSTASH_REDIS_REST_URL: undefined },
      "throttle",
    ],
    [
      "an Upstash URL with a path",
      { UPSTASH_REDIS_REST_URL: "https://example-redis.upstash.io/x" },
      "throttle",
    ],
    ["a missing Upstash token", { UPSTASH_REDIS_REST_TOKEN: " " }, "throttle"],
  ] as const)("is closed for %s", (_label, change, reason) => {
    expect(salesGate({ ...OPEN_ENV, ...change })).toEqual({
      open: false,
      reason,
    });
  });

  it("never puts a secret in the page's projection", () => {
    const text = JSON.stringify(checkoutPageConfig(OPEN_ENV));
    for (const secret of [
      OPEN_ENV.RAZORPAY_KEY_SECRET,
      OPEN_ENV.ORDER_TOKEN_SECRET,
      OPEN_ENV.TURNSTILE_SECRET_KEY,
      OPEN_ENV.SUPABASE_SECRET_KEY,
      OPEN_ENV.UPSTASH_REDIS_REST_TOKEN,
    ])
      expect(text).not.toContain(secret);
  });

  it("takes the deployment's hostnames from Vercel's system values only, lower-cased and de-duplicated", () => {
    expect(
      deploymentHostnames({
        VERCEL_ENV: "preview",
        VERCEL_URL: "Deploy-1.vercel.app",
        VERCEL_BRANCH_URL: "deploy-1.vercel.app",
        VERCEL_PROJECT_PRODUCTION_URL: "https://not-a-bare-host.example",
      }),
    ).toEqual(["deploy-1.vercel.app"]);
    // A deployed context with no usable value names no hostname: a real key's answer can then never match.
    expect(deploymentHostnames({ VERCEL_ENV: "preview" })).toEqual([]);
  });
});

const VALID_FIELDS: CheckoutFieldValues = {
  name: "  Asha   Rao ",
  email: "Asha.Rao@Example.com",
  phone: "+91 (98765) 43-210",
  pin: "400001",
  address: "12, Marine Drive",
  address2: "",
  city: "Mumbai",
  state: "Maharashtra",
};

describe("normaliseCheckoutFields — the one normalisation, browser and server alike", () => {
  it("trims and collapses text, lower-cases the email and reduces the mobile number to ten digits", () => {
    expect(normaliseCheckoutFields(VALID_FIELDS)).toEqual({
      ok: true,
      fields: {
        name: "Asha Rao",
        email: "asha.rao@example.com",
        phone: "9876543210",
        pincode: "400001",
        line1: "12, Marine Drive",
        line2: null,
        city: "Mumbai",
        state: "Maharashtra",
      },
    });
    expect(normaliseMobile("0091 98765 43210")).toBe("009198765432" + "10");
    expect(normaliseMobile("919876543210")).toBe("9876543210");
    expect(normaliseMobile("9876543210")).toBe("9876543210");
    expect(cleanText(" a \n\t b ")).toBe("a b");
  });

  it("requires every field the approved form requires, and reports them in the form's order", () => {
    const result = normaliseCheckoutFields(EMPTY_CHECKOUT_FIELDS);
    expect(result).toEqual({
      ok: false,
      errors: {
        name: "required",
        email: "required",
        phone: "required",
        pin: "required",
        address: "required",
        city: "required",
        state: "required",
      },
    });
    if (!result.ok)
      expect(Object.keys(result.errors)).toEqual([
        "name",
        "email",
        "phone",
        "pin",
        "address",
        "city",
        "state",
      ]);
  });

  it.each([
    ["email", "not-an-email"],
    ["email", "a@b"],
    ["phone", "12345"],
    ["phone", "5876543210"],
    ["phone", "98765432101"],
    ["pin", "012345"],
    ["pin", "40000"],
    ["pin", "4000011"],
    ["pin", "40000a"],
  ] as const)("refuses %s = %j as invalid", (field, value) => {
    const result = normaliseCheckoutFields({ ...VALID_FIELDS, [field]: value });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual({ [field]: "invalid" });
  });

  it("refuses over-long text and control or direction-override characters", () => {
    const long = normaliseCheckoutFields({
      ...VALID_FIELDS,
      name: "x".repeat(121),
      city: "y".repeat(101),
    });
    expect(long).toEqual({
      ok: false,
      errors: { name: "too_long", city: "too_long" },
    });
    for (const character of [
      String.fromCharCode(0),
      String.fromCharCode(0x1b),
      String.fromCharCode(0x202e),
      String.fromCharCode(0x2028),
      // An unpaired surrogate (a high one and a low one): not valid Unicode, and the database cannot store it.
      String.fromCharCode(0xd83d),
      String.fromCharCode(0xdc00),
    ]) {
      const result = normaliseCheckoutFields({
        ...VALID_FIELDS,
        address: `12${character}Marine Drive`,
      });
      expect(result).toEqual({ ok: false, errors: { address: "invalid" } });
    }
  });

  it("refuses an unpaired surrogate in every text field and in the email, and keeps a real astral character", () => {
    const lone = String.fromCharCode(0xd83d);
    for (const field of [
      "name",
      "address",
      "address2",
      "city",
      "state",
    ] as const) {
      const result = normaliseCheckoutFields({
        ...VALID_FIELDS,
        [field]: `Text${lone}`,
      });
      expect(result).toEqual({ ok: false, errors: { [field]: "invalid" } });
    }
    expect(
      normaliseCheckoutFields({
        ...VALID_FIELDS,
        email: `a${lone}@example.com`,
      }),
    ).toEqual({ ok: false, errors: { email: "invalid" } });
    // A valid pair is one character above the Basic Multilingual Plane and is kept as typed.
    const astral = String.fromCodePoint(0x1f3a8);
    const kept = normaliseCheckoutFields({
      ...VALID_FIELDS,
      address2: `Near the gallery ${astral}`,
    });
    expect(kept.ok && kept.fields.line2).toBe(`Near the gallery ${astral}`);
    // What the server would send to the database is valid JSON text for every accepted value.
    if (kept.ok)
      expect(JSON.parse(JSON.stringify(kept.fields))).toEqual(kept.fields);
  });
});

const KEY = "k".repeat(43);

const SUBMISSION = {
  attempt_key: KEY,
  items: [{ variant_code: "the-moon-between-two-peaks:black", quantity: 2 }],
  shown_total_paise: "4200000",
  fields: VALID_FIELDS,
  payment_method: "upi",
  turnstile_token: "token",
};

describe("checkoutSubmissionSchema — strict and bounded", () => {
  it("accepts exactly the contract", () => {
    expect(checkoutSubmissionSchema.safeParse(SUBMISSION).success).toBe(true);
    expect(checkoutResumeSchema.safeParse({ attempt_key: KEY }).success).toBe(
      true,
    );
  });

  it.each([
    [
      "a client price on an item",
      { items: [{ ...SUBMISSION.items[0], price_paise: 1 }] },
    ],
    ["a customer id", { customer_id: "00000000-0000-0000-0000-000000000000" }],
    ["an order id", { order_id: "AS-1001" }],
    ["a sales flag", { sales_open: true }],
    ["a synthetic flag", { synthetic: false }],
    ["a policy version choice", { policy_version_ids: [] }],
    ["a provider order id", { provider_order_id: "order_ABCDEFGH" }],
    ["an amount", { amount_paise: "100" }],
    ["an extra field", { fields: { ...VALID_FIELDS, country: "IN" } }],
    ["no items", { items: [] }],
    [
      "a repeated variant",
      { items: [SUBMISSION.items[0], SUBMISSION.items[0]] },
    ],
    [
      "a quantity of zero",
      { items: [{ ...SUBMISSION.items[0], quantity: 0 }] },
    ],
    [
      "a quantity of 100",
      { items: [{ ...SUBMISSION.items[0], quantity: 100 }] },
    ],
    [
      "a fractional quantity",
      { items: [{ ...SUBMISSION.items[0], quantity: 1.5 }] },
    ],
    [
      "a string quantity",
      { items: [{ ...SUBMISSION.items[0], quantity: "2" }] },
    ],
    [
      "a malformed variant code",
      { items: [{ variant_code: "x:blue", quantity: 1 }] },
    ],
    ["a negative shown total", { shown_total_paise: "-1" }],
    ["a numeric shown total", { shown_total_paise: 4200000 }],
    ["a fractional shown total", { shown_total_paise: "42.5" }],
    ["an unknown payment method", { payment_method: "cod" }],
    ["an empty token", { turnstile_token: "" }],
    ["an over-long token", { turnstile_token: "t".repeat(2049) }],
    [
      "an over-long raw field",
      { fields: { ...VALID_FIELDS, name: "n".repeat(601) } },
    ],
    ["a short attempt key", { attempt_key: "k".repeat(42) }],
    [
      "an attempt key with other characters",
      { attempt_key: `${"k".repeat(42)}=` },
    ],
  ])("refuses %s", (_label, change) => {
    expect(
      checkoutSubmissionSchema.safeParse({ ...SUBMISSION, ...change }).success,
    ).toBe(false);
  });

  it("refuses more rows than a bag can hold", () => {
    const items = Array.from({ length: 67 }, (_, index) => ({
      variant_code: `artwork-${index}:white`,
      quantity: 1,
    }));
    expect(
      checkoutSubmissionSchema.safeParse({ ...SUBMISSION, items }).success,
    ).toBe(false);
  });

  it("refuses a resume that carries anything but the key", () => {
    expect(
      checkoutResumeSchema.safeParse({
        attempt_key: KEY,
        order_number: "AS-1001",
      }).success,
    ).toBe(false);
    expect(checkoutResumeSchema.safeParse({ email: "a@b.co" }).success).toBe(
      false,
    );
  });
});

describe("canonicalCheckoutPayload — what an attempt is bound to", () => {
  const fields = normaliseCheckoutFields(VALID_FIELDS);
  if (!fields.ok) throw new Error("fixture");

  it("is the same for the same bag in another order, and different for any changed detail", () => {
    const a = { variant_code: "a:white", quantity: 1 };
    const b = { variant_code: "b:black", quantity: 2 };
    const base = canonicalCheckoutPayload([a, b], fields.fields);
    expect(canonicalCheckoutPayload([b, a], fields.fields)).toBe(base);
    expect(
      canonicalCheckoutPayload([a, { ...b, quantity: 3 }], fields.fields),
    ).not.toBe(base);
    expect(
      canonicalCheckoutPayload([a, b], { ...fields.fields, line1: "13" }),
    ).not.toBe(base);
    expect(
      canonicalCheckoutPayload([a, b], { ...fields.fields, line2: "Near X" }),
    ).not.toBe(base);
  });
});

describe("tokens — hashes and the derived confirmation link (D-61)", () => {
  const secret = "S".repeat(43);

  it("stores only the SHA-256 of the attempt key and binds the payload with the key itself", () => {
    expect(ATTEMPT_KEY_PATTERN.test(KEY)).toBe(true);
    expect(attemptHash(KEY)).toMatch(/^[0-9a-f]{64}$/);
    expect(attemptHash(KEY)).toBe(attemptHash(KEY));
    expect(attemptHash(`${KEY.slice(0, 42)}j`)).not.toBe(attemptHash(KEY));
    const mac = payloadMac(KEY, "payload");
    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    expect(payloadMac(KEY, "payload")).toBe(mac);
    expect(payloadMac(KEY, "payload2")).not.toBe(mac);
    expect(payloadMac(`${KEY.slice(0, 42)}j`, "payload")).not.toBe(mac);
    // The MAC is keyed: it is not the plain digest of the payload.
    expect(mac).not.toBe(attemptHash("payload"));
  });

  it("issues a salt and a token hash, never the token; the token derives again from the salt and the secret", () => {
    const issued = issueConfirmationToken(secret);
    expect(Object.keys(issued).sort()).toEqual(["hash", "salt"]);
    expect(issued.salt).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.hash).toMatch(/^[0-9a-f]{64}$/);
    const token = deriveConfirmationToken(secret, issued.salt);
    // 32 bytes of HMAC output as base64url: 43 characters, at least 256 bits (D-09).
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(confirmationTokenHash(token)).toBe(issued.hash);
    expect(deriveConfirmationToken(secret, issued.salt)).toBe(token);
    // Another salt or another secret gives another token.
    expect(issueConfirmationToken(secret).salt).not.toBe(issued.salt);
    expect(deriveConfirmationToken("T".repeat(43), issued.salt)).not.toBe(
      token,
    );
    expect(JSON.stringify(issued)).not.toContain(token);
  });

  it("refuses a malformed salt and builds a receipt Razorpay accepts", () => {
    expect(() => deriveConfirmationToken(secret, "xyz")).toThrow(RangeError);
    const receipt = providerReceipt("3F2504E0-4F89-41D3-9A0C-0305E82C3301");
    expect(receipt).toBe("pa_3f2504e04f8941d39a0c0305e82c3301");
    expect(receipt.length).toBeLessThanOrEqual(40);
    expect(() => providerReceipt("not-a-uuid")).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The page's own rules (src/components/checkout/) — framework-free modules and the server render. What the page
// does in a real browser (hydration, the two provider scripts, the payment window) is tests/e2e/checkout.spec.ts.

const LAUNCH = {
  key_id: "rzp_test_PLACEHOLDER0001",
  provider_order_id: "order_PLACEHOLDER001",
  amount_paise: "4200000",
  currency: "INR" as const,
  order_number: "AS-1001",
  expires_at: "2026-11-11T11:00:00.000Z",
  expires_in_ms: 3_600_000,
};

/** A Storage double that records every write. */
function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const writes: Array<[string, string]> = [];
  const storage = {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      writes.push([key, value]);
      data.set(key, value);
    },
  } satisfies Storage;
  return { storage, data, writes };
}

/** Deterministic "random" bytes: each mint fills with the next counter value. */
function counterRandom() {
  let next = 0;
  return (bytes: Uint8Array) => {
    next += 1;
    bytes.fill(next);
  };
}

describe("the attempt key in the browser (src/components/checkout/attempt-key.ts)", () => {
  it("mints 32 bytes as 43 base64url characters", () => {
    const key = mintAttemptKey((bytes) => {
      expect(bytes).toHaveLength(ATTEMPT_KEY_BYTES);
      bytes.fill(255);
    });
    expect(key).toMatch(ATTEMPT_KEY_PATTERN);
    expect(key).toBe("_".repeat(42) + "8");
    expect(base64Url(new Uint8Array([251, 255, 190]))).toBe("-_--");
  });

  it("the same bag and details reuse the key; anything changed mints a new one; storage holds the key alone", () => {
    const { storage, writes } = fakeStorage();
    const keys = createAttemptKeys({
      storage: () => storage,
      fillRandom: counterRandom(),
    });
    const first = keys.keyFor("payload-a");
    expect(keys.keyFor("payload-a")).toBe(first);
    expect(keys.slot()).toEqual({ key: first, canonical: "payload-a" });
    const second = keys.keyFor("payload-b");
    expect(second).not.toBe(first);
    expect(keys.keyFor("payload-b")).toBe(second);
    // Two mints, two writes — each the key under the one name, never the payload.
    expect(writes).toEqual([
      [ATTEMPT_STORAGE_KEY, first],
      [ATTEMPT_STORAGE_KEY, second],
    ]);
    expect(ATTEMPT_STORAGE_KEY).toBe("aalishaanCheckoutAttempt");
    expect(JSON.stringify(writes)).not.toContain("payload");
  });

  it("a key read from storage is resume-only: a planted key never reaches the submit slot", () => {
    const planted = "p".repeat(43);
    const { storage, data } = fakeStorage({ [ATTEMPT_STORAGE_KEY]: planted });
    const keys = createAttemptKeys({
      storage: () => storage,
      fillRandom: counterRandom(),
    });
    expect(keys.storedKey()).toBe(planted);
    // Reading it changed nothing: there is still no submit slot.
    expect(keys.slot()).toBeNull();
    // A pay press mints its own key — never the planted one — and replaces the stored copy.
    const minted = keys.keyFor("payload");
    expect(minted).not.toBe(planted);
    expect(keys.slot()?.key).toBe(minted);
    expect(data.get(ATTEMPT_STORAGE_KEY)).toBe(minted);
  });

  it.each([
    "short",
    "p".repeat(44),
    `${"p".repeat(42)}=`,
    `${"p".repeat(42)} `,
    "",
  ])("ignores the malformed stored value %j", (value) => {
    const { storage } = fakeStorage({ [ATTEMPT_STORAGE_KEY]: value });
    const keys = createAttemptKeys({
      storage: () => storage,
      fillRandom: counterRandom(),
    });
    expect(keys.storedKey()).toBeNull();
  });

  it("blocked storage loses only the reload-resume", () => {
    for (const storage of [
      () => null,
      () => {
        throw new Error("blocked");
      },
    ]) {
      const keys = createAttemptKeys({ storage, fillRandom: counterRandom() });
      expect(keys.storedKey()).toBeNull();
      const key = keys.keyFor("payload");
      expect(key).toMatch(ATTEMPT_KEY_PATTERN);
      expect(keys.keyFor("payload")).toBe(key);
      expect(() => keys.forget()).not.toThrow();
      expect(() => keys.dropStored(key)).not.toThrow();
    }
  });

  it("dropStored removes only the key it was asked about; forget clears the slot, the hold and the stored key", () => {
    const other = "o".repeat(43);
    const { storage, data } = fakeStorage({ [ATTEMPT_STORAGE_KEY]: other });
    const keys = createAttemptKeys({
      storage: () => storage,
      fillRandom: counterRandom(),
    });
    keys.dropStored("x".repeat(43));
    expect(data.get(ATTEMPT_STORAGE_KEY)).toBe(other);
    keys.dropStored(other);
    expect(data.has(ATTEMPT_STORAGE_KEY)).toBe(false);

    const minted = keys.keyFor("payload");
    keys.hold(LAUNCH, null, 1_000);
    // A hold found after a reload: the page does not know the order's rows (src/components/checkout/held-order.ts).
    // S1.7: the hold carries its own attempt key (here the submit slot's) and whether a window was opened for it.
    expect(keys.held()).toEqual({
      launch: LAUNCH,
      prefill: null,
      reported: false,
      deadlineMs: 3_601_000,
      order: null,
      attemptKey: minted,
    });
    keys.markReported();
    expect(keys.held()?.reported).toBe(true);
    // A hold that is put back keeps the key it is given, whatever the slot holds by then.
    keys.hold(LAUNCH, null, 1_000, null, "p".repeat(43));
    expect(keys.held()).toMatchObject({
      attemptKey: "p".repeat(43),
      reported: false,
    });
    keys.forget();
    expect(keys.slot()).toBeNull();
    expect(keys.held()).toBeNull();
    expect(data.has(ATTEMPT_STORAGE_KEY)).toBe(false);
  });

  it("times the deadline from the receipt of the launch plus the server's remaining time — never the device clock against expires_at", () => {
    // A device clock years ahead of the launch's own expires_at: the server has just said the order is payable
    // for another hour, and that verdict stands on this device.
    const received = Date.parse("2031-01-01T00:00:00.000Z");
    expect(received).toBeGreaterThan(Date.parse(LAUNCH.expires_at));
    expect(launchDeadline(LAUNCH, received)).toBe(received + 3_600_000);
    const keys = createAttemptKeys({
      storage: () => null,
      fillRandom: counterRandom(),
    });
    keys.hold(LAUNCH, null, received);
    const held = keys.held()!;
    expect(holdExpired(held, received)).toBe(false);
    expect(holdExpired(held, received + 3_600_000 - 1)).toBe(false);
    expect(holdExpired(held, received + 3_600_000)).toBe(true);
    expect(millisecondsToDeadline(held, received + 3_595_000)).toBe(5000);
    expect(millisecondsToDeadline(held, received + 4_000_000)).toBe(0);
    // A device clock far behind does not extend the hold either: it still ends one hour after the receipt.
    const early = Date.parse("2001-01-01T00:00:00.000Z");
    keys.hold(LAUNCH, null, early);
    expect(holdExpired(keys.held()!, early + 3_600_000)).toBe(true);
    // A remaining time that cannot be read counts as none: the hold ends at once, it is never open-ended.
    for (const bad of [Number.NaN, -1, 0, Number.POSITIVE_INFINITY])
      expect(launchDeadline({ ...LAUNCH, expires_in_ms: bad }, 10)).toBe(10);
  });
});

describe("what the page does with each answer (src/components/checkout/outcome.ts)", () => {
  const plain = (
    id: string,
    options: { forget?: boolean; recheckBag?: boolean; block?: boolean } = {},
  ) => ({
    do: "notice",
    notice: { id },
    forget: options.forget ?? false,
    recheckBag: options.recheckBag ?? false,
    block: options.block ?? false,
  });

  it("maps every answer to a pay press", () => {
    expect(submitStep({ status: "launch", launch: LAUNCH })).toEqual({
      do: "launch",
      launch: LAUNCH,
    });
    expect(submitStep({ status: "closed" })).toEqual({ do: "close" });
    expect(
      submitStep({ status: "invalid", fields: { email: "invalid" } }),
    ).toEqual({ do: "fields", errors: { email: "invalid" } });
    expect(submitStep({ status: "invalid", fields: {} })).toEqual(
      plain("unavailable"),
    );
    expect(submitStep({ status: "bag_changed" })).toEqual(
      plain("bagChanged", { recheckBag: true }),
    );
    expect(submitStep({ status: "challenge_failed" })).toEqual(
      plain("challengeFailed"),
    );
    expect(submitStep({ status: "throttled" })).toEqual(plain("throttled"));
    expect(submitStep({ status: "unavailable" })).toEqual(plain("unavailable"));
    expect(submitStep({ status: "in_progress" })).toEqual({ do: "poll" });
    // The attempt is over for this browser: the next press is a new order under a new key.
    expect(submitStep({ status: "start_failed" })).toEqual(
      plain("startFailed", { forget: true }),
    );
    expect(submitStep({ status: "start_unknown" })).toEqual(
      plain("startUnknown", { forget: true }),
    );
    expect(submitStep({ status: "expired" })).toEqual(
      plain("expired", { forget: true }),
    );
    // Not payable from here: no pay button, and the attempt is kept (it is not the browser's to end).
    expect(submitStep({ status: "held" })).toEqual(
      plain("held", { block: true }),
    );
    expect(submitStep({ status: "not_found" })).toEqual(
      plain("unavailable", { forget: true }),
    );
  });

  it("is quieter about a key found in storage: one that leads nowhere is dropped without a word", () => {
    expect(resumeStep({ status: "launch", launch: LAUNCH })).toEqual({
      do: "launch",
      launch: LAUNCH,
    });
    expect(resumeStep({ status: "closed" })).toEqual({ do: "close" });
    expect(resumeStep({ status: "in_progress" })).toEqual({ do: "poll" });
    for (const status of [
      "not_found",
      "start_failed",
      "start_unknown",
    ] as const)
      expect(resumeStep({ status })).toEqual({
        do: "nothing",
        dropStored: true,
      });
    expect(resumeStep({ status: "expired" })).toEqual(
      plain("expired", { forget: true }),
    );
    expect(resumeStep({ status: "held" })).toEqual(plain("held"));
    // Answers a resume never gives keep the key and say nothing.
    for (const status of ["bag_changed", "challenge_failed"] as const)
      expect(resumeStep({ status })).toEqual({
        do: "nothing",
        dropStored: false,
      });
    // S1.7: a control that could not be reached keeps the key — and, since that attempt's order may have been paid
    // for, says that it could not be checked and offers no new payment until the page is loaded again.
    for (const status of ["throttled", "unavailable"] as const) {
      expect(resumeStep({ status })).toEqual(
        plain("uncertain", { block: true }),
      );
      expect(resumeStep({ status })).toEqual(UNCERTAIN_STEP);
    }
    expect(resumeStep({ status: "invalid", fields: {} })).toEqual({
      do: "nothing",
      dropStored: false,
    });
  });

  it("a pay press is exactly one submission; in_progress is asked about again at most five times, two seconds apart", async () => {
    const submit = vi.fn(async () => ({ status: "in_progress" }) as const);
    const resume = vi.fn(async () => ({ status: "in_progress" }) as const);
    const pauses: number[] = [];
    const step = await settleSubmit(submit, resume, async (ms) => {
      pauses.push(ms);
    });
    expect(step).toEqual(UNAVAILABLE_STEP);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(RESUME_POLL_LIMIT);
    expect(pauses).toEqual(Array(RESUME_POLL_LIMIT).fill(RESUME_POLL_MS));
    expect(RESUME_POLL_LIMIT).toBe(5);
    expect(RESUME_POLL_MS).toBe(2000);

    // The wait ends as soon as the attempt settles — and never by submitting again.
    const settling = vi
      .fn<() => Promise<CheckoutActionResult>>()
      .mockResolvedValueOnce({ status: "in_progress" })
      .mockResolvedValueOnce({ status: "launch", launch: LAUNCH });
    const again = vi.fn(async () => ({ status: "in_progress" }) as const);
    expect(await settleSubmit(again, settling, async () => {})).toEqual({
      do: "launch",
      launch: LAUNCH,
    });
    expect(again).toHaveBeenCalledTimes(1);
    expect(settling).toHaveBeenCalledTimes(2);
  });

  it("an action that throws is 'temporarily unavailable' — never a retry of the submission", async () => {
    const submit = vi.fn(async () => {
      throw new Error("network");
    });
    const resume = vi.fn(async () => ({ status: "unavailable" }) as const);
    expect(await settleSubmit(submit, resume, async () => {})).toEqual(
      UNAVAILABLE_STEP,
    );
    expect(submit).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    const throwingResume = vi.fn(async () => {
      throw new Error("network");
    });
    expect(
      await settleSubmit(
        async () => ({ status: "in_progress" }),
        throwingResume,
        async () => {},
      ),
    ).toEqual(UNAVAILABLE_STEP);
    expect(throwingResume).toHaveBeenCalledTimes(1);
  });

  it("the load-time question says nothing only when the page was left; when it throws or runs out it says that it could not check (S1.7)", async () => {
    expect(
      await settleResume(
        async () => {
          throw new Error("network");
        },
        () => false,
        async () => {},
      ),
    ).toEqual(UNCERTAIN_STEP);
    const polling = vi.fn(async () => ({ status: "in_progress" }) as const);
    expect(
      await settleResume(
        polling,
        () => false,
        async () => {},
      ),
    ).toEqual(UNCERTAIN_STEP);
    expect(polling).toHaveBeenCalledTimes(RESUME_POLL_LIMIT + 1);
    // A throw after the page was left says nothing either.
    let left = false;
    expect(
      await settleResume(
        async () => {
          left = true;
          throw new Error("network");
        },
        () => left,
        async () => {},
      ),
    ).toBeNull();
    const never = vi.fn(
      async () => ({ status: "launch", launch: LAUNCH }) as const,
    );
    expect(
      await settleResume(
        never,
        () => true,
        async () => {},
      ),
    ).toBeNull();
    expect(never).not.toHaveBeenCalled();
    expect(
      await settleResume(
        async () => ({ status: "launch", launch: LAUNCH }),
        () => false,
        async () => {},
      ),
    ).toEqual({ do: "launch", launch: LAUNCH });
  });

  it("names the field's own rule, as the frozen page does", () => {
    expect(fieldMessage("email", "invalid")).toBe(
      "Enter a valid email address.",
    );
    expect(fieldMessage("phone", "invalid")).toBe(
      "Enter a valid 10-digit Indian mobile number.",
    );
    expect(fieldMessage("pin", "invalid")).toBe("Enter a six-digit PIN code.");
    expect(fieldMessage("name", "required")).toBe(
      "Please complete this field.",
    );
    expect(fieldMessage("address", "invalid")).toBe(
      "Please complete this field.",
    );
    expect(fieldMessage("city", "too_long")).toBe(
      CHECKOUT_FIELD_MESSAGES.tooLong,
    );
    expect(noticeText({ id: "checkDetails" })).toBe(
      "Please check the highlighted details.",
    );
    expect(firstRefusedField({ state: "required", email: "invalid" })).toBe(
      "email",
    );
    expect(firstRefusedField({})).toBeNull();
  });

  it("no line claims a payment was taken, received or confirmed — a browser cannot know", () => {
    const lines = [
      ...Object.values(CHECKOUT_NOTICES).map((value) =>
        typeof value === "function"
          ? value("AS-1001")
          : typeof value === "string"
            ? value
            : `${value.before}${value.link.label}${value.after}`,
      ),
      ...Object.values(CHECKOUT_TEST_MODE),
      ...Object.values(CHECKOUT_PAY),
      CHECKOUT_CLOSED.heading,
      CHECKOUT_CLOSED.body,
    ];
    for (const line of lines) {
      expect(line, line).not.toMatch(
        /successful|payment received|payment (is|was) confirmed|order (is|was) confirmed|thank you for your order|we have received/i,
      );
      expect(line, line).not.toMatch(
        /\b(is|was|has been|have been) paid\b|payment (was|has been) taken/i,
      );
      // "already paid" appears only in the warning not to pay twice.
      if (/already paid/i.test(line)) expect(line).toMatch(/do not pay again/);
    }
    // NS-05 says the opposite of success, with the order number.
    expect(noticeText({ id: "unverified", orderNumber: "AS-1001" })).toBe(
      "Order AS-1001: your payment is not confirmed yet. The order stays pending until the payment provider confirms it. Please do not pay again.",
    );
    expect(isNeutralNotice({ id: "unverified", orderNumber: "AS-1001" })).toBe(
      true,
    );
    expect(isNeutralNotice({ id: "startFailed" })).toBe(false);
    // The test checkout says what it is.
    expect(CHECKOUT_TEST_MODE.disclosure).toMatch(
      /Test Mode: no real payment is taken/,
    );
  });

  it("after a window was opened, an answer that cannot be had is 'could not be checked' — never 'Nothing was charged', and the key is kept (S1.7)", () => {
    // Unavailable, a thrown action, a wait that ran out: all three are UNAVAILABLE_STEP or the notice behind it.
    expect(afterWindowStep(UNAVAILABLE_STEP)).toEqual(UNCERTAIN_STEP);
    expect(afterWindowStep(submitStep({ status: "unavailable" }))).toEqual(
      UNCERTAIN_STEP,
    );
    // An attempt no longer found was "unavailable, forget the key": the key is kept now.
    expect(afterWindowStep(submitStep({ status: "not_found" }))).toEqual(
      UNCERTAIN_STEP,
    );
    expect(UNCERTAIN_STEP).toEqual(plain("uncertain", { block: true }));
    expect(noticeText({ id: "uncertain" })).not.toMatch(/nothing was charged/i);
    expect(noticeText({ id: "unavailable" })).toMatch(/Nothing was charged/);
    // Every other answer is carried out as it is.
    for (const result of [
      { status: "launch", launch: LAUNCH },
      { status: "expired" },
      { status: "held" },
      { status: "throttled" },
      { status: "uncertain" },
      { status: "confirming", order_number: "AS-1001", order_path: null },
    ] as const satisfies readonly CheckoutActionResult[])
      expect(afterWindowStep(submitStep(result))).toEqual(submitStep(result));
  });
});

describe("form memory and the payment window (src/components/checkout/)", () => {
  it("keeps what was typed in memory only, and forgets it on clear", () => {
    const memory = createFormMemory();
    expect(memory.get()).toEqual({ fields: {}, payment: null });
    memory.setField("name", "Asha Rao");
    memory.setField("pin", "400001");
    memory.setPayment("card");
    expect(memory.get()).toEqual({
      fields: { name: "Asha Rao", pin: "400001" },
      payment: "card",
    });
    const same = memory.get();
    memory.setField("name", "Asha Rao");
    expect(memory.get()).toBe(same);
    memory.clear();
    expect(memory.get()).toEqual({ fields: {}, payment: null });
  });

  it("opens the payment window with the server's launch only; its report carries the payment id and the signature for the server to verify — never the order id", () => {
    const events = {
      onReported: vi.fn(),
      onFailed: vi.fn(),
      onDismissed: vi.fn(),
    };
    const prefill = {
      name: "Asha Rao",
      email: "asha.rao@example.com",
      contact: "9876543210",
      method: "upi",
    };
    const options = paymentWindowOptions(LAUNCH, prefill, events, 90_999);
    expect(options).toMatchObject({
      key: LAUNCH.key_id,
      order_id: LAUNCH.provider_order_id,
      amount: 4200000,
      currency: "INR",
      name: PAYMENT_WINDOW_NAME,
      description: "AS-1001",
      prefill,
    });
    expect(Object.keys(options).sort()).toEqual([
      "amount",
      "currency",
      "description",
      "handler",
      "key",
      "modal",
      "name",
      "order_id",
      "prefill",
      "timeout",
    ]);
    // S1.8: the window ends with the time left to pay, in whole seconds — never zero, which would mean no limit.
    expect(options.timeout).toBe(90);
    expect(paymentWindowOptions(LAUNCH, null, events, 400).timeout).toBe(1);
    // S1.7: the handler hands on exactly the payment id and the signature. The order id Razorpay sends back with
    // them is never read: the server verifies against the one it stored.
    const signature = "a".repeat(64);
    options.handler({
      razorpay_payment_id: "pay_PLACEHOLDER0001",
      razorpay_order_id: "order_FROMTHEBROWSER01",
      razorpay_signature: signature,
    });
    expect(events.onReported).toHaveBeenLastCalledWith({
      paymentId: "pay_PLACEHOLDER0001",
      signature,
    });
    expect(
      Object.keys(
        paymentReportOf({
          razorpay_payment_id: "pay_PLACEHOLDER0001",
          razorpay_order_id: "order_FROMTHEBROWSER01",
          razorpay_signature: signature,
          amount: 1,
        }) ?? {},
      ).sort(),
    ).toEqual(["paymentId", "signature"]);
    // An answer of another shape is still a report — with nothing in it that could be verified.
    for (const odd of [
      undefined,
      null,
      "pay_PLACEHOLDER0001",
      {},
      { razorpay_payment_id: "pay_PLACEHOLDER0001" },
      { razorpay_signature: signature },
      {
        razorpay_payment_id: "order_NOTAPAYMENT01",
        razorpay_signature: signature,
      },
      { razorpay_payment_id: "pay_PLACEHOLDER0001", razorpay_signature: "sig" },
      {
        razorpay_payment_id: "pay_PLACEHOLDER0001",
        razorpay_signature: "A".repeat(64),
      },
      { razorpay_payment_id: 5, razorpay_signature: signature },
    ]) {
      options.handler(odd);
      expect(events.onReported).toHaveBeenLastCalledWith(null);
    }
    options.modal?.ondismiss?.();
    expect(events.onDismissed).toHaveBeenCalledTimes(1);
    // After a reload nothing was typed in the page: nothing is prefilled.
    expect(
      paymentWindowOptions(LAUNCH, null, events, 90_000),
    ).not.toHaveProperty("prefill");
    expect(RAZORPAY_CHECKOUT_SRC).toBe(
      "https://checkout.razorpay.com/v1/checkout.js",
    );
    expect(TURNSTILE_SRC).toBe(
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
    );
    expect(TURNSTILE_WIDGET_ACTION).toBe("checkout");
  });
});

describe("the checkout page's sources — what is stored, loaded and left out", () => {
  const ROOT = fileURLToPath(new URL("../../", import.meta.url));
  const read = (relative: string) =>
    readFileSync(path.join(ROOT, relative), "utf8").replace(/\r\n/g, "\n");
  const checkoutFiles = readdirSync(
    path.join(ROOT, "src", "components", "checkout"),
  )
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => `src/components/checkout/${name}`);
  const pageFiles = [
    ...checkoutFiles,
    "src/app/(public)/checkout/page.tsx",
    "src/content/public/checkout.ts",
  ];
  /** The code without its comments, so a rule stated in words never satisfies or fails a check on the statements. */
  const codeOf = (relative: string) =>
    read(relative)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("writes exactly one thing to browser storage — the attempt key — and nothing to localStorage or a cookie", () => {
    const writers = checkoutFiles.filter((file) =>
      /\.setItem\(|document\.cookie/.test(codeOf(file)),
    );
    expect(writers).toEqual(["src/components/checkout/attempt-key.ts"]);
    const attempt = codeOf("src/components/checkout/attempt-key.ts");
    expect(attempt.match(/\.setItem\(/g)).toHaveLength(1);
    expect(attempt).toContain("setItem(ATTEMPT_STORAGE_KEY, key)");
    for (const file of pageFiles)
      expect(codeOf(file), file).not.toMatch(/localStorage|indexedDB/);
    // The one reader of sessionStorage is the attempt key's own module.
    expect(
      pageFiles.filter((file) => /sessionStorage/.test(codeOf(file))),
    ).toEqual(["src/components/checkout/attempt-key.ts"]);
  });

  it("loads exactly two provider scripts, by fixed address, and no other remote address", () => {
    const remote = new Set<string>();
    for (const file of pageFiles)
      for (const match of codeOf(file).matchAll(/https?:\/\/[^\s"'`)]+/g))
        remote.add(match[0]);
    expect([...remote].sort()).toEqual([
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
      "https://checkout.razorpay.com/v1/checkout.js",
    ]);
  });

  it("leaves out the unapproved payment-policy line (NS-15) and everything the prototype simulated", () => {
    for (const file of pageFiles) {
      const code = codeOf(file);
      expect(code, file).not.toMatch(/wa\.me|whatsapp/i);
      expect(code, file).not.toMatch(
        /Use sample details|Place sample order|Design preview|data-intake-slot|aalishaanOrderPreview|AS-PREVIEW/,
      );
      expect(code, file).not.toMatch(/cash on delivery|\bCOD\b/i);
    }
  });

  it("the window's callbacks reach no storage, bag or navigation; a reported payment is handed to the server's verification, and to nothing else", () => {
    const form = codeOf("src/components/checkout/checkout-form.tsx");
    const start = form.indexOf("const opened = openPaymentWindow(");
    const end = form.indexOf("if (opened) {", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const callbacks = form.slice(start, end);
    expect(callbacks).toContain("onReported");
    expect(callbacks).toContain("onFailed");
    expect(callbacks).toContain("onDismissed");
    // No callback calls an action, a submission, storage, the bag or a navigation itself.
    expect(callbacks).not.toMatch(
      /actions\.|submitCheckoutAction|resumeCheckoutAction|verifyCheckoutReturnAction|fetch\(|setItem|bagStore|\.clear\(|router|location|forget\(|leaveForOrder/,
    );
    // S1.7: a reported payment says "not confirmed yet" first, then hands what Razorpay gave to the verification —
    // once, only when there is something to verify. A failed payment and a closed window hand nothing to anyone.
    expect(callbacks.match(/verifyReport\(/g)).toHaveLength(1);
    expect(callbacks).toContain(
      "if (report !== null) verifyReport(target, report);",
    );
    expect(
      callbacks.indexOf('announce({ id: "unverified", orderNumber })'),
    ).toBeLessThan(callbacks.indexOf("verifyReport(target, report)"));
    expect(callbacks.slice(callbacks.indexOf("onFailed:"))).not.toContain(
      "verifyReport",
    );

    // The verification is the one place a report reaches the server, and a verified answer the one thing that
    // leaves the page — for the path the server answered, and only when it is exactly an order's page.
    const verify = form.slice(
      form.indexOf("const verifyReport = ("),
      form.indexOf("const openWindow = ("),
    );
    expect(verify.match(/actions\.confirmReturn\(/g)).toHaveLength(1);
    expect(verify).toContain("attempt_key: key");
    expect(verify).toContain("razorpay_payment_id: report.paymentId");
    expect(verify).toContain("razorpay_signature: report.signature");
    expect(verify).not.toMatch(/order_id|order_number|amount/);
    expect(verify).not.toMatch(
      /actions\.submit|actions\.resume|setItem|bagStore|forget\(|markReported|setHold/,
    );
    expect(verify).toContain("leaveForOrder(path)");
    expect(form.match(/window\.location/g)).toHaveLength(1);
    expect(form).toMatch(
      /if \(!isOrderPath\(path\)\) return;\s*leavingFor = path;\s*window\.location\.replace\(path\);/,
    );
    // Nothing but a path the server answered is ever passed to it: its own definition, three calls with the answer's
    // path, and a press while the page is leaving, which goes again to the path that leaving was for.
    expect(form.match(/leaveForOrder\(/g)).toHaveLength(5);
    expect(form.match(/leaveForOrder\((?:step\.path|path)\)/g)).toHaveLength(3);
    expect(form.match(/leaveForOrder\(leavingFor\)/g)).toHaveLength(1);
    expect(form.match(/leavingFor = /g)).toHaveLength(1);
    expect(form).toContain("let leavingFor: string | null = null;");
    // The bag is never emptied by the checkout at all: no file reaches the bag's writer, and the page takes neither
    // `clear` nor `remove` from the bag (form memory has its own `clear`, which empties the typed fields only).
    for (const file of checkoutFiles)
      expect(codeOf(file), file).not.toMatch(/bagStore|removeCodes/);
    expect(form).not.toMatch(/\bclear\b|\bremove\b|setQuantity|changeFinish/);
  });

  it("a provider's script never runs in a document that was opened at an order link — that page loads itself again first (S1.7)", async () => {
    const { isOrderLinkAddress } =
      await import("@/components/checkout/load-script");
    for (const address of [
      "https://aalishaan.example/order/Zm9vYmFyLXRva2VuLTQz_WNoYXJzLWxvbmct-WJjZGV",
      "https://aalishaan.example/order/not-a-token",
      "https://aalishaan.example/order/a/b?x=1",
    ])
      expect(isOrderLinkAddress(address), address).toBe(true);
    for (const address of [
      "https://aalishaan.example/checkout",
      "https://aalishaan.example/order",
      "https://aalishaan.example/orders/x",
      "https://aalishaan.example/cart?next=/order/x",
      "not an address",
      "",
    ])
      expect(isOrderLinkAddress(address), address).toBe(false);
    // Asked before any script element is made; what it answers then is a reload and a promise that never settles.
    const loader = codeOf("src/components/checkout/load-script.ts");
    const guard = loader.indexOf("openedAtOrderLink()) {");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(
      loader.indexOf('document.createElement("script")'),
    );
    expect(loader).toContain('performance.getEntriesByType("navigation")');
    expect(loader).toMatch(
      /window\.location\.reload\(\);\s*return new Promise<void>\(\(\) => \{\}\);/,
    );
    // Both providers' scripts load through it, and through nothing else.
    for (const file of [
      "src/components/checkout/razorpay.ts",
      "src/components/checkout/turnstile-widget.tsx",
    ])
      expect(codeOf(file), file).toContain("loadScriptOnce(");
  });

  it("the deadline, a re-open past it and a press during the load-time question all ask the server before anything is said or sent (S1.7)", () => {
    const form = codeOf("src/components/checkout/checkout-form.tsx");
    const between = (from: string, to: string) => {
      const start = form.indexOf(from);
      const end = form.indexOf(to, start);
      expect(start, from).toBeGreaterThan(0);
      expect(end, to).toBeGreaterThan(start);
      return form.slice(start, end);
    };
    // A component-level function, sliced to its own closing `};` (two spaces in), and a module-level one to its `}`:
    // a helper added beside either leaves the slice as it is.
    const own = (from: string, close = "\n  };") => {
      const start = form.indexOf(from);
      expect(start, from).toBeGreaterThan(0);
      const end = form.indexOf(`${close}\n`, start);
      expect(end, `${from} … ${close.trim()}`).toBeGreaterThan(start);
      return form.slice(start, end + close.length);
    };
    // The timer forgets nothing itself: it hands the hold to endHold.
    const timer = between(
      "const onDeadline = useEffectEvent(",
      "const showHold = (",
    );
    expect(timer).toContain("void endHold(current);");
    expect(timer).toContain("setTimeout(() => onDeadline(hold), remaining)");
    expect(timer).not.toMatch(/forget\(|setNotice|announce|releaseExpired/);
    // endHold asks the server first, whether or not this page opened a window for the hold: a hold found after a
    // reload starts unopened though its order's window may have taken a payment (the review of 2026-11-26, finding
    // 2). Nothing is released on the page's own clock.
    const end = between("const endHold = async (", "const reopen = async (");
    expect(end).toMatch(
      /const endHold = async \(target: CheckoutHold\) => \{\s*const step = await askAfterWindow\(target\);/,
    );
    expect(end).not.toMatch(/forget\(|openWindow\(|releaseExpired/);
    // A launch the server still gives holds the page again and opens nothing.
    expect(end).toMatch(
      /if \(step\.do === "launch"\) \{\s*attemptKeys\.hold\(\s*step\.launch,\s*target\.prefill,\s*Date\.now\(\),\s*target\.order,\s*target\.attemptKey,\s*\);\s*setHold\(attemptKeys\.held\(\)\);\s*return;\s*\}/,
    );
    // A re-open past the deadline is the deadline's question; before it, the press's own question, by the hold's key,
    // decides — reopen is exactly these steps, so nothing can open the hold's stored launch on the way (the
    // independent review's round 3, finding 1).
    const reopen = own("const reopen = async (");
    expect(reopen).toMatch(
      /^const reopen = async \(target: CheckoutHold\) => \{\s*if \(holdExpired\(target, Date\.now\(\)\)\) \{\s*await endHold\(target\);\s*return;\s*\}\s*const step = await askAfterWindow\(target\);\s*if \(step === null\) \{\s*cannotAsk\(\);\s*return;\s*\}\s*if \(overtaken\(target\)\) return;\s*carryOut\(step, target\.prefill, target\.order, target\.attemptKey\);\s*\};$/,
    );
    expect(reopen).not.toContain("releaseExpired");
    // The question itself is exactly one resume by the hold's own key, through the one mapping that never says
    // "Nothing was charged" — it can hand back nothing but the server's answer.
    const ask = own("const askAfterWindow = async (");
    expect(ask).toMatch(
      /^const askAfterWindow = async \(\s*target: CheckoutHold,\s*\): Promise<CheckoutStep \| null> => \{\s*const key = target\.attemptKey;\s*if \(key === null\) return null;\s*pressing\.current = true;\s*setBusy\(true\);\s*setNotice\(null\);\s*const ask = \(\) => actions\.resume\(\{ attempt_key: key \}\);\s*let step: CheckoutStep;\s*try \{\s*step = afterWindowStep\(await settleSubmit\(ask, ask\)\);\s*\} catch \{\s*step = UNCERTAIN_STEP;\s*\}\s*pressing\.current = false;\s*setBusy\(false\);\s*return step;\s*\};$/,
    );
    // The page never makes a launch step of its own (only outcome.ts reads one from the server's answer), and
    // Razorpay's window is opened in one place, with the launch of the hold it is opened for.
    expect(form).not.toMatch(/do:\s*"launch"/);
    expect(form.match(/openPaymentWindow\(/g)).toHaveLength(1);
    expect(form).toMatch(
      /const opened = openPaymentWindow\(\s*target\.launch,\s*target\.prefill,\s*\{/,
    );
    // S1.8: the window is given the time left before the deadline, by the same clock that decides whether it opens.
    expect(form).toContain("millisecondsToDeadline(target, Date.now()),");
    // releaseExpired is called in one place only: a launch the server has just given that is already past its
    // deadline as its first window is to open (openWindow) — never at a deadline, a re-open or a press.
    expect(form.match(/releaseExpired\(\)/g)).toHaveLength(1);
    const open = between("const openWindow = (", "const carryOut = (");
    expect(open).toMatch(
      /const openWindow = \(target: CheckoutHold\) => \{\s*if \(holdExpired\(target, Date\.now\(\)\)\) \{\s*releaseExpired\(\);\s*return;\s*\}/,
    );
    // One question at a time: the deadline asks nothing while a press is asking (round 2 of the builder's review).
    expect(timer.indexOf("if (pressing.current) return;")).toBeGreaterThan(0);
    expect(timer.indexOf("if (pressing.current) return;")).toBeLessThan(
      timer.indexOf("void endHold(current);"),
    );
    // An answer is carried out only if nothing overtook it while it was out: a payment Razorpay's window reported
    // meanwhile (it is being verified), another order on the page, or the page left.
    const overtaken = between("const overtaken = (", "const endHold = async (");
    expect(overtaken).toContain("if (!mounted.current) return true;");
    expect(overtaken).toContain(
      "current !== null && (current.reported || !sameOrder(current, target))",
    );
    for (const [name, body] of [
      ["endHold", end],
      ["reopen", reopen],
    ] as const) {
      const asked = body.indexOf("const step = await askAfterWindow(target);");
      const guard = body.indexOf("if (overtaken(target)) return;");
      expect(asked, name).toBeGreaterThan(0);
      expect(guard, name).toBeGreaterThan(asked);
      expect(guard, name).toBeLessThan(body.indexOf("carryOut(step"));
    }
    expect(end.indexOf("if (overtaken(target)) return;")).toBeLessThan(
      end.indexOf('if (step.do === "launch")'),
    );
    // A press while the load-time question is unanswered sends nothing.
    const press = own("const onSubmit = (");
    const guard = press.indexOf("const asking = storedQuestion.current;");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(press.indexOf("void reopen(target)"));
    expect(guard).toBeLessThan(press.indexOf("void pay("));
    expect(
      press.slice(guard, press.indexOf("const target = current ?? hold;")),
    ).toMatch(
      /if \(asking !== null\) \{[\s\S]*void asking\.then\(release, release\);\s*return;\s*\}\s*$/,
    );
    // S1.7 — the independent review's round 3, finding 1: EVERY press on an order that holds the page asks the server
    // first, by the hold's own key — a hold a reload restored, a hold whose launch arrived while the page was left, a
    // window opened before — through reopen (past the deadline, endHold), and a window opens only on that fresh
    // launch. Pinned on the Preview by tests/e2e/checkout.spec.ts: the press after a reload sends one question, an
    // answer that is not a launch keeps Razorpay's window closed, and the window that opens carries the fresh launch.
    expect(press).toMatch(
      /const target = current \?\? hold;\s*if \(target !== null\) \{\s*void reopen\(target\);\s*return;\s*\}/,
    );
    // A press acts only on the order the page shows: when the module holds another order — or the same order now
    // reported — than the page last showed (a window opened before the page was left reported a payment, or an answer
    // was carried out a moment before the click), the press shows it and sends nothing (a review of the round-3
    // fixes). Everything a press does before the load-time guard is anchored from the press's first line: nothing can
    // run ahead of it.
    expect(press.slice(0, guard)).toMatch(
      /^const onSubmit = \(event: FormEvent<HTMLFormElement>\) => \{\s*event\.preventDefault\(\);\s*if \(leavingFor !== null\) \{\s*leaveForOrder\(leavingFor\);\s*return;\s*\}\s*if \(pressing\.current \|\| blocked \|\| blockedNow\.current \|\| reported\) return;\s*const current = attemptKeys\.held\(\);\s*if \(\s*current !== null &&\s*\(hold === null \|\|\s*!sameOrder\(current, hold\) \|\|\s*current\.reported !== hold\.reported\)\s*\) \{\s*showHold\(current\);\s*return;\s*\}\s*$/,
    );
    const show = own("const showHold = (");
    expect(show).toMatch(
      /^const showHold = \(held: CheckoutHold\) => \{\s*setToken\(null\);\s*setHold\(held\);\s*const line = noticeOfHold\(held\);\s*if \(line !== null\) announce\(line\);\s*\};$/,
    );
    // A press never opens a window itself; nothing is released on the page's own clock there either.
    expect(press).not.toContain("openWindow(");
    expect(press).not.toContain("releaseExpired");
    // The one place a window opens: carryOut, in answer to a press of this page, as its launch arrives. With comments
    // set aside, the form calls openWindow nowhere else, and every carryOut is handed a step that a press or a
    // question of this page has just been answered (never a launch the page made up or kept).
    const carry = between("const carryOut = (", "const pay = async (");
    expect(carry).toMatch(
      /attemptKeys\.hold\(\s*step\.launch,\s*prefill,[\s\S]*?attemptKey,\s*\);\s*const held = attemptKeys\.held\(\);\s*setHold\(held\);\s*if \(held !== null && mounted\.current\) openWindow\(held\);/,
    );
    expect(form.match(/openWindow\(/g)).toHaveLength(1);
    expect(form.match(/carryOut\((?!step, )/g)).toBeNull();
    expect(form.match(/carryOut\(step, /g)).toHaveLength(3);
    // The hold keeps no record of a window having opened: nothing on the page decides by one.
    expect(form).not.toMatch(/markOpened|\.opened\b/);
    // A launch keeps the key it was answered for: the restore holds with the stored key it asked by, reopen hands its
    // target's key to carryOut, and a pay press its submission's.
    const restore = between(
      "const question = settleResume(",
      "storedQuestion.current = question;",
    );
    expect(restore).toContain(
      "attemptKeys.hold(step.launch, null, Date.now(), null, key);",
    );
    // A pay press's answer: carried out for the attempt it was sent with. On a page the customer has left, only while
    // no checkout is shown and nothing has moved on since — its hold then waits for the return (S1.6); a checkout
    // shown again keeps its own state, and a later attempt or a later hold is never replaced or forgotten by it (a
    // review of the round-3 fixes).
    const payBody = own("const pay = async (");
    expect(payBody).toMatch(/step = started\.step;\s*key = started\.key;/);
    expect(payBody).toMatch(
      /if \(\s*!mounted\.current &&\s*\(formsShown > 0 \|\|\s*key === null \|\|\s*attemptKeys\.slot\(\)\?\.key !== key \|\|\s*attemptKeys\.held\(\) !== null\)\s*\)\s*return;\s*carryOut\(step, prefill, order, key \?\? undefined\);\s*\};$/,
    );
    // formsShown counts the forms shown: one more as a form mounts, one fewer as it is left — nowhere else.
    expect(form).toContain("let formsShown = 0;");
    expect(form).toMatch(
      /useEffect\(\(\) => \{\s*mounted\.current = true;\s*formsShown \+= 1;\s*return \(\) => \{\s*mounted\.current = false;\s*formsShown -= 1;\s*\};\s*\}, \[\]\);/,
    );
    expect(form.match(/formsShown [+-]?=/g)).toHaveLength(3);
    const start = own("async function startPayment(", "\n}");
    expect(start).toContain(
      "return { step: SCRIPT_UNAVAILABLE_STEP, key: null };",
    );
    expect(start).toMatch(
      /const key = attemptKeys\.keyFor\(canonicalCheckoutPayload\(items, fields\)\);\s*const step = await settleSubmit\(/,
    );
    expect(start).toMatch(/return \{ step, key \};\s*\}$/);
  });

  it("a blocking step takes the pay button and the challenge away and no press is sent — on load and after a press alike (S1.7, the independent review's round 2, findings 3 and 4)", () => {
    // outcome.ts decides `block` (a review of a linked order, a confirmed order without its link, `uncertain`);
    // these pins carry it through to what the page renders: the load-time question's notice and every later
    // step's notice set `blocked`, the submit button and the Turnstile widget render only while nothing blocks, and
    // a press while blocked sends nothing (no fresh attempt key is minted).
    const form = codeOf("src/components/checkout/checkout-form.tsx");
    const between = (from: string, to: string) => {
      const start = form.indexOf(from);
      const end = form.indexOf(to, start);
      expect(start, from).toBeGreaterThan(0);
      expect(end, to).toBeGreaterThan(start);
      return form.slice(start, end);
    };
    expect(form).toContain("const [blocked, setBlocked] = useState(false);");
    // The load-time question (resumeStep's answer).
    expect(
      between(
        'case "notice":\n          if (step.forget) attemptKeys.forget();',
        "return;",
      ),
    ).toMatch(
      /if \(step\.block\) \{\s*blockedNow\.current = true;\s*setBlocked\(true\);\s*\}/,
    );
    // Every later step (submitStep's answers).
    expect(
      between('case "notice":\n        if (step.forget) {', "return;"),
    ).toMatch(
      /if \(step\.block\) \{\s*blockedNow\.current = true;\s*setBlocked\(true\);\s*\}/,
    );
    // Every block — these two and cannotAsk — sets the ref with the state, so a press before the next render is
    // blocked too.
    expect(form.match(/setBlocked\(true\)/g)).toHaveLength(3);
    expect(
      form.match(/blockedNow\.current = true;\s*setBlocked\(true\)/g),
    ).toHaveLength(3);
    // A press while blocked or reported sends nothing — read as it stands now (the refs as well as the last render);
    // a press while the page is leaving for an order's page sends nothing either, and only goes there again.
    expect(
      between("const onSubmit = (", "const current = attemptKeys.held();"),
    ).toMatch(
      /event\.preventDefault\(\);\s*if \(leavingFor !== null\) \{\s*leaveForOrder\(leavingFor\);\s*return;\s*\}\s*if \(pressing\.current \|\| blocked \|\| blockedNow\.current \|\| reported\) return;\s*$/,
    );
    expect(form).toMatch(
      /function leaveForOrder\(path: string\): void \{\s*if \(!isOrderPath\(path\)\) return;\s*leavingFor = path;\s*window\.location\.replace\(path\);\s*\}/,
    );
    // No submit button and no challenge while blocked.
    expect(form).toContain(
      '{blocked || reported ? null : (\n                <button\n                  type="submit"',
    );
    expect(form).toContain(
      "{hold !== null || blocked || reported ? null : (\n                <TurnstileWidget",
    );
    // Nothing ever unblocks a page: only a new load starts unblocked.
    expect(form).not.toContain("setBlocked(false)");
    expect(form).not.toContain("blockedNow.current = false");
    // Leaving for an order's page is final too: the path starts null with the module (a new load) and is set only by
    // leaveForOrder, to the path it leaves for.
    expect(form.match(/leavingFor = /g)).toHaveLength(1);
    expect(form).toContain("let leavingFor: string | null = null;");
  });

  it("pins the answer mappings of the reviewer's case: after a reload's launch, a deadline answer of confirming — with or without the order's link — keeps the key and the hold and leaves no pay button (S1.7, finding 2)", async () => {
    // A pin of the answer mappings only, built from the page's own framework-free parts in the order
    // ./checkout-form.tsx runs them: the stored key, the load-time question, the restored hold, the deadline's
    // question. It is not finding 2's regression test: the wiring where finding 2 was — endHold asking the server at
    // the deadline, and a press after it going through the same question (onSubmit → reopen → endHold) — is proved
    // by the source pins above and by tests/e2e/checkout.spec.ts ("S1.7 — the page's own clock decides nothing: …").
    const stored = "s".repeat(43);
    const ORDER_PAGE = `/order/${"t".repeat(43)}`;
    const { storage, data } = fakeStorage({ [ATTEMPT_STORAGE_KEY]: stored });
    const keys = createAttemptKeys({
      storage: () => storage,
      fillRandom: counterRandom(),
    });
    const asked: string[] = [];
    const answers: CheckoutActionResult[] = [
      // On load: Razorpay listed nothing live — the order is offered again (clear).
      { status: "launch", launch: LAUNCH },
      // At the deadline: a payment from the window opened before the reload has been captured meanwhile.
      {
        status: "confirming",
        order_number: "AS-1001",
        order_path: ORDER_PAGE,
      },
      { status: "confirming", order_number: "AS-1001", order_path: null },
    ];
    const resume = (key: string) => async () => {
      asked.push(key);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("asked once too often");
      return answer;
    };

    // The load: the question by the stored key; its launch holds the page — unopened, as a reload leaves it.
    const key = keys.storedKey();
    expect(key).toBe(stored);
    const onLoad = await settleResume(
      resume(stored),
      () => false,
      async () => {},
    );
    expect(onLoad).toEqual({ do: "launch", launch: LAUNCH });
    const received = 1_000;
    keys.hold(LAUNCH, null, received, null, stored);
    const restored = keys.held();
    expect(restored).toMatchObject({ attemptKey: stored, reported: false });

    // The deadline passes on the page's clock. The page asks — it never ends the hold on its own clock.
    if (restored === null) throw new Error("no hold");
    expect(holdExpired(restored, received + LAUNCH.expires_in_ms)).toBe(true);
    const ask = resume(restored.attemptKey ?? "");
    for (const expected of [
      { do: "order", path: ORDER_PAGE },
      {
        do: "notice",
        notice: { id: "confirming", orderNumber: "AS-1001" },
        forget: false,
        recheckBag: false,
        block: true,
      },
    ]) {
      const step = afterWindowStep(await settleSubmit(ask, ask));
      expect(step).toEqual(expected);
      // Neither answer forgets the attempt or offers a payment: the key and the hold stay, and nothing can mint a
      // new key — a pay press needs the hold gone (the form is locked while it stands).
      expect(step.do === "notice" && step.forget).toBe(false);
      expect(data.get(ATTEMPT_STORAGE_KEY)).toBe(stored);
      expect(keys.held()).toEqual(restored);
      expect(keys.slot()).toBeNull();
    }
    // Every question was the attempt's own key, and nothing was submitted.
    expect(asked).toEqual([stored, stored, stored]);
  });

  it("pins the answer mappings of a press on a hold a reload restored: asked by the key the hold keeps, only a fresh launch maps to a launch — being confirmed, the order's page and could not be checked do not (S1.7, the independent review's round 3, finding 1)", async () => {
    // A pin of the answer mappings only, built from the page's own framework-free parts in the order
    // ./checkout-form.tsx runs them for a hold a reload restored: the stored key, the load-time question, the
    // restored hold (with the key it was asked by), then the press's question by the hold's own key and
    // `afterWindowStep` of its answer. Each answer starts from a freshly restored hold. It checks the mapping and the
    // key the questions are asked by, nothing more — it passes on the reviewed head as well. It is not finding 1's
    // regression test: the wiring — every press on a hold goes through `reopen`, and only carryOut opens a window —
    // is pinned by the source pins above and proved on the Preview by tests/e2e/checkout.spec.ts ("an order that
    // holds the page …": a payable order is restored, its standing changes before the press, and the window stays
    // closed; with nothing changed, the window opens with the fresh launch).
    const stored = "s".repeat(43);
    const ORDER_PAGE = `/order/${"t".repeat(43)}`;
    const cases: Array<{
      name: string;
      answer: CheckoutActionResult | "throws";
      expected: ReturnType<typeof afterWindowStep>;
    }> = [
      {
        name: "another window's payment is being confirmed",
        answer: {
          status: "confirming",
          order_number: "AS-1001",
          order_path: null,
        },
        expected: {
          do: "notice",
          notice: { id: "confirming", orderNumber: "AS-1001" },
          forget: false,
          recheckBag: false,
          block: true,
        },
      },
      {
        name: "being confirmed, with the order's page",
        answer: {
          status: "confirming",
          order_number: "AS-1001",
          order_path: ORDER_PAGE,
        },
        expected: { do: "order", path: ORDER_PAGE },
      },
      {
        name: "the server could not check",
        answer: { status: "uncertain" },
        expected: UNCERTAIN_STEP,
      },
      {
        name: "no answer at all",
        answer: "throws",
        expected: UNCERTAIN_STEP,
      },
      {
        name: "payable again: a fresh launch",
        answer: { status: "launch", launch: LAUNCH },
        expected: { do: "launch", launch: LAUNCH },
      },
    ];
    for (const { name, answer, expected } of cases) {
      const { storage } = fakeStorage({ [ATTEMPT_STORAGE_KEY]: stored });
      const keys = createAttemptKeys({
        storage: () => storage,
        fillRandom: counterRandom(),
      });
      const asked: string[] = [];
      const answers: Array<CheckoutActionResult | "throws"> = [
        // On load: payable — the launch the reload restores.
        { status: "launch", launch: LAUNCH },
        // At the press: the order's standing as the server finds it then.
        answer,
      ];
      const resume = (key: string) => async () => {
        asked.push(key);
        const next = answers.shift();
        if (next === undefined) throw new Error("asked once too often");
        if (next === "throws") throw new Error("no answer");
        return next;
      };
      const key = keys.storedKey();
      expect(key, name).toBe(stored);
      const onLoad = await settleResume(
        resume(stored),
        () => false,
        async () => {},
      );
      expect(onLoad, name).toEqual({ do: "launch", launch: LAUNCH });
      const received = 1_000;
      // Whatever storage holds by now, the hold keeps the key it is given: the one its question was asked by.
      storage.setItem(ATTEMPT_STORAGE_KEY, "u".repeat(43));
      keys.hold(LAUNCH, null, received, null, key);
      const restored = keys.held();
      if (restored === null) throw new Error("no hold");
      expect(restored, name).toMatchObject({
        attemptKey: stored,
        reported: false,
      });
      // Before its deadline: the press is a question all the same (onSubmit → reopen → askAfterWindow).
      expect(holdExpired(restored, received + 1), name).toBe(false);
      const ask = resume(restored.attemptKey ?? "");
      expect(afterWindowStep(await settleSubmit(ask, ask)), name).toEqual(
        expected,
      );
      // Both questions were asked by the attempt's own key — the one the load-time question used, which the restored
      // hold keeps although storage now holds another.
      expect(asked, name).toEqual([stored, stored]);
    }
  });

  it("without JavaScript the form is hidden behind the no-JavaScript line, as the frozen page's <noscript> style does", () => {
    const page = codeOf("src/app/(public)/checkout/page.tsx");
    expect(page).toContain(
      'const NO_SCRIPT_CSS = "#checkout-form{display:none}";',
    );
    expect(page).toMatch(
      /<noscript>\s*<style>\{NO_SCRIPT_CSS\}<\/style>\s*<p>\s*\{noscript\.before\}/,
    );
    // The frozen page's own list, of which only the form exists here.
    expect(
      read("prototype/pages/checkout/index.html").replace(/\s+/g, " "),
    ).toContain("<noscript><style>#checkout-form,");
  });
});

describe("the checkout page's server render", () => {
  const Bag = BagProvider as ComponentType<{ children?: ReactNode }>;
  const render = (props: Parameters<typeof Checkout>[0]) =>
    renderToStaticMarkup(
      createElement(Bag, null, createElement(Checkout, props)),
    );

  it("closed: the heading and the closed panel — no form, no field, no pay button", () => {
    const html = render({ open: false });
    expect(html).toContain("<h1>Checkout</h1>");
    expect(html).toContain('<section id="checkout-closed" class="flow-panel">');
    expect(html).toContain(CHECKOUT_CLOSED.heading);
    expect(html).toContain(CHECKOUT_CLOSED.body);
    expect(html).toContain('href="/shop"');
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("data-checkout-next");
    expect(html).not.toContain(CHECKOUT_TEST_MODE.disclosure);
  });

  it("open, before the bag is read: the frozen form with its eight fields, the test disclosure and a disabled pay button", () => {
    const html = render({ open: true, turnstileSiteKey: "example-site-key" });
    expect(html).toMatch(/<form id="checkout-form" novalidate="">/i);
    expect(html).toContain(CHECKOUT_TEST_MODE.disclosure);
    expect(html).toContain("Guest checkout · Your artwork, made for you.");
    for (const [name, autocomplete] of [
      ["name", "shipping name"],
      ["email", "shipping email"],
      ["phone", "shipping tel"],
      ["pin", "shipping postal-code"],
      ["address", "shipping address-line1"],
      ["address2", "shipping address-line2"],
      ["city", "shipping address-level2"],
      ["state", "shipping address-level1"],
    ]) {
      const input = new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html);
      expect(input, name).not.toBeNull();
      expect(input![0]).toMatch(
        new RegExp(`autocomplete="${autocomplete}"`, "i"),
      );
      expect(input![0]).toContain(`aria-describedby="error-${name}"`);
      expect(html).toContain(
        `<span id="error-${name}" class="field-error"></span>`,
      );
    }
    expect(
      html.match(/<input[^>]*type="radio"[^>]*name="payment"/g),
    ).toHaveLength(4);
    for (const label of [
      "Full name",
      "Email",
      "Mobile number",
      "PIN code",
      "Address",
      "Landmark (optional)",
      "City",
      "State / Union territory",
      "Contact &amp; delivery",
      "India · All fields required unless marked optional.",
      "Your order",
      "Edit bag",
      "Artwork subtotal",
      "To be confirmed",
      "Test total",
      "Final shipping and tax details will appear before live payment.",
      "Handcrafted frame · Ready to hang",
      "Need help?",
    ])
      expect(html, label).toContain(label);
    // The pay button is there and disabled: nothing can be sent before the bag has been checked.
    expect(html).toMatch(
      /<button type="submit" class="button button--primary" data-checkout-next=""[^>]*disabled="">Continue to payment →<\/button>/,
    );
    // The site key reaches the page's props only; no secret-shaped value is rendered.
    expect(html).not.toContain("example-site-key");
    expect(html).not.toMatch(/Use sample details|Place sample order|WhatsApp/);
  });
});

/**
 * The order that holds the page is what its summary shows — the independent review's finding of 2026-11-12
 * (docs/code-reviews/S1.6-checkout-pending-order-review.md, round 1). Its case: a payment started for artwork A, the
 * window closed, "Edit bag" used to change the bag, the page returned to — the summary showed the changed bag while
 * "Continue to payment" opened A's order. The rules are src/components/checkout/held-order.ts; the page is rendered on
 * the server with the bag hook's answer replaced (`bagOverride`), so the bag can be anything while an order holds the
 * page. Placeholder values only.
 */
describe("the order that holds the page (src/components/checkout/held-order.ts)", () => {
  type Item = BagValidationResult["items"][number];

  function item(
    slug: string,
    finish: FinishCode,
    title: string,
    quantity: number,
    unit: bigint,
    orientation: "Portrait" | "Landscape" = "Portrait",
  ): Item {
    return {
      variant_code: `${slug}:${finish}`,
      quantity,
      slug,
      title,
      orientation,
      finish,
      finish_name: FINISH_NAMES[finish],
      available: true,
      unit_price_paise: unit,
      line_total_paise: unit * BigInt(quantity),
    };
  }

  function answerOf(...items: Item[]): BagValidationResult {
    return {
      status: "ok",
      items,
      removed: [],
      subtotal_paise: items.reduce(
        (sum, one) => sum + one.line_total_paise,
        BigInt(0),
      ),
      item_count: items.reduce((count, one) => count + one.quantity, 0),
    };
  }

  const A = item(
    "the-first-warm-wall",
    "white",
    "The First Warm Wall",
    1,
    BigInt(1_900_000),
  );
  const A_TWICE = { ...A, quantity: 2, line_total_paise: BigInt(3_800_000) };
  /** Artwork A once, at a later price. */
  const A_AT_17000 = {
    ...A,
    unit_price_paise: BigInt(1_700_000),
    line_total_paise: BigInt(1_700_000),
  };
  const B_TWICE = item(
    "a-second-artwork",
    "black",
    "A Second Artwork",
    2,
    BigInt(1_900_000),
    "Landscape",
  );

  /** The order the pay press started: artwork A once, ₹19,000. */
  const LAUNCH_A: CheckoutLaunch = {
    key_id: "rzp_test_PLACEHOLDER0001",
    provider_order_id: "order_PLACEHOLDER001",
    amount_paise: "1900000",
    currency: "INR",
    order_number: "AS-1240",
    expires_at: "2026-11-12T13:00:00.000Z",
    expires_in_ms: 3_600_000,
  };

  const PREFILL = {
    name: "Placeholder Name",
    email: "placeholder@example.test",
    contact: "9000000000",
    method: "upi",
  };

  /** The bag hook's value for a checked bag holding `answer`'s items (or a bag not yet read). */
  function bagReading(answer: BagValidationResult, hydrated = true) {
    const rows: BagRow[] = hydrated
      ? answer.items.map((one) => ({
          code: one.variant_code,
          quantity: one.quantity,
        }))
      : [];
    return {
      snapshot: {
        hydrated,
        rows,
        revision: 7,
        persistence: "local",
        notice: null,
      },
      validation: {
        status: hydrated ? "ok" : "idle",
        revision: 7,
        result: hydrated ? answer : null,
        removedCount: 0,
      },
      ...bagLines(rows, hydrated ? answer : null, new Map()),
      answer: hydrated ? answer : null,
      messages: [],
      failed: false,
      retry: () => {},
      demandValidation: () => () => {},
      dismissRemovedNotice: () => {},
    };
  }

  const NO_ACTIONS: CheckoutActions = {
    submit: () => Promise.reject(new Error("nothing is submitted in a render")),
    resume: () => Promise.reject(new Error("nothing is resumed in a render")),
    confirmReturn: () =>
      Promise.reject(new Error("nothing is verified in a render")),
  };

  const Bag = BagProvider as ComponentType<{ children?: ReactNode }>;
  function render(): string {
    return renderToStaticMarkup(
      createElement(
        Bag,
        null,
        createElement(Checkout, {
          open: true,
          turnstileSiteKey: "example-site-key",
          actions: NO_ACTIONS,
        }),
      ),
    );
  }

  /** The summary's rows: each row's variant code and its visible text. */
  function rowsOf(html: string): Array<{ code: string; text: string }> {
    return [
      ...html.matchAll(
        /<article class="bag-row" data-code="([^"]+)">([\s\S]*?)<\/article>/g,
      ),
    ].map((match) => ({
      code: match[1],
      text: match[2]
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    }));
  }

  const cell = (html: string, attribute: string) =>
    new RegExp(`<dd ${attribute}="">([^<]*)</dd>`).exec(html)?.[1];
  const bagStatusLine = (html: string) =>
    /<p id="checkout-bag-status"[^>]*>([^<]*)<\/p>/.exec(html)?.[1];
  const statusLine = (html: string) =>
    /<p id="checkout-status"[^>]*>([^<]*)<\/p>/.exec(html)?.[1];
  const payButton = (html: string) =>
    /<button type="submit"[^>]*data-checkout-next=""[^>]*>([^<]*)<\/button>/.exec(
      html,
    );

  function holdOf(order: HeldOrder | null, reported = false): CheckoutHold {
    return {
      launch: LAUNCH_A,
      prefill: null,
      reported,
      deadlineMs: 0,
      order,
      attemptKey: null,
    };
  }

  describe("its rules", () => {
    it("is the answer the pay press submitted: its rows in the answer's order, its items by code, its subtotal", () => {
      const order = heldOrderOf(answerOf(B_TWICE, A));
      expect(order.lines.map((line) => [line.code, line.quantity])).toEqual([
        ["a-second-artwork:black", 2],
        ["the-first-warm-wall:white", 1],
      ]);
      expect(order.lines.map((line) => line.title)).toEqual([
        "A Second Artwork",
        "The First Warm Wall",
      ]);
      expect(order.lines.map((line) => line.price)).toEqual([
        { status: "priced", line: "₹38,000", each: "₹19,000" },
        { status: "priced", line: "₹19,000", each: null },
      ]);
      expect(order.items).toEqual([
        ["a-second-artwork:black", 2],
        ["the-first-warm-wall:white", 1],
      ]);
      expect(order.subtotalPaise).toBe(BigInt(5_700_000));
    });

    it("matches the bag only when it holds the same codes in the same quantities — in any order", () => {
      const order = heldOrderOf(answerOf(A, B_TWICE));
      const row = (code: string, quantity: number): BagRow => ({
        code,
        quantity,
      });
      expect(
        sameItems(order, [
          row("a-second-artwork:black", 2),
          row("the-first-warm-wall:white", 1),
        ]),
      ).toBe(true);
      for (const changed of [
        // a quantity changed
        [row("the-first-warm-wall:white", 2), row("a-second-artwork:black", 2)],
        // an artwork replaced by another at the same price
        [row("the-first-warm-wall:black", 1), row("a-second-artwork:black", 2)],
        // an item removed, an item added, the bag emptied
        [row("the-first-warm-wall:white", 1)],
        [
          row("the-first-warm-wall:white", 1),
          row("a-second-artwork:black", 2),
          row("a-third-artwork:white", 1),
        ],
        [],
      ])
        expect(sameItems(order, changed), JSON.stringify(changed)).toBe(false);
      expect(itemsOf([row("b:white", 1), row("a:white", 3)])).toEqual([
        ["a:white", 3],
        ["b:white", 1],
      ]);
    });

    it("says nothing when the bag is the order; names a changed bag while payment is offered; always says a reloaded page lists no rows, offering to continue only while payment stands", () => {
      const order = heldOrderOf(answerOf(A));
      const sameBag = {
        hydrated: true,
        rows: [{ code: A.variant_code, quantity: 1 }],
      };
      const changedBag = {
        hydrated: true,
        rows: [{ code: A.variant_code, quantity: 2 }],
      };
      expect(heldOrderNote(holdOf(order), sameBag, true)).toBeNull();
      expect(heldOrderNote(holdOf(order), changedBag, true)).toBe(
        CHECKOUT_HELD_ORDER.bagChanged("AS-1240"),
      );
      // An emptied bag is a changed bag; a bag not read yet is not judged.
      expect(
        heldOrderNote(holdOf(order), { hydrated: true, rows: [] }, true),
      ).toBe(CHECKOUT_HELD_ORDER.bagChanged("AS-1240"));
      expect(
        heldOrderNote(holdOf(order), { hydrated: false, rows: [] }, true),
      ).toBeNull();
      const notListed = `${CHECKOUT_HELD_ORDER.notListed("AS-1240")} ${CHECKOUT_HELD_ORDER.notListedContinue("AS-1240")}`;
      expect(heldOrderNote(holdOf(null), sameBag, true)).toBe(notListed);
      // A reported payment or an order that cannot be paid from here offers no payment: nothing about continuing —
      // but a summary that lists no rows still says why.
      expect(heldOrderNote(holdOf(order), changedBag, false)).toBeNull();
      expect(heldOrderNote(holdOf(null), sameBag, false)).toBe(
        CHECKOUT_HELD_ORDER.notListed("AS-1240"),
      );
      expect(CHECKOUT_HELD_ORDER.bagChanged("AS-1240")).toBe(
        "Your bag has changed since order AS-1240 was started. Continuing to payment pays for order AS-1240 as shown here, not for your bag as it is now.",
      );
      expect(notListed).toBe(
        "This page was opened again, so the artworks of order AS-1240 are not listed here. Continuing to payment pays for order AS-1240 as it was started.",
      );
    });

    it("is kept with the hold, survives a reported payment and goes with forget()", () => {
      const order = heldOrderOf(answerOf(A));
      attemptKeys.hold(LAUNCH_A, PREFILL, 1_000, order);
      expect(attemptKeys.held()?.order).toBe(order);
      attemptKeys.markReported();
      expect(attemptKeys.held()?.order).toBe(order);
      attemptKeys.forget();
      expect(attemptKeys.held()).toBeNull();
      // A hold made from a resume (a reload) carries no rows.
      attemptKeys.hold(LAUNCH_A, null, 1_000);
      expect(attemptKeys.held()?.order).toBeNull();
      attemptKeys.forget();
    });

    it("keeps the press's prices only when its subtotal is the order's stored amount — a repeated attempt is answered with the order its first press wrote", () => {
      const order = heldOrderOf(answerOf(A));
      expect(orderForLaunch(order, LAUNCH_A)).toBe(order);
      // The first press wrote the order at ₹19,000 and its answer was lost; the price is now ₹17,000 and the same
      // bag and details are pressed again — the same attempt key, so the server answers with the stored order.
      const today = heldOrderOf(answerOf(A_AT_17000));
      const shown = orderForLaunch(today, LAUNCH_A);
      expect(shown.items).toEqual(today.items);
      expect(
        shown.lines.map((line) => [line.code, line.quantity, line.title]),
      ).toEqual([["the-first-warm-wall:white", 1, "The First Warm Wall"]]);
      expect(shown.lines.map((line) => line.price)).toEqual([
        { status: "pending" },
      ]);
      // An amount that cannot be read is never taken for a match.
      expect(launchAmountPaise(LAUNCH_A)).toBe(BigInt(1_900_000));
      for (const unreadable of ["19,000", "-1", "01900000", ""]) {
        expect(
          launchAmountPaise({ ...LAUNCH_A, amount_paise: unreadable }),
        ).toBeNull();
        expect(
          orderForLaunch(order, { ...LAUNCH_A, amount_paise: unreadable })
            .lines[0].price,
        ).toEqual({ status: "pending" });
      }
    });

    it("lets a window speak for the page only while its own order holds it", () => {
      const target = holdOf(heldOrderOf(answerOf(A)));
      expect(sameOrder(target, target)).toBe(true);
      expect(sameOrder({ ...target, reported: true }, target)).toBe(true);
      expect(sameOrder(null, target)).toBe(false);
      expect(
        sameOrder(
          {
            ...target,
            launch: { ...LAUNCH_A, provider_order_id: "order_PLACEHOLDER002" },
          },
          target,
        ),
      ).toBe(false);
    });

    it("the page binds the order the server answered with, and its window's callbacks to that order", () => {
      const form = readFileSync(
        path.join(
          fileURLToPath(new URL("../../", import.meta.url)),
          "src/components/checkout/checkout-form.tsx",
        ),
        "utf8",
      ).replace(/\r\n/g, "\n");
      expect(form).toContain("orderForLaunch(order, step.launch)");
      const callbacks = form.slice(
        form.indexOf("const opened = openPaymentWindow("),
        form.indexOf("if (opened) {"),
      );
      // onReported checks the order before it marks anything; onFailed and onDismissed only while it is offered.
      expect(callbacks).toMatch(
        /onReported: \(report\) => \{\s*const current = attemptKeys\.held\(\);\s*if \(current !== null && !sameOrder\(current, target\)\) return;/,
      );
      expect(callbacks.match(/if \(!stillOffered\(\)\) return;/g)).toHaveLength(
        2,
      );
    });

    it("a window that closes or fails after an answer closed the page to paying leaves that answer's line where it is", () => {
      const form = readFileSync(
        path.join(
          fileURLToPath(new URL("../../", import.meta.url)),
          "src/components/checkout/checkout-form.tsx",
        ),
        "utf8",
      ).replace(/\r\n/g, "\n");
      const callbacks = form.slice(
        form.indexOf("const opened = openPaymentWindow("),
        form.indexOf("if (opened) {"),
      );
      // S1.8: Razorpay's window closes itself at the deadline, when "please do not pay again" may just have been said.
      expect(callbacks).toMatch(
        /onFailed: \(\) => \{\s*if \(!stillOffered\(\)\) return;\s*if \(!blockedNow\.current\) setNotice\(\{ id: "paymentFailed" \}\);\s*\}/,
      );
      expect(callbacks).toMatch(
        /onDismissed: \(\) => \{\s*if \(!stillOffered\(\)\) return;\s*if \(blockedNow\.current\) setFocusRequest\(\(count\) => count \+ 1\);\s*else announce\(\{ id: "dismissed", orderNumber \}\);\s*\}/,
      );
      // The two callbacks have no other line to say.
      expect(callbacks.match(/setNotice\(|announce\(/g)).toHaveLength(3);
    });
  });

  describe("the checkout page's server render while an order holds it", () => {
    afterEach(() => {
      attemptKeys.forget();
      bagOverride.current = undefined;
    });

    it("the review's case: A's window closed, the bag changed to another artwork twice — the summary is still order A, the line says so", () => {
      attemptKeys.hold(LAUNCH_A, PREFILL, Date.now(), heldOrderOf(answerOf(A)));
      bagOverride.current = bagReading(answerOf(B_TWICE));
      const html = render();
      const rows = rowsOf(html);
      expect(rows.map((row) => row.code)).toEqual([
        "the-first-warm-wall:white",
      ]);
      expect(rows[0].text).toContain("The First Warm Wall");
      expect(rows[0].text).toContain("Quantity 1");
      expect(rows[0].text).toContain("₹19,000");
      expect(cell(html, "data-subtotal")).toBe("₹19,000");
      expect(cell(html, "data-test-total")).toBe("₹19,000");
      expect(bagStatusLine(html)).toBe(
        CHECKOUT_HELD_ORDER.bagChanged("AS-1240"),
      );
      // Nothing of the bag as it is now is shown as the order.
      expect(html).not.toContain("A Second Artwork");
      expect(html).not.toContain("₹38,000");
      expect(html).not.toContain("Quantity 2");
      // The button re-opens order A — the only thing it can do while A holds the page — and is offered.
      const button = payButton(html);
      expect(button?.[1]).toBe(CHECKOUT_PAY.resume);
      expect(button?.[0]).not.toContain("disabled");
      expect(statusLine(html)).toBe(CHECKOUT_NOTICES.waiting("AS-1240"));
    });

    it("the same artwork in another quantity: order A once, never the bag's two", () => {
      attemptKeys.hold(LAUNCH_A, PREFILL, Date.now(), heldOrderOf(answerOf(A)));
      bagOverride.current = bagReading(answerOf(A_TWICE));
      const html = render();
      expect(rowsOf(html).map((row) => row.text)).toEqual([
        expect.stringContaining("Quantity 1"),
      ]);
      expect(cell(html, "data-subtotal")).toBe("₹19,000");
      expect(html).not.toContain("₹38,000");
      expect(bagStatusLine(html)).toBe(
        CHECKOUT_HELD_ORDER.bagChanged("AS-1240"),
      );
    });

    it("a hold found after a reload lists no rows — never the bag's — and gives the order's own amount", () => {
      attemptKeys.hold(LAUNCH_A, null, Date.now());
      bagOverride.current = bagReading(answerOf(B_TWICE));
      const html = render();
      expect(rowsOf(html)).toEqual([]);
      expect(cell(html, "data-subtotal")).toBe("₹19,000");
      expect(cell(html, "data-test-total")).toBe("₹19,000");
      expect(bagStatusLine(html)).toBe(
        `${CHECKOUT_HELD_ORDER.notListed("AS-1240")} ${CHECKOUT_HELD_ORDER.notListedContinue("AS-1240")}`,
      );
      expect(html).not.toContain("A Second Artwork");
      expect(html).not.toContain("₹38,000");
      expect(payButton(html)?.[1]).toBe(CHECKOUT_PAY.resume);
    });

    it("an unchanged bag: the order's rows and no line", () => {
      attemptKeys.hold(LAUNCH_A, PREFILL, Date.now(), heldOrderOf(answerOf(A)));
      bagOverride.current = bagReading(answerOf(A));
      const html = render();
      expect(rowsOf(html).map((row) => row.code)).toEqual([
        "the-first-warm-wall:white",
      ]);
      expect(bagStatusLine(html)).toBe("");
    });

    it("a payment Razorpay reported (NS-05): the order's rows, no pay button and no line about continuing", () => {
      attemptKeys.hold(LAUNCH_A, PREFILL, Date.now(), heldOrderOf(answerOf(A)));
      attemptKeys.markReported();
      bagOverride.current = bagReading(answerOf(B_TWICE));
      const html = render();
      expect(rowsOf(html).map((row) => row.code)).toEqual([
        "the-first-warm-wall:white",
      ]);
      expect(html).not.toContain("₹38,000");
      expect(bagStatusLine(html)).toBe("");
      expect(statusLine(html)).toBe(CHECKOUT_NOTICES.unverified("AS-1240"));
      expect(payButton(html)).toBeNull();
    });

    it("a press that repeated an attempt after the price changed: the order's rows without prices and its stored amount — never today's price", () => {
      attemptKeys.hold(
        LAUNCH_A,
        PREFILL,
        Date.now(),
        orderForLaunch(heldOrderOf(answerOf(A_AT_17000)), LAUNCH_A),
      );
      bagOverride.current = bagReading(answerOf(A_AT_17000));
      const html = render();
      const rows = rowsOf(html);
      expect(rows.map((row) => row.code)).toEqual([
        "the-first-warm-wall:white",
      ]);
      expect(rows[0].text).toContain("Quantity 1");
      expect(rows[0].text).not.toContain("₹");
      expect(cell(html, "data-subtotal")).toBe("₹19,000");
      expect(cell(html, "data-test-total")).toBe("₹19,000");
      expect(html).not.toContain("₹17,000");
      // The bag holds the order's items: no line.
      expect(bagStatusLine(html)).toBe("");
    });

    it("a payment reported after a reload: no rows, the line without its offer to continue, NS-05 and no pay button", () => {
      attemptKeys.hold(LAUNCH_A, null, Date.now());
      attemptKeys.markReported();
      bagOverride.current = bagReading(answerOf(B_TWICE));
      const html = render();
      expect(rowsOf(html)).toEqual([]);
      expect(bagStatusLine(html)).toBe(
        CHECKOUT_HELD_ORDER.notListed("AS-1240"),
      );
      expect(statusLine(html)).toBe(CHECKOUT_NOTICES.unverified("AS-1240"));
      expect(payButton(html)).toBeNull();
      expect(html).not.toContain("₹38,000");
    });

    it("no order holds the page: the summary is the bag, as before", () => {
      bagOverride.current = bagReading(answerOf(B_TWICE));
      const html = render();
      expect(rowsOf(html).map((row) => row.code)).toEqual([
        "a-second-artwork:black",
      ]);
      expect(cell(html, "data-subtotal")).toBe("₹38,000");
      expect(cell(html, "data-test-total")).toBe("₹38,000");
      expect(bagStatusLine(html)).toBe("");
      expect(payButton(html)?.[1]).toBe(CHECKOUT_PAY.label);
    });
  });
});
