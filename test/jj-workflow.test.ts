import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { __test__ as jjWorkflow } from "../extensions/jj-workflow.ts";

test("jj auto-commit reminder defaults off when config is absent or empty", () => {
	assert.equal(jjWorkflow.normalizeJjWorkflowConfig(undefined).autoCommitReminder, false);
	assert.equal(jjWorkflow.normalizeJjWorkflowConfig({}).autoCommitReminder, false);
});

test("jj auto-commit reminder can be configured by project config", () => {
	assert.equal(jjWorkflow.normalizeJjWorkflowConfig({ autoCommitReminder: true }).autoCommitReminder, true);
	assert.equal(jjWorkflow.normalizeJjWorkflowConfig({ autoCommitReminder: false }).autoCommitReminder, false);
});

test("jj auto-commit reminder resolver honors overrides", () => {
	const config = { autoCommitReminder: true };
	assert.equal(jjWorkflow.resolveAutoCommitReminderEnabled({ config, cliDisabled: true }), false);
	assert.equal(jjWorkflow.resolveAutoCommitReminderEnabled({ config, env: { PI_JJ_AUTO_COMMIT_REMINDER: "off" } }), false);
	assert.equal(jjWorkflow.resolveAutoCommitReminderEnabled({ config, cliDisabled: true, env: { PI_JJ_AUTO_COMMIT_REMINDER: "on" } }), false);
	assert.equal(jjWorkflow.resolveAutoCommitReminderEnabled({ config: { autoCommitReminder: false }, runtimeOverride: true }), true);
});

test("jj auto-commit reminder trigger only fires for dirty idle non-error jj repos", () => {
	const base = {
		active: true,
		enabled: true,
		hasChanges: true,
		hasPendingMessages: false,
		agentErrored: false,
	};

	assert.equal(jjWorkflow.shouldSendAutoCommitReminder(base), true);
	assert.equal(jjWorkflow.shouldSendAutoCommitReminder({ ...base, active: false }), false);
	assert.equal(jjWorkflow.shouldSendAutoCommitReminder({ ...base, enabled: false }), false);
	assert.equal(jjWorkflow.shouldSendAutoCommitReminder({ ...base, hasChanges: false }), false);
	assert.equal(jjWorkflow.shouldSendAutoCommitReminder({ ...base, hasPendingMessages: true }), false);
	assert.equal(jjWorkflow.shouldSendAutoCommitReminder({ ...base, agentErrored: true }), false);
});

test("jj auto-commit reminder fingerprints unchanged dirty states", () => {
	const first = jjWorkflow.jjChangeFingerprint("Modified regular file package.json:\n- old\n+ new\n");
	const second = jjWorkflow.jjChangeFingerprint("Modified regular file package.json:\n- old\n+ new");
	const changed = jjWorkflow.jjChangeFingerprint("Modified regular file package.json:\n- old\n+ newer");

	assert.equal(first, second);
	assert.equal(jjWorkflow.normalizeDiffForFingerprint("\n  Modified regular file package.json:\n- old\n+ new\n"), "Modified regular file package.json:\n- old\n+ new");
	assert.notEqual(first, changed);
	assert.equal(jjWorkflow.jjChangeFingerprint("\n\t"), undefined);
	assert.equal(jjWorkflow.diffSummaryHasChanges("A .test\n"), true);
	assert.equal(jjWorkflow.diffSummaryHasChanges("\n\t"), false);
	assert.equal(jjWorkflow.diffSummaryHasChanges(undefined), false);
});

test("jj auto-commit reminder has a stable summary fallback fingerprint", () => {
	const first = jjWorkflow.jjFallbackSummaryFingerprint("M package.json\nA .test\n");
	const second = jjWorkflow.jjFallbackSummaryFingerprint("A .test\nM package.json");
	const changed = jjWorkflow.jjFallbackSummaryFingerprint("A .test\nM README.md");

	assert.equal(first, second);
	assert.notEqual(first, changed);
	assert.equal(jjWorkflow.jjFallbackSummaryFingerprint("\n\t"), undefined);
	assert.equal(jjWorkflow.jjFallbackSummaryFingerprint(undefined), undefined);
});

test("jj auto-commit reminder overload string matching is scoped", () => {
	assert.equal(jjWorkflow.stringLooksLikeServiceOverload("Our servers are currently overloaded."), true);
	assert.equal(jjWorkflow.stringLooksLikeServiceOverload("server_is_overloaded"), false);
	assert.equal(jjWorkflow.stringLooksLikeServiceOverload("server_is_overloaded", { allowCodes: true }), true);
});

test("jj auto-commit reminder suppresses overloaded/error turns", () => {
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({}), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: ["a string"] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ type: "error", message: "boom" }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ role: "assistant", content: "server_is_overloaded" }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ type: "error", content: "Our servers are currently overloaded. Please try again later." }] }), true);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ status: "error", content: [{ type: "text", text: "Our servers are currently overloaded." }] }] }), true);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ status: "error", content: [{ type: "image", text: "Our servers are currently overloaded." }] }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ role: "assistant", content: "Our servers are currently overloaded, but I retried and completed the task." }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ role: "assistant", content: [{ type: "text", text: "Our servers are currently overloaded, but I retried and completed the task." }] }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ role: "assistant", content: "this is not an error" }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ role: "assistant", content: "The error service_unavailable_error was resolved." }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ error: { type: "service_unavailable_error", code: "server_is_overloaded" } }] }), true);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ error: { type: "info", code: "ok" } }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ role: "assistant", content: "done" }] }), false);
});

test("jj auto-commit reminder error detection is serialization-safe", () => {
	const circular: Record<string, unknown> = {};
	circular.self = circular;

	assert.doesNotThrow(() => jjWorkflow.agentEndLooksErrored({ messages: [{ value: 1n }] }));
	assert.doesNotThrow(() => jjWorkflow.agentEndLooksErrored({ messages: [circular] }));
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [{ value: 1n }] }), false);
	assert.equal(jjWorkflow.agentEndLooksErrored({ messages: [circular] }), false);
});

test("jj auto-commit reminder prompt steers the agent to use jj commit", () => {
	const prompt = jjWorkflow.jjAutoCommitReminderPrompt();
	assert.match(prompt, /jj commit -m/);
	assert.match(prompt, /jj status --no-pager/);
	assert.doesNotMatch(prompt, /git commit/);
});

test("print mode does not report stale ctx after agent_end async status work", (t) => {
	const hasPi = spawnSync("pi", ["--version"], { encoding: "utf8" });
	if (hasPi.error || hasPi.status !== 0) t.skip("pi executable is not available");

	const cwd = mkdtempSync(join(tmpdir(), "pi-jj-workflow-print-"));
	const piHome = mkdtempSync(join(tmpdir(), "pi-jj-workflow-home-"));
	const extensionPath = resolve("extensions", "jj-workflow.ts");
	const result = spawnSync(
		"pi",
		[
			"--offline",
			"--no-session",
			"--no-context-files",
			"--no-skills",
			"--no-themes",
			"--no-extensions",
			"-e",
			extensionPath,
			"-p",
			"print exactly: ok",
		],
		{
			cwd,
			encoding: "utf8",
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: piHome,
				PI_OFFLINE: "1",
				MCP_DIRECT_TOOLS: "__none__",
			},
		},
	);

	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /ok/);
	assert.doesNotMatch(result.stderr, /stale after session replacement or reload/);
});
