import { handleJobsRun } from "@/lib/server/jobs/route";

// GET /api/jobs/run — the pending-work worker (S1.8; docs/TECH-ARCHITECTURE.md §3c; src/lib/server/jobs/route.ts):
// an exact bearer secret, then one bounded run. The other methods are exported only to reach the handler's own 405 —
// HEAD above all, which Next.js would otherwise answer by running GET — and OPTIONS for the proof that a Preview gives
// the trigger before it is sent a secret. Never cached or prerendered.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The platform ends a run here. A claim outlives it (120 s), so a task is never in two hands.
export const maxDuration = 60;

export function GET(request: Request): Promise<Response> {
  return handleJobsRun(request);
}

export function HEAD(request: Request): Promise<Response> {
  return handleJobsRun(request);
}

export function POST(request: Request): Promise<Response> {
  return handleJobsRun(request);
}

export function PUT(request: Request): Promise<Response> {
  return handleJobsRun(request);
}

export function PATCH(request: Request): Promise<Response> {
  return handleJobsRun(request);
}

export function DELETE(request: Request): Promise<Response> {
  return handleJobsRun(request);
}

export function OPTIONS(request: Request): Promise<Response> {
  return handleJobsRun(request);
}
