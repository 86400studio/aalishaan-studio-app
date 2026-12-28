import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// The adapter over a privileged client: no test here makes one.
vi.mock("@/lib/server/jobs/store", async (original) => ({
  ...(await original<typeof import("@/lib/server/jobs/store")>()),
  privilegedWorkStore: vi.fn(() => null),
}));

import { receiptDocumentAction } from "@/app/(public)/order/[token]/actions";
import {
  DOCUMENT_POLL_DELAYS_MS,
  runDocumentPoll,
} from "@/components/order/document-poll";
import { CHECKOUT_PAYMENT_CHOICES } from "@/content/public/checkout";
import { ORDER_TEST } from "@/content/public/order";
import {
  RECEIPT_PAYMENT_METHODS,
  receiptFileName,
  receiptOf,
  type ReceiptDocumentState,
  type ReceiptFacts,
  type ReceiptViewRow,
} from "@/lib/schemas/receipts";
import { privilegedWorkStore, type WorkStore } from "@/lib/server/jobs/store";
import { RECEIPT_TEMPLATE_VERSION } from "@/lib/server/jobs/tasks";
import { renderReceiptPdf } from "@/lib/server/receipts/pdf";
import {
  downloadReceipt,
  readOrderReceipt,
  type DownloadDependencies,
} from "@/lib/server/receipts/read";
import {
  keepReceipt,
  readReceipt,
  receiptFilesIn,
  receiptPath,
  STORAGE_TIMEOUT_MS,
  type ReceiptBucket,
  type ReceiptFiles,
} from "@/lib/server/receipts/storage";

/** The receipt — S1.8: one projection for the page, the file and the email; the file is private and never replaced. */

const ORDER_ID = "9b2f0c1e-1d2a-4c55-8f0e-0c8f2a7f6b11";
const TOKEN = `${"aB3_-".repeat(8)}xYz`;
const TOKEN_HASH = createHash("sha256").update(TOKEN).digest("hex");
const item = (n: number): ReceiptFacts["items"][number] => ({
  variant_code: `artwork-${n}:white`,
  finish_code: "white",
  finish_name: "White",
  artwork_slug: `artwork-${n}`,
  artwork_title: `Artwork ${n}`,
  orientation: "Portrait",
  quantity: 2,
  unit_price_paise: BigInt(2200000),
  line_total_paise: BigInt(4400000),
});
const FACTS: ReceiptFacts = {
  order_number: "AS-1001",
  confirmed_at: new Date("2026-12-22T19:00:00.000Z"),
  synthetic: true,
  currency: "INR",
  subtotal_paise: BigInt(4400000),
  shipping_paise: null,
  tax_paise: null,
  total_paise: BigInt(4400000),
  pincode: "400001",
  payment_method: "upi",
  items: [item(1)],
};

describe("the projection", () => {
  it("states money from exact paise and the date in the studio's time zone", () => {
    const receipt = receiptOf(FACTS);
    expect(receipt).toMatchObject({
      orderNumber: "AS-1001",
      paymentMethod: "UPI",
      pincode: "400001",
      subtotal: "₹44,000",
      charges: null,
      total: "₹44,000",
    });
    // 19:00 UTC is the next day in India.
    expect(receipt.date).toMatch(/^23 Dec 2026, 12:30\s?am$/i);
    expect(receipt.lines[0]).toMatchObject({
      unit: "₹22,000",
      total: "₹44,000",
    });
  });

  it("a charge is stated only when both are known — never a zero in place of an unknown one", () => {
    const known = { shipping_paise: BigInt(50000), tax_paise: BigInt(0) };
    expect(receiptOf({ ...FACTS, ...known }).charges).toBe("₹500");
    expect(
      receiptOf({ ...FACTS, ...known, tax_paise: null }).charges,
    ).toBeNull();
  });

  it("names a payment method in the checkout's own words, and leaves out one the checkout does not name", () => {
    expect(RECEIPT_PAYMENT_METHODS).toEqual(
      Object.fromEntries(
        CHECKOUT_PAYMENT_CHOICES.map(({ value, title }) => [value, title]),
      ),
    );
    for (const payment_method of ["emi", "toString", null])
      expect(receiptOf({ ...FACTS, payment_method }).paymentMethod).toBeNull();
  });

  it("the file's name holds only an order number", () => {
    expect(receiptFileName("AS-1001")).toBe("Aalishaan-AS-1001-receipt.pdf");
    expect(() => receiptFileName('AS-1"; x=')).toThrow();
  });
});

type Run = { text: string; x: number; end: number; top: number };

/**
 * The text a PDF draws, sheet by sheet, as a reader sees it: every run's glyphs through the file's own character maps,
 * and where the run stands — in points from the sheet's top left corner, `top` being its baseline.
 */
function drawnOn(pdf: Uint8Array): Run[][] {
  const file = Buffer.from(pdf).toString("latin1");
  const objects = new Map(
    [...file.matchAll(/(\d+) 0 obj\r?\n([\s\S]*?)\r?\nendobj/g)].map(
      ([, id, body]) => [id, body],
    ),
  );
  const find = (pattern: RegExp, body: string) => pattern.exec(body)?.[1] ?? "";
  const refer = (body: string, key: string) =>
    objects.get(find(new RegExp(`/${key} (\\d+) 0 R`), body)) ?? "";
  const streamOf = (body: string) =>
    inflateSync(
      Buffer.from(find(/stream\r?\n([\s\S]*?)\r?\nendstream/, body), "latin1"),
    ).toString("latin1");
  const glyphsOf = (font: string) => {
    const glyphs = new Map<number, string>();
    for (const [, first, list] of streamOf(refer(font, "ToUnicode")).matchAll(
      /<([0-9a-f]{4})> <[0-9a-f]{4}> \[([^\]]*)\]/g,
    ))
      [...list.matchAll(/<([0-9a-f]+)>/g)].forEach(([, hex], i) =>
        glyphs.set(
          parseInt(first, 16) + i,
          Buffer.from(hex, "hex").swap16().toString("utf16le"),
        ),
      );
    return glyphs;
  };
  /** A matrix as PDF writes one: the first is applied before the second. */
  const times = (m: number[], n: number[]) => [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
  const sheets = [...objects.values()].filter((body) =>
    /\/Type \/Page\b/.test(body),
  );
  return sheets.map((sheet) => {
    const height = Number(find(/MediaBox \[0 0 \S+ ([\d.]+)\]/, sheet));
    const fonts = new Map(
      [
        ...find(/\/Font <<([\s\S]*?)>>/, refer(sheet, "Resources")).matchAll(
          /\/(F\d+) (\d+) 0 R/g,
        ),
      ].map(([, name, id]) => [name, glyphsOf(objects.get(id) ?? "")]),
    );
    const runs: Run[] = [];
    const saved: number[][] = [];
    let at = [1, 0, 0, 1, 0, 0];
    let font = new Map<number, string>();
    for (const line of streamOf(refer(sheet, "Contents")).split("\n")) {
      const numbers = line.split(" ").map(Number);
      const last = runs.at(-1);
      switch (line.slice(line.lastIndexOf(" ") + 1)) {
        case "q":
          saved.push(at);
          break;
        case "Q":
          at = saved.pop() ?? at;
          break;
        case "cm":
          // After a run the library moves on by what the run took: that is where it ends.
          if (last !== undefined && Number.isNaN(last.end))
            last.end = last.x + numbers[4];
          at = times(numbers, at);
          break;
        case "Tm": {
          const [, , , , x, y] = times(numbers, at);
          runs.push({ text: "", x, end: NaN, top: height - y });
          break;
        }
        case "Tf":
          font = fonts.get(find(/^\/(F\d+) /, line)) ?? font;
          break;
        case "TJ":
          for (const [, hex] of line.matchAll(/<([0-9a-f]+)>/g))
            for (const glyph of hex.match(/.{4}/g) ?? [])
              if (last !== undefined)
                last.text += font.get(parseInt(glyph, 16)) ?? "\ufffd";
          break;
      }
    }
    return runs;
  });
}

/** The sheet's lines from top to bottom: what stands on one baseline, from left to right. */
function linesOf(runs: readonly Run[]): string[] {
  const lines = Map.groupBy(runs, ({ top }) => top.toFixed(1));
  return [...lines.values()]
    .sort(([a], [b]) => a.top - b.top)
    .map((line) =>
      line
        .sort((a, b) => a.x - b.x)
        .map(({ text }) => text)
        .join("")
        .trim(),
    );
}

describe("the PDF", () => {
  it("is a PDF with both fonts inside, and the same facts give the same bytes", async () => {
    const [first, second] = [
      await renderReceiptPdf(FACTS),
      await renderReceiptPdf(FACTS),
    ];
    const text = Buffer.from(first).toString("latin1");
    expect(text.startsWith("%PDF-")).toBe(true);
    expect(text).toContain("NotoSans-Regular");
    expect(text).toContain("NotoSans-SemiBold");
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
    expect(first.byteLength).toBeLessThan(200_000);
    // The rupee sign and the letters "fi" can be copied out of the file: both are in its character maps.
    const maps = [...text.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)]
      .map(([, data]) => {
        try {
          return inflateSync(Buffer.from(data, "latin1")).toString("latin1");
        } catch {
          return "";
        }
      })
      .filter((stream) => stream.includes("begincmap"))
      .join("\n")
      .toLowerCase();
    expect(maps).toContain("20b9");
    expect(maps).not.toMatch(/<00660069>|<fb01>/);
  }, 20_000);

  // A file that was stored but not yet recorded is compared, byte for byte, with the one made anew. When this fails,
  // something this version is made of has changed — a word, the layout, a font, the PDF library: raise
  // RECEIPT_TEMPLATE_VERSION (src/lib/server/jobs/tasks.ts) and pin the new digest. It is taken over the unpacked
  // streams: how they are packed is zlib's, which comes with Node.
  it("version 1 never changes", async () => {
    // A test order on one sheet, and a paid order by card on three: each has words and lines the other has not.
    const paid: ReceiptFacts = {
      ...FACTS,
      synthetic: false,
      shipping_paise: BigInt(50050),
      tax_paise: BigInt(0),
      total_paise: BigInt(4450050),
      payment_method: "card",
      items: [
        {
          ...item(1),
          artwork_title:
            "An Extraordinarily Uninterruptedly Characteristically Incomprehensibilities Notwithstanding Representation",
        },
        ...Array.from({ length: 19 }, (_, n) => item(n + 2)),
      ],
    };
    const digest = createHash("sha256").update(
      JSON.stringify(RECEIPT_PAYMENT_METHODS),
    );
    for (const facts of [FACTS, paid]) {
      const file = Buffer.from(await renderReceiptPdf(facts)).toString(
        "latin1",
      );
      digest.update(
        file
          .slice(0, file.lastIndexOf("\nxref\n"))
          .replace(/stream\n([\s\S]*?)\nendstream/g, (_stream, data: string) =>
            inflateSync(Buffer.from(data, "latin1")).toString("latin1"),
          )
          .replace(/\/Length \d+/g, ""),
        "latin1",
      );
    }
    expect([RECEIPT_TEMPLATE_VERSION, digest.digest("hex")]).toEqual([
      1,
      "593a1e22d33fae882f7ef4aaa04d54d59c21ee52623fb1bc5abd3de32f643379",
    ]);
  }, 20_000);

  it("shows the receipt's own lines and amounts on every sheet, a long title wrapped, nothing outside the margins", async () => {
    const title =
      "A Title So Long That No Receipt Could Ever Hold It On One Line Of Its Paper And That Must Go On Below It";
    const facts: ReceiptFacts = {
      ...FACTS,
      synthetic: false,
      shipping_paise: BigInt(50000),
      tax_paise: BigInt(0),
      total_paise: BigInt(4450000),
      items: [
        { ...item(1), artwork_title: title },
        ...Array.from({ length: 13 }, (_, n) => item(n + 2)),
      ],
    };
    const sheets = drawnOn(await renderReceiptPdf(facts));
    expect(sheets).toHaveLength(2);
    const text = sheets.map(linesOf);

    // The page is A4 (595.28 × 841.89 points): 44 at each side, 48 above. A wrapped line ends in its space.
    for (const run of sheets.flat()) {
      expect(run.x, run.text).toBeGreaterThanOrEqual(44);
      expect(run.end, run.text).toBeLessThan(595.28 - 44 + 3);
      expect(run.top, run.text).toBeGreaterThan(48);
      expect(run.top, run.text).toBeLessThan(841.89 - 28);
    }
    // Every sheet says whose it is, below everything else on it.
    expect(text.map((lines) => lines.at(-1))).toEqual([
      "Aalishaan Studio · AS-1001 · 1 / 2",
      "Aalishaan Studio · AS-1001 · 2 / 2",
    ]);
    for (const runs of sheets)
      expect(Math.max(...runs.map(({ top }) => top))).toBeGreaterThan(
        841.89 - 48,
      );

    const receipt = receiptOf(facts);
    const lines = text.flatMap((sheet) => sheet.slice(0, -1));
    expect(lines.slice(0, 6)).toEqual([
      "AALISHAAN STUDIO",
      "Your order receipt",
      "Order: AS-1001",
      `Date: ${receipt.date}`,
      "Payment method: UPI",
      "Delivery PIN: 400001",
    ]);
    const wrapped = lines.findIndex((line) => line.startsWith("1. "));
    expect(lines.slice(wrapped, wrapped + 2).join(" ")).toBe(`1. ${title}`);
    expect(lines.slice(wrapped + 2)).toEqual([
      "A2 Portrait · White frame",
      "₹22,000 × 2 = ₹44,000",
      ...facts.items
        .slice(1)
        .flatMap((_, n) => [
          `${n + 2}. Artwork ${n + 2}`,
          "A2 Portrait · White frame",
          "₹22,000 × 2 = ₹44,000",
        ]),
      "Artwork subtotal₹44,000",
      "Shipping & tax₹500",
      "Amount paid₹44,500",
      "Thank you for making room for art.",
      "hello@aalishaanstudio.com",
      "+91 9137624394",
    ]);

    // An unknown charge says so, a test order says what it is, and neither calls its total paid.
    const [test] = drawnOn(await renderReceiptPdf(FACTS)).map(linesOf);
    expect(test).toEqual(
      expect.arrayContaining([
        ORDER_TEST.disclosure,
        "Shipping & taxTo be confirmed",
        "Test total₹44,000",
      ]),
    );
  }, 20_000);

  it("the largest order fits the bucket's limit", async () => {
    const pdf = await renderReceiptPdf({
      ...FACTS,
      items: Array.from({ length: 66 }, (_, n) => item(n)),
    });
    expect(pdf.byteLength).toBeLessThan(1024 * 1024);
  }, 20_000);

  it("its fonts are the recorded files, with their licence beside them", () => {
    const fonts = path.join(process.cwd(), "src/lib/server/receipts/fonts");
    const sha = (name: string) =>
      createHash("sha256")
        .update(readFileSync(path.join(fonts, name)))
        .digest("hex");
    expect(sha("NotoSans-Regular.ttf")).toBe(
      "478c558ea716033cd60c03438f628dfa75694dcf6b5f6d505a2f05fd2b4f3823",
    );
    expect(sha("NotoSans-SemiBold.ttf")).toBe(
      "a4e91fd530ac2b4ef5367240144ff37d7d65d66cf76f2e9a2187b93c676f92d0",
    );
    expect(readFileSync(path.join(fonts, "OFL.txt"), "utf8")).toContain(
      "SIL OPEN FONT LICENSE",
    );
  });
});

const PDF = new Uint8Array(Buffer.from("%PDF-1.7 one"));
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

describe("the private file", () => {
  function bucket(initial: Record<string, Uint8Array> = {}) {
    const held = new Map(Object.entries(initial));
    const files: ReceiptFiles = {
      create: async (key, pdf) => {
        if (held.has(key)) return false;
        held.set(key, pdf);
        return true;
      },
      read: async (key) => held.get(key) ?? null,
    };
    return { held, files };
  }
  const PATH = `orders/${ORDER_ID}/receipt-v1.pdf`;
  const RECORDED = {
    object_path: PATH,
    sha256: sha(PDF),
    byte_size: PDF.byteLength,
  };

  it("its path names the order's internal id alone, and takes nothing else", () => {
    expect(receiptPath(ORDER_ID, 1)).toBe(PATH);
    for (const id of ["../x", "AS-1001", `${ORDER_ID}/..`, ""])
      expect(() => receiptPath(id, 1), id).toThrow(RangeError);
  });

  it("is created once; the next worker makes the same bytes, finds them there and records them", async () => {
    const { held, files } = bucket();
    const recorded = { sha256: sha(PDF), byteSize: PDF.byteLength };
    expect(await keepReceipt(ORDER_ID, 1, PDF, files)).toEqual(recorded);
    const again = new Uint8Array(PDF);
    expect(await keepReceipt(ORDER_ID, 1, again, files)).toEqual(recorded);
    expect(held.get(PATH)).toBe(PDF);
  });

  it("denied: any other file at its path is not recorded, and stays as it is", async () => {
    for (const other of [
      // Another PDF of the same length, a copy cut short, one with more in it, and no PDF at all.
      new Uint8Array(Buffer.from("%PDF-1.7 two")),
      PDF.slice(0, -1),
      new Uint8Array([...PDF, 10]),
      new Uint8Array([1, 2, 3]),
      new Uint8Array(),
    ]) {
      const { held, files } = bucket({ [PATH]: other });
      expect(await keepReceipt(ORDER_ID, 1, PDF, files)).toBe("mismatch");
      expect(held.get(PATH)).toBe(other);
    }
  });

  it("denied: another order's receipt at its path — the order's own is recorded", async () => {
    const own = await renderReceiptPdf(FACTS);
    const { files } = bucket({ [PATH]: await renderReceiptPdf(FACTS) });
    expect(await keepReceipt(ORDER_ID, 1, own, files)).toEqual({
      sha256: sha(own),
      byteSize: own.byteLength,
    });
    const another = { ...FACTS, order_number: "AS-1002" };
    const wrong = bucket({ [PATH]: await renderReceiptPdf(another) });
    expect(await keepReceipt(ORDER_ID, 1, own, wrong.files)).toBe("mismatch");
  }, 20_000);

  it("a bucket that failed, or that has no file to show, is no answer", async () => {
    const down = async () => {
      throw new Error("down");
    };
    for (const files of [
      { create: down, read: async () => PDF },
      { create: async () => false, read: down },
      { create: async () => false, read: async () => null },
      null,
    ])
      expect(await keepReceipt(ORDER_ID, 1, PDF, files)).toBeNull();
  });

  it("is read back only as the recorded file, byte for byte", async () => {
    const { files } = bucket({ [PATH]: PDF });
    expect(await readReceipt(RECORDED, files)).toBe(PDF);
    expect(
      await readReceipt({ ...RECORDED, sha256: "0".repeat(64) }, files),
    ).toBeNull();
    expect(await readReceipt({ ...RECORDED, byte_size: 1 }, files)).toBeNull();
  });

  describe("over the Storage client's two calls", () => {
    afterEach(() => vi.useRealTimers());

    it("is sent as a PDF that may replace nothing; an error is “not created”", async () => {
      const upload = vi.fn<ReceiptBucket["upload"]>(async () => ({
        error: null,
      }));
      const files = receiptFilesIn({ upload, download: vi.fn() });
      expect(await files.create(PATH, PDF)).toBe(true);
      expect(upload.mock.calls).toEqual([
        [
          PATH,
          PDF,
          { contentType: "application/pdf", cacheControl: "0", upsert: false },
        ],
      ]);
      upload.mockResolvedValue({ error: { statusCode: "409" } });
      expect(await files.create(PATH, PDF)).toBe(false);
    });

    it("is read back as its bytes; an error is no file, whatever came with it", async () => {
      const download = vi.fn<ReceiptBucket["download"]>(async () => ({
        data: new Blob([PDF]),
        error: null,
      }));
      const files = receiptFilesIn({ upload: vi.fn(), download });
      expect(await files.read(PATH)).toEqual(PDF);
      expect(download.mock.calls).toEqual([[PATH]]);
      download.mockResolvedValue({
        data: new Blob([PDF]),
        error: { statusCode: "500" },
      });
      expect(await files.read(PATH)).toBeNull();
      download.mockResolvedValue({ data: null, error: null });
      expect(await files.read(PATH)).toBeNull();
    });

    it("neither call is waited for beyond its limit: the worker and the download both go on without the file", async () => {
      vi.useFakeTimers();
      const never = () => new Promise<never>(() => undefined);
      const files = receiptFilesIn({ upload: never, download: never });
      const ended = vi.fn();
      const both = Promise.all([
        keepReceipt(ORDER_ID, 1, PDF, files),
        readReceipt(RECORDED, files),
      ]).finally(ended);
      await vi.advanceTimersByTimeAsync(STORAGE_TIMEOUT_MS - 1);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await both).toEqual([null, null]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("reading and downloading", () => {
  const STORED: ReceiptViewRow = {
    receipt: FACTS,
    document: {
      state: "stored",
      object_path: `orders/${ORDER_ID}/receipt-v1.pdf`,
      sha256: sha(PDF),
      byte_size: PDF.byteLength,
    },
  };

  it("a token is looked up by its hash; one of another shape costs no read", async () => {
    const receiptView = vi.fn<WorkStore["receiptView"]>(async () => ({
      ok: true,
      value: STORED,
    }));
    const store = () => ({ receiptView }) as unknown as WorkStore;
    expect(await readOrderReceipt(TOKEN, store)).toMatchObject({
      status: "ok",
    });
    expect(receiptView.mock.calls).toEqual([[TOKEN_HASH]]);
    for (const bad of ["short", `${TOKEN}a`, null, { a: 1 }])
      expect(await readOrderReceipt(bad, store)).toEqual({
        status: "not_found",
      });
    expect(receiptView).toHaveBeenCalledTimes(1);
    expect(await readOrderReceipt(TOKEN, () => null)).toEqual({
      status: "unavailable",
    });
  });

  const deps = (
    read: Awaited<ReturnType<DownloadDependencies["read"]>>,
    bytes: Uint8Array | null = PDF,
  ) => ({
    read: async () => read,
    file: vi.fn(async () => bytes),
    report: vi.fn(),
  });
  const PRIVATE = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
  };

  it("allowed: the recorded file, as a private download", async () => {
    const response = await downloadReceipt(
      TOKEN,
      deps({ status: "ok", row: STORED }),
    );
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      ...PRIVATE,
      "content-type": "application/pdf",
      "content-disposition":
        'attachment; filename="Aalishaan-AS-1001-receipt.pdf"',
    });
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PDF);
  });

  it.each<[string, ReceiptViewRow]>([
    ["not confirmed", { receipt: null, document: { state: "missing" } }],
    ["still being made", { receipt: FACTS, document: { state: "waiting" } }],
    ["not made", { receipt: FACTS, document: { state: "missing" } }],
  ])(
    "denied: an order whose file is %s goes back to its page",
    async (_l, row) => {
      const d = deps({ status: "ok", row });
      const response = await downloadReceipt(TOKEN, d);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(`/order/${TOKEN}`);
      expect(d.file).not.toHaveBeenCalled();
    },
  );

  it("denied: an unknown link is 404; an unread order or a changed file is 503, and no report names the token", async () => {
    const missing = await downloadReceipt(TOKEN, deps({ status: "not_found" }));
    expect(missing.status).toBe(404);
    const down = deps({ status: "unavailable" });
    expect((await downloadReceipt(TOKEN, down)).status).toBe(503);
    const changed = deps({ status: "ok", row: STORED }, null);
    const response = await downloadReceipt(TOKEN, changed);
    expect(response.status).toBe(503);
    expect(Object.fromEntries(response.headers)).toMatchObject(PRIVATE);
    expect(await response.text()).not.toContain("orders/");
    for (const d of [down, changed])
      expect(JSON.stringify(d.report.mock.calls)).not.toContain(TOKEN);
  });

  describe("the page's question whether the PDF is there yet", () => {
    afterEach(() => {
      vi.mocked(privilegedWorkStore).mockReset().mockReturnValue(null);
    });
    const answered = (view: Awaited<ReturnType<WorkStore["receiptView"]>>) => {
      const receiptView = vi.fn<WorkStore["receiptView"]>(async () => view);
      vi.mocked(privilegedWorkStore).mockReturnValue({
        receiptView,
      } as unknown as WorkStore);
      return receiptView;
    };

    it("allowed: the order's own token is answered with one word, and never with the file's place", async () => {
      const receiptView = answered({ ok: true, value: STORED });
      expect(await receiptDocumentAction(TOKEN)).toBe("stored");
      expect(receiptView.mock.calls).toEqual([[TOKEN_HASH]]);
      for (const state of ["waiting", "missing"] as const) {
        answered({ ok: true, value: { receipt: FACTS, document: { state } } });
        expect(await receiptDocumentAction(TOKEN)).toBe(state);
      }
    });

    it("denied: anything but a token of its shape reads nothing", async () => {
      const receiptView = answered({ ok: true, value: STORED });
      for (const bad of ["short", `${TOKEN}a`, null, undefined, [TOKEN], {}])
        expect(await receiptDocumentAction(bad)).toBeNull();
      expect(receiptView).not.toHaveBeenCalled();
    });

    it("denied: an unknown order, one that is not confirmed and a read that failed say nothing", async () => {
      answered({ ok: true, value: null });
      expect(await receiptDocumentAction(TOKEN)).toBeNull();
      answered({
        ok: true,
        value: { receipt: null, document: { state: "missing" } },
      });
      expect(await receiptDocumentAction(TOKEN)).toBeNull();
      answered({ ok: false, refusal: "unavailable" });
      expect(await receiptDocumentAction(TOKEN)).toBeNull();
      vi.mocked(privilegedWorkStore).mockImplementation(() => {
        throw new Error("not configured");
      });
      expect(await receiptDocumentAction(TOKEN)).toBeNull();
    });
  });
});

describe("how long the page asks for the PDF", () => {
  type Answer = ReceiptDocumentState | null | Error;
  async function poll(answers: Answer[], leaveAfter = Infinity) {
    const waits: number[] = [];
    let asked = 0;
    const end = await runDocumentPoll({
      ask: async () => {
        const answer = answers[asked] ?? null;
        asked += 1;
        if (answer instanceof Error) throw answer;
        return answer;
      },
      cancelled: () => waits.length > leaveAfter,
      pause: async (milliseconds) => {
        waits.push(milliseconds);
      },
    });
    return { end, asked, waits };
  }

  it("a question that failed or said nothing is asked again; the file's arrival ends them", async () => {
    expect(
      await poll(["waiting", new Error("offline"), null, "stored", "missing"]),
    ).toEqual({
      end: "stored",
      asked: 4,
      waits: [15_000, 30_000, 60_000, 120_000],
    });
  });

  it("a file that will not come ends them at once", async () => {
    expect(await poll(["missing"])).toMatchObject({ end: "missing", asked: 1 });
  });

  it("they run out: six in all, in under twelve minutes", async () => {
    const run = await poll([]);
    expect(run).toEqual({
      end: "exhausted",
      asked: 6,
      waits: [...DOCUMENT_POLL_DELAYS_MS],
    });
    expect(run.waits.reduce((sum, wait) => sum + wait)).toBe(705_000);
  });

  it("nothing more is asked, and no answer counts, once the page was left", async () => {
    expect(await poll([], 2)).toMatchObject({ end: "cancelled", asked: 2 });
    let left = false;
    const end = await runDocumentPoll({
      ask: async () => {
        left = true;
        return "stored";
      },
      cancelled: () => left,
      pause: async () => undefined,
    });
    expect(end).toBe("cancelled");
  });
});
