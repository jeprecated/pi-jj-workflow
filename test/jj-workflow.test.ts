import test from "node:test";
import assert from "node:assert/strict";

import { __test__ as jjWorkflow } from "../extensions/jj-workflow.ts";

test("jj auto-commit reminder defaults on when config is absent or empty", () => {
	assert.equal(jjWorkflow.normalizeJjWorkflowConfig(undefined).autoCommitReminder, true);
	assert.equal(jjWorkflow.normalizeJjWorkflowConfig({}).autoCommitReminder, true);
});

test("jj auto-commit reminder can be disabled by project config", () => {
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
