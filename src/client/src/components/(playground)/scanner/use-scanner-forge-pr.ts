"use client";

import { useCallback, useEffect, useState } from "react";
import getMessage from "@/constants/messages";
import { getRequestHeaders } from "@/utils/api";
import type { ScannerForgePrInfo, ScannerForgePrInput } from "@/lib/platform/connectors/scanner/forge-pr";
import type { ScannerPullRequest } from "@/lib/platform/connectors/scanner/github-pr";
import type { ScannerForgeRun } from "@/lib/platform/connectors/scanner/types";

export interface ScannerForgePrState {
	info: ScannerForgePrInfo | null;
	loading: boolean;
	/** Why the pull request or token check could not be loaded. */
	loadError: string | null;
	/** Why creating or updating failed. */
	error: string | null;
	busy: boolean;
	reload(): void;
	/** Opens the pull request; resolves true when it was opened. */
	create(input: ScannerForgePrInput): Promise<boolean>;
	/** Regenerates the skill into the open pull request; resolves the new run. */
	update(): Promise<ScannerForgeRun | null>;
	clearError(): void;
}

async function requestJson<T>(url: string, fallback: string, init: RequestInit = {}): Promise<T> {
	const response = await fetch(url, {
		...init,
		headers: getRequestHeaders(init.body ? { "Content-Type": "application/json" } : undefined),
	});
	const body = await response.json().catch(() => null);
	if (!response.ok) {
		const message = typeof body === "string" ? body : body?.err;
		throw new Error(message || fallback);
	}
	return body as T;
}

/**
 * Pull request state for a succeeded Forge run: the token check and defaults
 * before one exists, then the pull request and its live status.
 */
export function useScannerForgePr(connectorId: string | undefined, run: ScannerForgeRun | undefined): ScannerForgePrState {
	const messages = getMessage();
	const [info, setInfo] = useState<ScannerForgePrInfo | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [reload, setReload] = useState(0);
	const url =
		connectorId && run?.status === "succeeded"
			? `/api/scanners/${encodeURIComponent(connectorId)}/forge/${encodeURIComponent(run.id)}/pr`
			: "";

	useEffect(() => {
		setInfo(null);
		setError(null);
		setLoadError(null);
	}, [url]);

	useEffect(() => {
		if (!url) return;
		let active = true;
		setLoading(true);
		setLoadError(null);
		requestJson<ScannerForgePrInfo>(url, messages.SCANNER_PR_STATUS_FAILED)
			.then((body) => {
				if (active) setInfo(body);
			})
			.catch((err: unknown) => {
				if (active) setLoadError(err instanceof Error ? err.message : messages.SCANNER_PR_STATUS_FAILED);
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, [messages.SCANNER_PR_STATUS_FAILED, reload, url]);

	const create = useCallback(
		async (input: ScannerForgePrInput) => {
			if (!url) return false;
			setBusy(true);
			setError(null);
			try {
				const body = await requestJson<{ pullRequest: ScannerPullRequest }>(url, messages.SCANNER_PR_FAILED, {
					method: "POST",
					body: JSON.stringify(input),
				});
				setInfo({ pullRequest: body.pullRequest });
				// Load the live state of the new pull request.
				setReload((count) => count + 1);
				return true;
			} catch (err) {
				setError(err instanceof Error ? err.message : messages.SCANNER_PR_FAILED);
				return false;
			} finally {
				setBusy(false);
			}
		},
		[messages.SCANNER_PR_FAILED, url]
	);

	const update = useCallback(async () => {
		if (!url) return null;
		setBusy(true);
		setError(null);
		try {
			const body = await requestJson<{ run: ScannerForgeRun }>(url, messages.SCANNER_FORGE_PR_UPDATE_FAILED, {
				method: "PUT",
			});
			return body.run;
		} catch (err) {
			setError(err instanceof Error ? err.message : messages.SCANNER_FORGE_PR_UPDATE_FAILED);
			return null;
		} finally {
			setBusy(false);
		}
	}, [messages.SCANNER_FORGE_PR_UPDATE_FAILED, url]);

	const clearError = useCallback(() => setError(null), []);
	const reloadInfo = useCallback(() => setReload((count) => count + 1), []);

	return { info, loading, loadError, error, busy, reload: reloadInfo, create, update, clearError };
}
