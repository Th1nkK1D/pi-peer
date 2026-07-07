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

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { keyHint, getMarkdownTheme } from '@earendil-works/pi-coding-agent';
import { Container, Markdown, Spacer, Text } from '@earendil-works/pi-tui';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PeerDetails } from './types.ts';
import { formatUsageStats, formatToolCall } from './format.ts';
import { getFinalOutput, getDisplayItems } from './messages.ts';
import { runPeer } from './peer-process.ts';

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: 'peer',
		label: 'Peer',
		description: [
			'Delegate a task to an isolated subagent with specific instructions.',
			'The subagent inherits the same project context (AGENTS.md, skills, themes) and defaults to the current model.',
			'Use peer when you need a different perspective, role-play, or isolated reasoning on a sub-task.',
		].join(' '),
		promptSnippet: 'Delegate a task to an isolated subagent with custom role instructions',
		promptGuidelines: [
			'Use peer when you need a different perspective, role-play, or isolated reasoning on a sub-task.',
			"Provide clear instructions that define the peer's persona and constraints.",
			"After receiving the peer's response, incorporate it and continue your current task.",
		],
		parameters: Type.Object({
			task: Type.String({
				description: 'Specific task to delegate to the peer',
			}),
			instructions: Type.String({
				description:
					'Role, constraints, or specialized instructions appended to the system prompt. Defines who the peer is and how it should approach the task.',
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
						'Timeout in milliseconds for the peer process. No timeout by default (runs until completion or parent abort).',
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

			const { exitCode, messages, stderr, usage, stopReason, errorMessage } = exitResult;
			const resolvedModel = exitResult.model || model || 'unknown';
			const output = getFinalOutput(messages) || '(no output)';

			const details: PeerDetails = {
				model: resolvedModel,
				usage,
				messages,
				task,
				instructions,
				stderr: stderr || undefined,
			};

			if (exitCode !== 0) {
				const errorOutput = errorMessage || stderr || output;
				return {
					content: [
						{
							type: 'text',
							text: `Peer failed (exit ${exitCode}): ${errorOutput}`,
						},
					],
					details,
					isError: true,
				};
			}

			if (stopReason === 'error' || stopReason === 'aborted') {
				return {
					content: [
						{
							type: 'text',
							text: `Peer ${stopReason}: ${errorMessage || output}`,
						},
					],
					details,
					isError: true,
				};
			}

			if (
				stopReason &&
				stopReason !== 'end' &&
				stopReason !== 'stop' &&
				stopReason !== 'stopSequence'
			) {
				return {
					content: [
						{
							type: 'text',
							text: `Peer stopped (${stopReason}):\n\n${output}`,
						},
					],
					details,
					isError: true,
				};
			}

			return {
				content: [{ type: 'text', text: output }],
				details,
			};
		},

		renderCall(args, theme: Theme, _context) {
			const taskPreview =
				args.task?.length > 60 ? `${args.task.slice(0, 60)}...` : args.task || '...';
			let text =
				theme.fg('toolTitle', theme.bold('peer ')) +
				theme.fg('muted', args.model ? `(${args.model})` : '(current model)');
			text += `\n  ${theme.fg('dim', taskPreview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme: Theme, _context) {
			const details = result.details as PeerDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0);
			}

			const displayItems = getDisplayItems(details.messages);
			const finalOutput = getFinalOutput(details.messages);
			const usageStr = formatUsageStats(details.usage, details.model);

			if (expanded) {
				const container = new Container();
				const mdTheme = getMarkdownTheme();

				container.addChild(
					new Text(
						theme.fg('toolTitle', theme.bold('peer ')) + theme.fg('muted', `(${details.model})`),
						0,
						0,
					),
				);
				container.addChild(new Spacer(1));

				container.addChild(new Text(theme.fg('muted', '─── Instructions ───'), 0, 0));
				const instrPreview =
					details.instructions.length > 200
						? `${details.instructions.slice(0, 200)}...`
						: details.instructions;
				container.addChild(new Text(theme.fg('dim', instrPreview), 0, 0));
				container.addChild(new Spacer(1));

				container.addChild(new Text(theme.fg('muted', '─── Task ───'), 0, 0));
				container.addChild(new Text(theme.fg('dim', details.task), 0, 0));
				container.addChild(new Spacer(1));

				container.addChild(new Text(theme.fg('muted', '─── Output ───'), 0, 0));
				if (displayItems.length === 0 && !finalOutput) {
					container.addChild(new Text(theme.fg('muted', '(no output)'), 0, 0));
				} else {
					for (const item of displayItems) {
						if (item.type === 'toolCall') {
							container.addChild(
								new Text(
									theme.fg('muted', '→ ') +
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

				if (details.stderr) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg('muted', '─── Stderr ───'), 0, 0));
					const stderrPreview =
						details.stderr.length > 500 ? `${details.stderr.slice(0, 500)}...` : details.stderr;
					container.addChild(new Text(theme.fg('dim', stderrPreview), 0, 0));
				}

				if (usageStr) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg('dim', usageStr), 0, 0));
				}

				return container;
			}

			let text =
				theme.fg('toolTitle', theme.bold('peer ')) + theme.fg('muted', `(${details.model})`);

			if (displayItems.length === 0) {
				text += `\n${theme.fg('muted', '(no output)')}`;
			} else {
				const toShow = displayItems.slice(-10);
				const skipped = displayItems.length - toShow.length;
				if (skipped > 0) text += `\n${theme.fg('muted', `... ${skipped} earlier items`)}`;
				for (const item of toShow) {
					if (item.type === 'text') {
						const preview = item.text.split('\n').slice(0, 3).join('\n');
						text += `\n${theme.fg('toolOutput', preview)}`;
					} else {
						text += `\n${theme.fg('muted', '→ ') + formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
					}
				}
			}

			if (usageStr) text += `\n${theme.fg('dim', usageStr)}`;
			text += `\n${theme.fg('muted', `(${keyHint('app.tools.expand', 'to expand')})`)}`;

			return new Text(text, 0, 0);
		},
	});
}
