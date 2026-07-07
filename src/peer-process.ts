import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import type { AgentToolResult } from '@earendil-works/pi-coding-agent';
import type { PeerDetails, PeerResult } from './types.ts';
import { getFinalOutput } from './messages.ts';

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith('/$bunfs/root/');

	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		try {
			const stat = fs.statSync(currentScript);
			if (stat.isFile()) {
				// When running from a dev repo, the spawned child may not have
				// access to the current script — fall back to "pi" CLI.
				const cwd = process.cwd();
				const relative = path.relative(cwd, currentScript);
				if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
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

	return { command: 'pi', args };
}

async function writePromptToTempFile(
	instructions: string,
): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pi-peer-'));
	const filePath = path.join(tmpDir, 'peer-instructions.md');
	await fs.promises.writeFile(filePath, instructions, {
		encoding: 'utf-8',
		mode: 0o600,
	});
	return { dir: tmpDir, filePath };
}

export async function runPeer(
	task: string,
	instructions: string,
	model: string | undefined,
	timeout: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: ((partial: AgentToolResult<PeerDetails>) => void) | undefined,
	ctxCwd: string,
): Promise<PeerResult> {
	if (signal?.aborted) {
		throw new Error('Peer was aborted');
	}

	const result: PeerResult = {
		exitCode: 0,
		messages: [],
		stderr: '',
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

	const args: string[] = ['--mode', 'json', '-p', '--no-session'];
	if (model) args.push('--model', model);

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	try {
		if (instructions.trim()) {
			const tmp = await writePromptToTempFile(instructions);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push('--append-system-prompt', tmpPromptPath);
		}

		args.push(task);

		let wasAborted = false;
		let killTimeoutId: ReturnType<typeof setTimeout> | null = null;

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: ctxCwd,
				shell: false,
				stdio: ['pipe', 'pipe', 'pipe'],
				timeout: timeout,
			});
			if (proc.stdin) proc.stdin.end();

			let buffer = '';

			const processLine = (line: string) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				const cleanLine = trimmed.replace(/\r$/, '');
				let event: Record<string, unknown>;
				try {
					event = JSON.parse(cleanLine) as Record<string, unknown>;
				} catch {
					return;
				}

				if (event.type === 'message_end' && event.message) {
					const msg = event.message as Message;
					result.messages.push(msg);

					if (msg.role === 'assistant') {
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
								type: 'text',
								text: getFinalOutput(result.messages) || '(running...)',
							},
						],
						details: {
							model: result.model || 'unknown',
							usage: { ...result.usage },
							messages: [...result.messages],
							task,
							instructions,
							stderr: result.stderr || undefined,
						},
					});
				}

				if (event.type === 'tool_result_end' && event.message) {
					result.messages.push(event.message as Message);
				}
			};

			proc.stdout.on('data', (data) => {
				buffer += data.toString();
				const lines = buffer.split('\n');
				buffer = lines.pop() || '';
				for (const line of lines) processLine(line);
			});

			proc.stderr.on('data', (data) => {
				result.stderr += data.toString();
			});

			proc.on('close', (code) => {
				if (buffer.trim()) processLine(buffer);
				if (killTimeoutId) {
					clearTimeout(killTimeoutId);
					killTimeoutId = null;
				}
				resolve(code ?? 0);
			});

			proc.on('error', (err) => {
				result.errorMessage = err.message;
				resolve(1);
			});

			if (signal) {
				const killProc = () => {
					wasAborted = true;
					proc.kill('SIGTERM');
					killTimeoutId = setTimeout(() => {
						if (!proc.killed) proc.kill('SIGKILL');
						killTimeoutId = null;
					}, 5000);
				};
				if (signal.aborted) killProc();
				else signal.addEventListener('abort', killProc, { once: true });
			}
		});

		result.exitCode = exitCode;
		if (wasAborted) throw new Error('Peer was aborted');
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
