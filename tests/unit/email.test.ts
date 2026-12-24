import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { receiptOf, type ReceiptFacts } from "@/lib/schemas/receipts";
import {
  emailGate,
  emailLinkOrigin,
  isEmailAddress,
  type EmailEnv,
} from "@/lib/server/email/config";
import {
  CONFIRMATION_TEMPLATE,
  renderConfirmation,
} from "@/lib/server/email/confirmation-template";
import {
  QUOTA_RETRY_SECONDS,
  RESEND_EMAILS_URL,
  sendWithResend,
} from "@/lib/server/email/resend";
import { paymentsGate, type PaymentsGate } from "@/lib/server/payments/config";

/** The transactional email — S1.8 (D-06; ENVIRONMENT-PARITY P7): whether it may be sent, to whom, and what it says. */

const OPEN = {
  open: true,
  config: { orderTokenSecret: "S".repeat(43) },
} as PaymentsGate;
const ENV: EmailEnv = {
  EMAIL_API_KEY: "re_placeholder_placeholder",
  EMAIL_FROM_ADDRESS: "orders@example.com",
  EMAIL_TEST_RECIPIENT: "inbox@example.com",
  VERCEL_URL: "aalishaan-studio-0a1b2c3d4-86400studios-projects.vercel.app",
};

describe("the email gate", () => {
  it("open: the studio's sender, and the test inbox as the only recipient", () => {
    expect(emailGate(ENV, OPEN)).toEqual({
      open: true,
      config: {
        apiKey: ENV.EMAIL_API_KEY,
        sender: "Aalishaan Studio <orders@example.com>",
        recipientPolicy: "test_inbox",
        testRecipient: "inbox@example.com",
        linkOrigin: `https://${ENV.VERCEL_URL}`,
        orderTokenSecret: "S".repeat(43),
      },
    });
  });

  it("closed wherever the payments are — Production and any project but TEST", () => {
    for (const payments of [
      { open: false, reason: "x" } as unknown as PaymentsGate,
      // The payments' own gate in Production (with everything configured: worker-route.test.ts).
      paymentsGate({ VERCEL_ENV: "production" } as Parameters<
        typeof paymentsGate
      >[0]),
    ])
      expect(emailGate(ENV, payments)).toEqual({
        open: false,
        reason: "payments_closed",
      });
  });

  it.each<[Partial<EmailEnv>, string]>([
    [{ EMAIL_API_KEY: undefined }, "api_key"],
    [{ EMAIL_API_KEY: "sk_live_something_else" }, "api_key"],
    [{ EMAIL_FROM_ADDRESS: undefined }, "from_address"],
    [{ EMAIL_FROM_ADDRESS: "Studio <orders@example.com>" }, "from_address"],
    [{ EMAIL_TEST_RECIPIENT: undefined }, "test_recipient"],
    [{ EMAIL_TEST_RECIPIENT: "a@example.com,b@example.com" }, "test_recipient"],
    [{ VERCEL_URL: undefined }, "link_origin"],
    [{ VERCEL_URL: "unrelated.example" }, "link_origin"],
  ])("closed with %j: %s", (change, reason) => {
    expect(emailGate({ ...ENV, ...change }, OPEN)).toEqual({
      open: false,
      reason,
    });
  });

  it("an address can add no header and no second recipient", () => {
    for (const bad of [
      "a@example.com\r\nBcc: b@example.com",
      "a@example.com ",
      "a@b",
      "@example.com",
      `${"a".repeat(65)}@example.com`,
      null,
    ])
      expect(isEmailAddress(bad), String(bad)).toBe(false);
    expect(isEmailAddress("first.last+tag@mail.example.co.in")).toBe(true);
  });

  it("its link leads to this one deployment, at the address Vercel gives it", () => {
    expect(emailLinkOrigin(ENV)).toBe(`https://${ENV.VERCEL_URL}`);
  });

  it("denied: any other address, however good it looks — and what a person types is not read at all", () => {
    const own = "aalishaan-studio-0a1b2c3d4-86400studios-projects";
    for (const host of [
      "",
      "unrelated.example",
      "somebody-else-0a1b2c3d4-86400studios-projects.vercel.app",
      "aalishaan-studio-0a1b2c3d4-another-team.vercel.app",
      "aalishaan-studio-0a1b2c3d-86400studios-projects.vercel.app",
      "aalishaan-studio-0a1b2c3d4e-86400studios-projects.vercel.app",
      `${own}.vercel.app.example.com`,
      `${own}.example.com`,
      `www.${own}.vercel.app`,
      `${own}-vercel.app`,
      `user@${own}.vercel.app`,
      `${own}.vercel.app:8443`,
      `${own}.vercel.app/x`,
      `${own}.vercel.app\n`,
      `${own.toUpperCase()}.vercel.app`,
      `https://${own}.vercel.app`,
      // A branch's address moves on; Production's own addresses are a site that reads another database.
      "aalishaan-studio-app-git-preview-86400studios-projects.vercel.app",
      "aalishaan-studio-app-86400studios-projects.vercel.app",
      "aalishaan-studio-app.vercel.app",
      "aalishaanstudio.com",
    ])
      expect(emailLinkOrigin({ VERCEL_URL: host }), host).toBeNull();
    const typed = { NEXT_PUBLIC_SITE_URL: `https://${own}.vercel.app` };
    expect(emailLinkOrigin(typed as EmailEnv)).toBeNull();
  });
});

describe("Resend's answers", () => {
  const REQUEST = { body: '{"a":1}', idempotencyKey: "order-confirmation/k" };
  const answer = (
    status: number,
    body: unknown = {},
    headers: Record<string, string> = {},
  ) =>
    vi.fn<typeof fetch>(async () =>
      typeof body === "string"
        ? new Response(body, { status, headers })
        : Response.json(body, { status, headers }),
    );

  it("sends the given bytes once, under the given key, and follows no redirect", async () => {
    const fetcher = answer(200, { id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });
    expect(await sendWithResend(REQUEST, "re_key", fetcher)).toEqual({
      result: "accepted",
      code: "accepted",
      messageId: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe(RESEND_EMAILS_URL);
    expect(init).toMatchObject({
      method: "POST",
      body: REQUEST.body,
      redirect: "error",
    });
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer re_key");
    expect(headers["Idempotency-Key"]).toBe(REQUEST.idempotencyKey);
    // A generic client name: the project is not named to the provider in a header.
    expect(headers["User-Agent"]).not.toMatch(/aalishaan/i);
  });

  it.each<[string, ReturnType<typeof answer>, object]>([
    [
      "a 200 without an id",
      answer(200, {}),
      { result: "unknown", code: "provider_answer_unreadable" },
    ],
    [
      "a 200 that is not JSON",
      answer(200, "<html>"),
      { result: "unknown", code: "provider_answer_unreadable" },
    ],
    [
      "the key with another body",
      answer(409, { name: "invalid_idempotent_request" }),
      { result: "conflict", code: "provider_key_conflict" },
    ],
    [
      "the key still being worked on",
      answer(409, { name: "concurrent_idempotent_requests" }),
      { result: "unknown", code: "provider_in_progress" },
    ],
    [
      "the daily quota",
      answer(429, { name: "daily_quota_exceeded" }),
      {
        result: "not_accepted",
        code: "provider_quota",
        retrySeconds: QUOTA_RETRY_SECONDS,
      },
    ],
    [
      "too many requests",
      answer(429, { name: "rate_limit_exceeded" }, { "retry-after": "1" }),
      {
        result: "not_accepted",
        code: "provider_rate_limited",
        retrySeconds: 60,
      },
    ],
    [
      "a refused key",
      answer(401),
      { result: "not_accepted", code: "provider_denied" },
    ],
    [
      "an unverified sender",
      answer(403),
      { result: "not_accepted", code: "provider_denied" },
    ],
    [
      "an invalid request",
      answer(422),
      { result: "refused", code: "provider_refused" },
    ],
    [
      "a server error",
      answer(500),
      { result: "unknown", code: "provider_error" },
    ],
  ])("%s", async (_label, fetcher, expected) => {
    expect(await sendWithResend(REQUEST, "re_key", fetcher)).toEqual(expected);
  });

  it("a broken connection may have delivered it: unknown, never “not sent”, and no detail is kept", async () => {
    const result = await sendWithResend(REQUEST, "re_key", async () => {
      throw new Error("socket: re_key");
    });
    expect(result).toEqual({ result: "unknown", code: "provider_unreachable" });
  });
});

const FACTS: ReceiptFacts = {
  order_number: "AS-1001",
  confirmed_at: new Date("2026-12-22T06:30:00.000Z"),
  synthetic: true,
  currency: "INR",
  subtotal_paise: BigInt(4400000),
  shipping_paise: null,
  tax_paise: null,
  total_paise: BigInt(4400000),
  pincode: null,
  payment_method: null,
  items: [
    {
      variant_code: "lantern:white",
      finish_code: "white",
      finish_name: "White",
      artwork_slug: "lantern",
      artwork_title: 'Lantern <b>&"',
      orientation: "Portrait",
      quantity: 2,
      unit_price_paise: BigInt(2200000),
      line_total_paise: BigInt(4400000),
    },
  ],
};
const LINK = "https://preview.example/order/PLACEHOLDER";
const render = (facts: ReceiptFacts = FACTS) => {
  const content = renderConfirmation(CONFIRMATION_TEMPLATE, {
    receipt: receiptOf(facts),
    link: LINK,
  });
  if (content === null) throw new Error("no template");
  return content;
};

describe("the confirmation email (NS-07, interim)", () => {
  it("is pending the owner's approval, and says so in the message log", () => {
    expect(CONFIRMATION_TEMPLATE).toEqual({
      id: "order-confirmation",
      version: 1,
      status: "pending_owner_approval",
    });
  });

  it("states the order's facts in both forms, with its one link", () => {
    const { subject, text, html } = render();
    expect(subject).toBe("Order AS-1001 is confirmed.");
    for (const part of [text, html]) {
      for (const fact of ["AS-1001", "₹44,000", "To be confirmed", LINK])
        expect(part).toContain(fact);
      expect(part).toContain("Test total");
      expect(part).not.toContain("Amount paid");
      expect(part).not.toMatch(/invoice|deliver(y|ed) (by|on|in)|refund/i);
    }
    expect(html.match(/href="/g)).toHaveLength(1);
    expect(html).not.toMatch(/<img|<script|<link|@import|url\(/i);
  });

  it("escapes what comes from the order", () => {
    expect(render().html).toContain("Lantern &lt;b&gt;&amp;&quot;");
    expect(render().html).not.toContain("<b>");
  });

  it("a real order names its amount “Amount paid” and carries no test line", () => {
    const { text } = render({ ...FACTS, synthetic: false });
    expect(text).toContain("Amount paid: ₹44,000");
    expect(text).not.toMatch(/test/i);
  });

  it("an unknown template or version is not guessed", () => {
    const content = { receipt: receiptOf(FACTS), link: LINK };
    expect(
      renderConfirmation({ id: "order-confirmation", version: 2 }, content),
    ).toBeNull();
    expect(
      renderConfirmation({ id: "constructor", version: 1 }, content),
    ).toBeNull();
  });

  // A message that is tried again must be the same request, byte for byte. When this fails, a string or the layout
  // that version 1 is made of has changed: keep version 1 as it was and add the new wording as version 2. (Changed
  // once, before any message existed: the studio's address, D-83, 2026-12-23.)
  it.each<[string, Partial<ReceiptFacts>, string]>([
    [
      "a test order, its charges unknown",
      {},
      "a8aeb5d68f2f360c384cf0ade09156918cb1a2a28d4653fa2a4e00d350fdba57",
    ],
    [
      "a real order, its charges known",
      {
        synthetic: false,
        shipping_paise: BigInt(50000),
        tax_paise: BigInt(0),
        total_paise: BigInt(4450000),
      },
      "f5b0e8ad79a35273e6c5535a5c6ec4cda836911e4bd9bb6915f8234fd5e1e767",
    ],
  ])("version 1 never changes: %s", (_label, facts, expected) => {
    const digest = createHash("sha256")
      .update(JSON.stringify(render({ ...FACTS, ...facts })))
      .digest("hex");
    expect(digest).toBe(expected);
  });
});
