jest.mock("@/lib/session", () => ({
	getCurrentUser: jest.fn(),
}));
jest.mock("@/lib/platform/connectors/scanner/enrich-pr", () => ({
	createScannerEnrichPr: jest.fn(),
	getScannerEnrichPr: jest.fn(),
}));

import { GET, POST } from "@/app/api/scanners/[id]/enrich/[runId]/pr/route";
import { getCurrentUser } from "@/lib/session";
import { createScannerEnrichPr, getScannerEnrichPr } from "@/lib/platform/connectors/scanner/enrich-pr";
import { ScannerPrConflictError } from "@/lib/platform/connectors/scanner/github-pr";
import {
	SCANNER_ENRICH_RUN_ID_INVALID,
	SCANNER_INVALID_JSON,
	SCANNER_PR_ALREADY_OPEN,
	SCANNER_PR_BRANCH_INVALID,
	SCANNER_PR_DRAFT_INVALID,
	SCANNER_PR_TITLE_INVALID,
	SCANNER_PR_TOKEN_REJECTED,
} from "@/constants/messages/en";

(globalThis as unknown as { Response: { json: unknown } }).Response = {
	json: (body: unknown, init?: ResponseInit) => ({
		status: init?.status ?? 200,
		json: async () => body,
	}),
};

const ID = "scanner:abc";
const RUN_ID = "enrich:5b0c1e9e-7d1f-4a43-9a51-0d8f0c1b2e3a";
const context = (runId = RUN_ID) => ({ params: { id: ID, runId } });
const post = (body: string) => ({ text: async () => body }) as unknown as Request;
const valid = { branch: "trustabl/enrich-csdk-101-agent-py-66", title: "fix: x", draft: true };

beforeEach(() => {
	jest.clearAllMocks();
	(getCurrentUser as jest.Mock).mockResolvedValue({ id: "user-1" });
});

describe("enrich pull request route", () => {
	it("returns 401 without a user", async () => {
		(getCurrentUser as jest.Mock).mockResolvedValue(null);
		expect((await GET({} as Request, context())).status).toBe(401);
		expect((await POST(post(JSON.stringify(valid)), context())).status).toBe(401);
	});

	it("returns 400 for an invalid run id", async () => {
		const response = await GET({} as Request, context("enrich:../x"));
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ err: SCANNER_ENRICH_RUN_ID_INVALID });
		expect((await POST(post(JSON.stringify(valid)), context("bad"))).status).toBe(400);
	});

	it("returns 400 for a malformed body", async () => {
		const response = await POST(post("{nope"), context());
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ err: SCANNER_INVALID_JSON });
		expect((await POST(post("[1]"), context())).status).toBe(400);
	});

	it("returns 400 for an invalid branch, title or draft", async () => {
		for (const [body, message] of [
			[{ ...valid, branch: "a..b" }, SCANNER_PR_BRANCH_INVALID],
			[{ ...valid, title: "  " }, SCANNER_PR_TITLE_INVALID],
			[{ ...valid, draft: "yes" }, SCANNER_PR_DRAFT_INVALID],
		] as const) {
			const response = await POST(post(JSON.stringify(body)), context());
			expect(response.status).toBe(400);
			expect(await response.json()).toBe(message);
		}
		expect(createScannerEnrichPr).not.toHaveBeenCalled();
	});

	it("maps conflicts to 409 and other errors to 400", async () => {
		(createScannerEnrichPr as jest.Mock).mockRejectedValueOnce(new ScannerPrConflictError(SCANNER_PR_ALREADY_OPEN));
		const conflict = await POST(post(JSON.stringify(valid)), context());
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toBe(SCANNER_PR_ALREADY_OPEN);

		(createScannerEnrichPr as jest.Mock).mockRejectedValueOnce(new Error(SCANNER_PR_TOKEN_REJECTED));
		const rejected = await POST(post(JSON.stringify(valid)), context());
		expect(rejected.status).toBe(400);
		expect(await rejected.json()).toBe(SCANNER_PR_TOKEN_REJECTED);
	});

	it("opens the pull request with the normalized input", async () => {
		(createScannerEnrichPr as jest.Mock).mockResolvedValue({ number: 43 });
		const response = await POST(post(JSON.stringify({ ...valid, title: "  fix: x  " })), context());
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ pullRequest: { number: 43 } });
		expect(createScannerEnrichPr).toHaveBeenCalledWith(ID, RUN_ID, valid);
	});

	it("returns the pull request info", async () => {
		(getScannerEnrichPr as jest.Mock).mockResolvedValue({ access: { status: "ok" } });
		const response = await GET({} as Request, context());
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ access: { status: "ok" } });
		expect(getScannerEnrichPr).toHaveBeenCalledWith(ID, RUN_ID);
	});
});
