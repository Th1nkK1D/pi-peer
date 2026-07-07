/**
	* Peer Extension - Delegate tasks to an isolated subagent with custom instructions
	*
	* Spawns a separate `pi` process with the same cwd (inheriting context files,
	* skills, themes, AGENTS.md) and appends peer instructions to the system prompt.
	*
	* Unlike the built-in subagent extension, peer takes inline instructions and task
	* parameters instead of predefined agent configs.
	*
	* Usage (LLM calls):
	*   { task: "Review this code", instructions: "You are a senior engineer...", model: "sonnet" }
	*/

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ── Types ──────────────────────────────────────────────────────────────────

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface PeerDetails {
	model: string;
	usage: UsageStats;
	messages: Message[];
	task: string;
	instructions: string;
	stderr?: string;
}

interface PeerResult {
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(usage: UsageStats, model?: string): string {
	const parts: string[] = [];
	if (usage.turns)
		parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

type DisplayItem =
	| { type: "text"; text: string }
	| { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall")
					items.push({
						type: "toolCall",
						name: part.name,
						args: part.arguments,
					});
			}
		}
	}
	return items;
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: string, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview =
				command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return (
				themeFg("muted", "read ") + themeFg("accent", shortenPath(rawPath))
			);
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return (
				themeFg("muted", "write ") + themeFg("accent", shortenPath(rawPath))
			);
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return (
				themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath))
			);
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "find ") +
				themeFg("accent", pattern) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview =
				argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

// ── Pi CLI Discovery ──────────────────────────────────────────────────────

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");

	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		try {
			const stat = fs.statSync(currentScript);
			if (stat.isFile()) {
				// Check if currentScript is within the current working directory.
				// If not (e.g. running from dev repo), spawned child process may
				// not have access to it — fall back to "pi" CLI.
				const cwd = process.cwd();
				const relative = path.relative(cwd, currentScript);
				if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
					return { command: process.execPath, args: [currentScript, ...args] };
				}
			}
		} catch {
			// stat failed, fall through
		}
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

// ── Temp File for --append-system-prompt ───────────────────────────────────

async function writePromptToTempFile(
	instructions: string,
): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-peer-"));
	const filePath = path.join(tmpDir, "peer-instructions.md");
	await fs.promises.writeFile(filePath, instructions, {
		encoding: "utf-8",
		mode: 0o600,
	});
	return { dir: tmpDir, filePath };
}

// ── Subprocess Execution ───────────────────────────────────────────────────

async function runPeer(
	task: string,
	instructions: string,
	model: string | undefined,
	timeout: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: ((partial: AgentToolResult<PeerDetails>) => void) | undefined,
	ctxCwd: string,
): Promise<PeerResult> {
	// Early abort check
	if (signal?.aborted) {
		throw new Error("Peer was aborted");
	}

	const result: PeerResult = {
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			contextTokens: 0,
			turns: 0,
		},
		model: model,
		stopReason: undefined,
		errorMessage: undefined,
	};

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	if (model) args.push("--model", model);

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	try {
		if (instructions.trim()) {
			const tmp = await writePromptToTempFile(instructions);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(task);

		let wasAborted = false;
		let killTimeoutId: ReturnType<typeof setTimeout> | null = null;

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: ctxCwd,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				timeout: timeout,
			});
			// Close stdin so child process doesn't block waiting for input
			if (proc.stdin) proc.stdin.end();

			let buffer = "";

			const processLine = (line: string) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				// Strip trailing \r for Windows compatibility
				const cleanLine = trimmed.replace(/\r$/, "");
				let event: any;
				try {
					event = JSON.parse(cleanLine);
				} catch {
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					result.messages.push(msg);

					if (msg.role === "assistant") {
						result.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							result.usage.input += usage.input || 0;
							result.usage.output += usage.output || 0;
							result.usage.cacheRead += usage.cacheRead || 0;
							result.usage.cacheWrite += usage.cacheWrite || 0;
							result.usage.cost += usage.cost?.total || 0;
							result.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!result.model && msg.model) result.model = msg.model;
						if (msg.stopReason) result.stopReason = msg.stopReason;
						if (msg.errorMessage) result.errorMessage = msg.errorMessage;
					}

					onUpdate?.({
						content: [
							{
								type: "text",
								text: getFinalOutput(result.messages) || "(running...)",
							},
						],
						details: {
							model: result.model || "unknown",
							usage: { ...result.usage },
							messages: [...result.messages],
							task,
							instructions,
							stderr: result.stderr || undefined,
						},
					});
				}

				if (event.type === "tool_result_end" && event.message) {
					result.messages.push(event.message as Message);
				}
			};

			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr.on("data", (data) => {
				result.stderr += data.toString();
			});

			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				// Clear kill timeout if process exited
				if (killTimeoutId) {
					clearTimeout(killTimeoutId);
					killTimeoutId = null;
				}
				resolve(code ?? 0);
			});

			proc.on("error", (err) => {
				result.errorMessage = err.message;
				resolve(1);
			});

			if (signal) {
				const killProc = () => {
					wasAborted = true;
					proc.kill("SIGTERM");
					killTimeoutId = setTimeout(() => {
						if (!proc.killed) proc.kill("SIGKILL");
						killTimeoutId = null;
					}, 5000);
				};
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});

		result.exitCode = exitCode;
		if (wasAborted) throw new Error("Peer was aborted");
		return result;
	} finally {
		if (tmpPromptDir) {
			try {
				fs.rmSync(tmpPromptDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	}
}

// ── Extension Registration ─────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "peer",
		label: "Peer",
		description: [
			"Delegate a task to an isolated subagent with specific instructions.",
			"The subagent inherits the same project context (AGENTS.md, skills, themes) and defaults to the current model.",
			"Use peer when you need a different perspective, role-play, or isolated reasoning on a sub-task.",
		].join(" "),
		promptSnippet:
			"Delegate a task to an isolated subagent with custom role instructions",
		promptGuidelines: [
			"Use peer when you need a different perspective, role-play, or isolated reasoning on a sub-task.",
			"Provide clear instructions that define the peer's persona and constraints.",
			"After receiving the peer's response, incorporate it and continue your current task.",
		],
		parameters: Type.Object({
			task: Type.String({
				description: "Specific task to delegate to the peer",
			}),
			instructions: Type.String({
				description:
					"Role, constraints, or specialized instructions appended to the system prompt. Defines who the peer is and how it should approach the task.",
			}),
			model: Type.Optional(
				Type.String({
					description:
						"Override model for the subagent. Defaults to the current model and provider. Supports provider/id syntax (e.g. 'opencode-go/kimi-k2.7-code', 'anthropic/claude-sonnet-4-5') and :thinking suffixes (e.g. 'sonnet:high').",
				}),
			),
			timeout: Type.Optional(
				Type.Number({
					description:
						"Timeout in milliseconds for the peer process. No timeout by default (runs until completion or parent abort).",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { task, instructions, model, timeout } = params;

			const exitResult = await runPeer(
				task,
				instructions,
				model,
				timeout,
				signal,
				onUpdate,
				ctx.cwd,
			);

			const { exitCode, messages, stderr, usage, stopReason, errorMessage } =
				exitResult;
			const resolvedModel = exitResult.model || model || "unknown";
			const output = getFinalOutput(messages) || "(no output)";

			// Build details object
			const details: PeerDetails = {
				model: resolvedModel,
				usage,
				messages,
				task,
				instructions,
				stderr: stderr || undefined,
			};

			// Error: non-zero exit
			if (exitCode !== 0) {
				const errorOutput = errorMessage || stderr || output;
				return {
					content: [
						{
							type: "text",
							text: `Peer failed (exit ${exitCode}): ${errorOutput}`,
						},
					],
					details,
					isError: true,
				};
			}

			// Error: explicit error/aborted stop reason
			if (stopReason === "error" || stopReason === "aborted") {
				return {
					content: [
						{
							type: "text",
							text: `Peer ${stopReason}: ${errorMessage || output}`,
						},
					],
					details,
					isError: true,
				};
			}

			// Warning: non-standard stop (truncated, max_tokens, etc.)
			if (
				stopReason &&
				stopReason !== "end" &&
				stopReason !== "stop" &&
				stopReason !== "stopSequence"
			) {
				return {
					content: [
						{
							type: "text",
							text: `Peer stopped (${stopReason}):\n\n${output}`,
						},
					],
					details,
					isError: true,
				};
			}

			// Success
			return {
				content: [{ type: "text", text: output }],
				details,
			};
		},

		renderCall(args, theme: Theme, _context) {
			const taskPreview =
				args.task?.length > 60
					? `${args.task.slice(0, 60)}...`
					: args.task || "...";
			let text =
				theme.fg("toolTitle", theme.bold("peer ")) +
				theme.fg("muted", args.model ? `(${args.model})` : "(current model)");
			text += `\n  ${theme.fg("dim", taskPreview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme: Theme, _context) {
			const details = result.details as PeerDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(
					text?.type === "text" ? text.text : "(no output)",
					0,
					0,
				);
			}

			const displayItems = getDisplayItems(details.messages);
			const finalOutput = getFinalOutput(details.messages);
			const usageStr = formatUsageStats(details.usage, details.model);

			if (expanded) {
				const container = new Container();
				const mdTheme = undefined; // Use default markdown theme

				// Header
				container.addChild(
					new Text(
						theme.fg("toolTitle", theme.bold("peer ")) +
							theme.fg("muted", `(${details.model})`),
						0,
						0,
					),
				);
				container.addChild(new Spacer(1));

				// Instructions
				container.addChild(
					new Text(theme.fg("muted", "─── Instructions ───"), 0, 0),
				);
				const instrPreview =
					details.instructions.length > 200
						? `${details.instructions.slice(0, 200)}...`
						: details.instructions;
				container.addChild(new Text(theme.fg("dim", instrPreview), 0, 0));
				container.addChild(new Spacer(1));

				// Task
				container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
				container.addChild(new Text(theme.fg("dim", details.task), 0, 0));
				container.addChild(new Spacer(1));

				// Output
				container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
				if (displayItems.length === 0 && !finalOutput) {
					container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
				} else {
					// Show tool calls
					for (const item of displayItems) {
						if (item.type === "toolCall") {
							container.addChild(
								new Text(
									theme.fg("muted", "→ ") +
										formatToolCall(item.name, item.args, theme.fg.bind(theme)),
									0,
									0,
								),
							);
						}
					}
					if (finalOutput) {
						container.addChild(new Spacer(1));
						container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
					}
				}

				// Stderr (if any)
				if (details.stderr) {
					container.addChild(new Spacer(1));
					container.addChild(
						new Text(theme.fg("muted", "─── Stderr ───"), 0, 0),
					);
					const stderrPreview =
						details.stderr.length > 500
							? `${details.stderr.slice(0, 500)}...`
							: details.stderr;
					container.addChild(new Text(theme.fg("dim", stderrPreview), 0, 0));
				}

				// Usage
				if (usageStr) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
				}

				return container;
			}

			// Collapsed view
			let text =
				theme.fg("toolTitle", theme.bold("peer ")) +
				theme.fg("muted", `(${details.model})`);

			if (displayItems.length === 0) {
				text += `\n${theme.fg("muted", "(no output)")}`;
			} else {
				// Show last few items
				const toShow = displayItems.slice(-10);
				const skipped = displayItems.length - toShow.length;
				if (skipped > 0)
					text += `\n${theme.fg("muted", `... ${skipped} earlier items`)}`;
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = item.text.split("\n").slice(0, 3).join("\n");
						text += `\n${theme.fg("toolOutput", preview)}`;
					} else {
						text += `\n${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
					}
				}
			}

			if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
			text += `\n${theme.fg("muted", `(${keyHint("app.tools.expand", "to expand")})`)}`;

			return new Text(text, 0, 0);
		},
	});
}
