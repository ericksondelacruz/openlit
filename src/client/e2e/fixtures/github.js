/**
 * Minimal GitHub REST API for the e2e suite (`OPENLIT_GITHUB_API_URL`).
 * Every repository resolves to one commit whose tarball is the fixture repo,
 * with a top-level directory as GitHub archives have. Pull request writes
 * (branches, file commits, pulls) are kept in memory: `GET /__state` returns
 * them for assertions and `POST /__reset` clears them.
 */
const { spawn } = require("child_process");
const { readFileSync } = require("fs");
const { createServer } = require("http");
const { join, normalize, sep } = require("path");

const PORT = Number(process.env.E2E_GITHUB_PORT || 3012);
const SHA = "826b268f0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f";
const PUSHED = "c0ffee0000000000000000000000000000000043";
const FIXTURES = __dirname;
const REPO_DIR = join(FIXTURES, "repo");
const PR_NUMBER = 43;

let state;
function reset() {
	state = { branches: [], files: {}, pulls: [] };
}
reset();

function json(response, status, body, headers = {}) {
	response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

function readBody(request) {
	return new Promise((resolve) => {
		let raw = "";
		request.on("data", (chunk) => (raw += chunk));
		request.on("end", () => {
			try {
				resolve(raw ? JSON.parse(raw) : {});
			} catch {
				resolve({});
			}
		});
	});
}

/** A fixture file, or a file committed earlier on that branch. */
function fileAt(ref, path) {
	const committed = state.files[ref] && state.files[ref][path];
	if (committed !== undefined) return Buffer.from(committed, "utf8");
	const file = normalize(join(REPO_DIR, path));
	if (!file.startsWith(`${REPO_DIR}${sep}`)) return null;
	try {
		return readFileSync(file);
	} catch {
		return null;
	}
}

createServer(async (request, response) => {
	const url = new URL(request.url || "/", "http://localhost");
	const path = decodeURIComponent(url.pathname);
	const method = request.method || "GET";
	let match;

	if (path === "/health") {
		response.writeHead(200).end("ok");
		return;
	}
	if (path === "/__state") return json(response, 200, state);
	if (path === "/__reset" && method === "POST") {
		reset();
		return json(response, 200, { ok: true });
	}
	if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/.test(path)) {
		return json(
			response,
			200,
			{ default_branch: "main", private: false, permissions: { push: true, pull: true } },
			{ "X-OAuth-Scopes": "repo" }
		);
	}
	if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/check-runs$/.test(path)) {
		return json(response, 200, {
			total_count: 2,
			check_runs: [
				{ status: "completed", conclusion: "success" },
				{ status: "completed", conclusion: "success" },
			],
		});
	}
	if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/commits\/.+$/.test(path)) {
		response.writeHead(200, { "Content-Type": "application/vnd.github.sha" }).end(SHA);
		return;
	}
	if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/tarball\/[0-9a-f]{40}$/.test(path)) {
		response.writeHead(200, { "Content-Type": "application/x-gzip" });
		const tar = spawn("tar", ["-czf", "-", "-C", FIXTURES, "repo"]);
		tar.stdout.pipe(response);
		return;
	}
	if ((match = path.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/))) {
		const file = match[1];
		if (method === "GET") {
			const content = fileAt(url.searchParams.get("ref") || "main", file);
			if (!content) return json(response, 404, { message: "Not Found" });
			response.writeHead(200, { "Content-Type": "application/vnd.github.raw" }).end(content);
			return;
		}
		if (method === "PUT") {
			const body = await readBody(request);
			const branch = String(body.branch || "");
			if (!state.branches.includes(branch)) return json(response, 404, { message: "Branch not found" });
			state.files[branch] = state.files[branch] || {};
			state.files[branch][file] = Buffer.from(String(body.content || ""), "base64").toString("utf8");
			return json(response, 200, { commit: { sha: PUSHED } });
		}
	}
	if (method === "POST" && /^\/repos\/[^/]+\/[^/]+\/git\/refs$/.test(path)) {
		const body = await readBody(request);
		const branch = String(body.ref || "").replace(/^refs\/heads\//, "");
		if (state.branches.includes(branch)) return json(response, 422, { message: "Reference already exists" });
		state.branches.push(branch);
		return json(response, 201, { ref: body.ref, object: { sha: body.sha } });
	}
	if (method === "DELETE" && (match = path.match(/^\/repos\/[^/]+\/[^/]+\/git\/refs\/heads\/(.+)$/))) {
		state.branches = state.branches.filter((branch) => branch !== match[1]);
		response.writeHead(204).end();
		return;
	}
	if (method === "POST" && (match = path.match(/^\/repos\/([^/]+\/[^/]+)\/pulls$/))) {
		const body = await readBody(request);
		const pull = { number: PR_NUMBER, html_url: `https://github.com/${match[1]}/pull/${PR_NUMBER}`, ...body };
		state.pulls.push(pull);
		return json(response, 201, pull);
	}
	if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(path)) {
		const pull = state.pulls[state.pulls.length - 1];
		if (!pull) return json(response, 404, { message: "Not Found" });
		return json(response, 200, { state: "open", merged_at: null, draft: Boolean(pull.draft), head: { sha: PUSHED } });
	}
	json(response, 404, { message: "Not Found" });
}).listen(PORT, () => {
	process.stdout.write(`fake GitHub API on ${PORT} serving ${REPO_DIR}\n`);
});
