import { downloadReceipt } from "@/lib/server/receipts/read";

// GET /order/[token]/receipt — the order's receipt PDF (S1.8; src/lib/server/receipts/read.ts). The link is the only
// authority. src/proxy.ts has already answered an unknown link with the designed 404. Reading changes nothing.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ token: string }> },
): Promise<Response> {
  const { token } = await params;
  return downloadReceipt(token);
}
