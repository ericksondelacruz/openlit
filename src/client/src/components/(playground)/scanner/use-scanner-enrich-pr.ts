"use client";

import { useCallback, useEffect, useState } from "react";
import getMessage from "@/constants/messages";
import type { ScannerEnrichPrInfo } from "@/lib/platform/connectors/scanner/enrich-pr";
import type { ScannerEnrichRun } from "@/lib/platform/connectors/scanner/types";
import { requestJson } from "./use-scanner-enrich";

export interface ScannerEnrichPrState {
	info: ScannerEnrichPrInfo | null;
	loading: boolean;
	error: string | null;
	creating: boolean;
	create(input: { branch: string; title: string; draft: boolean }): Promise<void>;
}

/**
 * Pull request state for a succeeded Enrich run: the token check and
 * defaults before one exists, then the pull request and its live status.
 */
export function useScannerEnrichPr(connectorId: string | undefined, run: ScannerEnrichRun | null): ScannerEnrichPrState {
	const messages = getMessage();
	const [info, setInfo] = useState<ScannerEnrichPrInfo | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [reload, setReload] = useState(0);
	const ready = run?.status === "succeeded";
	const url =
		connectorId && run && ready
			? `/api/scanners/${encodeURIComponent(connectorId)}/enrich/${encodeURIComponent(run.id)}/pr`
			: "";

	useEffect(() => {
		setInfo(null);
		setError(null);
	}, [url]);

	useEffect(() => {
		if (!url) return;
		let active = true;
		setLoading(true);
		requestJson<ScannerEnrichPrInfo>(url, messages.SCANNER_PR_STATUS_FAILED)
			.then((body) => {
				if (active) setInfo(body);
			})
			.catch((err: unknown) => {
				if (active) setError(err instanceof Error ? err.message : messages.SCANNER_PR_STATUS_FAILED);
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, [messages.SCANNER_PR_STATUS_FAILED, reload, url]);

	const create = useCallback(
		async (input: { branch: string; title: string; draft: boolean }) => {
			if (!url) return;
			setCreating(true);
			setError(null);
			try {
				const body = await requestJson<{ pullRequest: NonNullable<ScannerEnrichPrInfo["pullRequest"]> }>(
					url,
					messages.SCANNER_PR_FAILED,
					{ method: "POST", body: JSON.stringify(input) }
				);
				setInfo({ pullRequest: body.pullRequest });
				// Load the live state and checks of the new pull request.
				setReload((count) => count + 1);
			} catch (err) {
				setError(err instanceof Error ? err.message : messages.SCANNER_PR_FAILED);
			} finally {
				setCreating(false);
			}
		},
		[messages.SCANNER_PR_FAILED, url]
	);

	return { info, loading, error, creating, create };
}
