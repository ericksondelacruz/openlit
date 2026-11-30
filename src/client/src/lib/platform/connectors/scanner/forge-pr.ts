/**
 * Pull requests that add a Forge run's SKILL.md to the scanned repository.
 *
 * Create branches from the head of the chosen base branch and commits the
 * run's content at the chosen path. Update ("Regenerate & update PR") runs
 * Forge again with the same parameters and commits the new content to the
 * open pull request's branch; the pull request then belongs to the new run.
 */

import {
	SCANNER_FORGE_FAILED,
	SCANNER_FORGE_PR_BODY,
	SCANNER_FORGE_PR_DEFAULT_BRANCH,
	SCANNER_FORGE_PR_DEFAULT_PATH,
	SCANNER_FORGE_PR_EXISTS,
	SCANNER_FORGE_PR_TITLE,
	SCANNER_FORGE_PR_UPDATE_MESSAGE,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_FORGE_RUN_NOT_FOUND,
	SCANNER_PR_ACCESS_NO_TOKEN,
	SCANNER_PR_ALREADY_OPEN,
	SCANNER_PR_IN_PROGRESS,
	SCANNER_PR_NOT_OPEN,
	SCANNER_PR_RUN_NOT_READY,
	SCANNER_PR_SAME_BRANCH,
} from "@/constants/messages/en";
import { resolveSourceSecret } from "../datasource/http/secret";
import { getScannerConnector } from "./crud";
import { runScannerForge } from "./forge-crud";
import {
	forgeRunsFromMetadata,
	isScannerForgeRunId,
	summarizeForgeRun,
	updateScannerForgeRun,
} from "./forge-runs";
import {
	checkScannerRepoAccess,
	createScannerPullRequest,
	resolveScannerCommitSha,
	ScannerPrConflictError,
	scannerGithubRepo,
	scannerPullRequestStatus,
	updateScannerPullRequestFile,
	type ScannerPullRequest,
	type ScannerPullRequestStatus,
	type ScannerRepoAccess,
} from "./github-pr";
import type { ScannerForgeRun } from "./types";

const SHORT_SHA = 7;

export interface ScannerForgePrDefaults {
	baseBranch: string;
	branch: string;
	path: string;
	title: string;
	body: string;
}

export interface ScannerForgePrExisting {
	runId: string;
	pullRequest: ScannerPullRequest;
	/** Absent when GitHub could not be reached. */
	status?: ScannerPullRequestStatus;
}

export interface ScannerForgePrInfo {
	pullRequest?: ScannerPullRequest;
	status?: ScannerPullRequestStatus;
	access?: ScannerRepoAccess;
	defaults?: ScannerForgePrDefaults;
	/** For a run without a pull request: another run's pull request for this repository that is still open. */
	existing?: ScannerForgePrExisting;
}

export interface ScannerForgePrInput {
	baseBranch: string;
	branch: string;
	path: string;
	title: string;
	body: string;
	draft: boolean;
}

/** Runs with a pull request being opened or updated, so a double submit cannot act twice. */
const busy = new Set<string>();

export function forgePrDefaults(run: ScannerForgeRun, defaultBranch?: string): ScannerForgePrDefaults {
	const summary = run.summary;
	const counts = summary?.severityCounts || { critical: 0, high: 0, medium: 0, low: 0 };
	return {
		baseBranch: defaultBranch || "main",
		branch: SCANNER_FORGE_PR_DEFAULT_BRANCH,
		path: SCANNER_FORGE_PR_DEFAULT_PATH,
		title: SCANNER_FORGE_PR_TITLE(run.policies),
		body: SCANNER_FORGE_PR_BODY({
			policies: run.policies,
			ruleCount: summary?.ruleCount ?? 0,
			// The body lists three levels; critical rules count as high.
			high: counts.critical + counts.high,
			medium: counts.medium,
			low: counts.low,
			rulesSha: summary?.stamp?.rulesSha?.slice(0, SHORT_SHA),
			schema: summary?.stamp?.schema,
			generatedAt: run.finishedAt || run.startedAt,
		}),
	};
}

async function loadRun(id: string, runId: string) {
	if (!isScannerForgeRunId(runId)) throw new Error(SCANNER_FORGE_RUN_ID_INVALID);
	const row = await getScannerConnector(id);
	const runs = forgeRunsFromMetadata(row.metadata || "{}");
	const run = runs.find((item) => item.id === runId);
	if (!run) throw new Error(SCANNER_FORGE_RUN_NOT_FOUND);
	return { row, run, runs };
}

/**
 * The newest pull request another run opened on this repository, unless
 * GitHub says it is merged or closed. One open skill pull request per
 * repository: a second would duplicate it, so it is updated instead.
 */
async function openRepoPullRequest(
	runs: ScannerForgeRun[],
	run: ScannerForgeRun,
	token: string | undefined
): Promise<ScannerForgePrExisting | undefined> {
	const repo = scannerGithubRepo(run.target).toLowerCase();
	const holder = runs.find((item) => item.id !== run.id && item.pullRequest?.repo.toLowerCase() === repo);
	if (!holder?.pullRequest) return undefined;
	const status = await scannerPullRequestStatus(holder.pullRequest.repo, token, holder.pullRequest).catch(
		() => undefined
	);
	if (status?.state === "merged" || status?.state === "closed") return undefined;
	return { runId: holder.id, pullRequest: holder.pullRequest, ...(status ? { status } : {}) };
}

async function connectorToken(row: Awaited<ReturnType<typeof getScannerConnector>>): Promise<string | undefined> {
	const secret = await resolveSourceSecret(row.secretRef, undefined, row.projectId, {
		clickHouseVault: false,
	});
	return secret.credentials.githubToken || secret.credentials.token || undefined;
}

async function exclusive<T>(runId: string, work: () => Promise<T>): Promise<T> {
	if (busy.has(runId)) throw new ScannerPrConflictError(SCANNER_PR_IN_PROGRESS);
	busy.add(runId);
	try {
		return await work();
	} finally {
		busy.delete(runId);
	}
}

export async function getScannerForgePr(id: string, runId: string): Promise<ScannerForgePrInfo> {
	const { row, run, runs } = await loadRun(id, runId);
	const token = await connectorToken(row);
	if (run.pullRequest) {
		try {
			return {
				pullRequest: run.pullRequest,
				status: await scannerPullRequestStatus(run.pullRequest.repo, token, run.pullRequest),
			};
		} catch {
			return { pullRequest: run.pullRequest };
		}
	}
	const access = await checkScannerRepoAccess(scannerGithubRepo(run.target), token);
	const existing = await openRepoPullRequest(runs, run, token);
	return { access, defaults: forgePrDefaults(run, access.defaultBranch), ...(existing ? { existing } : {}) };
}

export function createScannerForgePr(
	id: string,
	runId: string,
	input: ScannerForgePrInput
): Promise<ScannerPullRequest> {
	return exclusive(runId, async () => {
		const { row, run, runs } = await loadRun(id, runId);
		if (run.pullRequest) throw new ScannerPrConflictError(SCANNER_PR_ALREADY_OPEN);
		if (run.status !== "succeeded" || !run.content) throw new ScannerPrConflictError(SCANNER_PR_RUN_NOT_READY);
		if (input.branch === input.baseBranch) throw new Error(SCANNER_PR_SAME_BRANCH);

		const token = await connectorToken(row);
		const existing = await openRepoPullRequest(runs, run, token);
		if (existing) throw new ScannerPrConflictError(SCANNER_FORGE_PR_EXISTS(existing.pullRequest.number));
		const repo = scannerGithubRepo(run.target);
		const access = await checkScannerRepoAccess(repo, token);
		if (access.status === "blocked" || !token) throw new Error(access.message);
		const fromSha = await resolveScannerCommitSha(repo, token, input.baseBranch);
		const pullRequest = await createScannerPullRequest({
			repo,
			token,
			fromSha,
			base: input.baseBranch,
			branch: input.branch,
			path: input.path,
			content: run.content,
			title: input.title,
			body: input.body || forgePrDefaults(run, access.defaultBranch).body,
			draft: input.draft,
			message: input.title,
		});
		await updateScannerForgeRun(row.id, run.id, { pullRequest });
		return pullRequest;
	});
}

export function updateScannerForgePr(
	id: string,
	runId: string
): Promise<{ run: ScannerForgeRun; pullRequest: ScannerPullRequest }> {
	return exclusive(runId, async () => {
		const { row, run } = await loadRun(id, runId);
		const pr = run.pullRequest;
		if (!pr) throw new ScannerPrConflictError(SCANNER_PR_NOT_OPEN);
		const token = await connectorToken(row);
		if (!token) throw new Error(SCANNER_PR_ACCESS_NO_TOKEN);
		// Checked before Forge runs, so a merged or closed PR costs nothing.
		const status = await scannerPullRequestStatus(pr.repo, token, pr);
		if (status.state !== "open") throw new ScannerPrConflictError(SCANNER_PR_NOT_OPEN);

		const result = await runScannerForge(id, {
			target: run.target,
			policies: run.policies,
			rulesRef: run.rulesRef,
			fileName: run.fileName,
			extras: run.extras,
			sourceJobId: run.policySource.kind === "analyzer" ? run.policySource.jobId : undefined,
		});
		const { run: next } = await loadRun(id, result.run.id);
		if (next.status !== "succeeded" || !next.content) throw new Error(next.error || SCANNER_FORGE_FAILED);

		const headSha = await updateScannerPullRequestFile({
			repo: pr.repo,
			token,
			branch: pr.branch,
			path: pr.path,
			content: next.content,
			message: SCANNER_FORGE_PR_UPDATE_MESSAGE,
		});
		const pullRequest: ScannerPullRequest = { ...pr, headSha, updatedAt: new Date().toISOString() };
		await updateScannerForgeRun(row.id, next.id, { pullRequest });
		// The pull request moves: the old run no longer offers its banner or another update.
		await updateScannerForgeRun(row.id, run.id, { pullRequest: undefined });
		return { run: summarizeForgeRun({ ...next, pullRequest }), pullRequest };
	});
}
