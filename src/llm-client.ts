export interface Message {
	role: 'system' | 'user' | 'assistant';
	content: string;
}

export interface LLMSettings {
	apiKey: string;
	baseUrl: string;
	model: string;
	maxTokens: number;
	temperature: number;
	systemPrompt: string;
}

export async function streamChat(
	messages: Message[],
	settings: LLMSettings,
	onChunk: (chunk: string) => void,
	onDone: () => void,
	onError: (err: string) => void,
	signal?: AbortSignal
): Promise<void> {
	const url = settings.baseUrl.replace(/\/$/, '') + '/chat/completions';
	const body = {
		model: settings.model,
		messages,
		max_tokens: settings.maxTokens,
		temperature: settings.temperature,
		stream: true,
	};

	let response: Response;
	try {
		response = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': `Bearer ${settings.apiKey}`,
			},
			body: JSON.stringify(body),
			signal,
		});
	} catch (e) {
		if ((e as Error).name === 'AbortError') { onDone(); return; }
		onError(`网络请求失败: ${e}`);
		return;
	}

	if (!response.ok) {
		const text = await response.text();
		onError(`API 错误 ${response.status}: ${text}`);
		return;
	}

	const reader = response.body?.getReader();
	if (!reader) {
		onError('无法读取响应流');
		return;
	}

	const decoder = new TextDecoder();
	let buffer = '';

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split('\n');
			buffer = lines.pop() ?? '';
			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed || trimmed === 'data: [DONE]') continue;
				if (!trimmed.startsWith('data: ')) continue;
				try {
					const json = JSON.parse(trimmed.slice(6));
					const chunk = json.choices?.[0]?.delta?.content;
					if (chunk) onChunk(chunk);
				} catch {
					// ignore malformed lines
				}
			}
		}
	} catch (e) {
		if ((e as Error).name === 'AbortError') { reader.cancel(); onDone(); return; }
		onError(`读取响应失败: ${e}`);
		return;
	}
	onDone();
}

export async function chatOnce(
	messages: Message[],
	settings: LLMSettings
): Promise<string> {
	const url = settings.baseUrl.replace(/\/$/, '') + '/chat/completions';
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${settings.apiKey}`,
		},
		body: JSON.stringify({
			model: settings.model,
			messages,
			max_tokens: settings.maxTokens,
			temperature: settings.temperature,
			stream: false,
		}),
	});

	if (!response.ok) {
		const text = await response.text();
		throw new Error(`API 错误 ${response.status}: ${text}`);
	}

	const json = await response.json() as { choices: { message: { content: string } }[] };
	return json.choices?.[0]?.message?.content ?? '';
}

export async function completeText(
	prompt: string,
	settings: LLMSettings
): Promise<string> {
	const messages: Message[] = [];
	if (settings.systemPrompt) messages.push({ role: 'system', content: settings.systemPrompt });
	messages.push({ role: 'user', content: prompt });
	return chatOnce(messages, settings);
}
