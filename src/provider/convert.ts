import vscode from 'vscode';
import type { MiMoContentPart, MiMoMessage, MiMoTool, MiMoToolCall } from '../types';
import type { ReasoningEntry } from './cache';

/**
 * Convert VS Code chat messages to MiMo format.
 * Injects cached reasoning_content for assistant messages that had tool calls
 * in prior turns.
 */
export function convertMessages(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	isThinkingModel: boolean,
	reasoningCache: Map<string, ReasoningEntry>,
): MiMoMessage[] {
	const result: MiMoMessage[] = [];

	for (const message of messages) {
		const role = mapRole(message.role);

		let textContent = '';
		const imageParts: MiMoContentPart[] = [];
		const toolCalls: MiMoToolCall[] = [];
		const toolResults: Array<{
			callId: string;
			content: string;
			images: MiMoContentPart[];
		}> = [];

		for (const part of message.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				textContent += part.value;
			} else if (part instanceof vscode.LanguageModelDataPart) {
				if (part.mimeType.startsWith('image/')) {
					imageParts.push(toImagePart(part));
				}
			} else if (part instanceof vscode.LanguageModelToolCallPart) {
				toolCalls.push({
					id: part.callId,
					type: 'function',
					function: {
						name: part.name,
						arguments: JSON.stringify(part.input),
					},
				});
			} else if (part instanceof vscode.LanguageModelToolResultPart) {
				// Tool results may carry images nested as DataParts (MCP tools such
				// as chrome-devtools screenshots and the built-in file viewer do
				// this). They cannot go into the `tool` message itself: the MiMo
				// endpoint only reads images from user-role messages, so they are
				// collected here and re-attached as a follow-up user message.
				let toolContent = '';
				const resultImages: MiMoContentPart[] = [];
				for (const item of part.content) {
					if (item instanceof vscode.LanguageModelTextPart) {
						toolContent += item.value;
					} else if (
						item instanceof vscode.LanguageModelDataPart &&
						item.mimeType.startsWith('image/')
					) {
						resultImages.push(toImagePart(item));
					}
				}
				toolResults.push({
					callId: part.callId,
					// The tool message must not be empty (the API would treat the tool
					// call as unanswered), so leave a readable note when there is no
					// text — images are delivered separately in the next message.
					content:
						toolContent ||
						(resultImages.length === 0
							? '[Tool returned no output]'
							: resultImages.length === 1
								? '[Tool returned an image; it is attached in the next message]'
								: `[Tool returned ${resultImages.length} images; they are attached in the next message]`),
					images: resultImages,
				});
			}
		}

		if (role === 'assistant') {
			// Inject reasoning_content from cache for assistant messages
			// that have tool calls (per API requirement).
			let reasoningContent: string | undefined;
			if (isThinkingModel && toolCalls.length > 0) {
				for (const tc of toolCalls) {
					const cached = reasoningCache.get(tc.id);
					if (cached) {
						reasoningContent = cached.text;
						break;
					}
				}
			}

			if (textContent || toolCalls.length > 0) {
				const msg: MiMoMessage = {
					role: 'assistant' as const,
					content: textContent || '',
				};

				if (toolCalls.length > 0) {
					msg.tool_calls = toolCalls;
				}

				if (isThinkingModel) {
					msg.reasoning_content = reasoningContent || '';
				}

				result.push(msg);
			}
		} else if (textContent || imageParts.length > 0) {
			// Build multipart content when images are present
			const content: MiMoMessage['content'] =
				imageParts.length > 0
					? [...(textContent ? [{ type: 'text' as const, text: textContent }] : []), ...imageParts]
					: textContent;

			result.push({
				role: role as 'user' | 'assistant',
				content,
			});
		}

		// Tool result messages follow their associated assistant message
		for (const tr of toolResults) {
			result.push({
				role: 'tool',
				content: tr.content,
				tool_call_id: tr.callId,
			});
		}

		// Images produced by tools are re-attached in a user message: MiMo only
		// accepts image parts on user-role messages, and silently ignores them
		// when they are nested in a tool message.
		const toolImages = toolResults.flatMap((tr) => tr.images);
		if (toolImages.length > 0) {
			result.push({
				role: 'user',
				content: [
					{
						type: 'text',
						text:
							toolImages.length === 1
								? '[Image returned by the tool result above]'
								: `[${toolImages.length} images returned by the tool results above]`,
					},
					...toolImages,
				],
			});
		}
	}

	return result;
}

/** Encode a VS Code image DataPart as an OpenAI-compatible `image_url` part. */
function toImagePart(part: vscode.LanguageModelDataPart): MiMoContentPart {
	const base64 = Buffer.from(part.data).toString('base64');
	return {
		type: 'image_url',
		image_url: { url: `data:${part.mimeType};base64,${base64}` },
	};
}

function mapRole(role: vscode.LanguageModelChatMessageRole): 'user' | 'assistant' {
	switch (role) {
		case vscode.LanguageModelChatMessageRole.User:
			return 'user';
		case vscode.LanguageModelChatMessageRole.Assistant:
			return 'assistant';
		default:
			return 'user';
	}
}

/**
 * Convert VS Code tool definitions to MiMo format.
 */
export function convertTools(
	tools: readonly vscode.LanguageModelChatTool[] | undefined,
): MiMoTool[] | undefined {
	if (!tools || tools.length === 0) {
		return undefined;
	}

	return tools.map((tool) => ({
		type: 'function' as const,
		function: {
			name: tool.name,
			description: tool.description,
			parameters: tool.inputSchema as Record<string, unknown> | undefined,
		},
	}));
}

/**
 * Count total characters across all messages to calibrate chars-per-token ratio.
 */
export function countMessageChars(messages: MiMoMessage[]): number {
	let total = 0;
	for (const msg of messages) {
		total += msg.content?.length ?? 0;
		if (msg.tool_calls) {
			for (const tc of msg.tool_calls) {
				total += tc.function?.name?.length ?? 0;
				total += tc.function?.arguments?.length ?? 0;
			}
		}
	}
	return total;
}
