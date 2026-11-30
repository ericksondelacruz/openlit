"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, GitPullRequest, Loader2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import getMessage from "@/constants/messages";
import type { ScannerForgePrInfo, ScannerForgePrInput } from "@/lib/platform/connectors/scanner/forge-pr";
import type { ScannerRepoAccess } from "@/lib/platform/connectors/scanner/github-pr";

type PathPreset = "claude" | "root" | "custom";

const ROOT_PATH = "SKILL.md";
// Same shape the server accepts (github-pr.ts); the server check is the one that counts.
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;

const PRESET_CHIP =
	"inline-flex h-7 items-center rounded-md border px-2 text-[11px] font-medium";
const PRESET_ACTIVE =
	"border-stone-900 bg-stone-900 text-white dark:border-stone-100 dark:bg-stone-100 dark:text-stone-900";
const PRESET_IDLE =
	"border-stone-200 text-stone-700 hover:bg-stone-50 dark:border-stone-800 dark:text-stone-300 dark:hover:bg-stone-900";

const ACCESS_TONE: Record<ScannerRepoAccess["status"], string> = {
	ok: "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/70 dark:bg-emerald-950/30 dark:text-emerald-300",
	warning: "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/30 dark:text-amber-300",
	blocked: "border-error/30 bg-error/5 text-error dark:bg-error/10",
};

function validBranch(value: string): boolean {
	return BRANCH.test(value) && !value.includes("..") && !/^[/-]/.test(value) && !/[/.]$/.test(value);
}

function validPath(value: string): boolean {
	return Boolean(value) && value.split("/").every((segment) => PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

function AccessIcon({ status }: { status: ScannerRepoAccess["status"] }) {
	if (status === "ok") return <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />;
	if (status === "warning") return <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />;
	return <XCircle className="mt-0.5 size-3.5 shrink-0" />;
}

export default function ScannerForgePrDialog({
	open,
	onOpenChange,
	repo,
	info,
	busy,
	error,
	loadError,
	onRetry,
	onSubmit,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	repo: string;
	/** Null while the token check loads or after it failed. */
	info: ScannerForgePrInfo | null;
	busy: boolean;
	error: string | null;
	loadError?: string | null;
	onRetry?: () => void;
	onSubmit: (input: ScannerForgePrInput) => void;
}) {
	const messages = getMessage();
	const defaults = info?.defaults;
	const access = info?.access;
	const [baseBranch, setBaseBranch] = useState("");
	const [branch, setBranch] = useState("");
	const [preset, setPreset] = useState<PathPreset>("claude");
	const [path, setPath] = useState("");
	const [title, setTitle] = useState("");
	const [body, setBody] = useState("");
	const [draft, setDraft] = useState(false);

	useEffect(() => {
		if (!open || !defaults) return;
		setBaseBranch(defaults.baseBranch);
		setBranch(defaults.branch);
		setPreset("claude");
		setPath(defaults.path);
		setTitle(defaults.title);
		setBody(defaults.body);
		setDraft(false);
	}, [defaults, open]);

	const choosePreset = (next: PathPreset) => {
		setPreset(next);
		if (next === "claude" && defaults) setPath(defaults.path);
		if (next === "root") setPath(ROOT_PATH);
	};

	const trimmed = { baseBranch: baseBranch.trim(), branch: branch.trim(), path: path.trim() };
	const problem = !defaults
		? null
		: !validBranch(trimmed.baseBranch) || !validBranch(trimmed.branch)
			? messages.SCANNER_PR_BRANCH_INVALID
			: trimmed.branch === trimmed.baseBranch
				? messages.SCANNER_PR_SAME_BRANCH
				: !validPath(trimmed.path)
					? messages.SCANNER_PR_PATH_INVALID
					: null;
	const canSubmit =
		Boolean(defaults) && !problem && Boolean(title.trim()) && access?.status !== "blocked" && !busy;

	const submit = () => {
		if (!canSubmit) return;
		onSubmit({ ...trimmed, title: title.trim(), body, draft });
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="flex w-[calc(100vw-2rem)] max-h-[90vh] max-w-2xl flex-col gap-0 overflow-hidden border-stone-200 bg-white p-0 text-stone-950 shadow-2xl dark:border-stone-800 dark:bg-stone-950 dark:text-stone-50 sm:max-w-2xl">
				<form
					className="flex min-h-0 flex-1 flex-col"
					onSubmit={(event) => {
						event.preventDefault();
						submit();
					}}
				>
					<DialogHeader className="shrink-0 space-y-1 border-b border-stone-200 px-6 py-4 pr-12 dark:border-stone-800">
						<DialogTitle>{messages.SCANNER_FORGE_PR_DIALOG_TITLE}</DialogTitle>
						<DialogDescription>{messages.SCANNER_FORGE_PR_DIALOG_DESCRIPTION(repo)}</DialogDescription>
					</DialogHeader>

					<div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
						{!info && loadError ? (
							<div
								role="alert"
								className="flex items-center justify-between gap-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs text-error dark:bg-error/10"
							>
								<span className="break-words">{loadError}</span>
								{onRetry ? (
									<Button type="button" size="sm" variant="outline" className="h-7 shrink-0" onClick={onRetry}>
										{messages.SCANNER_FORGE_PR_RETRY}
									</Button>
								) : null}
							</div>
						) : !info ? (
							<div
								role="status"
								className="flex items-center gap-2 rounded-md border border-stone-200 px-3 py-2 text-xs text-stone-600 dark:border-stone-800 dark:text-stone-300"
							>
								<Loader2 className="size-3.5 animate-spin" />
								{messages.SCANNER_FORGE_PR_LOADING}
							</div>
						) : null}
						<div className="grid gap-3 sm:grid-cols-2">
							<div className="space-y-1.5">
								<Label htmlFor="scanner-forge-pr-base" className="text-xs">
									{messages.SCANNER_PR_BASE_BRANCH_LABEL}
								</Label>
								<Input
									id="scanner-forge-pr-base"
									className="h-8 font-mono text-xs"
									value={baseBranch}
									onChange={(event) => setBaseBranch(event.target.value)}
								/>
							</div>
							<div className="space-y-1.5">
								<Label htmlFor="scanner-forge-pr-branch" className="text-xs">
									{messages.SCANNER_PR_NEW_BRANCH_LABEL}
								</Label>
								<Input
									id="scanner-forge-pr-branch"
									className="h-8 font-mono text-xs"
									value={branch}
									onChange={(event) => setBranch(event.target.value)}
								/>
							</div>
						</div>

						<div className="space-y-1.5">
							<Label htmlFor="scanner-forge-pr-path" className="text-xs">
								{messages.SCANNER_FORGE_PR_PATH_LABEL}
							</Label>
							<Input
								id="scanner-forge-pr-path"
								className="h-8 font-mono text-xs"
								value={path}
								readOnly={preset !== "custom"}
								onChange={(event) => setPath(event.target.value)}
							/>
							<div className="flex flex-wrap gap-1.5">
								{(
									[
										["claude", messages.SCANNER_FORGE_PR_PRESET_CLAUDE],
										["root", messages.SCANNER_FORGE_PR_PRESET_ROOT],
										["custom", messages.SCANNER_FORGE_PR_PRESET_CUSTOM],
									] as const
								).map(([key, label]) => (
									<button
										key={key}
										type="button"
										aria-pressed={preset === key}
										onClick={() => choosePreset(key)}
										className={`${PRESET_CHIP} ${preset === key ? PRESET_ACTIVE : PRESET_IDLE}`}
									>
										{label}
									</button>
								))}
							</div>
							<p className="text-[11px] leading-4 text-stone-500 dark:text-stone-400">
								{messages.SCANNER_FORGE_PR_PATH_HINT}
							</p>
						</div>

						<div className="space-y-1.5">
							<Label htmlFor="scanner-forge-pr-title" className="text-xs">
								{messages.SCANNER_PR_TITLE_LABEL}
							</Label>
							<Input
								id="scanner-forge-pr-title"
								className="h-8 text-xs"
								value={title}
								onChange={(event) => setTitle(event.target.value)}
							/>
						</div>

						<div className="space-y-1.5">
							<Label htmlFor="scanner-forge-pr-body" className="text-xs">
								{messages.SCANNER_PR_DESCRIPTION_LABEL}
							</Label>
							<Textarea
								id="scanner-forge-pr-body"
								className="min-h-28 text-xs"
								value={body}
								onChange={(event) => setBody(event.target.value)}
							/>
						</div>

						<div className="flex items-center justify-between gap-3 rounded-md border border-stone-200 px-3 py-2.5 dark:border-stone-800">
							<div className="min-w-0">
								<Label htmlFor="scanner-forge-pr-draft" className="text-xs">
									{messages.SCANNER_PR_DRAFT_LABEL}
								</Label>
								<p className="mt-0.5 text-[11px] text-stone-500 dark:text-stone-400">
									{messages.SCANNER_PR_DRAFT_HINT}
								</p>
							</div>
							<Switch id="scanner-forge-pr-draft" checked={draft} onCheckedChange={setDraft} />
						</div>

						{access ? (
							<div
								role="status"
								data-tone={access.status}
								className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs leading-5 ${ACCESS_TONE[access.status]}`}
							>
								<AccessIcon status={access.status} />
								<span>{access.message}</span>
							</div>
						) : null}

						{problem || error ? (
							<p role="alert" className="break-words text-xs leading-5 text-error">
								{problem || error}
							</p>
						) : null}
					</div>

					<DialogFooter className="shrink-0 gap-2 border-t border-stone-200 px-6 py-3 sm:justify-end dark:border-stone-800">
						<Button type="button" variant="outline" size="sm" className="h-8" onClick={() => onOpenChange(false)}>
							{messages.CANCEL}
						</Button>
						<Button type="submit" size="sm" className="h-8 gap-1.5" disabled={!canSubmit}>
							{busy ? <Loader2 className="size-3.5 animate-spin" /> : <GitPullRequest className="size-3.5" />}
							{messages.SCANNER_PR_CREATE}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
