import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import { formatCrashExtensionHint, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type BugReportHintContext = {
	maybeShowInstallChangeWarning(): boolean;
};

const maybeSuggestBugReport = Reflect.get(InteractiveMode.prototype, "maybeSuggestBugReport") as (
	this: BugReportHintContext,
	message: AssistantMessage,
) => void;

function errorMessage(errorMessage: string): AssistantMessage {
	return fauxAssistantMessage("", { stopReason: "error", errorMessage });
}

describe("InteractiveMode hints after an error", () => {
	test("identifies extensions with frames in a crash stack", () => {
		expect(formatCrashExtensionHint(["npm:pi-observational-memory"])).toBe(
			"A stack frame came from loaded extension `npm:pi-observational-memory`, which may be involved. Try disabling it with `pi config`, or run `pi -ne` to confirm.",
		);
		expect(formatCrashExtensionHint(undefined)).toBeUndefined();
	});

	test("does not check the install after retryable provider failures", () => {
		const context = { maybeShowInstallChangeWarning: vi.fn(() => false) };
		const failures = [
			"500 Internal Server Error",
			"502 Bad Gateway",
			"503 Service Unavailable",
			"504 Gateway Timeout",
			"429 Too Many Requests",
			"Provider overloaded",
			"Network connection lost",
			"Request timed out",
		];

		for (const failure of failures) maybeSuggestBugReport.call(context, errorMessage(failure));

		expect(context.maybeShowInstallChangeWarning).not.toHaveBeenCalled();
	});

	test("does not check the install after cancellations", () => {
		const context = { maybeShowInstallChangeWarning: vi.fn(() => false) };

		maybeSuggestBugReport.call(context, errorMessage("This operation was aborted"));
		maybeSuggestBugReport.call(context, errorMessage("Request cancelled"));
		maybeSuggestBugReport.call(context, fauxAssistantMessage("", { stopReason: "aborted" }));

		expect(context.maybeShowInstallChangeWarning).not.toHaveBeenCalled();
	});

	test("checks for a changed install after unexpected errors", () => {
		const context = { maybeShowInstallChangeWarning: vi.fn(() => true) };

		maybeSuggestBugReport.call(context, errorMessage("Cannot find module './worker.js'"));

		expect(context.maybeShowInstallChangeWarning).toHaveBeenCalledOnce();
	});
});
