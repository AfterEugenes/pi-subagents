import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	DynamicBorder,
	Key,
	type KeybindingsManager,
	Markdown,
	matchesKey,
	MouseRegion,
	Spacer,
	Text,
	truncateToWidth,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";

export type SubagentStatus = "pending" | "running" | "completed" | "failed" | "aborted";

export interface SubagentRunRecord {
	id: string;
	index: number;
	agent: string;
	agentSource: "user" | "project" | "builtin" | "unknown";
	mode: "single" | "parallel" | "chain";
	step?: number;
	task: string;
	systemPrompt: string;
	cwd: string;
	tools?: string[];
	model?: string;
	status: SubagentStatus;
	startedAt: number;
	finishedAt?: number;
	messages: Message[];
	stderr: string;
	errorMessage?: string;
	usage: {
		input: number;
		output: number;
		cost: number;
		turns: number;
	};
	abort?: () => void;
}

export function summarizeText(text: string, maxLen = 72): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (!singleLine) return "(no instruction)";
	if (singleLine.length <= maxLen) return singleLine;
	return `${singleLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function getFinalAssistantText(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg?.role === "assistant") {
			const parts: string[] = [];
			for (const part of msg.content) {
				if (part.type === "text" && part.text.trim()) parts.push(part.text);
			}
			if (parts.length > 0) return parts.join("\n\n");
		}
	}
	return "";
}

export function getLastActivity(record: SubagentRunRecord): string {
	for (let i = record.messages.length - 1; i >= 0; i--) {
		const msg = record.messages[i];
		if (!msg || msg.role !== "assistant") continue;
		for (let j = msg.content.length - 1; j >= 0; j--) {
			const part = msg.content[j];
			if (part?.type === "toolCall") {
				return `→ ${part.name}`;
			}
			if (part?.type === "text" && part.text.trim()) {
				return summarizeText(part.text, 44);
			}
		}
	}
	if (record.status === "running") return "working…";
	if (record.status === "pending") return "queued…";
	return "";
}

function statusIcon(status: SubagentStatus, theme: Theme): string {
	switch (status) {
		case "pending":
			return theme.fg("muted", "○");
		case "running":
			return theme.fg("warning", "⏳");
		case "completed":
			return theme.fg("success", "✓");
		case "failed":
			return theme.fg("error", "✗");
		case "aborted":
			return theme.fg("warning", "■");
	}
}

function formatElapsed(record: SubagentRunRecord): string {
	const end = record.finishedAt ?? Date.now();
	const sec = Math.max(0, Math.round((end - record.startedAt) / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return `${min}m${rem}s`;
}

/**
 * Sticky widget rendered right above the text input editor.
 * Each subagent row is wrapped in a MouseRegion so clicking it opens the inspector.
 */
export class StickySubagentsWidget implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly getRuns: () => SubagentRunRecord[];
	private readonly onSelectRun: (runId: string) => void;
	private readonly onOpenAll: () => void;
	private timer?: ReturnType<typeof setInterval>;

	constructor(
		tui: TUI,
		theme: Theme,
		getRuns: () => SubagentRunRecord[],
		onSelectRun: (runId: string) => void,
		onOpenAll: () => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.getRuns = getRuns;
		this.onSelectRun = onSelectRun;
		this.onOpenAll = onOpenAll;
		this.timer = setInterval(() => {
			const active = this.getRuns().some((r) => r.status === "running" || r.status === "pending");
			if (active) this.tui.requestRender();
		}, 1000);
		this.timer.unref?.();
	}

	private buildTree(): Container {
		const runs = this.getRuns();
		const root = new Container();
		if (runs.length === 0) return root;

		const activeCount = runs.filter((r) => r.status === "running" || r.status === "pending").length;
		const headerLeft =
			this.theme.fg("accent", this.theme.bold("⚡ Subagents")) +
			this.theme.fg("muted", ` (${activeCount > 0 ? `${activeCount} active / ` : ""}${runs.length} total)`);
		const headerRight = this.theme.fg("dim", " [click row or Ctrl+Shift+S to inspect]");
		const headerRow = new MouseRegion(new Text(`${headerLeft}${headerRight}`, 1, 0), (ev) => {
			if (ev.type === "click" && ev.button === "left") {
				this.onOpenAll();
				return { handled: true };
			}
			return undefined;
		});
		root.addChild(headerRow);

		// Show up to 5 most recent runs in the sticky bar so it never crowds the editor
		const visibleRuns = runs.slice(-5);
		for (const run of visibleRuns) {
			const icon = statusIcon(run.status, this.theme);
			const badge = this.theme.fg("accent", this.theme.bold(`#${run.index} ${run.agent}`));
			const elapsed = this.theme.fg("dim", `(${formatElapsed(run)})`);
			const activity = getLastActivity(run);
			const activityPart = activity ? this.theme.fg("muted", ` [${activity}]`) : "";
			const summary = this.theme.fg("text", ` ${summarizeText(run.task, 58)}`);

			const line = new Text(`  ${icon} ${badge} ${elapsed}${summary}${activityPart}`, 1, 0);
			const clickable = new MouseRegion(line, (ev) => {
				if (ev.type === "click" && ev.button === "left") {
					this.onSelectRun(run.id);
					return { handled: true };
				}
				return undefined;
			});
			root.addChild(clickable);
		}

		return root;
	}

	render(width: number): readonly string[] {
		return this.buildTree().render(width);
	}

	handleMouse(event: any): any {
		return this.buildTree().handleMouse(event);
	}

	invalidate(): void {}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}
}

type InspectorTab = "context" | "session" | "output";

export async function openSubagentInspector(
	ui: ExtensionUIContext,
	runs: SubagentRunRecord[],
	initialRunId?: string,
	onClearCompleted?: () => void,
): Promise<void> {
	if (runs.length === 0) {
		ui.notify("No subagents have been started in this session yet.", "info");
		return;
	}

	await ui.custom<void>(
		(tui, theme, keybindings, done) => {
			let selectedIdx = initialRunId
				? Math.max(
						0,
						runs.findIndex((r) => r.id === initialRunId),
					)
				: runs.length - 1;
			let tab: InspectorTab = "context";
			let scrollOffset = 0;
			const mdTheme = getMarkdownTheme();

			const refreshTimer = setInterval(() => {
				const current = runs[selectedIdx];
				if (current && (current.status === "running" || current.status === "pending")) {
					tui.requestRender();
				}
			}, 800);
			refreshTimer.unref?.();

			const renderBodyLines = (run: SubagentRunRecord, width: number): string[] => {
				const contentWidth = Math.max(20, width - 4);
				const lines: string[] = [];

				if (tab === "context") {
					lines.push(theme.fg("accent", theme.bold("Agent Metadata")));
					lines.push(`  Name:    ${run.agent} (${run.agentSource})`);
					lines.push(`  Mode:    ${run.mode}${run.step ? ` (step ${run.step})` : ""}`);
					lines.push(`  Status:  ${run.status} (${formatElapsed(run)})`);
					lines.push(`  Model:   ${run.model ?? "inherited"}`);
					lines.push(`  CWD:     ${run.cwd}`);
					lines.push(`  Tools:   ${run.tools && run.tools.length > 0 ? run.tools.join(", ") : "(all active tools)"}`);
					lines.push("");
					lines.push(theme.fg("accent", theme.bold("Task Instruction")));
					const taskMd = new Markdown(run.task || "(empty)", 1, 0, mdTheme);
					lines.push(...taskMd.render(contentWidth));
					lines.push("");
					lines.push(theme.fg("accent", theme.bold("System Prompt / Context")));
					const promptMd = new Markdown(run.systemPrompt || "(default system prompt)", 1, 0, mdTheme);
					lines.push(...promptMd.render(contentWidth));
				} else if (tab === "session") {
					lines.push(
						theme.fg(
							"accent",
							theme.bold(
								`Session Transcript (${run.messages.length} messages · ${run.usage.turns} turns · $${run.usage.cost.toFixed(4)})`,
							),
						),
					);
					lines.push("");
					if (run.messages.length === 0) {
						lines.push(theme.fg("muted", "  (no session messages recorded yet)"));
					}
					for (const msg of run.messages) {
						if (msg.role === "user") {
							lines.push(theme.fg("accent", "[USER]"));
							const txt = msg.content
								.filter((p): p is { type: "text"; text: string } => p.type === "text")
								.map((p) => p.text)
								.join("\n");
							lines.push(...new Markdown(txt, 1, 0, mdTheme).render(contentWidth));
							lines.push("");
						} else if (msg.role === "assistant") {
							lines.push(theme.fg("success", "[ASSISTANT]"));
							for (const part of msg.content) {
								if (part.type === "toolCall") {
									lines.push(
										`  ${theme.fg("warning", "→ tool_call:")} ${theme.bold(part.name)} ${theme.fg("dim", JSON.stringify(part.arguments))}`,
									);
								} else if (part.type === "text" && part.text.trim()) {
									lines.push(...new Markdown(part.text, 1, 0, mdTheme).render(contentWidth));
								}
							}
							lines.push("");
						} else if (msg.role === "toolResult") {
							const out = msg.content
								.filter((p): p is { type: "text"; text: string } => p.type === "text")
								.map((p) => p.text)
								.join("\n");
							const preview = out.length > 600 ? `${out.slice(0, 600)}\n… (truncated)` : out;
							lines.push(theme.fg("muted", `[TOOL RESULT: ${msg.toolName}]`));
							for (const l of preview.split("\n")) {
								lines.push(theme.fg("dim", `  ${l}`));
							}
							lines.push("");
						}
					}
					if (run.stderr.trim()) {
						lines.push(theme.fg("error", "[STDERR]"));
						for (const l of run.stderr.trim().split("\n")) lines.push(theme.fg("error", `  ${l}`));
					}
				} else {
					lines.push(theme.fg("accent", theme.bold("Final Output")));
					lines.push("");
					if (run.errorMessage) {
						lines.push(theme.fg("error", `Error: ${run.errorMessage}`));
						lines.push("");
					}
					const finalOut = getFinalAssistantText(run.messages) || "(no final output yet)";
					lines.push(...new Markdown(finalOut, 1, 0, mdTheme).render(contentWidth));
				}

				return lines;
			};

			return {
				render(width: number): string[] {
					const run = runs[selectedIdx] ?? runs[runs.length - 1] ?? runs[0];
					if (!run) return ["No subagents"];

					const topBorder = new DynamicBorder((s) => theme.fg("accent", s));
					const out: string[] = [...topBorder.render(width)];

					// Subagent selector strip
					const pills = runs.map((r, idx) => {
						const label = `${statusIcon(r.status, theme)} #${r.index} ${r.agent}`;
						return idx === selectedIdx
							? theme.style(` ${label} `, { fg: "accent", bg: "selectedBg", bold: true })
							: theme.fg("muted", ` ${label} `);
					});
					out.push(truncateToWidth(` ${pills.join(" ")}`, width));

					// Tab strip
					const tabs: { id: InspectorTab; label: string }[] = [
						{ id: "context", label: "1: Context & Prompt" },
						{ id: "session", label: "2: Session Log" },
						{ id: "output", label: "3: Output" },
					];
					const tabLine = tabs
						.map((t) =>
							t.id === tab
								? theme.fg("accent", theme.bold(`[${t.label}]`))
								: theme.fg("dim", ` ${t.label} `),
						)
						.join("  ");
					out.push(truncateToWidth(` ${tabLine}`, width));
					out.push(truncateToWidth(theme.fg("border", "─".repeat(Math.max(1, width))), width));

					// Scrollable body
					const allBody = renderBodyLines(run, width);
					const viewportHeight = Math.max(8, (tui.terminal.rows || 28) - 8);
					const maxScroll = Math.max(0, allBody.length - viewportHeight);
					if (scrollOffset > maxScroll) scrollOffset = maxScroll;
					const slice = allBody.slice(scrollOffset, scrollOffset + viewportHeight);
					for (const line of slice) {
						out.push(truncateToWidth(` ${line}`, width));
					}
					for (let pad = slice.length; pad < viewportHeight; pad++) {
						out.push("");
					}

					out.push(truncateToWidth(theme.fg("border", "─".repeat(Math.max(1, width))), width));
					const help =
						"←/→ switch agent · 1/2/3 tabs · ↑/↓/PgUp/PgDn scroll · k kill running · c clear done · Esc close";
					out.push(truncateToWidth(theme.fg("dim", ` ${help}`), width));
					out.push(...topBorder.render(width));
					return out.map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width) : l));
				},
				handleInput(data: string): void {
					if (keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape) || data === "q") {
						done();
						return;
					}
					if (matchesKey(data, Key.left) || data === "[") {
						selectedIdx = (selectedIdx - 1 + runs.length) % runs.length;
						scrollOffset = 0;
					} else if (matchesKey(data, Key.right) || data === "]") {
						selectedIdx = (selectedIdx + 1) % runs.length;
						scrollOffset = 0;
					} else if (data === "1") {
						tab = "context";
						scrollOffset = 0;
					} else if (data === "2") {
						tab = "session";
						scrollOffset = 0;
					} else if (data === "3") {
						tab = "output";
						scrollOffset = 0;
					} else if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up)) {
						scrollOffset = Math.max(0, scrollOffset - 1);
					} else if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down)) {
						scrollOffset += 1;
					} else if (matchesKey(data, Key.pageUp)) {
						scrollOffset = Math.max(0, scrollOffset - 10);
					} else if (matchesKey(data, Key.pageDown)) {
						scrollOffset += 10;
					} else if (data === "k") {
						const current = runs[selectedIdx];
						if (current && (current.status === "running" || current.status === "pending")) {
							current.abort?.();
						}
					} else if (data === "c") {
						onClearCompleted?.();
						if (runs.length === 0) {
							done();
							return;
						}
						selectedIdx = Math.min(selectedIdx, runs.length - 1);
						scrollOffset = 0;
					} else {
						return;
					}
					tui.requestRender();
				},
				invalidate(): void {},
				dispose(): void {
					clearInterval(refreshTimer);
				},
			};
		},
		{
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "92%",
				maxHeight: "88%",
			},
		},
	);
}
