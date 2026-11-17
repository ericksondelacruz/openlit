/**
 * @jest-environment node
 */
const mockRow = { id: "scanner:abc", projectId: "proj-1", secretRef: "secret-1", metadata: "{}" };
const mockUpsert = jest.fn();
const mockSecret = jest.fn();

jest.mock("@/lib/platform/connectors/scanner/crud", () => ({
	getScannerConnector: jest.fn(async () => ({ ...mockRow })),
}));
jest.mock("@/lib/platform/connectors/scanner/enrich-runs", () => ({
	...jest.requireActual("@/lib/platform/connectors/scanner/enrich-runs"),
	upsertScannerEnrichRun: (...args: unknown[]) => mockUpsert(...args),
}));
jest.mock("@/lib/platform/connectors/datasource/http/secret", () => ({
	resolveSourceSecret: (...args: unknown[]) => mockSecret(...args),
}));

import {
	createScannerEnrichPr,
	enrichPrDefaults,
	getScannerEnrichPr,
} from "@/lib/platform/connectors/scanner/enrich-pr";
import { unifiedLineDiff } from "@/lib/platform/connectors/scanner/enrich-result";
import { ScannerPrConflictError } from "@/lib/platform/connectors/scanner/github-pr";
import type { ScannerEnrichRun } from "@/lib/platform/connectors/scanner/types";
import {
	SCANNER_ENRICH_PR_BODY,
	SCANNER_PR_ACCESS_NO_TOKEN,
	SCANNER_PR_ALREADY_OPEN,
	SCANNER_PR_DIFF_STALE,
	SCANNER_PR_IN_PROGRESS,
	SCANNER_PR_PATH_INVALID,
	SCANNER_PR_RUN_NOT_READY,
} from "@/constants/messages/en";

const TOKEN = "ghp_connector_token";
const COMMIT = "826b268f0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f";
const PUSHED = "3333333333333333333333333333333333333333";
const PATH = "research-agent/research_agent/agent.py";
const ORIGINAL = 'agents = {\n    "data-analyst": AgentDefinition(\n        tools=["Glob", "Read", "Bash", "Write"],\n    ),\n}\n';
const PATCHED = ORIGINAL.replace('"Bash", ', "");

const RUN: ScannerEnrichRun = {
	id: "enrich:5b0c1e9e-7d1f-4a43-9a51-0d8f0c1b2e3a",
	status: "succeeded",
	jobId: "job:abee6854-450a-445d-98a9-8ed0076c05b7",
	alertNumber: 4,
	findingKey: "CSDK-101|research-agent/research_agent/agent.py|data-analyst|agent",
	ruleId: "CSDK-101",
	path: PATH,
	line: 66,
	endLine: 77,
	target: "https://github.com/anthropics/claude-agent-sdk-demos",
	commitSha: COMMIT,
	provider: "anthropic",
	attempts: 1,
	attempt: 1,
	recheck: true,
	resolved: true,
	newFindings: 0,
	steps: [],
	explanation: "Removed Bash from the data-analyst tools.",
	fixSummary: "Remove Bash from the data-analyst tools\nso it cannot run shell commands",
	diff: unifiedLineDiff(PATH, ORIGINAL, PATCHED),
	startedAt: "2026-11-17T00:00:00.000Z",
};

type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };
type Call = { method: string; path: string; body?: Record<string, unknown> };
let routes: Record<string, Reply>;
let calls: Call[];

function reply(spec: Reply) {
	const status = spec.status ?? 200;
	const text = spec.raw ?? (spec.body === undefined ? "" : JSON.stringify(spec.body));
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name: string) => spec.headers?.[name.toLowerCase()] ?? null },
		text: async () => text,
		json: async () => JSON.parse(text),
		arrayBuffer: async () => {
			const bytes = Buffer.from(text);
			return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		},
	};
}

const REPO_PATH = "/repos/anthropics/claude-agent-sdk-demos";

function withRuns(...runs: ScannerEnrichRun[]) {
	mockRow.metadata = JSON.stringify({ enrichRuns: runs });
}

beforeEach(() => {
	process.env.OPENLIT_GITHUB_API_URL = "http://gh.test";
	mockUpsert.mockReset();
	mockSecret.mockReset();
	mockSecret.mockResolvedValue({ raw: "", credentials: { githubToken: TOKEN } });
	withRuns(RUN);
	calls = [];
	routes = {
		[`GET ${REPO_PATH}`]: {
			body: { permissions: { push: true }, default_branch: "main", private: false },
			headers: { "x-oauth-scopes": "repo" },
		},
		[`GET ${REPO_PATH}/contents/${PATH}?ref=${COMMIT}`]: { raw: ORIGINAL },
		[`POST ${REPO_PATH}/git/refs`]: { status: 201, body: {} },
		[`PUT ${REPO_PATH}/contents/${PATH}`]: { body: { commit: { sha: PUSHED } } },
		[`POST ${REPO_PATH}/pulls`]: {
			status: 201,
			body: { number: 43, html_url: "https://github.com/anthropics/claude-agent-sdk-demos/pull/43" },
		},
		[`DELETE ${REPO_PATH}/git/refs/heads/trustabl/enrich-csdk-101-agent-py-66`]: { status: 204 },
	};
	global.fetch = jest.fn(async (input: unknown, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = (init?.method || "GET").toUpperCase();
		const path = `${url.pathname}${url.search}`;
		calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
		const route = routes[`${method} ${path}`];
		return reply(route || { status: 404, body: { message: "Not Found" } });
	}) as unknown as typeof fetch;
});

afterAll(() => {
	delete process.env.OPENLIT_GITHUB_API_URL;
});

const input = { branch: "trustabl/enrich-csdk-101-agent-py-66", title: "fix(research-agent): x", draft: true };

describe("enrichPrDefaults", () => {
	it("builds branch, title and base from the run", () => {
		expect(enrichPrDefaults({ ...RUN, baseRef: undefined }, "main")).toEqual({
			baseBranch: "main",
			branch: "trustabl/enrich-csdk-101-agent-py-66",
			title: "fix(research-agent): Remove Bash from the data-analyst tools",
		});
	});

	it("falls back to 'resolve RULE in file', cuts the title to 72 characters, and has no scope for a root file", () => {
		expect(enrichPrDefaults({ ...RUN, path: "agent.py", fixSummary: undefined }, "main").title).toBe(
			"fix: resolve CSDK-101 in agent.py"
		);
		const long = enrichPrDefaults({ ...RUN, fixSummary: "x".repeat(200) }, "main").title;
		expect(long).toHaveLength(72);
		expect(long.startsWith("fix(research-agent): xxx")).toBe(true);
	});

	it("prefers the run's base ref and falls back to main", () => {
		expect(enrichPrDefaults({ ...RUN, baseRef: "develop" }, "main").baseBranch).toBe("develop");
		expect(enrichPrDefaults({ ...RUN, baseRef: undefined }).baseBranch).toBe("main");
	});
});

describe("getScannerEnrichPr", () => {
	it("returns access and defaults when the run has no pull request", async () => {
		const info = await getScannerEnrichPr(mockRow.id, RUN.id);
		expect(info.access).toMatchObject({ status: "ok", defaultBranch: "main" });
		expect(info.defaults).toEqual(enrichPrDefaults(RUN, "main"));
		expect(info.pullRequest).toBeUndefined();
	});

	it("returns the stored pull request and its live status", async () => {
		const pullRequest = {
			number: 43,
			url: "https://github.com/x/y/pull/43",
			repo: "anthropics/claude-agent-sdk-demos",
			base: "main",
			branch: input.branch,
			path: PATH,
			draft: true,
			headSha: PUSHED,
			openedAt: "2026-11-17T00:00:00.000Z",
		};
		withRuns({ ...RUN, pullRequest });
		routes[`GET ${REPO_PATH}/pulls/43`] = {
			body: { state: "open", merged_at: null, draft: true, head: { sha: PUSHED } },
		};
		routes[`GET ${REPO_PATH}/commits/${PUSHED}/check-runs?per_page=100`] = {
			body: { total_count: 2, check_runs: [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "success" }] },
		};
		const info = await getScannerEnrichPr(mockRow.id, RUN.id);
		expect(info).toEqual({
			pullRequest,
			status: { state: "open", draft: true, checks: { total: 2, passed: 2, failed: 0, pending: 0 } },
		});

		delete routes[`GET ${REPO_PATH}/pulls/43`];
		await expect(getScannerEnrichPr(mockRow.id, RUN.id)).resolves.toEqual({ pullRequest });
	});
});

describe("createScannerEnrichPr", () => {
	it("applies the reviewed diff to the file at commitSha and branches from commitSha", async () => {
		const pr = await createScannerEnrichPr(mockRow.id, RUN.id, input);
		const ref = calls.find((call) => call.method === "POST" && call.path.endsWith("/git/refs"));
		expect(ref?.body).toEqual({ ref: `refs/heads/${input.branch}`, sha: COMMIT });
		const put = calls.find((call) => call.method === "PUT");
		expect(Buffer.from(String(put?.body?.content), "base64").toString("utf8")).toBe(PATCHED);
		expect(put?.body?.message).toBe(input.title);
		const pull = calls.find((call) => call.path.endsWith("/pulls"));
		expect(pull?.body).toEqual({
			title: input.title,
			head: input.branch,
			base: "main",
			draft: true,
			body: SCANNER_ENRICH_PR_BODY({
				ruleId: "CSDK-101",
				location: `${PATH}:66-77`,
				explanation: RUN.explanation,
				recheck: true,
				resolved: true,
				newFindings: 0,
			}),
		});
		expect(pr).toMatchObject({ number: 43, branch: input.branch, base: "main", path: PATH, headSha: PUSHED });
		expect(mockUpsert).toHaveBeenCalledWith(mockRow.id, expect.objectContaining({ id: RUN.id, pullRequest: pr }));
	});

	it("refuses with SCANNER_PR_DIFF_STALE when the file no longer matches, writing nothing", async () => {
		routes[`GET ${REPO_PATH}/contents/${PATH}?ref=${COMMIT}`] = { raw: ORIGINAL.replace("Glob", "Grep") };
		const error = await createScannerEnrichPr(mockRow.id, RUN.id, input).catch((err: unknown) => err);
		expect(error).toBeInstanceOf(ScannerPrConflictError);
		expect((error as Error).message).toBe(SCANNER_PR_DIFF_STALE);
		expect(calls.some((call) => call.method !== "GET")).toBe(false);
		expect(mockUpsert).not.toHaveBeenCalled();
	});

	it("refuses with SCANNER_PR_DIFF_STALE when the file is gone", async () => {
		delete routes[`GET ${REPO_PATH}/contents/${PATH}?ref=${COMMIT}`];
		await expect(createScannerEnrichPr(mockRow.id, RUN.id, input)).rejects.toThrow(SCANNER_PR_DIFF_STALE);
		expect(calls.some((call) => call.method !== "GET")).toBe(false);
	});

	it("refuses a run that is not ready or already has a pull request", async () => {
		for (const run of [
			{ ...RUN, status: "failed" as const },
			{ ...RUN, diff: undefined },
			{ ...RUN, commitSha: undefined },
		]) {
			withRuns(run);
			const error = await createScannerEnrichPr(mockRow.id, RUN.id, input).catch((err: unknown) => err);
			expect(error).toBeInstanceOf(ScannerPrConflictError);
			expect((error as Error).message).toBe(SCANNER_PR_RUN_NOT_READY);
		}
		withRuns({ ...RUN, pullRequest: { number: 1 } as ScannerEnrichRun["pullRequest"] });
		await expect(createScannerEnrichPr(mockRow.id, RUN.id, input)).rejects.toThrow(SCANNER_PR_ALREADY_OPEN);
		expect(calls).toHaveLength(0);
	});

	it("refuses a second concurrent request for the same run and opens one pull request", async () => {
		const [first, second] = await Promise.allSettled([
			createScannerEnrichPr(mockRow.id, RUN.id, input),
			createScannerEnrichPr(mockRow.id, RUN.id, input),
		]);
		expect(first.status).toBe("fulfilled");
		expect(second).toMatchObject({ status: "rejected", reason: expect.any(ScannerPrConflictError) });
		expect((second as PromiseRejectedResult).reason.message).toBe(SCANNER_PR_IN_PROGRESS);
		expect(calls.filter((call) => call.path.endsWith("/pulls"))).toHaveLength(1);
	});

	it("stops when the connector has no token, writing nothing", async () => {
		mockSecret.mockResolvedValue({ raw: "", credentials: {} });
		await expect(createScannerEnrichPr(mockRow.id, RUN.id, input)).rejects.toThrow(SCANNER_PR_ACCESS_NO_TOKEN);
		expect(calls).toHaveLength(0);
	});
});

describe("createScannerEnrichPr file paths", () => {
	const encode = (path: string) => path.split("/").map(encodeURIComponent).join("/");

	it("opens a pull request for a file whose path has brackets, groups, @ and spaces", async () => {
		const path = "app/[id]/(marketing)/@modal/my page.tsx";
		withRuns({ ...RUN, path, diff: unifiedLineDiff(path, ORIGINAL, PATCHED) });
		routes[`GET ${REPO_PATH}/contents/${encode(path)}?ref=${COMMIT}`] = { raw: ORIGINAL };
		routes[`PUT ${REPO_PATH}/contents/${encode(path)}`] = { body: { commit: { sha: PUSHED } } };
		const pr = await createScannerEnrichPr(mockRow.id, RUN.id, input);
		expect(pr).toMatchObject({ number: 43, path });
		const put = calls.find((call) => call.method === "PUT");
		expect(Buffer.from(String(put?.body?.content), "base64").toString("utf8")).toBe(PATCHED);
	});

	it.each(["../outside.py", "a/./b.py", "/etc/passwd", "a\\b.py", "a/\u0001b.py"])(
		"refuses the diff path %j, writing nothing",
		async (path) => {
			withRuns({ ...RUN, diff: unifiedLineDiff(path, ORIGINAL, PATCHED) });
			await expect(createScannerEnrichPr(mockRow.id, RUN.id, input)).rejects.toThrow(SCANNER_PR_PATH_INVALID);
			expect(calls.some((call) => call.method !== "GET")).toBe(false);
		}
	);
});
