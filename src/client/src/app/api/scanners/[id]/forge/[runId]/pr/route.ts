import { getCurrentUser } from "@/lib/session";
import { errorResponse } from "@/utils/api-response";
import { withScannerAccess, withScannerAudit } from "@/lib/access/scanner-route";
import {
	createScannerForgePr,
	getScannerForgePr,
	updateScannerForgePr,
} from "@/lib/platform/connectors/scanner/forge-pr";
import { isScannerForgeRunId } from "@/lib/platform/connectors/scanner/forge-runs";
import {
	normalizeScannerPrBody,
	normalizeScannerPrBranch,
	normalizeScannerPrDraft,
	normalizeScannerPrPath,
	normalizeScannerPrTitle,
	ScannerPrConflictError,
} from "@/lib/platform/connectors/scanner/github-pr";
import {
	SCANNER_FORGE_PR_UPDATE_FAILED,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_INVALID_JSON,
	SCANNER_PR_FAILED,
	SCANNER_PR_STATUS_FAILED,
} from "@/constants/messages/en";

// Update re-runs Forge (up to 2 minutes) before it commits.
export const maxDuration = 120;

type RouteContext = { params: { id: string; runId: string } };

// Not `asaw`: it stringifies errors, and conflicts need their own status.
function prError(error: unknown, fallback: string) {
	return errorResponse(error, fallback, error instanceof ScannerPrConflictError ? 409 : 400);
}

function invalidRunId() {
	return Response.json({ err: SCANNER_FORGE_RUN_ID_INVALID }, { status: 400 });
}

async function GETHandler(_request: Request, { params }: RouteContext) {
	const user = await getCurrentUser();
	if (!user) return Response.json("Unauthorized", { status: 401 });
	if (!isScannerForgeRunId(params.runId)) return invalidRunId();
	try {
		return Response.json(await getScannerForgePr(params.id, params.runId));
	} catch (error) {
		return prError(error, SCANNER_PR_STATUS_FAILED);
	}
}

async function POSTHandler(request: Request, { params }: RouteContext) {
	const user = await getCurrentUser();
	if (!user) return Response.json("Unauthorized", { status: 401 });
	if (!isScannerForgeRunId(params.runId)) return invalidRunId();
	let body: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(await request.text());
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
		body = parsed as Record<string, unknown>;
	} catch {
		return Response.json({ err: SCANNER_INVALID_JSON }, { status: 400 });
	}
	try {
		const pullRequest = await createScannerForgePr(params.id, params.runId, {
			baseBranch: normalizeScannerPrBranch(body.baseBranch),
			branch: normalizeScannerPrBranch(body.branch),
			path: normalizeScannerPrPath(body.path),
			title: normalizeScannerPrTitle(body.title),
			body: normalizeScannerPrBody(body.body),
			draft: normalizeScannerPrDraft(body.draft),
		});
		return Response.json({ pullRequest });
	} catch (error) {
		return prError(error, SCANNER_PR_FAILED);
	}
}

async function PUTHandler(_request: Request, { params }: RouteContext) {
	const user = await getCurrentUser();
	if (!user) return Response.json("Unauthorized", { status: 401 });
	if (!isScannerForgeRunId(params.runId)) return invalidRunId();
	try {
		return Response.json(await updateScannerForgePr(params.id, params.runId));
	} catch (error) {
		return prError(error, SCANNER_FORGE_PR_UPDATE_FAILED);
	}
}

export const GET = withScannerAccess("read", GETHandler);
export const POST = withScannerAudit(withScannerAccess("pr", POSTHandler));
export const PUT = withScannerAudit(withScannerAccess("pr", PUTHandler));
