import { withRequestObservability } from "../../../../lib/observability/http";
import { NextResponse } from "next/server";
import { checkReadiness } from "../../../../lib/health";
import { getLlmMockTarget } from "../../../../lib/analysis/loadTestTransport";
import { logError } from "../../../../lib/observability/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function GETHandler() {
  const readiness = await checkReadiness();
  if (!readiness.ok) {
    logError("health.readiness.failed", readiness.error, {
      status: 503,
      dependency: readiness.error.message.includes("configuration")
        ? "configuration"
        : "sqlite",
    });
    return NextResponse.json(
      { status: "unavailable", database: "error" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return NextResponse.json(
    { status: "ok", database: "ok", ...(getLlmMockTarget() && { analysisTransport: "llm-mock" }) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export const GET = withRequestObservability(GETHandler);
