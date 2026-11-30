/**
 * @jest-environment node
 */
import {
	checkScannerRepoAccess,
	createScannerPullRequest,
	gitBlobSha,
	normalizeScannerPrBody,
	normalizeScannerPrBranch,
	normalizeScannerPrDraft,
	normalizeScannerPrPath,
	normalizeScannerPrTitle,
	readScannerFileAt,
	resolveScannerCommitSha,
	ScannerPrConflictError,
	scannerGithubRepo,
	scannerPullRequestStatus,
	updateScannerPullRequestFile,
	type ScannerPullRequest,
} from "@/lib/platform/connectors/scanner/github-pr";
import {
	SCANNER_PR_ACCESS_NO_REPO,
	SCANNER_PR_ACCESS_NO_TOKEN,
	SCANNER_PR_ACCESS_OK,
	SCANNER_PR_ACCESS_READ_ONLY,
	SCANNER_PR_ACCESS_SCOPE_MISSING,
	SCANNER_PR_ACCESS_UNVERIFIED,
	SCANNER_PR_BASE_INVALID,
	SCANNER_PR_BODY_INVALID,
	SCANNER_PR_BRANCH_EXISTS,
	SCANNER_PR_BRANCH_INVALID,
	SCANNER_PR_DRAFT_INVALID,
	SCANNER_PR_DRAFT_UNSUPPORTED,
	SCANNER_PR_GITHUB_FAILED,
	SCANNER_PR_NOTHING_TO_MERGE,
	SCANNER_PR_PATH_INVALID,
	SCANNER_PR_TITLE_INVALID,
	SCANNER_PR_TOKEN_REJECTED,
	SCANNER_PR_WRITE_DENIED,
	SCANNER_TARGET_INVALID,
} from "@/constants/messages/en";

const API = "http://gh.test";
const REPO = "acme/app";
const TOKEN = "ghp_secretsecretsecretsecret1234";
const FROM = "1111111111111111111111111111111111111111";
const COMMIT = "2222222222222222222222222222222222222222";

type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };
type Call = { method: string; path: string; headers: Record<string, string>; body?: Record<string, unknown> };

let routes: Record<string, Reply | ((call: Call) => Reply)>;
let calls: Call[];

function reply(spec: Reply) {
	const status = spec.status ?? 200;
	const text = spec.raw ?? (spec.body === undefined ? "" : JSON.stringify(spec.body));
	const headers = Object.fromEntries(
		Object.entries(spec.headers || {}).map(([key, value]) => [key.toLowerCase(), value])
	);
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
		text: async () => text,
		json: async () => JSON.parse(text),
		arrayBuffer: async () => {
			const bytes = Buffer.from(text);
			return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		},
	};
}

beforeEach(() => {
	process.env.OPENLIT_GITHUB_API_URL = API;
	routes = {};
	calls = [];
	global.fetch = jest.fn(async (input: unknown, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = (init?.method || "GET").toUpperCase();
		const path = `${url.pathname}${url.search}`;
		const call: Call = {
			method,
			path,
			headers: (init?.headers || {}) as Record<string, string>,
			body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
		};
		calls.push(call);
		const route = routes[`${method} ${path}`];
		if (!route) return reply({ status: 404, body: { message: "Not Found" } });
		return reply(typeof route === "function" ? route(call) : route);
	}) as unknown as typeof fetch;
});

afterAll(() => {
	delete process.env.OPENLIT_GITHUB_API_URL;
});

function repoRoute(spec: Reply) {
	routes[`GET /repos/${REPO}`] = spec;
}

describe("checkScannerRepoAccess", () => {
	it("is blocked without a token and makes no request", async () => {
		await expect(checkScannerRepoAccess(REPO)).resolves.toEqual({
			status: "blocked",
			message: SCANNER_PR_ACCESS_NO_TOKEN,
		});
		expect(global.fetch).not.toHaveBeenCalled();
	});

	it("is ok for a classic token with the repo scope and push access", async () => {
		repoRoute({
			body: { permissions: { push: true }, default_branch: "main", private: true },
			headers: { "X-OAuth-Scopes": "repo, workflow" },
		});
		await expect(checkScannerRepoAccess(REPO, TOKEN)).resolves.toEqual({
			status: "ok",
			message: SCANNER_PR_ACCESS_OK(REPO),
			defaultBranch: "main",
			private: true,
		});
		expect(calls[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
	});

	it("accepts public_repo for a public repository but not for a private one", async () => {
		repoRoute({
			body: { permissions: { push: true }, default_branch: "dev", private: false },
			headers: { "X-OAuth-Scopes": "public_repo" },
		});
		await expect(checkScannerRepoAccess(REPO, TOKEN)).resolves.toMatchObject({ status: "ok" });
		repoRoute({
			body: { permissions: { push: true }, default_branch: "dev", private: true },
			headers: { "X-OAuth-Scopes": "public_repo" },
		});
		await expect(checkScannerRepoAccess(REPO, TOKEN)).resolves.toEqual({
			status: "blocked",
			message: SCANNER_PR_ACCESS_SCOPE_MISSING(REPO),
			defaultBranch: "dev",
			private: true,
		});
	});

	it("warns when GitHub does not report scopes (fine-grained token)", async () => {
		repoRoute({ body: { permissions: { push: true }, default_branch: "main", private: false } });
		await expect(checkScannerRepoAccess(REPO, TOKEN)).resolves.toMatchObject({
			status: "warning",
			message: SCANNER_PR_ACCESS_UNVERIFIED(REPO),
			defaultBranch: "main",
		});
	});

	it("is blocked read-only when the token cannot push", async () => {
		repoRoute({ body: { permissions: { push: false }, default_branch: "main" }, headers: { "X-OAuth-Scopes": "repo" } });
		await expect(checkScannerRepoAccess(REPO, TOKEN)).resolves.toMatchObject({
			status: "blocked",
			message: SCANNER_PR_ACCESS_READ_ONLY(REPO),
		});
	});

	it("is blocked when GitHub rejects the token or hides the repository", async () => {
		repoRoute({ status: 401, body: { message: "Bad credentials" } });
		await expect(checkScannerRepoAccess(REPO, TOKEN)).resolves.toEqual({
			status: "blocked",
			message: SCANNER_PR_TOKEN_REJECTED,
		});
		repoRoute({ status: 404, body: { message: "Not Found" } });
		await expect(checkScannerRepoAccess(REPO, TOKEN)).resolves.toEqual({
			status: "blocked",
			message: SCANNER_PR_ACCESS_NO_REPO(REPO),
		});
	});
});

describe("createScannerPullRequest", () => {
	const input = {
		repo: REPO,
		token: TOKEN,
		fromSha: FROM,
		base: "main",
		branch: "trustabl/x",
		path: "a/b.md",
		content: "new\n",
		title: "chore: add skill",
		body: "Body",
		draft: true,
		message: "chore: add skill",
	};

	function happyRoutes() {
		routes["POST /repos/acme/app/git/refs"] = { status: 201, body: { ref: "refs/heads/trustabl/x" } };
		routes[`GET /repos/acme/app/contents/a/b.md?ref=${FROM}`] = { raw: "old\n" };
		routes["PUT /repos/acme/app/contents/a/b.md"] = { status: 200, body: { commit: { sha: COMMIT } } };
		routes["POST /repos/acme/app/pulls"] = {
			status: 201,
			body: { number: 42, html_url: "https://github.com/acme/app/pull/42" },
		};
	}

	it("creates the branch at fromSha, commits the content over the existing file and opens a draft PR", async () => {
		happyRoutes();
		const pr = await createScannerPullRequest(input);
		expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"POST /repos/acme/app/git/refs",
			`GET /repos/acme/app/contents/a/b.md?ref=${FROM}`,
			"PUT /repos/acme/app/contents/a/b.md",
			"POST /repos/acme/app/pulls",
		]);
		expect(calls[0].body).toEqual({ ref: "refs/heads/trustabl/x", sha: FROM });
		expect(calls[1].headers.Accept).toBe("application/vnd.github.raw");
		expect(calls[2].body).toEqual({
			message: "chore: add skill",
			content: Buffer.from("new\n").toString("base64"),
			branch: "trustabl/x",
			sha: gitBlobSha(Buffer.from("old\n")),
		});
		expect(calls[3].body).toEqual({
			title: "chore: add skill",
			head: "trustabl/x",
			base: "main",
			body: "Body",
			draft: true,
		});
		expect(pr).toEqual({
			number: 42,
			url: "https://github.com/acme/app/pull/42",
			repo: REPO,
			base: "main",
			branch: "trustabl/x",
			path: "a/b.md",
			draft: true,
			headSha: COMMIT,
			openedAt: expect.any(String),
		});
		expect(Number.isNaN(Date.parse(pr.openedAt))).toBe(false);
	});

	it("omits the blob sha when the file is new", async () => {
		happyRoutes();
		delete routes[`GET /repos/acme/app/contents/a/b.md?ref=${FROM}`];
		await createScannerPullRequest(input);
		const put = calls.find((call) => call.method === "PUT");
		expect(put?.body).not.toHaveProperty("sha");
	});

	it("reports an existing branch as a conflict", async () => {
		routes["POST /repos/acme/app/git/refs"] = {
			status: 422,
			body: { message: "Reference already exists" },
		};
		const error = await createScannerPullRequest(input).catch((err: unknown) => err);
		expect(error).toBeInstanceOf(ScannerPrConflictError);
		expect((error as Error).message).toBe(SCANNER_PR_BRANCH_EXISTS("trustabl/x"));
		expect(calls).toHaveLength(1);
	});

	it("maps a rejected draft and deletes the branch it created", async () => {
		happyRoutes();
		routes["POST /repos/acme/app/pulls"] = {
			status: 422,
			body: {
				message: "Validation Failed",
				errors: [{ message: "Draft pull requests are not supported in this repository." }],
			},
		};
		routes["DELETE /repos/acme/app/git/refs/heads/trustabl/x"] = { status: 204 };
		await expect(createScannerPullRequest(input)).rejects.toThrow(SCANNER_PR_DRAFT_UNSUPPORTED);
		expect(calls[calls.length - 1]).toMatchObject({
			method: "DELETE",
			path: "/repos/acme/app/git/refs/heads/trustabl/x",
		});
	});

	it("deletes the branch when the commit fails", async () => {
		happyRoutes();
		routes["PUT /repos/acme/app/contents/a/b.md"] = { status: 403, body: { message: "denied" } };
		routes["DELETE /repos/acme/app/git/refs/heads/trustabl/x"] = { status: 204 };
		await expect(createScannerPullRequest(input)).rejects.toThrow(SCANNER_PR_WRITE_DENIED);
		expect(calls.map((call) => call.method)).toContain("DELETE");
	});

	it("maps an invalid base and an empty comparison", async () => {
		happyRoutes();
		routes["DELETE /repos/acme/app/git/refs/heads/trustabl/x"] = { status: 204 };
		routes["POST /repos/acme/app/pulls"] = {
			status: 422,
			body: { message: "Validation Failed", errors: [{ resource: "PullRequest", field: "base", code: "invalid" }] },
		};
		const invalidBase = await createScannerPullRequest(input).catch((err: unknown) => err);
		expect(invalidBase).toBeInstanceOf(ScannerPrConflictError);
		expect((invalidBase as Error).message).toBe(SCANNER_PR_BASE_INVALID("main"));

		routes["POST /repos/acme/app/pulls"] = {
			status: 422,
			body: { message: "Validation Failed", errors: [{ message: "No commits between main and trustabl/x" }] },
		};
		await expect(createScannerPullRequest(input)).rejects.toThrow(SCANNER_PR_NOTHING_TO_MERGE);
	});

	it("never puts the token in a thrown message, even when GitHub echoes it", async () => {
		routes["POST /repos/acme/app/git/refs"] = { status: 500, body: { message: `bad ${TOKEN}` } };
		const error = (await createScannerPullRequest(input).catch((err: unknown) => err)) as Error;
		expect(error.message).toBe(SCANNER_PR_GITHUB_FAILED(500));
		expect(error.message).not.toContain(TOKEN);

		routes["POST /repos/acme/app/git/refs"] = { status: 401, body: { message: `bad ${TOKEN}` } };
		const rejected = (await createScannerPullRequest(input).catch((err: unknown) => err)) as Error;
		expect(rejected.message).toBe(SCANNER_PR_TOKEN_REJECTED);
	});
});

describe("updateScannerPullRequestFile", () => {
	it("commits over the file on the branch and returns the commit sha", async () => {
		routes["GET /repos/acme/app/contents/SKILL.md?ref=trustabl%2Fx"] = { raw: "v1\n" };
		routes["PUT /repos/acme/app/contents/SKILL.md"] = { body: { commit: { sha: COMMIT } } };
		const sha = await updateScannerPullRequestFile({
			repo: REPO,
			token: TOKEN,
			branch: "trustabl/x",
			path: "SKILL.md",
			content: "v2\n",
			message: "chore: update",
		});
		expect(sha).toBe(COMMIT);
		expect(calls[1].body).toEqual({
			message: "chore: update",
			content: Buffer.from("v2\n").toString("base64"),
			branch: "trustabl/x",
			sha: gitBlobSha(Buffer.from("v1\n")),
		});
	});
});

describe("readScannerFileAt and resolveScannerCommitSha", () => {
	it("returns the raw bytes, or null when the file is missing", async () => {
		routes[`GET /repos/acme/app/contents/dir/f.py?ref=${FROM}`] = { raw: "x = 1\r\n" };
		await expect(readScannerFileAt(REPO, TOKEN, FROM, "dir/f.py")).resolves.toEqual(Buffer.from("x = 1\r\n"));
		await expect(readScannerFileAt(REPO, TOKEN, FROM, "dir/missing.py")).resolves.toBeNull();
	});

	it("resolves a branch to its commit sha", async () => {
		routes["GET /repos/acme/app/commits/main"] = { raw: FROM };
		await expect(resolveScannerCommitSha(REPO, TOKEN, "main")).resolves.toBe(FROM);
		routes["GET /repos/acme/app/commits/gone"] = { status: 422, body: { message: "No commit found" } };
		await expect(resolveScannerCommitSha(REPO, TOKEN, "gone")).rejects.toThrow(SCANNER_PR_BASE_INVALID("gone"));
	});
});

describe("scannerPullRequestStatus", () => {
	const pr: ScannerPullRequest = {
		number: 42,
		url: "https://github.com/acme/app/pull/42",
		repo: REPO,
		base: "main",
		branch: "trustabl/x",
		path: "SKILL.md",
		draft: false,
		headSha: COMMIT,
		openedAt: "2026-11-17T00:00:00.000Z",
	};

	it("reads the state and counts check runs on the head commit", async () => {
		routes["GET /repos/acme/app/pulls/42"] = {
			body: { state: "open", merged_at: null, draft: false, head: { sha: COMMIT } },
		};
		routes[`GET /repos/acme/app/commits/${COMMIT}/check-runs?per_page=100`] = {
			body: {
				total_count: 4,
				check_runs: [
					{ status: "completed", conclusion: "success" },
					{ status: "completed", conclusion: "skipped" },
					{ status: "completed", conclusion: "failure" },
					{ status: "in_progress", conclusion: null },
				],
			},
		};
		await expect(scannerPullRequestStatus(REPO, TOKEN, pr)).resolves.toEqual({
			state: "open",
			draft: false,
			checks: { total: 4, passed: 2, failed: 1, pending: 1 },
		});
	});

	it("reports merged and omits checks it cannot read", async () => {
		routes["GET /repos/acme/app/pulls/42"] = {
			body: { state: "closed", merged_at: "2026-11-17T01:00:00Z", draft: false, head: { sha: COMMIT } },
		};
		routes[`GET /repos/acme/app/commits/${COMMIT}/check-runs?per_page=100`] = { status: 403, body: { message: "no" } };
		await expect(scannerPullRequestStatus(REPO, TOKEN, pr)).resolves.toEqual({ state: "merged", draft: false });
	});

	it("reports closed", async () => {
		routes["GET /repos/acme/app/pulls/42"] = {
			body: { state: "closed", merged_at: null, draft: true, head: { sha: COMMIT } },
		};
		await expect(scannerPullRequestStatus(REPO, TOKEN, pr)).resolves.toEqual({ state: "closed", draft: true });
	});
});

describe("helpers", () => {
	it("gitBlobSha matches git hash-object", () => {
		expect(gitBlobSha(Buffer.from("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
	});

	it("normalizeScannerPrBranch accepts git branch names and rejects the rest", () => {
		expect(normalizeScannerPrBranch(" trustabl/enrich-csdk-101-agent-py-66 ")).toBe(
			"trustabl/enrich-csdk-101-agent-py-66"
		);
		for (const bad of ["", "/x", "-x", "a..b", "a//b", "a@{1}", "x.lock", "x/", "x.", "a b", "a~b", "b".repeat(201), 7]) {
			expect(() => normalizeScannerPrBranch(bad)).toThrow(SCANNER_PR_BRANCH_INVALID);
		}
	});

	it("normalizeScannerPrPath accepts relative repository paths and rejects the rest", () => {
		expect(normalizeScannerPrPath(".claude/skills/trustabl-pre-coding/SKILL.md")).toBe(
			".claude/skills/trustabl-pre-coding/SKILL.md"
		);
		expect(normalizeScannerPrPath("SKILL.md")).toBe("SKILL.md");
		for (const bad of ["", "/abs", "../x", "a/../b", "a//b", "./a", "a\\b", "a/", "a b", "p".repeat(301)]) {
			expect(() => normalizeScannerPrPath(bad)).toThrow(SCANNER_PR_PATH_INVALID);
		}
	});

	it("validates title, body and draft", () => {
		expect(normalizeScannerPrTitle("  fix: x  ")).toBe("fix: x");
		expect(() => normalizeScannerPrTitle("   ")).toThrow(SCANNER_PR_TITLE_INVALID);
		expect(() => normalizeScannerPrTitle("t".repeat(257))).toThrow(SCANNER_PR_TITLE_INVALID);
		expect(normalizeScannerPrBody(undefined)).toBe("");
		expect(() => normalizeScannerPrBody("b".repeat(60_001))).toThrow(SCANNER_PR_BODY_INVALID);
		expect(normalizeScannerPrDraft(undefined)).toBe(false);
		expect(normalizeScannerPrDraft(true)).toBe(true);
		expect(() => normalizeScannerPrDraft("yes")).toThrow(SCANNER_PR_DRAFT_INVALID);
	});

	it("scannerGithubRepo maps a target to owner/name and rejects other hosts", () => {
		expect(scannerGithubRepo("https://github.com/acme/app/tree/dev")).toBe("acme/app");
		expect(scannerGithubRepo("https://github.com/acme/app.git")).toBe("acme/app");
		expect(() => scannerGithubRepo("https://gitlab.com/acme/app")).toThrow(SCANNER_TARGET_INVALID);
	});
});
