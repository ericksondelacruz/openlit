import { fireEvent, render, screen } from "@testing-library/react";
import ScannerForgePrDialog from "@/components/(playground)/scanner/scanner-forge-pr-dialog";
import type { ScannerForgePrInfo } from "@/lib/platform/connectors/scanner/forge-pr";
import {
	SCANNER_FORGE_PR_DIALOG_DESCRIPTION,
	SCANNER_FORGE_PR_DIALOG_TITLE,
	SCANNER_FORGE_PR_LOADING,
	SCANNER_FORGE_PR_RETRY,
	SCANNER_FORGE_PR_PATH_LABEL,
	SCANNER_FORGE_PR_PRESET_CLAUDE,
	SCANNER_FORGE_PR_PRESET_CUSTOM,
	SCANNER_FORGE_PR_PRESET_ROOT,
	SCANNER_PR_ACCESS_NO_TOKEN,
	SCANNER_PR_ACCESS_OK,
	SCANNER_PR_ACCESS_UNVERIFIED,
	SCANNER_PR_BASE_BRANCH_LABEL,
	SCANNER_PR_BRANCH_EXISTS,
	SCANNER_PR_CREATE,
	SCANNER_PR_DESCRIPTION_LABEL,
	SCANNER_PR_DRAFT_LABEL,
	SCANNER_PR_NEW_BRANCH_LABEL,
	SCANNER_PR_PATH_INVALID,
	SCANNER_PR_SAME_BRANCH,
	SCANNER_PR_TITLE_LABEL,
} from "@/constants/messages/en";

class ResizeObserverMock {
	observe() {}
	unobserve() {}
	disconnect() {}
}
Object.defineProperty(global, "ResizeObserver", { writable: true, value: ResizeObserverMock });

const REPO = "anthropics/claude-agent-sdk-demos";
const DEFAULTS = {
	baseBranch: "main",
	branch: "trustabl/pre-coding-skill",
	path: ".claude/skills/trustabl-pre-coding/SKILL.md",
	title: "chore: add Trustabl pre-coding skill for claude_sdk and mcp",
	body: "Adds a Trustabl Forge pre-coding skill.",
};
const OK: ScannerForgePrInfo = {
	access: { status: "ok", message: SCANNER_PR_ACCESS_OK(REPO), defaultBranch: "main" },
	defaults: DEFAULTS,
};

function renderDialog(over: Partial<Parameters<typeof ScannerForgePrDialog>[0]> = {}) {
	const props = {
		open: true,
		onOpenChange: jest.fn(),
		repo: REPO,
		info: OK,
		busy: false,
		error: null,
		loadError: null,
		onRetry: jest.fn(),
		onSubmit: jest.fn(),
		...over,
	};
	render(<ScannerForgePrDialog {...props} />);
	return props;
}

const create = () => screen.getByRole("button", { name: SCANNER_PR_CREATE });

describe("ScannerForgePrDialog loading", () => {
	it("says it is checking the repository while the token check loads", () => {
		renderDialog({ info: null, loadError: null });
		expect(screen.getByRole("status")).toHaveTextContent(SCANNER_FORGE_PR_LOADING);
		expect(create()).toBeDisabled();
	});

	it("shows why the token check failed, with Retry", () => {
		const props = renderDialog({ info: null, loadError: "Could not read the pull request from GitHub." });
		expect(screen.getByRole("alert")).toHaveTextContent("Could not read the pull request from GitHub.");
		fireEvent.click(screen.getByRole("button", { name: SCANNER_FORGE_PR_RETRY }));
		expect(props.onRetry).toHaveBeenCalled();
		expect(create()).toBeDisabled();
	});
});

describe("ScannerForgePrDialog", () => {
	it("prefills base, branch, Claude Code skill path, title and description from defaults; draft off", () => {
		renderDialog();
		expect(screen.getByRole("dialog", { name: SCANNER_FORGE_PR_DIALOG_TITLE })).toBeInTheDocument();
		expect(screen.getByText(SCANNER_FORGE_PR_DIALOG_DESCRIPTION(REPO))).toBeInTheDocument();
		expect(screen.getByLabelText(SCANNER_PR_BASE_BRANCH_LABEL)).toHaveValue("main");
		expect(screen.getByLabelText(SCANNER_PR_NEW_BRANCH_LABEL)).toHaveValue(DEFAULTS.branch);
		expect(screen.getByLabelText(SCANNER_FORGE_PR_PATH_LABEL)).toHaveValue(DEFAULTS.path);
		expect(screen.getByRole("button", { name: SCANNER_FORGE_PR_PRESET_CLAUDE })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByLabelText(SCANNER_PR_TITLE_LABEL)).toHaveValue(DEFAULTS.title);
		expect(screen.getByLabelText(SCANNER_PR_DESCRIPTION_LABEL)).toHaveValue(DEFAULTS.body);
		expect(screen.getByRole("switch", { name: SCANNER_PR_DRAFT_LABEL })).not.toBeChecked();
		expect(create()).toBeEnabled();
	});

	it("Repository root preset sets SKILL.md; Custom path makes the field editable", () => {
		renderDialog();
		const path = screen.getByLabelText(SCANNER_FORGE_PR_PATH_LABEL);
		expect(path).toHaveAttribute("readonly");
		fireEvent.click(screen.getByRole("button", { name: SCANNER_FORGE_PR_PRESET_ROOT }));
		expect(path).toHaveValue("SKILL.md");
		fireEvent.click(screen.getByRole("button", { name: SCANNER_FORGE_PR_PRESET_CUSTOM }));
		expect(path).not.toHaveAttribute("readonly");
		fireEvent.change(path, { target: { value: "docs/agents/SKILL.md" } });
		expect(path).toHaveValue("docs/agents/SKILL.md");
	});

	it("shows the access box by status; a blocked token disables Create pull request", () => {
		const { unmount } = render(
			<ScannerForgePrDialog
				open
				onOpenChange={jest.fn()}
				repo={REPO}
				info={{ ...OK, access: { status: "warning", message: SCANNER_PR_ACCESS_UNVERIFIED(REPO) } }}
				busy={false}
				error={null}
				onSubmit={jest.fn()}
			/>
		);
		expect(screen.getByRole("status")).toHaveTextContent(SCANNER_PR_ACCESS_UNVERIFIED(REPO));
		expect(screen.getByRole("status")).toHaveAttribute("data-tone", "warning");
		expect(create()).toBeEnabled();
		unmount();
		renderDialog({ info: { ...OK, access: { status: "blocked", message: SCANNER_PR_ACCESS_NO_TOKEN } } });
		expect(screen.getByRole("status")).toHaveTextContent(SCANNER_PR_ACCESS_NO_TOKEN);
		expect(screen.getByRole("status")).toHaveAttribute("data-tone", "blocked");
		expect(create()).toBeDisabled();
	});

	it("rejects an invalid path or the base branch as the new branch before submit, with the message", () => {
		const props = renderDialog();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_FORGE_PR_PRESET_CUSTOM }));
		fireEvent.change(screen.getByLabelText(SCANNER_FORGE_PR_PATH_LABEL), { target: { value: "../escape.md" } });
		expect(screen.getByText(SCANNER_PR_PATH_INVALID)).toBeInTheDocument();
		expect(create()).toBeDisabled();
		fireEvent.change(screen.getByLabelText(SCANNER_FORGE_PR_PATH_LABEL), { target: { value: "SKILL.md" } });
		fireEvent.change(screen.getByLabelText(SCANNER_PR_NEW_BRANCH_LABEL), { target: { value: "main" } });
		expect(screen.getByText(SCANNER_PR_SAME_BRANCH)).toBeInTheDocument();
		expect(create()).toBeDisabled();
		fireEvent.click(create());
		expect(props.onSubmit).not.toHaveBeenCalled();
	});

	it("submits { baseBranch, branch, path, title, body, draft } and shows a server error inline", () => {
		const props = renderDialog({ error: SCANNER_PR_BRANCH_EXISTS(DEFAULTS.branch) });
		expect(screen.getByText(SCANNER_PR_BRANCH_EXISTS(DEFAULTS.branch))).toBeInTheDocument();
		fireEvent.click(screen.getByRole("switch", { name: SCANNER_PR_DRAFT_LABEL }));
		fireEvent.change(screen.getByLabelText(SCANNER_PR_TITLE_LABEL), { target: { value: "  chore: add skill  " } });
		fireEvent.click(create());
		expect(props.onSubmit).toHaveBeenCalledWith({
			baseBranch: "main",
			branch: DEFAULTS.branch,
			path: DEFAULTS.path,
			title: "chore: add skill",
			body: DEFAULTS.body,
			draft: true,
		});
	});

	it("disables Create pull request while submitting", () => {
		renderDialog({ busy: true });
		expect(create()).toBeDisabled();
	});
});
