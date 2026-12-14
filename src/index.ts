import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type JsonAgentSessionEvent,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import {
	getFinalAssistantText,
	openSubagentInspector,
	StickySubagentsWidget,
	type SubagentRunRecord,
	summarizeText,
} from "./ui.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

function truncateOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;
	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - 256,
	});
	const omitted = initial.totalBytes - body.outputBytes;
	return `${body.content}\n\n[Output truncated: ${omitted} bytes omitted]`;
}

const TaskItem = Type.Object({
	agent: Type.Optional(Type.String({ description: "Agent name (default: worker)" })),
	task: Type.String({ description: "Task instruction for the subagent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory" })),
});

const ChainItem = Type.Object({
	agent: Type.Optional(Type.String({ description: "Agent name (default: worker)" })),
	task: Type.String({ description: "Task instruction; supports {previous} placeholder" }),
	cwd: Type.Optional(Type.String({ description: "Working directory" })),
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Agent name (e.g. worker, scout, planner, reviewer). Default: worker" })),
	task: Type.Optional(Type.String({ description: "Task instruction (single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Parallel tasks array" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Sequential chain array" })),
	agentScope: Type.Optional(StringEnum(["user", "project", "both"] as const, { default: "user" })),
	cwd: Type.Optional(Type.String({ description: "Working directory (single mode)" })),
});

export default function (pi: ExtensionAPI) {
	const runs: SubagentRunRecord[] = [];
	let runCounter = 0;
	let latestCtx: ExtensionContext | null = null;
	let widgetMounted = false;

	const clearCompleted = () => {
		for (let i = runs.length - 1; i >= 0; i--) {
			const r = runs[i];
			if (r && r.status !== "running" && r.status !== "pending") {
				runs.splice(i, 1);
			}
		}
		syncStickyWidget();
	};

	const syncStickyWidget = () => {
		const ctx = latestCtx;
		if (!ctx || !ctx.hasUI) return;
		if (runs.length === 0) {
			if (widgetMounted) {
				ctx.ui.setWidget("pi-subagents", undefined);
				widgetMounted = false;
			}
			return;
		}
		if (!widgetMounted) {
			widgetMounted = true;
			ctx.ui.setWidget(
				"pi-subagents",
				(tui, theme) =>
					new StickySubagentsWidget(
						tui,
						theme,
						() => runs,
						(runId) => {
							void openSubagentInspector(ctx.ui, runs, runId, clearCompleted);
						},
						() => {
							void openSubagentInspector(ctx.ui, runs, undefined, clearCompleted);
						},
					),
				{ placement: "aboveEditor" },
			);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		widgetMounted = false;
		syncStickyWidget();
	});

	pi.on("session_shutdown", () => {
		for (const r of runs) {
			if (r.status === "running" || r.status === "pending") r.abort?.();
		}
		runs.length = 0;
		widgetMounted = false;
	});

	pi.registerCommand("subagents", {
		description: "Inspect started subagents (context, prompt, session log, output)",
		handler: async (args, ctx) => {
			latestCtx = ctx;
			if (args.trim() === "clear") {
				clearCompleted();
				ctx.ui.notify("Cleared completed subagents.", "info");
				return;
			}
			await openSubagentInspector(ctx.ui, runs, undefined, clearCompleted);
		},
	});

	pi.registerShortcut("ctrl+shift+s", {
		description: "Open subagent inspector",
		handler: async (ctx) => {
			latestCtx = ctx;
			await openSubagentInspector(ctx.ui, runs, undefined, clearCompleted);
		},
	});

	const executeChild = async (
		ctx: ExtensionContext,
		agent: AgentConfig,
		task: string,
		mode: "single" | "parallel" | "chain",
		cwd: string,
		step: number | undefined,
		signal: AbortSignal | undefined,
		onProgress?: () => void,
	): Promise<SubagentRunRecord> => {
		latestCtx = ctx;
		const index = ++runCounter;
		const model = agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
		const thinkingLevel: ThinkingLevel | undefined = !agent.model ? ctx.thinkingLevel : undefined;

		const record: SubagentRunRecord = {
			id: `subagent-${index}-${Date.now()}`,
			index,
			agent: agent.name,
			agentSource: agent.source,
			mode,
			step,
			task,
			systemPrompt: agent.systemPrompt,
			cwd,
			tools: agent.tools,
			model,
			status: "running",
			startedAt: Date.now(),
			messages: [],
			stderr: "",
			usage: { input: 0, output: 0, cost: 0, turns: 0 },
		};
		runs.push(record);
		syncStickyWidget();

		const args: string[] = ["--mode", "json", "-p", "--no-session"];
		if (model) args.push("--model", model);
		if (thinkingLevel) args.push("--thinking", thinkingLevel);
		if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

		// Honor pi-security-sandbox cooperation contract if active
		const securityEntry = process.env.PI_SECURITY_EXTENSION_ENTRY;
		if (securityEntry && fs.existsSync(securityEntry)) {
			args.push("-e", securityEntry);
		}

		let tmpDir: string | null = null;
		let tmpPromptPath: string | null = null;
		try {
			if (agent.systemPrompt.trim()) {
				tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
				tmpPromptPath = path.join(tmpDir, `${agent.name}.md`);
				await fs.promises.writeFile(tmpPromptPath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
				args.push("--append-system-prompt", tmpPromptPath);
			}

			args.push(`Task: ${task}`);
			const invocation = getPiInvocation(args);
			const childEnv: NodeJS.ProcessEnv = { ...process.env };
			if (agent.tools && agent.tools.length > 0) {
				childEnv.PI_SECURITY_EXTRA_TOOLS = agent.tools.join(",");
			}

			await new Promise<void>((resolve) => {
				let buffer = "";
				let settled = false;
				let wasAborted = false;

				const proc = spawn(invocation.command, invocation.args, {
					cwd,
					env: childEnv,
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});

				const abortChild = () => {
					if (proc.exitCode !== null || proc.signalCode !== null) return;
					wasAborted = true;
					proc.kill("SIGTERM");
					const killTimer = setTimeout(() => {
						if (proc.exitCode === null) proc.kill("SIGKILL");
					}, 4000);
					killTimer.unref?.();
				};
				record.abort = abortChild;
				if (signal) {
					if (signal.aborted) abortChild();
					else signal.addEventListener("abort", abortChild, { once: true });
				}

				const processLine = (line: string) => {
					if (!line.trim()) return;
					let event: JsonAgentSessionEvent;
					try {
						event = JSON.parse(line) as JsonAgentSessionEvent;
					} catch {
						return;
					}
					if (event.type !== "message_end") return;
					const msg = event.message as Message;
					if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "toolResult") return;
					record.messages.push(msg);
					if (msg.role === "assistant") {
						record.usage.turns += 1;
						record.usage.input += msg.usage.input;
						record.usage.output += msg.usage.output;
						record.usage.cost += msg.usage.cost.total;
						if (!record.model) record.model = msg.model;
						if (msg.errorMessage) record.errorMessage = msg.errorMessage;
					}
					onProgress?.();
				};

				const done = (code: number | null, termSignal: NodeJS.Signals | null, spawnErr?: Error) => {
					if (settled) return;
					settled = true;
					record.finishedAt = Date.now();
					if (signal) signal.removeEventListener("abort", abortChild);
					if (wasAborted) {
						record.status = "aborted";
						record.errorMessage ||= "Aborted";
					} else if (spawnErr) {
						record.status = "failed";
						record.errorMessage = spawnErr.message;
					} else if (termSignal) {
						record.status = "failed";
						record.errorMessage ||= `Terminated by ${termSignal}`;
					} else if (code !== 0) {
						record.status = "failed";
						record.errorMessage ||= `Exited with code ${code}`;
					} else {
						record.status = "completed";
					}
					onProgress?.();
					resolve();
				};

				proc.stdout?.on("data", (chunk) => {
					const lines = chunk.toString().split("\n");
					lines[0] = buffer + lines[0];
					buffer = lines.pop() ?? "";
					for (const line of lines) processLine(line);
				});
				proc.stderr?.on("data", (chunk) => {
					record.stderr += chunk.toString();
				});
				proc.on("close", (code, termSignal) => {
					if (buffer.trim()) processLine(buffer);
					done(code, termSignal);
				});
				proc.on("error", (err) => done(null, null, err));
			});
		} finally {
			if (tmpPromptPath) {
				try {
					fs.unlinkSync(tmpPromptPath);
				} catch {}
			}
			if (tmpDir) {
				try {
					fs.rmdirSync(tmpDir);
				} catch {}
			}
		}

		return record;
	};

	pi.registerTool({
		name: "spawn_subagent",
		label: "Subagent",
		description: [
			"Delegate a task to an isolated subagent (single, parallel, or chain).",
			`Agents are loaded from ${path.join(getAgentDir(), "agents")} and built-in presets (worker, scout, planner, reviewer).`,
			`Pass agentScope: "both" to include project-local ${CONFIG_DIR_NAME}/agents.`,
		].join(" "),
		promptSnippet: "Delegate isolated tasks to specialized subagents (single, parallel, or chain)",
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			latestCtx = ctx;
			const scope: AgentScope = params.agentScope ?? "user";
			const discovery = discoverAgents(ctx.cwd, scope);
			const findAgent = (name?: string) => {
				const target = name?.trim() || "worker";
				return discovery.agents.find((a) => a.name === target);
			};

			const emitStream = (records: SubagentRunRecord[]) => {
				const lines = records.map(
					(r) => `#${r.index} [${r.agent}] ${r.status}: ${summarizeText(r.task, 50)}`,
				);
				onUpdate?.({
					content: [{ type: "text", text: lines.join("\n") }],
					details: { records },
				});
			};

			// 1. Chain mode
			if (params.chain && params.chain.length > 0) {
				const results: SubagentRunRecord[] = [];
				let previous = "";
				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i]!;
					const agent = findAgent(step.agent);
					if (!agent) {
						return {
							content: [{ type: "text", text: `Unknown agent: ${step.agent}` }],
							details: { isError: true },
						};
					}
					const effectiveCwd = path.resolve(ctx.cwd, step.cwd ?? ".");
					const taskText = step.task.replace(/\{previous\}/g, previous);
					const rec = await executeChild(ctx, agent, taskText, "chain", effectiveCwd, i + 1, signal, () =>
						emitStream([...results]),
					);
					results.push(rec);
					if (rec.status !== "completed") {
						return {
							content: [
								{
									type: "text",
									text: truncateOutput(`Chain stopped at step ${i + 1} (${agent.name}): ${rec.errorMessage || rec.status}`),
								},
							],
							details: { records: results, isError: true },
						};
					}
					previous = getFinalAssistantText(rec.messages);
				}
				const last = results[results.length - 1]!;
				return {
					content: [{ type: "text", text: truncateOutput(getFinalAssistantText(last.messages) || "(no output)") }],
					details: { records: results },
				};
			}

			// 2. Parallel mode
			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS) {
					return {
						content: [{ type: "text", text: `Too many parallel tasks (max ${MAX_PARALLEL_TASKS}).` }],
						details: { isError: true },
					};
				}
				const records: SubagentRunRecord[] = new Array(params.tasks.length);
				let next = 0;
				const workers = new Array(Math.min(MAX_CONCURRENCY, params.tasks.length)).fill(null).map(async () => {
					while (true) {
						const idx = next++;
						if (idx >= params.tasks!.length) return;
						const item = params.tasks![idx]!;
						const agent = findAgent(item.agent);
						if (!agent) continue;
						const effectiveCwd = path.resolve(ctx.cwd, item.cwd ?? ".");
						records[idx] = await executeChild(ctx, agent, item.task, "parallel", effectiveCwd, undefined, signal, () =>
							emitStream(records.filter(Boolean)),
						);
					}
				});
				await Promise.all(workers);
				const valid = records.filter(Boolean);
				const body = valid
					.map((r) => `### #${r.index} [${r.agent}] (${r.status})\n\n${getFinalAssistantText(r.messages) || r.errorMessage || "(no output)"}`)
					.join("\n\n---\n\n");
				return {
					content: [{ type: "text", text: truncateOutput(body) }],
					details: { records: valid },
				};
			}

			// 3. Single mode
			if (params.task) {
				const agent = findAgent(params.agent);
				if (!agent) {
					return {
						content: [{ type: "text", text: `Unknown agent: ${params.agent}` }],
						details: { isError: true },
					};
				}
				const effectiveCwd = path.resolve(ctx.cwd, params.cwd ?? ".");
				const rec = await executeChild(ctx, agent, params.task, "single", effectiveCwd, undefined, signal, () =>
					emitStream([rec]),
				);
				const out = getFinalAssistantText(rec.messages) || rec.errorMessage || "(no output)";
				return {
					content: [{ type: "text", text: truncateOutput(out) }],
					details: { records: [rec], isError: rec.status !== "completed" },
				};
			}

			const available = discovery.agents.map((a) => a.name).join(", ");
			return {
				content: [{ type: "text", text: `Provide task, tasks, or chain. Available agents: ${available}` }],
				details: { isError: true },
			};
		},

		renderCall(args, theme) {
			const label = args.chain
				? `chain (${args.chain.length} steps)`
				: args.tasks
					? `parallel (${args.tasks.length} tasks)`
					: `${args.agent || "worker"}: ${summarizeText(args.task || "", 54)}`;
			return new Text(theme.fg("toolTitle", theme.bold("spawn_subagent ")) + theme.fg("accent", label), 0, 0);
		},
	});
}
