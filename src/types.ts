import type { Message } from '@earendil-works/pi-ai';

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface PeerDetails {
	model: string;
	usage: UsageStats;
	messages: Message[];
	task: string;
	instructions: string;
	stderr?: string;
}

export interface PeerResult {
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
}

export type DisplayItem =
	| { type: 'text'; text: string }
	| { type: 'toolCall'; name: string; args: Record<string, unknown> };
