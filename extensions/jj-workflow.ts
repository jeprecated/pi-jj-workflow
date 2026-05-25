import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { isToolCallEventType, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const JJ_GUIDANCE = `
Jujutsu (jj) workflow is required in this repository:
- Use jj commands instead of git commands. Do not run git status/diff/add/commit/checkout/branch/reset/rebase/log directly.
- Direct git commands are blocked by the jj-workflow extension while this Pi session is inside a jj repo. The jj git namespace is allowed when explicitly needed for remotes.
- Remember that jj's working copy is a commit and there is no staging area.
- For Nix flakes/builds, new files may be invisible to Nix until the working copy is snapshotted. If a Nix command cannot see a new file, run or ask to run jj new / jj commit first.
Useful mappings: git status -> jj st; git diff -> jj diff; git log -> jj log; git add -> not needed; git commit -> jj commit -m; git checkout branch -> jj edit <rev> or jj new <rev>; git branch -> jj bookmark; git reset/reflog -> jj undo / jj op log.`.trim();

const JJ_WORKFLOW_CONFIG_RELATIVE_PATH = path.join(".pi", "jj-workflow.json");
const AUTO_COMMIT_REMINDER_ENV = "PI_JJ_AUTO_COMMIT_REMINDER";
const LEGACY_AUTO_COMMIT_REMINDER_ENV = "PI_JJ_COMMIT_REMINDER";

const DEFAULT_JJ_WORKFLOW_CONFIG: JjWorkflowConfig = {
	autoCommitReminder: false,
};

const JJ_AUTO_COMMIT_REMINDER_PROMPT = `jj-workflow reminder: the repository still has uncommitted jj working-copy changes.

Before you finish, inspect \`jj status --no-pager\` and \`jj diff --summary --no-pager\`. If the changes are complete and in scope for this task, run relevant validation and commit them with \`jj commit -m "<conventional commit message>"\`. If the changes are unrelated, incomplete, or should not be committed, say so explicitly and ask the user what to do. After committing, verify with \`jj status --no-pager\`.`;

type JjWorkflowConfig = {
	autoCommitReminder: boolean;
};

type LoadedJjWorkflowConfig = {
	path: string;
	exists: boolean;
	config: JjWorkflowConfig;
	error?: string;
};

type AutoCommitReminderDecision = {
	active: boolean;
	enabled: boolean;
	hasChanges: boolean;
	hasPendingMessages: boolean;
	agentErrored: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeJjWorkflowConfig(value: unknown): JjWorkflowConfig {
	if (!isRecord(value)) return { ...DEFAULT_JJ_WORKFLOW_CONFIG };

	return {
		autoCommitReminder: typeof value.autoCommitReminder === "boolean" ? value.autoCommitReminder : DEFAULT_JJ_WORKFLOW_CONFIG.autoCommitReminder,
	};
}

function loadJjWorkflowConfig(cwd: string): LoadedJjWorkflowConfig {
	const configPath = path.join(cwd, JJ_WORKFLOW_CONFIG_RELATIVE_PATH);
	if (!fs.existsSync(configPath)) {
		return { path: configPath, exists: false, config: { ...DEFAULT_JJ_WORKFLOW_CONFIG } };
	}

	try {
		return {
			path: configPath,
			exists: true,
			config: normalizeJjWorkflowConfig(JSON.parse(fs.readFileSync(configPath, "utf8"))),
		};
	} catch (error) {
		return {
			path: configPath,
			exists: true,
			config: { ...DEFAULT_JJ_WORKFLOW_CONFIG },
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function parseBooleanSetting(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	switch (value.trim().toLowerCase()) {
		case "1":
		case "true":
		case "yes":
		case "on":
			return true;
		case "0":
		case "false":
		case "no":
		case "off":
			return false;
		default:
			return undefined;
	}
}

function resolveAutoCommitReminderEnabled(options: {
	config: JjWorkflowConfig;
	runtimeOverride?: boolean;
	cliDisabled?: boolean;
	env?: Record<string, string | undefined>;
}): boolean {
	if (options.runtimeOverride !== undefined) return options.runtimeOverride;
	if (options.cliDisabled) return false;

	const env = options.env ?? process.env;
	const envOverride = parseBooleanSetting(env[AUTO_COMMIT_REMINDER_ENV]) ?? parseBooleanSetting(env[LEGACY_AUTO_COMMIT_REMINDER_ENV]);
	return envOverride ?? options.config.autoCommitReminder;
}

function shouldSendAutoCommitReminder(decision: AutoCommitReminderDecision): boolean {
	return (
		decision.active &&
		decision.enabled &&
		decision.hasChanges &&
		!decision.hasPendingMessages &&
		!decision.agentErrored
	);
}

function normalizeDiffForFingerprint(diff: string): string | undefined {
	const normalized = diff.trim();
	return normalized.length > 0 ? normalized : undefined;
}

function jjChangeFingerprint(diff: string): string | undefined {
	const normalized = normalizeDiffForFingerprint(diff);
	if (normalized === undefined) return undefined;
	return crypto.createHash("sha256").update(normalized).digest("hex");
}

function jjFallbackSummaryFingerprint(diffSummary: string | undefined): string | undefined {
	const normalized = diffSummary
		?.split(/\r?\n/g)
		.map((line) => line.trim())
		.filter(Boolean)
		.sort()
		.join("\n");
	if (!normalized) return undefined;
	return crypto.createHash("sha256").update(`summary\0${normalized}`).digest("hex");
}

function stringLooksLikeServiceOverload(value: unknown, options: { allowCodes?: boolean } = {}): boolean {
	if (typeof value !== "string") return false;
	const normalized = value.toLowerCase();
	return (
		normalized.includes("servers are currently overloaded") ||
		(options.allowCodes === true && (normalized.includes("service_unavailable_error") || normalized.includes("server_is_overloaded")))
	);
}

function textFromContentBlocks(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const text = content
		.map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.join("");
	return text.length > 0 ? text : undefined;
}

function messageLooksErrored(message: unknown): boolean {
	// This intentionally detects failed/overloaded agent-end payloads only; benign
	// `.error` metadata is not enough to suppress the jj commit reminder.
	if (!isRecord(message)) return false;
	const type = typeof message.type === "string" ? message.type.toLowerCase() : "";
	const role = typeof message.role === "string" ? message.role.toLowerCase() : "";
	const status = typeof message.status === "string" ? message.status.toLowerCase() : "";
	const error = isRecord(message.error) ? message.error : undefined;
	const errorType = typeof error?.type === "string" ? error.type.toLowerCase() : "";
	const errorCode = typeof error?.code === "string" ? error.code.toLowerCase() : "";
	const errorMessage = typeof error?.message === "string" ? error.message : undefined;
	const messageText = typeof message.message === "string" ? message.message : undefined;
	const contentText = textFromContentBlocks(message.content);
	const hasExplicitErrorSignal = type === "error" || role === "error" || status === "error";
	return (
		errorType === "service_unavailable_error" ||
		errorCode === "server_is_overloaded" ||
		stringLooksLikeServiceOverload(errorMessage, { allowCodes: true }) ||
		(hasExplicitErrorSignal && (stringLooksLikeServiceOverload(messageText) || stringLooksLikeServiceOverload(contentText)))
	);
}

function agentEndLooksErrored(event: { messages?: unknown[] }): boolean {
	return event.messages?.some(messageLooksErrored) ?? false;
}

function diffSummaryHasChanges(diffSummary: string | undefined): boolean {
	return (diffSummary ?? "").trim().length > 0;
}

function diffSummaryChangedFileCount(diffSummary: string | undefined): number {
	return (diffSummary ?? "")
		.split(/\r?\n/g)
		.map((line) => line.trim())
		.filter(Boolean).length;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

function hasUsableUI(ctx: Pick<ExtensionContext, "hasUI">): boolean {
	try {
		return ctx.hasUI;
	} catch {
		return false;
	}
}

function jjFooterStatus(diffSummary: string | undefined): string {
	const changedFileCount = diffSummaryChangedFileCount(diffSummary);
	return changedFileCount > 0
		? `jj: uncommitted changes (${pluralize(changedFileCount, "file")})`
		: "jj: clean (no working-copy changes)";
}

function jjAutoCommitReminderPrompt(): string {
	return JJ_AUTO_COMMIT_REMINDER_PROMPT;
}

const GIT_REPLACEMENTS: Array<[RegExp, string]> = [
	[/\bgit\s+status\b/, "jj st"],
	[/\bgit\s+diff\b/, "jj diff"],
	[/\bgit\s+log\b/, "jj log"],
	[/\bgit\s+show\b/, "jj show <rev>"],
	[/\bgit\s+add\b/, "not needed in jj; files are tracked automatically"],
	[/\bgit\s+commit\b/, "jj commit -m <message>"],
	[/\bgit\s+checkout\b/, "jj edit <rev> or jj new <rev>"],
	[/\bgit\s+switch\b/, "jj edit <rev> or jj new <rev>"],
	[/\bgit\s+branch\b/, "jj bookmark list/create/move"],
	[/\bgit\s+reset\b/, "jj undo, jj restore, or jj op restore"],
	[/\bgit\s+rebase\b/, "jj rebase"],
	[/\bgit\s+merge\b/, "jj new <rev1> <rev2>"],
	[/\bgit\s+stash\b/, "usually jj new; use a separate change instead of stash"],
	[/\bgit\s+pull\b/, "jj git fetch && jj rebase -d <target>"],
	[/\bgit\s+fetch\b/, "jj git fetch"],
	[/\bgit\s+push\b/, "jj git push"],
];

type GitDetection = {
	segment: string;
	replacement: string;
};

function commandSegments(command: string): string[] {
	// This is a lightweight guard, not a full shell parser. We intentionally err on the
	// side of blocking likely direct-git invocations in jj repositories.
	return command
		.split(/(?:\n|&&|\|\||;)/g)
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => part.replace(/^\(?\s*/, "").trim());
}

function replacementFor(segment: string): string {
	const normalized = segment.replace(/["']/g, "");
	for (const [pattern, replacement] of GIT_REPLACEMENTS) {
		if (pattern.test(normalized)) return replacement;
	}
	return "this direct git command is blocked here; use the jj equivalent, or jj git fetch/push only when remote interop is explicitly needed";
}

function directGitSegment(command: string): GitDetection | undefined {
	const shellExecPattern = /\b(?:bash|sh|zsh)\s+-c\s+["'][^"']*\bgit\b|\beval\s+["'][^"']*\bgit\b/;

	for (const segment of commandSegments(command)) {
		if (segment.startsWith("#")) continue;
		if (/^\(?\s*jj\s+git\b/.test(segment)) continue;
		// Ignore quoted data/heredoc contents such as test vectors in scripts. Explicit
		// shell execution of quoted git commands is still caught by shellExecPattern.
		if (/^["'`]/.test(segment) && !shellExecPattern.test(segment)) continue;

		if (shellExecPattern.test(segment)) {
			return { segment, replacement: replacementFor(segment) };
		}

		const tokens = segment.split(/\s+/g).filter(Boolean);
		for (let index = 0; index < tokens.length; index++) {
			const token = tokens[index].replace(/^[($`]+/, "").replace(/[);`,]+$/, "");
			const basename = token.split(/[\\/]/).pop();
			const previous = tokens[index - 1]?.replace(/^[($`]+/, "").replace(/[);`,]+$/, "");
			if (basename === "git" && previous !== "jj") return { segment, replacement: replacementFor(segment) };
		}
	}
	return undefined;
}

function looksLikeNixCommand(command: string): boolean {
	return commandSegments(command).some((segment) =>
		/^(?:nix\s+(?:build|flake\s+(?:check|show|update|lock)|develop|run|shell|profile\s+install|copy|path-info|eval)|nix-build\b|nix-shell\b|nixos-rebuild\b|home-manager\b)/.test(segment),
	);
}

async function jjRepoRoot(pi: ExtensionAPI): Promise<string | undefined> {
	const result = await pi.exec("jj", ["root", "--no-pager"], { timeout: 5000 });
	if (result.code !== 0) return undefined;
	return result.stdout.trim() || undefined;
}

async function inJjRepo(pi: ExtensionAPI): Promise<boolean> {
	return (await jjRepoRoot(pi)) !== undefined;
}

async function jjStatus(pi: ExtensionAPI): Promise<string | undefined> {
	const result = await pi.exec("jj", ["status", "--no-pager"], { timeout: 5000 });
	if (result.code !== 0) return undefined;
	return result.stdout.trim();
}

async function jjDiffSummary(pi: ExtensionAPI): Promise<string | undefined> {
	const result = await pi.exec("jj", ["diff", "--summary", "--no-pager"], { timeout: 5000 });
	if (result.code !== 0) return undefined;
	return result.stdout.trim();
}

async function jjDiffForFingerprint(pi: ExtensionAPI): Promise<string | undefined> {
	const result = await pi.exec("jj", ["diff", "--no-pager"], { timeout: 5000 });
	if (result.code !== 0) return undefined;
	return result.stdout.trim();
}

async function jjHasChanges(pi: ExtensionAPI): Promise<boolean> {
	const summary = await jjDiffSummary(pi);
	return summary !== undefined && summary.length > 0;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function normalizeDescribeAllRevset(args: string): string {
	const trimmed = args.trim();
	return trimmed.length > 0 ? trimmed : "trunk()..@";
}

function jjDescribeAllPrompt(args: string): string {
	const revset = normalizeDescribeAllRevset(args);
	const quotedRevset = shellQuote(revset);

	return `Use jj (not git) to review all outstanding changes in revset ${revset}, decide how they should be organized, and give each resulting change a good conventional-commit description.

Run internally:
- \`JJ_CONFIG= jj log --no-pager -r ${quotedRevset}\`
- \`JJ_CONFIG= jj log --no-pager -s -r ${quotedRevset}\`
- \`jj diff -r REVID\` as needed

The first log command includes jj's graph output by default. Do not pass \`--graph\`; some jj versions do not support that flag. Do not mention routine command substitutions or tool chatter unless something blocks the analysis.

Be concise. The user wants an overview, not per-change essays. Prefer iconography and graphs over prose. Target <= 60 lines. Avoid wide box-drawing tables; use short Markdown tables or bullets with no multi-line cells.

Output format:

1. \`Legend\` — one line only:
   \`✅ keep  📝 describe  📦 commit files  ✂️ hunk split  ↩️ squash/absorb  🗑️ abandon  ⚠️ ask\`
2. \`Current\` — compact graph. One line per revision, e.g.:
   \`@ abc123 ⚠️ mixed: nvim + stt + pi + lock revert\`
   \`○ def456 ↩️ lock update (canceled by @)\`
3. \`Proposed\` — compact future graph from jj-log perspective. Keep graph topology correct:
   - \`@\` is only the final working-copy change and must end as a brand-new empty commit on top.
   - Committed/split-out changes are \`○\` lines below \`@\`, not \`@ <new1>\` / \`@ <new2>\`.
   - Do not put abandoned commits in the main future graph; show them in one separate \`🗑 Abandoned:\` line.
4. \`Plan\` — compact action list or small table with columns: \`Action | What | Command\`.
   - Prefer \`jj commit -m "MESSAGE" FILESETS...\` for whole-file groups currently in \`@\`. This both describes and moves that file group behind the working copy; do not follow it with separate \`jj desc\` for the new revision.
   - Use \`jj split\` only when splitting hunks within a file, splitting a non-working-copy revision, or when \`jj commit FILESETS...\` cannot express the operation.
   - For squashes/absorbs, show source → destination and whether \`jj absorb\`, \`jj squash FILESETS\`, or \`jj squash --interactive\` is safest.
   - If a child cancels a parent change, do not propose plain \`jj abandon PARENT\` unless you are sure the descendant will not keep a reverse patch. Prefer \`jj squash --from CHILD --into PARENT FILESETS...\` to cancel first, then \`jj abandon PARENT\` if empty.
   - Keep \`What\` to a short phrase, not a paragraph.
5. \`Ask\` — a single yes/no question if history-shaping is needed, or \`No approval needed; only descriptions updated.\`

Decision rules:
- Use conventional commit conventions (feat:, fix:, docs:, refactor:, test:, chore:).
- If a change is cohesive and only lacks a description, it is safe to run \`jj desc -r REVID -m "DESCRIPTION"\` without asking.
- If \`@\` contains multiple whole-file commit groups, propose repeated \`jj commit -m "MESSAGE" FILESETS...\` commands in the desired bottom-to-top order. Each command leaves the uncommitted remainder in a new \`@\`.
- If all remaining changes in \`@\` form one final commit, finish it with \`jj commit -m "MESSAGE" REMAINING_FILESETS...\` (or no filesets if everything remaining belongs there), so the end state is a new empty \`@\` on top.
- If \`@\` is already described and contains the final intended change, use \`jj new\` to leave a new empty \`@\` on top.
- If a change requires hunk-level selection, propose \`jj commit --interactive -m "MESSAGE"\` for \`@\` or \`jj split\` for non-\`@\` revisions, but do not run it without approval.
- If working-copy files/hunks belong in earlier mutable commits, propose squashing/absorbing them instead of making a new commit. Do not run commit-with-paths, split, squash, absorb, rebase, abandon, or other history-shaping commands without approval.
- Never rewrite immutable/public commits.
- If the revset is empty, say so in one sentence and stop.`;
}

async function sendJjWorkflowPrompt(pi: ExtensionAPI, commandName: string, prompt: string, ctx: Pick<ExtensionCommandContext, "ui" | "isIdle">) {
	if (!(await inJjRepo(pi).catch(() => false))) {
		ctx.ui.notify("Not in a jj repository.", "warning");
		return;
	}

	if (!ctx.isIdle()) {
		ctx.ui.notify(`Agent is busy. Queueing /${commandName} as a follow-up.`, "info");
		pi.sendUserMessage(prompt, { deliverAs: "followUp" });
		return;
	}

	pi.sendUserMessage(prompt);
}

async function runJjDescribeAll(pi: ExtensionAPI, args: string, ctx: Pick<ExtensionCommandContext, "ui" | "isIdle">) {
	await sendJjWorkflowPrompt(pi, "jj-describe-all", jjDescribeAllPrompt(args), ctx);
}

async function runJjFixConflicts(pi: ExtensionAPI, args: string, ctx: Pick<ExtensionCommandContext, "ui" | "isIdle">) {
	await sendJjWorkflowPrompt(pi, "jj-fix-conflicts", jjFixConflictsPrompt(args), ctx);
}

function jjFixConflictsPrompt(args: string): string {
	const revset = normalizeDescribeAllRevset(args.trim() || "conflicts()");
	const quotedRevset = shellQuote(revset);

	return `Use jj (not git) to fix conflicts in revset ${revset}.

Run internally:
- \`JJ_CONFIG= jj log --no-pager -r ${quotedRevset}\` to find conflicted revisions. If this is empty, say there are no conflicts and stop.
- For each conflicted revision: \`JJ_CONFIG= jj resolve --list -r REVID\`, \`jj show -r REVID --summary\`, \`jj diff -r REVID\`, and read/edit conflicted files as needed.

Be concise. Prefer a small graph plus checklist. Avoid long explanations unless a conflict is genuinely ambiguous.

Workflow:
1. Show \`Current\`: compact graph of conflicted revisions and files.
2. Resolve conflicts one revision at a time, bottom-to-top in stack order so descendants rebase cleanly.
3. If the conflicted revision is not \`@\`, use \`jj edit REVID\` before editing it. After resolving, continue to the next conflicted revision. End on a brand-new empty \`@\` on top of the resolved stack; use \`jj new\` if needed.
4. Prefer semantic manual resolution by editing files. Use \`jj resolve --tool :ours\` or \`:theirs\` only when that choice is obviously correct and say why in one short line.
5. After editing each conflicted revision, run \`jj resolve --list -r @\` (or that revision) to verify it is clean.
6. Run the smallest relevant validation command(s) for touched files if obvious from the repo. If not obvious, skip and say so.
7. Finish with:
   - \`Resolved\`: compact graph/list of resolved revisions.
   - \`Validation\`: commands run or skipped.
   - \`Remaining\`: any ambiguous conflict left for me, otherwise \`none\`.

Rules:
- Never use git commands.
- Do not rewrite immutable/public commits.
- Do not hide unresolved conflicts; if a conflict is ambiguous, stop and ask with the smallest possible question.
- Keep the final answer short and overview-oriented.`;
}

function parseJjDescribeAllAlias(text: string): string | undefined {
	const match = text.match(/^\s*\/jj\s+describe\s+all(?:\s+(.*))?\s*$/i);
	return match ? (match[1] ?? "") : undefined;
}

function parseJjFixConflictsAlias(text: string): string | undefined {
	const match = text.match(/^\s*\/jj\s+fix\s+conflicts(?:\s+(.*))?\s*$/i);
	return match ? (match[1] ?? "") : undefined;
}

export default function jjWorkflowExtension(pi: ExtensionAPI) {
	let active = false;
	let statusUpdateInFlight = false;
	let reminderCheckInFlight = false;
	const remindedChangeFingerprints = new Set<string>();
	let autoCommitReminderOverride: boolean | undefined;
	let jjWorkflowConfig: JjWorkflowConfig = { ...DEFAULT_JJ_WORKFLOW_CONFIG };
	let configErrorNotice: string | undefined;

	pi.registerFlag("no-jj-commit-reminder", {
		description: "Disable the jj commit reminder at agent end when enabled",
		type: "boolean",
		default: false,
	});

	function reloadJjWorkflowConfig(ctx: Pick<ExtensionContext, "cwd" | "hasUI" | "ui">): LoadedJjWorkflowConfig {
		const loaded = loadJjWorkflowConfig(ctx.cwd);
		jjWorkflowConfig = loaded.config;

		if (loaded.error) {
			const notice = `${loaded.path}: ${loaded.error}`;
			if (ctx.hasUI && configErrorNotice !== notice) ctx.ui.notify(`JJ workflow config ignored: ${notice}`, "warning");
			configErrorNotice = notice;
		} else {
			configErrorNotice = undefined;
		}

		return loaded;
	}

	function autoCommitReminderEnabled(): boolean {
		return resolveAutoCommitReminderEnabled({
			config: jjWorkflowConfig,
			runtimeOverride: autoCommitReminderOverride,
			cliDisabled: pi.getFlag("no-jj-commit-reminder") === true,
		});
	}

	async function maybeSendAutoCommitReminder(ctx: ExtensionContext, options: { agentErrored?: boolean; diffSummary?: string; diffForFingerprint?: string; repoRoot?: string; hasUI?: boolean } = {}) {
		// In print/json modes, Pi may invalidate the event ctx while awaited work is
		// still unwinding after agent_end. Capture the mode before any await and do
		// not touch ctx again when there is no UI to receive a reminder anyway.
		const hasUI = options.hasUI ?? hasUsableUI(ctx);
		if (!hasUI) return;
		if (reminderCheckInFlight) return;
		reminderCheckInFlight = true;
		try {
			reloadJjWorkflowConfig(ctx);
			const repoRoot = options.repoRoot ?? (await jjRepoRoot(pi).catch(() => undefined));
			active = repoRoot !== undefined;
			if (!active) return;

			const diffSummary = options.diffSummary ?? (await jjDiffSummary(pi).catch(() => undefined));
			const hasChanges = diffSummaryHasChanges(diffSummary);
			if (!hasChanges) remindedChangeFingerprints.clear();

			const cheapReminderDecision = {
				active,
				enabled: autoCommitReminderEnabled(),
				hasChanges,
				hasPendingMessages: ctx.hasPendingMessages(),
				agentErrored: options.agentErrored === true,
			};
			// Compute the expensive full diff only after cheap gates pass.
			if (!shouldSendAutoCommitReminder(cheapReminderDecision)) return;

			const diffForFingerprint = options.diffForFingerprint ?? (await jjDiffForFingerprint(pi).catch(() => undefined));
			const fingerprint = diffForFingerprint === undefined ? jjFallbackSummaryFingerprint(diffSummary) : jjChangeFingerprint(diffForFingerprint);
			// If both full-diff and fallback fingerprinting fail despite a dirty summary,
			// still debounce the reminder by repo so command failures cannot cause a loop.
			const scopedFingerprint = `${repoRoot}\0${fingerprint ?? "unknown-dirty-state"}`;
			if (remindedChangeFingerprints.has(scopedFingerprint)) return;

			remindedChangeFingerprints.add(scopedFingerprint);
			if (ctx.hasUI) ctx.ui.notify("jj working-copy changes remain; reminding agent to commit.", "info");
			pi.sendUserMessage(jjAutoCommitReminderPrompt(), { deliverAs: "followUp" });
		} finally {
			reminderCheckInFlight = false;
		}
	}

	async function updateStatus(ctx: ExtensionContext, diffSummary?: string, repoRoot?: string, options: { hasUI?: boolean } = {}) {
		const hasUI = options.hasUI ?? hasUsableUI(ctx);
		if (statusUpdateInFlight) return;
		statusUpdateInFlight = true;
		try {
			active = repoRoot !== undefined || (await inJjRepo(pi).catch(() => false));
			if (!active) {
				if (hasUI) ctx.ui.setStatus("jj", undefined);
				return;
			}
			const currentDiffSummary = diffSummary !== undefined ? diffSummary : await jjDiffSummary(pi).catch(() => undefined);
			const hasChanges = diffSummaryHasChanges(currentDiffSummary);
			if (!hasChanges) remindedChangeFingerprints.clear();
			if (hasUI) ctx.ui.setStatus("jj", jjFooterStatus(currentDiffSummary));
		} finally {
			statusUpdateInFlight = false;
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		remindedChangeFingerprints.clear();
		reloadJjWorkflowConfig(ctx);
		await updateStatus(ctx);
	});

	pi.on("agent_end", async (event, ctx) => {
		const hasUI = hasUsableUI(ctx);
		if (!hasUI) return;
		const repoRoot = await jjRepoRoot(pi).catch(() => undefined);
		const diffSummary = repoRoot !== undefined ? await jjDiffSummary(pi).catch(() => undefined) : undefined;
		await updateStatus(ctx, diffSummary, repoRoot, { hasUI });
		await maybeSendAutoCommitReminder(ctx, { agentErrored: agentEndLooksErrored(event), diffSummary, repoRoot, hasUI });
	});

	pi.on("before_agent_start", async (event) => {
		if (!active) return;
		// before_agent_start replaces the prompt for this handler in Pi's extension chain,
		// so preserve earlier handlers by appending to event.systemPrompt.
		return { systemPrompt: `${event.systemPrompt}\n\n${JJ_GUIDANCE}` };
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;
		active = await inJjRepo(pi).catch(() => false);
		if (!active) return;

		const detection = directGitSegment(event.input.command);
		if (detection) {
			return {
				block: true,
				reason: `Direct git command blocked by jj-workflow: ${detection.segment}\nUse: ${detection.replacement}`,
			};
		}

		if (looksLikeNixCommand(event.input.command) && (await jjHasChanges(pi).catch(() => false))) {
			ctx.ui.notify("jj working copy has changes. If Nix cannot see new files, snapshot first with /jj-snapshot-for-nix or jj new.", "warning");
		}
	});

	pi.on("input", async (event, ctx) => {
		const describeArgs = parseJjDescribeAllAlias(event.text);
		if (describeArgs !== undefined) {
			await runJjDescribeAll(pi, describeArgs, ctx);
			return { action: "handled" };
		}

		const fixConflictsArgs = parseJjFixConflictsAlias(event.text);
		if (fixConflictsArgs !== undefined) {
			await runJjFixConflicts(pi, fixConflictsArgs, ctx);
			return { action: "handled" };
		}
	});

	pi.registerCommand("jj-status", {
		description: "Show jj status and update the jj footer status.",
		handler: async (_args, ctx) => {
			active = await inJjRepo(pi).catch(() => false);
			if (!active) {
				ctx.ui.notify("Not in a jj repository.", "warning");
				ctx.ui.setStatus("jj", undefined);
				return;
			}
			const status = await jjStatus(pi);
			await updateStatus(ctx);
			ctx.ui.notify(status && status.length > 0 ? status : "jj status returned no output.", status !== undefined ? "info" : "error");
		},
	});

	pi.registerCommand("jj-log", {
		description: "Show a compact jj log for recent changes.",
		handler: async (_args, ctx) => {
			if (!(await inJjRepo(pi).catch(() => false))) {
				ctx.ui.notify("Not in a jj repository.", "warning");
				return;
			}
			const result = await pi.exec("jj", ["log", "--no-pager", "--limit", "12"], { timeout: 5000 });
			ctx.ui.notify(result.code === 0 ? result.stdout.trim() : result.stderr.trim() || "jj log failed", result.code === 0 ? "info" : "error");
		},
	});

	pi.registerCommand("jj-describe-all", {
		description: "Analyze outstanding jj changes, diagram current/future stack, describe commits, and propose splits/squashes when needed. Optional args: revset (default trunk()..@).",
		handler: async (args, ctx) => {
			await runJjDescribeAll(pi, args, ctx);
		},
	});

	pi.registerCommand("jj-fix-conflicts", {
		description: "Resolve jj conflicts with a compact graph/checklist workflow. Optional args: revset (default conflicts()).",
		handler: async (args, ctx) => {
			await runJjFixConflicts(pi, args, ctx);
		},
	});

	pi.registerCommand("jj-commit-reminder", {
		description: "Show or change the default-off jj commit reminder. Args: status|on|off|auto.",
		handler: async (args, ctx) => {
			const command = args.trim().toLowerCase();
			const loaded = reloadJjWorkflowConfig(ctx);
			const cliDisabled = pi.getFlag("no-jj-commit-reminder") === true;
			const envOverride = parseBooleanSetting(process.env[AUTO_COMMIT_REMINDER_ENV]) ?? parseBooleanSetting(process.env[LEGACY_AUTO_COMMIT_REMINDER_ENV]);

			if (command === "" || command === "status") {
				const configSource = loaded.exists ? `${loaded.path} (${loaded.config.autoCommitReminder ? "on" : "off"})` : `${loaded.path} not present (default off)`;
				const runtimeSource = autoCommitReminderOverride === undefined ? "auto" : autoCommitReminderOverride ? "on" : "off";
				const envSource = envOverride === undefined ? "unset" : envOverride ? "on" : "off";
				ctx.ui.notify(`JJ commit reminder: ${autoCommitReminderEnabled() ? "on" : "off"}. Config: ${configSource}. Runtime: ${runtimeSource}. Env: ${envSource}. CLI disabled: ${cliDisabled ? "yes" : "no"}.`, "info");
				return;
			}

			if (["on", "enable", "enabled", "true"].includes(command)) {
				autoCommitReminderOverride = true;
				remindedChangeFingerprints.clear();
				ctx.ui.notify("JJ commit reminder enabled for this session.", "info");
				return;
			}

			if (["off", "disable", "disabled", "false"].includes(command)) {
				autoCommitReminderOverride = false;
				ctx.ui.notify("JJ commit reminder disabled for this session.", "warning");
				return;
			}

			if (["auto", "default", "reset"].includes(command)) {
				autoCommitReminderOverride = undefined;
				remindedChangeFingerprints.clear();
				ctx.ui.notify("JJ commit reminder reset to config/default behavior.", "info");
				return;
			}

			ctx.ui.notify("Usage: /jj-commit-reminder [status|on|off|auto]", "warning");
		},
	});

	pi.registerCommand("jj-snapshot-for-nix", {
		description: "Run jj new after confirmation so Nix flakes can see newly created files.",
		handler: async (_args, ctx) => {
			if (!(await inJjRepo(pi).catch(() => false))) {
				ctx.ui.notify("Not in a jj repository.", "warning");
				return;
			}
			const ok = await ctx.ui.confirm("Snapshot with jj new?", "This snapshots the current working-copy change and starts a new empty change. Continue?");
			if (!ok) return;
			const result = await pi.exec("jj", ["new", "--no-pager"], { timeout: 10000 });
			await updateStatus(ctx);
			ctx.ui.notify(result.code === 0 ? result.stdout.trim() || "Created jj snapshot for Nix." : result.stderr.trim() || "jj new failed", result.code === 0 ? "info" : "error");
		},
	});
}

export const __test__ = {
	commandSegments,
	agentEndLooksErrored,
	directGitSegment,
	jjAutoCommitReminderPrompt,
	jjChangeFingerprint,
	jjDescribeAllPrompt,
	jjFallbackSummaryFingerprint,
	normalizeDiffForFingerprint,
	messageLooksErrored,
	diffSummaryChangedFileCount,
	diffSummaryHasChanges,
	jjFooterStatus,
	pluralize,
	hasUsableUI,
	stringLooksLikeServiceOverload,
	textFromContentBlocks,
	jjFixConflictsPrompt,
	jjRepoRoot,
	looksLikeNixCommand,
	normalizeDescribeAllRevset,
	normalizeJjWorkflowConfig,
	parseBooleanSetting,
	parseJjDescribeAllAlias,
	parseJjFixConflictsAlias,
	replacementFor,
	resolveAutoCommitReminderEnabled,
	shellQuote,
	shouldSendAutoCommitReminder,
};
