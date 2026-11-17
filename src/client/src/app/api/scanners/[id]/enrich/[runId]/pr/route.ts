import { getCurrentUser } from "@/lib/session";
import { errorResponse } from "@/utils/api-response";
import { withScannerAccess, withScannerAudit } from "@/lib/access/scanner-route";
import { createScannerEnrichPr, getScannerEnrichPr } from "@/lib/platform/connectors/scanner/enrich-pr";
import { isScannerEnrichRunId } from "@/lib/platform/connectors/scanner/enrich-params";
import {
	normalizeScannerPrBranch,
	normalizeScannerPrDraft,
	normalizeScannerPrTitle,
	ScannerPrConflictError,
} from "@/lib/platform/connectors/scanner/github-pr";
import {
	SCANNER_ENRICH_RUN_ID_INVALID,
	SCANNER_INVALID_JSON,
	SCANNER_PR_FAILED,
	SCANNER_PR_STATUS_FAILED,
} from "@/constants/messages/en";

export const maxDuration = 60;

type RouteContext = { params: { id: string; runId: string } };

// Not `asaw`: it stringifies errors, and conflicts need their own status.
function prError(error: unknown, fallback: string) {
	return errorResponse(error, fallback, error instanceof ScannerPrConflictError ? 409 : 400);
}

async function GETHandler(_request: Request, { params }: RouteContext) {
	const user = await getCurrentUser();
	if (!user) return Response.json("Unauthorized", { status: 401 });
	if (!isScannerEnrichRunId(params.runId)) {
		return Response.json({ err: SCANNER_ENRICH_RUN_ID_INVALID }, { status: 400 });
	}
	try {
		return Response.json(await getScannerEnrichPr(params.id, params.runId));
	} catch (error) {
		return prError(error, SCANNER_PR_STATUS_FAILED);
	}
}

async function POSTHandler(request: Request, { params }: RouteContext) {
	const user = await getCurrentUser();
	if (!user) return Response.json("Unauthorized", { status: 401 });
	if (!isScannerEnrichRunId(params.runId)) {
		return Response.json({ err: SCANNER_ENRICH_RUN_ID_INVALID }, { status: 400 });
	}
	let body: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(await request.text());
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
		body = parsed as Record<string, unknown>;
	} catch {
		return Response.json({ err: SCANNER_INVALID_JSON }, { status: 400 });
	}
	try {
		const pullRequest = await createScannerEnrichPr(params.id, params.runId, {
			branch: normalizeScannerPrBranch(body.branch),
			title: normalizeScannerPrTitle(body.title),
			draft: normalizeScannerPrDraft(body.draft),
		});
		return Response.json({ pullRequest });
	} catch (error) {
		return prError(error, SCANNER_PR_FAILED);
	}
}

export const GET = withScannerAccess("read", GETHandler);
export const POST = withScannerAudit(withScannerAccess("pr", POSTHandler));
