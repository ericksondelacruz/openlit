/**
 * @jest-environment node
 */
const mockRow = { id: "scanner:abc", projectId: "proj-1", secretRef: "secret-1", metadata: "{}" };
const mockUpdateRun = jest.fn();
const mockSecret = jest.fn();
const mockRunForge = jest.fn();

jest.mock("@/lib/platform/connectors/scanner/crud", () => ({
	getScannerConnector: jest.fn(async () => ({ ...mockRow })),
}));
jest.mock("@/lib/platform/connectors/scanner/forge-runs", () => ({
	...jest.requireActual("@/lib/platform/connectors/scanner/forge-runs"),
	updateScannerForgeRun: (...args: unknown[]) => mockUpdateRun(...args),
}));
jest.mock("@/lib/platform/connectors/scanner/forge-crud", () => ({
	runScannerForge: (...args: unknown[]) => mockRunForge(...args),
}));
jest.mock("@/lib/platform/connectors/datasource/http/secret", () => ({
	resolveSourceSecret: (...args: unknown[]) => mockSecret(...args),
}));

import {
	createScannerForgePr,
	forgePrDefaults,
	getScannerForgePr,
	updateScannerForgePr,
} from "@/lib/platform/connectors/scanner/forge-pr";
import { gitBlobSha, ScannerPrConflictError } from "@/lib/platform/connectors/scanner/github-pr";
import type { ScannerPullRequest } from "@/lib/platform/connectors/scanner/github-pr";
import type { ScannerForgeRun } from "@/lib/platform/connectors/scanner/types";
import {
	SCANNER_FORGE_FAILED,
	SCANNER_FORGE_PR_BODY,
	SCANNER_FORGE_PR_DEFAULT_BRANCH,
	SCANNER_FORGE_PR_DEFAULT_PATH,
	SCANNER_FORGE_PR_EXISTS,
	SCANNER_FORGE_PR_TITLE,
	SCANNER_FORGE_PR_UPDATE_MESSAGE,
	SCANNER_PR_ACCESS_NO_TOKEN,
	SCANNER_PR_ALREADY_OPEN,
	SCANNER_PR_IN_PROGRESS,
	SCANNER_PR_NOT_OPEN,
	SCANNER_PR_RUN_NOT_READY,
	SCANNER_PR_SAME_BRANCH,
} from "@/constants/messages/en";

const TOKEN = "ghp_connector_token";
const MAIN = "826b268f0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f";
const PUSHED = "3333333333333333333333333333333333333333";
const UPDATED = "4444444444444444444444444444444444444444";
const PATH = SCANNER_FORGE_PR_DEFAULT_PATH;
const REPO_PATH = "/repos/anthropics/claude-agent-sdk-demos";

const RUN: ScannerForgeRun = {
	id: "forge:1",
	status: "succeeded",
	target: "https://github.com/anthropics/claude-agent-sdk-demos",
	policies: ["claude_sdk", "mcp"],
	policySource: { kind: "analyzer", jobId: "job:1", scannedAt: "2026-11-09T10:45:45.000Z" },
	rulesRef: "v3",
	fileName: "SKILL.md",
	extras: { verbose: true },
	startedAt: "2026-11-10T11:32:08.000Z",
	finishedAt: "2026-11-10T11:32:10.000Z",
	summary: {
		name: "trustabl-pre-coding",
		stamp: { generated: "2026-11-10T11:32:09Z", rulesSha: "b41c2e9f00", schema: "1.2" },
		ruleCount: 12,
		severityCounts: { critical: 1, high: 4, medium: 6, low: 1 },
		sections: [],
		lineCount: 100,
		byteLength: 4000,
	},
	content: "# Trustabl pre-coding skill\n",
};

const PR: ScannerPullRequest = {
	number: 42,
	url: "https://github.com/anthropics/claude-agent-sdk-demos/pull/42",
	repo: "anthropics/claude-agent-sdk-demos",
	base: "main",
	branch: SCANNER_FORGE_PR_DEFAULT_BRANCH,
	path: PATH,
	draft: false,
	headSha: PUSHED,
	openedAt: "2026-11-10T12:00:00.000Z",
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

function withRuns(...runs: ScannerForgeRun[]) {
	mockRow.metadata = JSON.stringify({ forgeRuns: runs });
}

function writes(): Call[] {
	return calls.filter((call) => call.method !== "GET");
}

beforeEach(() => {
	process.env.OPENLIT_GITHUB_API_URL = "http://gh.test";
	mockUpdateRun.mockReset();
	mockRunForge.mockReset();
	mockSecret.mockReset();
	mockSecret.mockResolvedValue({ raw: "", credentials: { githubToken: TOKEN } });
	withRuns(RUN);
	calls = [];
	routes = {
		[`GET ${REPO_PATH}`]: {
			body: { permissions: { push: true }, default_branch: "main", private: false },
			headers: { "x-oauth-scopes": "repo" },
		},
		[`GET ${REPO_PATH}/commits/main`]: { raw: MAIN },
		[`POST ${REPO_PATH}/git/refs`]: { status: 201, body: {} },
		[`PUT ${REPO_PATH}/contents/${PATH}`]: { body: { commit: { sha: PUSHED } } },
		[`POST ${REPO_PATH}/pulls`]: {
			status: 201,
			body: { number: 42, html_url: PR.url },
		},
		[`DELETE ${REPO_PATH}/git/refs/heads/${SCANNER_FORGE_PR_DEFAULT_BRANCH}`]: { status: 204 },
		[`GET ${REPO_PATH}/pulls/42`]: { body: { state: "open", merged_at: null, draft: false, head: { sha: PUSHED } } },
		[`GET ${REPO_PATH}/commits/${PUSHED}/check-runs?per_page=100`]: {
			body: { total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] },
		},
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

const input = {
	baseBranch: "main",
	branch: SCANNER_FORGE_PR_DEFAULT_BRANCH,
	path: PATH,
	title: "chore: add skill",
	body: "Adds the skill.",
	draft: false,
};

describe("forgePrDefaults", () => {
	it("uses the default branch, the skill branch and path, the policy title and a body with counts and stamp", () => {
		const defaults = forgePrDefaults(RUN, "develop");
		expect(defaults).toEqual({
			baseBranch: "develop",
			branch: "trustabl/pre-coding-skill",
			path: ".claude/skills/trustabl-pre-coding/SKILL.md",
			title: "chore: add Trustabl pre-coding skill for claude_sdk and mcp",
			body: SCANNER_FORGE_PR_BODY({
				policies: ["claude_sdk", "mcp"],
				ruleCount: 12,
				high: 5,
				medium: 6,
				low: 1,
				rulesSha: "b41c2e9",
				schema: "1.2",
				generatedAt: "2026-11-10T11:32:10.000Z",
			}),
		});
		expect(defaults.title).toBe(SCANNER_FORGE_PR_TITLE(["claude_sdk", "mcp"]));
		expect(defaults.body).toContain("12 rules (5 high, 6 medium, 1 low)");
		expect(defaults.body).toContain("Rules b41c2e9 · schema 1.2");
	});

	it("falls back to main and leaves out the rules line without a stamp", () => {
		const defaults = forgePrDefaults({ ...RUN, summary: undefined });
		expect(defaults.baseBranch).toBe("main");
		expect(defaults.body).toContain("0 rules (0 high, 0 medium, 0 low)");
		expect(defaults.body).not.toContain("Rules ");
	});
});

describe("getScannerForgePr", () => {
	it("returns access and defaults when the run has no pull request", async () => {
		const info = await getScannerForgePr("scanner:abc", RUN.id);
		expect(info.access?.status).toBe("ok");
		expect(info.defaults?.branch).toBe(SCANNER_FORGE_PR_DEFAULT_BRANCH);
		expect(info.pullRequest).toBeUndefined();
	});

	it("returns the pull request with its live status", async () => {
		withRuns({ ...RUN, pullRequest: PR });
		const info = await getScannerForgePr("scanner:abc", RUN.id);
		expect(info.pullRequest).toEqual(PR);
		expect(info.status).toEqual({
			state: "open",
			draft: false,
			checks: { total: 1, passed: 1, failed: 0, pending: 0 },
		});
	});

	it("returns the stored pull request without status when GitHub fails", async () => {
		withRuns({ ...RUN, pullRequest: PR });
		routes[`GET ${REPO_PATH}/pulls/42`] = { status: 502 };
		const info = await getScannerForgePr("scanner:abc", RUN.id);
		expect(info).toEqual({ pullRequest: PR });
	});

	it("reports an open pull request held by an older run of the same repository", async () => {
		withRuns({ ...RUN, id: "forge:3" }, { ...RUN, pullRequest: PR });
		const info = await getScannerForgePr("scanner:abc", "forge:3");
		expect(info.pullRequest).toBeUndefined();
		expect(info.existing).toEqual({ runId: RUN.id, pullRequest: PR, status: expect.objectContaining({ state: "open" }) });
	});

	it("ignores a merged pull request held by another run", async () => {
		withRuns({ ...RUN, id: "forge:3" }, { ...RUN, pullRequest: PR });
		routes[`GET ${REPO_PATH}/pulls/42`] = { body: { state: "closed", merged_at: "2026-11-11T00:00:00Z" } };
		const info = await getScannerForgePr("scanner:abc", "forge:3");
		expect(info.existing).toBeUndefined();
		expect(info.defaults?.branch).toBe(SCANNER_FORGE_PR_DEFAULT_BRANCH);
	});
});

describe("createScannerForgePr", () => {
	it("branches from the base head, commits the skill, opens the PR and stores it on the run", async () => {
		const pr = await createScannerForgePr("scanner:abc", RUN.id, input);
		expect(calls.find((call) => call.method === "POST" && call.path.endsWith("/git/refs"))?.body).toEqual({
			ref: `refs/heads/${SCANNER_FORGE_PR_DEFAULT_BRANCH}`,
			sha: MAIN,
		});
		const put = calls.find((call) => call.method === "PUT");
		expect(Buffer.from(String(put?.body?.content), "base64").toString("utf8")).toBe(RUN.content);
		expect(put?.body?.message).toBe("chore: add skill");
		expect(put?.body).not.toHaveProperty("sha");
		expect(calls.find((call) => call.path.endsWith("/pulls"))?.body).toMatchObject({
			title: "chore: add skill",
			body: "Adds the skill.",
			head: SCANNER_FORGE_PR_DEFAULT_BRANCH,
			base: "main",
			draft: false,
		});
		expect(pr).toMatchObject({ number: 42, branch: SCANNER_FORGE_PR_DEFAULT_BRANCH, path: PATH, headSha: PUSHED });
		expect(mockUpdateRun).toHaveBeenCalledWith("scanner:abc", RUN.id, { pullRequest: pr });
	});

	it("carries the existing file's blob sha when the path exists on the base branch", async () => {
		routes[`GET ${REPO_PATH}/contents/${PATH}?ref=${MAIN}`] = { raw: "old skill\n" };
		await createScannerForgePr("scanner:abc", RUN.id, input);
		expect(calls.find((call) => call.method === "PUT")?.body?.sha).toBe(gitBlobSha(Buffer.from("old skill\n")));
	});

	it("uses the default body when none is given", async () => {
		await createScannerForgePr("scanner:abc", RUN.id, { ...input, body: "" });
		expect(calls.find((call) => call.path.endsWith("/pulls"))?.body?.body).toBe(forgePrDefaults(RUN, "main").body);
	});

	it("refuses runs that are not ready or already have a pull request, before any write", async () => {
		withRuns({ ...RUN, status: "failed" });
		await expect(createScannerForgePr("scanner:abc", RUN.id, input)).rejects.toThrow(SCANNER_PR_RUN_NOT_READY);
		withRuns({ ...RUN, content: undefined });
		await expect(createScannerForgePr("scanner:abc", RUN.id, input)).rejects.toThrow(SCANNER_PR_RUN_NOT_READY);
		withRuns({ ...RUN, pullRequest: PR });
		const error = await createScannerForgePr("scanner:abc", RUN.id, input).catch((err) => err);
		expect(error).toBeInstanceOf(ScannerPrConflictError);
		expect(error.message).toBe(SCANNER_PR_ALREADY_OPEN);
		expect(writes()).toEqual([]);
	});

	it("refuses a second create for the same run while the first is in flight", async () => {
		const first = createScannerForgePr("scanner:abc", RUN.id, input);
		const second = await createScannerForgePr("scanner:abc", RUN.id, input).catch((err) => err);
		expect(second).toBeInstanceOf(ScannerPrConflictError);
		expect(second.message).toBe(SCANNER_PR_IN_PROGRESS);
		await first;
		expect(calls.filter((call) => call.path.endsWith("/pulls"))).toHaveLength(1);
	});

	it("refuses while another run's pull request for the repository is open, before any write", async () => {
		withRuns({ ...RUN, id: "forge:3" }, { ...RUN, pullRequest: PR });
		const error = await createScannerForgePr("scanner:abc", "forge:3", { ...input, branch: "trustabl/other" }).catch(
			(err) => err
		);
		expect(error).toBeInstanceOf(ScannerPrConflictError);
		expect(error.message).toBe(SCANNER_FORGE_PR_EXISTS(42));
		expect(writes()).toEqual([]);
	});

	it("refuses the base branch as the new branch", async () => {
		await expect(
			createScannerForgePr("scanner:abc", RUN.id, { ...input, branch: "main" })
		).rejects.toThrow(SCANNER_PR_SAME_BRANCH);
		expect(writes()).toEqual([]);
	});

	it("refuses without a token and never writes", async () => {
		mockSecret.mockResolvedValue({ raw: "", credentials: {} });
		await expect(createScannerForgePr("scanner:abc", RUN.id, input)).rejects.toThrow(SCANNER_PR_ACCESS_NO_TOKEN);
		expect(writes()).toEqual([]);
	});
});

describe("updateScannerForgePr", () => {
	const NEW_RUN: ScannerForgeRun = {
		...RUN,
		id: "forge:2",
		startedAt: "2026-11-11T09:00:00.000Z",
		content: "# Trustabl pre-coding skill v2\n",
	};

	beforeEach(() => {
		withRuns({ ...RUN, pullRequest: PR });
		routes[`GET ${REPO_PATH}/contents/${PATH}?ref=${encodeURIComponent(SCANNER_FORGE_PR_DEFAULT_BRANCH)}`] = {
			raw: RUN.content,
		};
		routes[`PUT ${REPO_PATH}/contents/${PATH}`] = { body: { commit: { sha: UPDATED } } };
		mockRunForge.mockImplementation(async () => {
			withRuns(NEW_RUN, { ...RUN, pullRequest: PR });
			const { content: _content, ...summary } = NEW_RUN;
			return { connector: {}, run: summary };
		});
	});

	it("re-runs forge with the run's parameters, commits the new skill to the PR branch and moves the PR to the new run", async () => {
		const result = await updateScannerForgePr("scanner:abc", RUN.id);
		expect(mockRunForge).toHaveBeenCalledWith("scanner:abc", {
			target: RUN.target,
			policies: RUN.policies,
			rulesRef: "v3",
			fileName: "SKILL.md",
			extras: { verbose: true },
			sourceJobId: "job:1",
		});
		const put = calls.find((call) => call.method === "PUT");
		expect(put?.body).toMatchObject({
			branch: SCANNER_FORGE_PR_DEFAULT_BRANCH,
			message: SCANNER_FORGE_PR_UPDATE_MESSAGE,
			sha: gitBlobSha(Buffer.from(String(RUN.content))),
		});
		expect(Buffer.from(String(put?.body?.content), "base64").toString("utf8")).toBe(NEW_RUN.content);
		expect(result.pullRequest).toMatchObject({ number: 42, headSha: UPDATED });
		expect(result.pullRequest.updatedAt).toEqual(expect.any(String));
		expect(result.run.id).toBe("forge:2");
		expect(result.run).not.toHaveProperty("content");
		expect(result.run.pullRequest).toEqual(result.pullRequest);
		expect(mockUpdateRun).toHaveBeenCalledWith("scanner:abc", "forge:2", { pullRequest: result.pullRequest });
	});

	it("takes the pull request off the old run, so it no longer offers an update", async () => {
		await updateScannerForgePr("scanner:abc", RUN.id);
		expect(mockUpdateRun).toHaveBeenCalledWith("scanner:abc", RUN.id, { pullRequest: undefined });
	});

	it.each(["merged", "closed"])("refuses a %s pull request without re-running forge", async (state) => {
		routes[`GET ${REPO_PATH}/pulls/42`] = {
			body: { state: "closed", merged_at: state === "merged" ? "2026-11-11T00:00:00Z" : null, head: { sha: PUSHED } },
		};
		const error = await updateScannerForgePr("scanner:abc", RUN.id).catch((err) => err);
		expect(error).toBeInstanceOf(ScannerPrConflictError);
		expect(error.message).toBe(SCANNER_PR_NOT_OPEN);
		expect(mockRunForge).not.toHaveBeenCalled();
		expect(writes()).toEqual([]);
	});

	it("refuses a run without a pull request", async () => {
		withRuns(RUN);
		const error = await updateScannerForgePr("scanner:abc", RUN.id).catch((err) => err);
		expect(error).toBeInstanceOf(ScannerPrConflictError);
		expect(error.message).toBe(SCANNER_PR_NOT_OPEN);
		expect(mockRunForge).not.toHaveBeenCalled();
	});

	it("refuses without a token before re-running forge", async () => {
		mockSecret.mockResolvedValue({ raw: "", credentials: {} });
		await expect(updateScannerForgePr("scanner:abc", RUN.id)).rejects.toThrow(SCANNER_PR_ACCESS_NO_TOKEN);
		expect(mockRunForge).not.toHaveBeenCalled();
		expect(writes()).toEqual([]);
	});

	it("pushes nothing when forge fails", async () => {
		mockRunForge.mockRejectedValue(new Error(SCANNER_FORGE_FAILED));
		await expect(updateScannerForgePr("scanner:abc", RUN.id)).rejects.toThrow(SCANNER_FORGE_FAILED);
		expect(writes()).toEqual([]);
		expect(mockUpdateRun).not.toHaveBeenCalled();
	});
});
