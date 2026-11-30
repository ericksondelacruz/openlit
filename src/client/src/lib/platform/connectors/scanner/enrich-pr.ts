/**
 * Pull requests for succeeded Enrich runs.
 *
 * The pull request commits exactly the diff the user reviewed: the file is
 * read at the commit Enrich worked on, the stored diff is re-applied with
 * every context line checked, and the branch starts at that same commit. A
 * file that no longer matches is refused before anything is written.
 */

import {
	SCANNER_ENRICH_PR_BODY,
	SCANNER_ENRICH_RUN_NOT_FOUND,
	SCANNER_PR_ALREADY_OPEN,
	SCANNER_PR_DIFF_STALE,
	SCANNER_PR_IN_PROGRESS,
	SCANNER_PR_PATH_INVALID,
	SCANNER_PR_RUN_NOT_READY,
	SCANNER_PR_SAME_BRANCH,
} from "@/constants/messages/en";
import { resolveSourceSecret } from "../datasource/http/secret";
import { getScannerConnector } from "./crud";
import { applyUnifiedDiff } from "./enrich-result";
import { enrichRunsFromMetadata, upsertScannerEnrichRun } from "./enrich-runs";
import {
	checkScannerRepoAccess,
	createScannerPullRequest,
	readScannerFileAt,
	ScannerPrConflictError,
	scannerGithubRepo,
	scannerPullRequestStatus,
	type ScannerPullRequest,
	type ScannerPullRequestStatus,
	type ScannerRepoAccess,
} from "./github-pr";
import type { ScannerEnrichRun } from "./types";

const MAX_TITLE = 72;

export interface ScannerEnrichPrDefaults {
	baseBranch: string;
	branch: string;
	title: string;
}

export interface ScannerEnrichPrInfo {
	pullRequest?: ScannerPullRequest;
	status?: ScannerPullRequestStatus;
	access?: ScannerRepoAccess;
	defaults?: ScannerEnrichPrDefaults;
}

/** Runs with a pull request being opened, so a double submit cannot open two. */
const opening = new Set<string>();

export function isScannerEnrichPrOpening(runId: string): boolean {
	return opening.has(runId);
}

/**
 * A new Enrich for a finding hides its previous run, so it is refused while
 * that run's pull request is being opened or is still open (or GitHub cannot
 * say otherwise). Once merged or closed, the finding can be enriched again.
 */
export async function assertScannerEnrichRerunAllowed(
	row: ConnectorSecretRow,
	previous: ScannerEnrichRun | undefined
): Promise<void> {
	if (!previous) return;
	if (opening.has(previous.id)) throw new ScannerPrConflictError(SCANNER_PR_IN_PROGRESS);
	if (!previous.pullRequest) return;
	const status = await scannerPullRequestStatus(
		scannerGithubRepo(previous.target),
		await connectorToken(row),
		previous.pullRequest
	).catch(() => undefined);
	if (status?.state !== "merged" && status?.state !== "closed") {
		throw new ScannerPrConflictError(SCANNER_PR_ALREADY_OPEN);
	}
}

function slug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function enrichPrDefaults(run: ScannerEnrichRun, defaultBranch?: string): ScannerEnrichPrDefaults {
	const path = run.path || "";
	const segments = path.split("/").filter(Boolean);
	const file = segments[segments.length - 1] || "";
	const scope = segments.length > 1 ? segments[0] : "";
	const branch = ["enrich", slug(run.ruleId), slug(file), run.line ? String(run.line) : ""]
		.filter(Boolean)
		.join("-");
	const summary = (run.fixSummary || "").split("\n")[0].trim() || `resolve ${run.ruleId} in ${file}`;
	return {
		baseBranch: run.baseRef || defaultBranch || "main",
		branch: `trustabl/${branch}`,
		title: `fix${scope ? `(${scope})` : ""}: ${summary}`.slice(0, MAX_TITLE),
	};
}

async function loadRun(id: string, runId: string) {
	const row = await getScannerConnector(id);
	const run = enrichRunsFromMetadata(row.metadata || "{}").find((item) => item.id === runId);
	if (!run) throw new Error(SCANNER_ENRICH_RUN_NOT_FOUND);
	return { row, run };
}

type ConnectorSecretRow = Pick<Awaited<ReturnType<typeof getScannerConnector>>, "secretRef" | "projectId">;

async function connectorToken(row: ConnectorSecretRow): Promise<string | undefined> {
	const secret = await resolveSourceSecret(row.secretRef, undefined, row.projectId, {
		clickHouseVault: false,
	});
	return secret.credentials.githubToken || secret.credentials.token || undefined;
}

export async function getScannerEnrichPr(id: string, runId: string): Promise<ScannerEnrichPrInfo> {
	const { row, run } = await loadRun(id, runId);
	const token = await connectorToken(row);
	const repo = scannerGithubRepo(run.target);
	if (run.pullRequest) {
		try {
			return { pullRequest: run.pullRequest, status: await scannerPullRequestStatus(repo, token, run.pullRequest) };
		} catch {
			return { pullRequest: run.pullRequest };
		}
	}
	const access = await checkScannerRepoAccess(repo, token);
	return { access, defaults: enrichPrDefaults(run, access.defaultBranch) };
}

/**
 * The path comes from the reviewed diff of a file that already exists, so any
 * repository path is allowed (`app/[id]/(group)/@slot/my page.tsx`); only
 * absolute paths, `.`/`..` segments, backslashes and control characters are refused.
 */
function enrichDiffPath(value: string): string {
	const segments = value.split("/");
	if (
		value.length > 1024 ||
		/[\\\u0000-\u001f\u007f]/.test(value) ||
		segments.some((segment) => !segment || segment === "." || segment === "..")
	) {
		throw new Error(SCANNER_PR_PATH_INVALID);
	}
	return value;
}

function location(run: ScannerEnrichRun, path: string): string {
	if (!run.line) return path;
	return `${path}:${run.line}${run.endLine && run.endLine !== run.line ? `-${run.endLine}` : ""}`;
}

export async function createScannerEnrichPr(
	id: string,
	runId: string,
	input: { branch: string; title: string; draft: boolean }
): Promise<ScannerPullRequest> {
	if (opening.has(runId)) throw new ScannerPrConflictError(SCANNER_PR_IN_PROGRESS);
	opening.add(runId);
	try {
		const { row, run } = await loadRun(id, runId);
		if (run.pullRequest) throw new ScannerPrConflictError(SCANNER_PR_ALREADY_OPEN);
		if (run.status !== "succeeded" || !run.diff || !run.commitSha) {
			throw new ScannerPrConflictError(SCANNER_PR_RUN_NOT_READY);
		}
		const token = await connectorToken(row);
		const repo = scannerGithubRepo(run.target);
		const access = await checkScannerRepoAccess(repo, token);
		if (access.status === "blocked" || !token) throw new Error(access.message);
		const base = enrichPrDefaults(run, access.defaultBranch).baseBranch;
		if (input.branch === base) throw new Error(SCANNER_PR_SAME_BRANCH);

		const diffPath = run.diff.match(/^\+\+\+ (?:b\/)?(.+)$/m)?.[1]?.trim();
		if (!diffPath) throw new ScannerPrConflictError(SCANNER_PR_DIFF_STALE);
		const path = enrichDiffPath(diffPath);
		const original = await readScannerFileAt(repo, token, run.commitSha, path);
		const patched = original ? applyUnifiedDiff(original.toString("utf8"), run.diff) : null;
		if (!patched) throw new ScannerPrConflictError(SCANNER_PR_DIFF_STALE);

		const pullRequest = await createScannerPullRequest({
			repo,
			token,
			fromSha: run.commitSha,
			base,
			branch: input.branch,
			path,
			content: patched.content,
			title: input.title,
			body: SCANNER_ENRICH_PR_BODY({
				ruleId: run.ruleId,
				location: location(run, path),
				explanation: run.explanation,
				recheck: run.recheck,
				resolved: run.resolved,
				newFindings: run.newFindings,
			}),
			draft: input.draft,
			message: input.title,
		});
		await upsertScannerEnrichRun(row.id, { ...run, pullRequest });
		return pullRequest;
	} finally {
		opening.delete(runId);
	}
}
