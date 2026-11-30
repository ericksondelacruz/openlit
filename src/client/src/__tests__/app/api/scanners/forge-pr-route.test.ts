jest.mock("@/lib/session", () => ({
	getCurrentUser: jest.fn(),
}));
jest.mock("@/lib/platform/connectors/scanner/forge-pr", () => ({
	createScannerForgePr: jest.fn(),
	getScannerForgePr: jest.fn(),
	updateScannerForgePr: jest.fn(),
}));

import { GET, POST, PUT } from "@/app/api/scanners/[id]/forge/[runId]/pr/route";
import { getCurrentUser } from "@/lib/session";
import {
	createScannerForgePr,
	getScannerForgePr,
	updateScannerForgePr,
} from "@/lib/platform/connectors/scanner/forge-pr";
import { ScannerPrConflictError } from "@/lib/platform/connectors/scanner/github-pr";
import {
	SCANNER_FORGE_FAILED,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_INVALID_JSON,
	SCANNER_PR_ALREADY_OPEN,
	SCANNER_PR_BRANCH_INVALID,
	SCANNER_PR_BODY_INVALID,
	SCANNER_PR_DRAFT_INVALID,
	SCANNER_PR_NOT_OPEN,
	SCANNER_PR_PATH_INVALID,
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
const RUN_ID = "forge:5b0c1e9e-7d1f-4a43-9a51-0d8f0c1b2e3a";
const context = (runId = RUN_ID) => ({ params: { id: ID, runId } });
const post = (body: string) => ({ text: async () => body }) as unknown as Request;
const valid = {
	baseBranch: "main",
	branch: "trustabl/pre-coding-skill",
	path: ".claude/skills/trustabl-pre-coding/SKILL.md",
	title: "chore: add skill",
	body: "Adds the skill.",
	draft: false,
};

beforeEach(() => {
	jest.clearAllMocks();
	(getCurrentUser as jest.Mock).mockResolvedValue({ id: "user-1" });
});

describe("forge pull request route", () => {
	it("returns 401 without a user", async () => {
		(getCurrentUser as jest.Mock).mockResolvedValue(null);
		expect((await GET({} as Request, context())).status).toBe(401);
		expect((await POST(post(JSON.stringify(valid)), context())).status).toBe(401);
		expect((await PUT({} as Request, context())).status).toBe(401);
	});

	it("returns 400 for an invalid run id", async () => {
		const response = await GET({} as Request, context("forge:../x"));
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ err: SCANNER_FORGE_RUN_ID_INVALID });
		expect((await POST(post(JSON.stringify(valid)), context("bad"))).status).toBe(400);
		expect((await PUT({} as Request, context("bad"))).status).toBe(400);
	});

	it("returns 400 for a malformed body", async () => {
		const response = await POST(post("{nope"), context());
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ err: SCANNER_INVALID_JSON });
		expect((await POST(post("[1]"), context())).status).toBe(400);
	});

	it("returns 400 for an invalid branch, path, title, body or draft", async () => {
		for (const [body, message] of [
			[{ ...valid, branch: "a..b" }, SCANNER_PR_BRANCH_INVALID],
			[{ ...valid, baseBranch: "" }, SCANNER_PR_BRANCH_INVALID],
			[{ ...valid, path: "../x" }, SCANNER_PR_PATH_INVALID],
			[{ ...valid, path: "/etc/passwd" }, SCANNER_PR_PATH_INVALID],
			[{ ...valid, title: "  " }, SCANNER_PR_TITLE_INVALID],
			[{ ...valid, body: 7 }, SCANNER_PR_BODY_INVALID],
			[{ ...valid, draft: "yes" }, SCANNER_PR_DRAFT_INVALID],
		] as const) {
			const response = await POST(post(JSON.stringify(body)), context());
			expect(response.status).toBe(400);
			expect(await response.json()).toBe(message);
		}
		expect(createScannerForgePr).not.toHaveBeenCalled();
	});

	it("maps conflicts to 409 and other errors to 400", async () => {
		(createScannerForgePr as jest.Mock).mockRejectedValueOnce(new ScannerPrConflictError(SCANNER_PR_ALREADY_OPEN));
		const conflict = await POST(post(JSON.stringify(valid)), context());
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toBe(SCANNER_PR_ALREADY_OPEN);
		(createScannerForgePr as jest.Mock).mockRejectedValueOnce(new Error(SCANNER_PR_TOKEN_REJECTED));
		const rejected = await POST(post(JSON.stringify(valid)), context());
		expect(rejected.status).toBe(400);
		expect(await rejected.json()).toBe(SCANNER_PR_TOKEN_REJECTED);

		(updateScannerForgePr as jest.Mock).mockRejectedValueOnce(new ScannerPrConflictError(SCANNER_PR_NOT_OPEN));
		expect((await PUT({} as Request, context())).status).toBe(409);
		(updateScannerForgePr as jest.Mock).mockRejectedValueOnce(new Error(SCANNER_FORGE_FAILED));
		const failed = await PUT({} as Request, context());
		expect(failed.status).toBe(400);
		expect(await failed.json()).toBe(SCANNER_FORGE_FAILED);
	});

	it("opens the pull request with the normalized input", async () => {
		(createScannerForgePr as jest.Mock).mockResolvedValue({ number: 42 });
		const response = await POST(post(JSON.stringify({ ...valid, title: "  chore: add skill  " })), context());
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ pullRequest: { number: 42 } });
		expect(createScannerForgePr).toHaveBeenCalledWith(ID, RUN_ID, valid);
	});

	it("defaults an omitted body and draft", async () => {
		(createScannerForgePr as jest.Mock).mockResolvedValue({ number: 42 });
		const { body: _body, draft: _draft, ...rest } = valid;
		await POST(post(JSON.stringify(rest)), context());
		expect(createScannerForgePr).toHaveBeenCalledWith(ID, RUN_ID, { ...rest, body: "", draft: false });
	});

	it("updates the pull request and returns the new run", async () => {
		(updateScannerForgePr as jest.Mock).mockResolvedValue({ run: { id: "forge:2" }, pullRequest: { number: 42 } });
		const response = await PUT({} as Request, context());
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ run: { id: "forge:2" }, pullRequest: { number: 42 } });
		expect(updateScannerForgePr).toHaveBeenCalledWith(ID, RUN_ID);
	});

	it("returns the pull request info", async () => {
		(getScannerForgePr as jest.Mock).mockResolvedValue({ access: { status: "ok" } });
		const response = await GET({} as Request, context());
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ access: { status: "ok" } });
		expect(getScannerForgePr).toHaveBeenCalledWith(ID, RUN_ID);
	});
});
