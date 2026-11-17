/**
 * GitHub pull requests for scanner connectors (Forge skills and Enrich fixes).
 *
 * REST through `fetch`, no `git` binary: create a branch at a commit, commit
 * one file through the Contents API, open the pull request, and read its
 * state. Errors carry fixed copy chosen from the status and GitHub's error
 * phrases; GitHub's own text is never forwarded, so a token it echoes back
 * cannot leak into a message.
 */

import { createHash } from "crypto";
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
import { scannerCloneTarget } from "./target";

const DEFAULT_GITHUB_API = "https://api.github.com";
const GITHUB_REPO = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_PATH = 300;
const MAX_TITLE = 256;
const MAX_BODY = 60_000;

export interface ScannerPullRequest {
	number: number;
	url: string;
	repo: string;
	base: string;
	branch: string;
	path: string;
	draft: boolean;
	/** Commit OpenLIT pushed last. */
	headSha: string;
	openedAt: string;
	updatedAt?: string;
}

export interface ScannerPullRequestStatus {
	state: "open" | "merged" | "closed";
	draft: boolean;
	checks?: { total: number; passed: number; failed: number; pending: number };
}

export interface ScannerRepoAccess {
	status: "ok" | "warning" | "blocked";
	message: string;
	defaultBranch?: string;
	private?: boolean;
}

/** A request that conflicts with the repository or run state (HTTP 409). */
export class ScannerPrConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScannerPrConflictError";
	}
}

/** GitHub API base. `OPENLIT_GITHUB_API_URL` exists for hermetic tests. */
export function scannerGithubApiBase(): string {
	const override = String(process.env.OPENLIT_GITHUB_API_URL || "").trim();
	return /^https?:\/\/[^\s]+$/.test(override) ? override.replace(/\/+$/, "") : DEFAULT_GITHUB_API;
}

/** `owner/name` of a GitHub scanner target. */
export function scannerGithubRepo(target: string): string {
	const match = scannerCloneTarget(String(target || "").trim()).match(GITHUB_REPO);
	if (!match) throw new Error(SCANNER_TARGET_INVALID);
	return `${match[1]}/${match[2]}`;
}

export function normalizeScannerPrBranch(value: unknown): string {
	const branch = typeof value === "string" ? value.trim() : "";
	if (
		!BRANCH.test(branch) ||
		/^[/-]/.test(branch) ||
		/[/.]$/.test(branch) ||
		branch.includes("..") ||
		branch.includes("//") ||
		branch.endsWith(".lock") ||
		branch.split("/").some((segment) => segment.startsWith("."))
	) {
		throw new Error(SCANNER_PR_BRANCH_INVALID);
	}
	return branch;
}

export function normalizeScannerPrPath(value: unknown): string {
	const path = typeof value === "string" ? value.trim() : "";
	if (!path || path.length > MAX_PATH) throw new Error(SCANNER_PR_PATH_INVALID);
	const segments = path.split("/");
	if (segments.some((segment) => !PATH_SEGMENT.test(segment) || segment === "." || segment === "..")) {
		throw new Error(SCANNER_PR_PATH_INVALID);
	}
	return path;
}

export function normalizeScannerPrTitle(value: unknown): string {
	const title = typeof value === "string" ? value.trim() : "";
	if (!title || title.length > MAX_TITLE) throw new Error(SCANNER_PR_TITLE_INVALID);
	return title;
}

export function normalizeScannerPrBody(value: unknown): string {
	if (value == null) return "";
	if (typeof value !== "string" || value.length > MAX_BODY) throw new Error(SCANNER_PR_BODY_INVALID);
	return value;
}

export function normalizeScannerPrDraft(value: unknown): boolean {
	if (value == null) return false;
	if (typeof value !== "boolean") throw new Error(SCANNER_PR_DRAFT_INVALID);
	return value;
}

/** Git's blob id for file content, as `git hash-object` prints it. */
export function gitBlobSha(content: Buffer): string {
	return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

function headers(token: string | undefined, accept: string, json = false): Record<string, string> {
	const result: Record<string, string> = {
		Accept: accept,
		"User-Agent": "openlit-scanner",
		"X-GitHub-Api-Version": "2022-11-28",
	};
	if (token) result.Authorization = `Bearer ${token}`;
	if (json) result["Content-Type"] = "application/json";
	return result;
}

function encodePath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

function repoUrl(repo: string, path: string): string {
	return `${scannerGithubApiBase()}/repos/${repo}${path}`;
}

async function request(
	url: string,
	token: string | undefined,
	init: { method?: string; accept?: string; body?: unknown } = {}
) {
	return fetch(url, {
		method: init.method || "GET",
		headers: headers(token, init.accept || "application/vnd.github+json", init.body !== undefined),
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
}

/** GitHub's error phrases, lowercased, for matching only; never shown. */
async function errorPhrases(response: Response): Promise<string> {
	try {
		const payload = JSON.parse(await response.text()) as {
			message?: unknown;
			errors?: { message?: unknown; field?: unknown; code?: unknown }[];
		};
		const parts = [String(payload.message || "")];
		for (const item of Array.isArray(payload.errors) ? payload.errors : []) {
			parts.push(String(item.message || ""), `${String(item.field || "")}:${String(item.code || "")}`);
		}
		return parts.join("\n").toLowerCase();
	} catch {
		return "";
	}
}

async function githubError(
	response: Response,
	context: { write?: boolean; branch?: string; base?: string } = {}
): Promise<Error> {
	const { status } = response;
	if (status === 401) return new Error(SCANNER_PR_TOKEN_REJECTED);
	if (context.write && (status === 403 || status === 404)) return new Error(SCANNER_PR_WRITE_DENIED);
	if (status === 422) {
		const phrases = await errorPhrases(response);
		if (phrases.includes("reference already exists") && context.branch) {
			return new ScannerPrConflictError(SCANNER_PR_BRANCH_EXISTS(context.branch));
		}
		if (phrases.includes("draft")) return new Error(SCANNER_PR_DRAFT_UNSUPPORTED);
		if (phrases.includes("no commits between")) return new ScannerPrConflictError(SCANNER_PR_NOTHING_TO_MERGE);
		if (phrases.includes("base:") && context.base) {
			return new ScannerPrConflictError(SCANNER_PR_BASE_INVALID(context.base));
		}
	}
	return new Error(SCANNER_PR_GITHUB_FAILED(status));
}

export async function checkScannerRepoAccess(repo: string, token?: string): Promise<ScannerRepoAccess> {
	if (!token) return { status: "blocked", message: SCANNER_PR_ACCESS_NO_TOKEN };
	const response = await request(repoUrl(repo, ""), token);
	if (response.status === 401) return { status: "blocked", message: SCANNER_PR_TOKEN_REJECTED };
	if (response.status === 403 || response.status === 404) {
		return { status: "blocked", message: SCANNER_PR_ACCESS_NO_REPO(repo) };
	}
	if (!response.ok) return { status: "blocked", message: SCANNER_PR_GITHUB_FAILED(response.status) };
	const body = (await response.json()) as {
		permissions?: { push?: boolean };
		default_branch?: unknown;
		private?: unknown;
	};
	const info: Pick<ScannerRepoAccess, "defaultBranch" | "private"> = {};
	if (typeof body.default_branch === "string" && body.default_branch) info.defaultBranch = body.default_branch;
	if (typeof body.private === "boolean") info.private = body.private;
	if (body.permissions?.push !== true) {
		return { status: "blocked", message: SCANNER_PR_ACCESS_READ_ONLY(repo), ...info };
	}
	const scopesHeader = response.headers.get("x-oauth-scopes");
	if (scopesHeader === null) {
		return { status: "warning", message: SCANNER_PR_ACCESS_UNVERIFIED(repo), ...info };
	}
	const scopes = scopesHeader.split(",").map((scope) => scope.trim());
	const canWrite = scopes.includes("repo") || (info.private === false && scopes.includes("public_repo"));
	if (!canWrite) return { status: "blocked", message: SCANNER_PR_ACCESS_SCOPE_MISSING(repo), ...info };
	return { status: "ok", message: SCANNER_PR_ACCESS_OK(repo), ...info };
}

export async function resolveScannerCommitSha(
	repo: string,
	token: string | undefined,
	ref: string
): Promise<string> {
	const response = await request(repoUrl(repo, `/commits/${encodePath(ref)}`), token, {
		accept: "application/vnd.github.sha",
	});
	if (response.status === 404 || response.status === 422) {
		throw new ScannerPrConflictError(SCANNER_PR_BASE_INVALID(ref));
	}
	if (!response.ok) throw await githubError(response);
	const sha = (await response.text()).trim();
	if (!COMMIT_SHA.test(sha)) throw new Error(SCANNER_PR_GITHUB_FAILED(response.status));
	return sha;
}

/** Raw file bytes at a ref, or null when the file does not exist there. */
export async function readScannerFileAt(
	repo: string,
	token: string | undefined,
	ref: string,
	path: string
): Promise<Buffer | null> {
	const response = await request(
		repoUrl(repo, `/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`),
		token,
		{ accept: "application/vnd.github.raw" }
	);
	if (response.status === 404) return null;
	if (!response.ok) throw await githubError(response);
	return Buffer.from(await response.arrayBuffer());
}

async function putFile(input: {
	repo: string;
	token: string;
	branch: string;
	path: string;
	content: string;
	message: string;
	existing: Buffer | null;
}): Promise<string> {
	const body: Record<string, unknown> = {
		message: input.message,
		content: Buffer.from(input.content, "utf8").toString("base64"),
		branch: input.branch,
	};
	if (input.existing) body.sha = gitBlobSha(input.existing);
	const response = await request(repoUrl(input.repo, `/contents/${encodePath(input.path)}`), input.token, {
		method: "PUT",
		body,
	});
	if (!response.ok) throw await githubError(response, { write: true });
	const result = (await response.json()) as { commit?: { sha?: unknown } };
	return String(result.commit?.sha || "");
}

export async function createScannerPullRequest(input: {
	repo: string;
	token: string;
	fromSha: string;
	base: string;
	branch: string;
	path: string;
	content: string;
	title: string;
	body: string;
	draft: boolean;
	message: string;
}): Promise<ScannerPullRequest> {
	const { repo, token, branch } = input;
	const created = await request(repoUrl(repo, "/git/refs"), token, {
		method: "POST",
		body: { ref: `refs/heads/${branch}`, sha: input.fromSha },
	});
	if (!created.ok) throw await githubError(created, { write: true, branch });
	try {
		const existing = await readScannerFileAt(repo, token, input.fromSha, input.path);
		const headSha = await putFile({ ...input, existing });
		const opened = await request(repoUrl(repo, "/pulls"), token, {
			method: "POST",
			body: { title: input.title, head: branch, base: input.base, body: input.body, draft: input.draft },
		});
		if (!opened.ok) throw await githubError(opened, { write: true, base: input.base });
		const pull = (await opened.json()) as { number?: unknown; html_url?: unknown };
		return {
			number: Number(pull.number),
			url: String(pull.html_url || ""),
			repo,
			base: input.base,
			branch,
			path: input.path,
			draft: input.draft,
			headSha,
			openedAt: new Date().toISOString(),
		};
	} catch (error) {
		// The branch is ours and holds nothing else; remove it so a retry can reuse the name.
		await request(repoUrl(repo, `/git/refs/heads/${encodePath(branch)}`), token, { method: "DELETE" }).catch(
			() => undefined
		);
		throw error;
	}
}

/** Commits new content for an existing pull request's file; returns the commit SHA. */
export async function updateScannerPullRequestFile(input: {
	repo: string;
	token: string;
	branch: string;
	path: string;
	content: string;
	message: string;
}): Promise<string> {
	const existing = await readScannerFileAt(input.repo, input.token, input.branch, input.path);
	return putFile({ ...input, existing });
}

const PASSED = new Set(["success", "neutral", "skipped"]);
const FAILED = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);

export async function scannerPullRequestStatus(
	repo: string,
	token: string | undefined,
	pr: ScannerPullRequest
): Promise<ScannerPullRequestStatus> {
	const response = await request(repoUrl(repo, `/pulls/${pr.number}`), token);
	if (!response.ok) throw await githubError(response);
	const pull = (await response.json()) as {
		state?: unknown;
		merged_at?: unknown;
		draft?: unknown;
		head?: { sha?: unknown };
	};
	const status: ScannerPullRequestStatus = {
		state: pull.merged_at ? "merged" : pull.state === "closed" ? "closed" : "open",
		draft: pull.draft === true,
	};
	const headSha = typeof pull.head?.sha === "string" && pull.head.sha ? pull.head.sha : pr.headSha;
	const checks = await request(repoUrl(repo, `/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`), token);
	if (!checks.ok) return status;
	const body = (await checks.json()) as {
		total_count?: unknown;
		check_runs?: { status?: unknown; conclusion?: unknown }[];
	};
	const runs = Array.isArray(body.check_runs) ? body.check_runs : [];
	let passed = 0;
	let failed = 0;
	for (const run of runs) {
		if (run.status !== "completed") continue;
		if (PASSED.has(String(run.conclusion))) passed += 1;
		else if (FAILED.has(String(run.conclusion))) failed += 1;
	}
	const total = Math.max(Number(body.total_count) || 0, runs.length);
	status.checks = { total, passed, failed, pending: total - passed - failed };
	return status;
}
