import {App, ItemView, MarkdownRenderer, MarkdownView, Modal, Notice, WorkspaceLeaf} from 'obsidian';
import {chatOnce, streamChat} from './llm-client';
import type {Message} from './llm-client';
import {normalizeBlankLinesAfterDeletion} from './file-edit-tools';
import {
	extractPartialSectionPreview,
	extractSections,
	extractWholeNoteStreamingPreview,
	sanitizeAssistantResponse,
	sanitizeMarkdownFragment,
	stripSectionBlocks,
	tryParseWholeNoteOptimizationPayload,
	type MarkdownIssue,
	type SanitizedAssistantResponse,
	type SanitizedSection,
} from './markdown-tools';
import type LLMPlugin from './main';
import {buildFileContextSystemPrompt, buildSelectionQuoteDisplay, buildSelectionQuoteLabel, buildSelectionQuotePrompt, buildSelectionTargetedEditPrompt, detectFileTaskIntent, type FileContext} from './prompt-builder';

export const VIEW_TYPE_CHAT = 'llm-chat-view';

interface ChatMessage extends Message {
	displayContent?: string;
	internal?: boolean;
}

interface SendUserMessageOptions {
	displayText?: string;
	fileCtxOverride?: FileContext | null;
}

interface PendingQuotedSelection {
	selection: string;
	fileCtx: FileContext | null;
	startLine?: number;
	endLine?: number;
}

interface TargetedEditScope {
	lineStart: number;
	lineEnd: number;
	original: string;
}

export class ChatView extends ItemView {
	private plugin: LLMPlugin;
	private messages: ChatMessage[] = [];
	private messagesEl: HTMLElement;
	private quoteBoxEl: HTMLElement;
	private quoteMetaEl: HTMLElement;
	private quotePreviewEl: HTMLElement;
	private inputEl: HTMLTextAreaElement;
	private sendBtn: HTMLButtonElement;
	private stopBtn: HTMLButtonElement;
	private fileCtxBtn: HTMLButtonElement;
	private isStreaming = false;
	private useFileContext = false;
	private pinnedFileCtx: FileContext | null = null;
	private abortController: AbortController | null = null;
	private histories: {title: string; messages: ChatMessage[]}[] = [];
	private currentHistoryIdx = -1;
	private pendingQuotedSelection: PendingQuotedSelection | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: LLMPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_CHAT;
	}

	getDisplayText(): string {
		return 'LLM 助手';
	}

	getIcon(): string {
		return 'message-square';
	}

	async onOpen(): Promise<void> {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass('llm-chat-container');

		this.messagesEl = container.createDiv({cls: 'llm-messages'});

		const toolbar = container.createDiv({cls: 'llm-toolbar'});
		this.fileCtxBtn = toolbar.createEl('button', {
			cls: 'llm-file-ctx-btn',
			text: '📄 附加当前文件',
		});
		this.fileCtxBtn.addEventListener('click', () => this.toggleFileContext());

		const histBtn = toolbar.createEl('button', {cls: 'llm-file-ctx-btn', text: '📋 历史对话'});
		histBtn.addEventListener('click', () => this.showHistoryPanel());

		const clearContextBtn = toolbar.createEl('button', {
			cls: 'llm-file-ctx-btn llm-clear-context-btn',
			text: '🧹 清空上下文',
		});
		clearContextBtn.addEventListener('click', () => this.clearAllContext());

		this.quoteBoxEl = container.createDiv({cls: 'llm-quote-box'});
		this.quoteBoxEl.style.display = 'none';
		const quoteInfoEl = this.quoteBoxEl.createDiv({cls: 'llm-quote-info'});
		this.quoteMetaEl = quoteInfoEl.createDiv({cls: 'llm-quote-meta'});
		this.quotePreviewEl = quoteInfoEl.createDiv({cls: 'llm-quote-preview'});
		this.quoteBoxEl.createEl('button', {cls: 'llm-action-btn llm-quote-remove', text: '移除引用'}).addEventListener('click', () => this.clearQuotedSelection());

		const inputRow = container.createDiv({cls: 'llm-input-row'});
		this.inputEl = inputRow.createEl('textarea', {
			cls: 'llm-input',
			attr: {placeholder: '输入消息，Ctrl+Enter 发送...', rows: '3'},
		});
		const btnCol = inputRow.createDiv({cls: 'llm-btn-col'});
		this.sendBtn = btnCol.createEl('button', {cls: 'llm-send-btn', text: '发送'});
		this.stopBtn = btnCol.createEl('button', {cls: 'llm-stop-btn', text: '停止'});
		this.stopBtn.style.display = 'none';

		this.sendBtn.addEventListener('click', () => {
			void this.send();
		});
		this.stopBtn.addEventListener('click', () => this.stopStreaming());
		this.inputEl.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' && event.ctrlKey) {
				event.preventDefault();
				void this.send();
			}
		});

		const clearBtn = container.createEl('button', {
			cls: 'llm-clear-btn',
			text: '新建对话',
		});
		clearBtn.addEventListener('click', () => this.newConversation());
	}

	async onClose(): Promise<void> {}

	private toggleFileContext(): void {
		this.useFileContext = !this.useFileContext;
		this.pinnedFileCtx = this.useFileContext ? this.getActiveFileContent() : null;
		this.syncFileContextButton();
	}

	private syncFileContextButton(): void {
		const label = this.useFileContext
			? `📄 ${this.pinnedFileCtx?.path.split('/').pop() ?? '未知文件'}`
			: '📄 附加当前文件';
		this.fileCtxBtn.textContent = label;
		this.fileCtxBtn.toggleClass('llm-file-ctx-active', this.useFileContext);
	}

	private clearAttachedFileContext(): void {
		this.useFileContext = false;
		this.pinnedFileCtx = null;
		this.syncFileContextButton();
	}

	private resetStreamingState(): void {
		if (!this.isStreaming && !this.abortController) {
			return;
		}

		this.stopStreaming();
		this.finishStreaming();
	}

	private resetConversationState(options: {clearHistories?: boolean; clearFileContext?: boolean} = {}): void {
		this.resetStreamingState();
		this.messages = [];
		this.messagesEl.empty();
		this.inputEl.value = '';
		this.pendingQuotedSelection = null;
		this.renderQuotedSelection();
		this.currentHistoryIdx = -1;
		if (options.clearHistories) {
			this.histories = [];
		}
		if (options.clearFileContext) {
			this.clearAttachedFileContext();
		}
	}

	private createUserMessage(content: string, displayText?: string): ChatMessage {
		const trimmedDisplay = displayText?.trim();
		if (trimmedDisplay && trimmedDisplay !== content.trim()) {
			return {role: 'user', content, displayContent: trimmedDisplay, internal: true};
		}

		return {role: 'user', content};
	}

	private getMessageDisplayContent(message: ChatMessage): string {
		return message.displayContent?.trim() || message.content;
	}

	private toApiMessages(): Message[] {
		return this.messages.map(({role, content}) => ({role, content}));
	}

	setInputText(text: string): void {
		this.inputEl.value = text;
		this.inputEl.focus();
	}

	setQuotedSelection(
		selection: string,
		options: {fileCtx?: FileContext | null; startLine?: number; endLine?: number} = {}
	): void {
		this.pendingQuotedSelection = {
			selection,
			fileCtx: options.fileCtx ?? null,
			startLine: options.startLine,
			endLine: options.endLine,
		};
		this.renderQuotedSelection();
		this.inputEl.focus();
	}

	private clearQuotedSelection(): void {
		this.pendingQuotedSelection = null;
		this.renderQuotedSelection();
	}

	private renderQuotedSelection(): void {
		if (!this.quoteBoxEl || !this.quoteMetaEl || !this.quotePreviewEl) {
			return;
		}

		const quoted = this.pendingQuotedSelection;
		if (!quoted) {
			this.quoteBoxEl.style.display = 'none';
			this.quoteMetaEl.empty();
			this.quotePreviewEl.empty();
			return;
		}

		this.quoteBoxEl.style.display = '';
		this.quoteMetaEl.textContent = buildSelectionQuoteLabel({
			filePath: quoted.fileCtx?.path,
			startLine: quoted.startLine,
			endLine: quoted.endLine,
		});
		this.quotePreviewEl.textContent = this.buildQuotedSelectionPreview(quoted.selection);
	}

	private buildQuotedSelectionPreview(selection: string): string {
		const compact = selection
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean)
			.join('  ');
		return compact.length > 140 ? `${compact.slice(0, 137)}...` : compact;
	}

	async sendTextAsUser(
		text: string,
		onResult?: (result: string) => void,
		options: SendUserMessageOptions = {}
	): Promise<void> {
		if (this.isStreaming) {
			return;
		}

		const settings = this.plugin.settings;
		if (!settings.apiKey) {
			new Notice('请先在插件设置中填写 API Key');
			return;
		}

		this.startStreaming();
		const msgIndex = this.messages.length;
		const message = this.createUserMessage(text, options.displayText);
		this.messages.push(message);
		this.appendUserMessage(this.getMessageDisplayContent(message), msgIndex, !message.internal, !message.internal);
		await this.requestAI(options.fileCtxOverride ?? undefined, onResult);
	}

	private stopStreaming(): void {
		if (this.abortController) {
			this.abortController.abort();
			this.abortController = null;
		}
	}

	private newConversation(): void {
		if (this.messages.length > 0) {
			this.saveCurrentToHistory();
		}
		this.resetConversationState();
	}

	private clearAllContext(): void {
		this.resetConversationState({clearHistories: true, clearFileContext: true});
		new Notice('已清空当前会话、历史记录和附加文件上下文');
	}

	private saveCurrentToHistory(): void {
		const firstUser = this.messages.find((message) => message.role === 'user');
		const title = firstUser ? this.getMessageDisplayContent(firstUser).slice(0, 40) : '对话';
		if (this.currentHistoryIdx >= 0 && this.currentHistoryIdx < this.histories.length) {
			this.histories[this.currentHistoryIdx] = {title, messages: [...this.messages]};
		} else {
			this.histories.unshift({title, messages: [...this.messages]});
			this.currentHistoryIdx = 0;
		}
		if (this.histories.length > 50) {
			this.histories.length = 50;
		}
	}

	private showHistoryPanel(): void {
		if (this.messages.length > 0) {
			this.saveCurrentToHistory();
		}
		new HistoryModal(this.app, this.histories, (idx) => {
			this.loadHistory(idx);
		}).open();
	}

	private loadHistory(idx: number): void {
		const history = this.histories[idx];
		if (!history) {
			return;
		}

		this.messages = [...history.messages];
		this.currentHistoryIdx = idx;
		this.messagesEl.empty();

		this.messages.forEach((message, messageIndex) => {
			if (message.role === 'user') {
				this.appendUserMessage(this.getMessageDisplayContent(message), messageIndex, !message.internal, !message.internal);
				return;
			}

			if (message.role === 'assistant') {
				const aiEl = this.appendAIMessage();
				this.populateAssistantMessage(aiEl, sanitizeAssistantResponse(message.content));
			}
		});

		this.scrollToBottom();
	}

	private getActiveFileContent(): FileContext | null {
		const leaves = this.app.workspace.getLeavesOfType('markdown');
		for (const leaf of leaves) {
			const view = leaf.view as MarkdownView;
			if (view?.editor && view.file) {
				return {path: view.file.path, content: view.editor.getValue()};
			}
		}
		return null;
	}

	private async sendFrom(msgIndex: number, newText: string): Promise<void> {
		if (this.isStreaming) {
			return;
		}

		const settings = this.plugin.settings;
		if (!settings.apiKey) {
			new Notice('请先在插件设置中填写 API Key');
			return;
		}

		this.messages = this.messages.slice(0, msgIndex);
		const allMessages = Array.from(this.messagesEl.children);
		for (let index = allMessages.length - 1; index >= msgIndex; index--) {
			allMessages[index]?.remove();
		}

		this.startStreaming();
		const message = this.createUserMessage(newText);
		this.messages.push(message);
		this.appendUserMessage(this.getMessageDisplayContent(message), msgIndex);
		await this.requestAI();
	}

	private async send(): Promise<void> {
		const requestText = this.inputEl.value.trim();
		const quoted = this.pendingQuotedSelection;
		if ((!requestText && !quoted) || this.isStreaming) {
			return;
		}
		if (quoted && !requestText) {
			new Notice('请输入问题或修改要求');
			return;
		}

		const settings = this.plugin.settings;
		if (!settings.apiKey) {
			new Notice('请先在插件设置中填写 API Key');
			return;
		}

		const quotedIntent = quoted ? detectFileTaskIntent(requestText) : 'general';
		const text = quoted
			? quotedIntent === 'general'
				? buildSelectionQuotePrompt(requestText, quoted.selection, {
					filePath: quoted.fileCtx?.path,
					startLine: quoted.startLine,
					endLine: quoted.endLine,
				})
				: buildSelectionTargetedEditPrompt(requestText, quoted.selection, {
					filePath: quoted.fileCtx?.path,
					startLine: quoted.startLine,
					endLine: quoted.endLine,
				})
			: requestText;
		const displayText = quoted
			? buildSelectionQuoteDisplay(requestText, {
				filePath: quoted.fileCtx?.path,
				startLine: quoted.startLine,
				endLine: quoted.endLine,
			})
			: undefined;
		const fileCtxOverride = quoted?.fileCtx ?? undefined;

		this.inputEl.value = '';
		this.pendingQuotedSelection = null;
		this.renderQuotedSelection();
		this.startStreaming();
		const msgIndex = this.messages.length;
		const message = this.createUserMessage(text, displayText);
		this.messages.push(message);
		this.appendUserMessage(this.getMessageDisplayContent(message), msgIndex, !message.internal, !message.internal);
		await this.requestAI(fileCtxOverride);
	}

	private async requestAI(fileCtxOverride?: FileContext, onResult?: (result: string) => void): Promise<void> {
		const settings = this.plugin.settings;
		const fileCtx = fileCtxOverride ?? (this.useFileContext ? (this.pinnedFileCtx ?? this.getActiveFileContent()) : null);

		const toSend: Message[] = [];
		const latestUserMessage = [...this.messages]
			.reverse()
			.find((message) => message.role === 'user')?.content ?? '';
		const taskIntent = fileCtx ? detectFileTaskIntent(latestUserMessage) : 'general';
		const systemPrompt = fileCtx
			? buildFileContextSystemPrompt(settings.systemPrompt || '', fileCtx, taskIntent)
			: (settings.systemPrompt || '').trim();
		if (systemPrompt) {
			toSend.push({role: 'system', content: systemPrompt});
		}
		toSend.push(...this.toApiMessages());

		const aiEl = this.appendAIMessage();
		const contentEl = aiEl.querySelector('.llm-message-content') as HTMLElement;
		const previewCards = new Map<number, HTMLElement>();
		let partialCard: HTMLElement | null = null;
		let renderTimer: ReturnType<typeof setTimeout> | null = null;

		const setPreviewCardContext = (card: HTMLElement, title: string, suggestion = ''): void => {
			const titleEl = card.querySelector('.llm-file-preview-title') as HTMLElement;
			titleEl.textContent = title;
			let metaEl = card.querySelector('.llm-file-preview-meta') as HTMLElement | null;
			if (!suggestion.trim()) {
				metaEl?.remove();
				return;
			}
			if (!metaEl) {
				metaEl = card.createDiv({cls: 'llm-file-preview-meta'});
				const contentNode = card.querySelector('.llm-file-preview-content');
				if (contentNode) {
					card.insertBefore(metaEl, contentNode);
				}
			}
			metaEl.textContent = `如何修改：${suggestion}`;
		};

		const getOrCreatePreviewCard = (index: number, desc: string, suggestion = ''): HTMLElement => {
			const existing = previewCards.get(index);
			if (existing) {
				setPreviewCardContext(existing, `📝 修改 ${index + 1}：${desc}`, suggestion);
				return existing;
			}

			const card = aiEl.createDiv({cls: 'llm-file-preview'});
			card.createDiv({cls: 'llm-file-preview-title'});
			card.createDiv({cls: 'llm-file-preview-content llm-selectable markdown-rendered'});
			setPreviewCardContext(card, `📝 修改 ${index + 1}：${desc}`, suggestion);
			previewCards.set(index, card);
			return card;
		};

		const renderStreamingSections = (): void => {
			if (!fileCtx) {
				return;
			}

			extractSections(aiContent).forEach((section, index) => {
				const card = getOrCreatePreviewCard(index, section.desc, section.suggestion);
				const previewEl = card.querySelector('.llm-file-preview-content') as HTMLElement;
				const preview = sanitizeMarkdownFragment(section.replacement, {
					closeUnmatchedFences: false,
					includeDiagnostics: false,
				}).content;
				this.renderMarkdownInto(previewEl, preview, false);
			});
		};

		const renderStreamingMessage = (): void => {
			if (taskIntent === 'note-polish-full') {
				const wholeNotePreview = extractWholeNoteStreamingPreview(aiContent);
				if (wholeNotePreview) {
					this.renderMarkdownInto(contentEl, wholeNotePreview, false);
				} else {
					contentEl.empty();
					contentEl.createSpan({text: '正在整理全文...'});
				}

				partialCard?.remove();
				partialCard = null;
				return;
			}

			const displayMarkdown = sanitizeMarkdownFragment(stripSectionBlocks(aiContent), {
				closeUnmatchedFences: false,
				includeDiagnostics: false,
			}).content;
			this.renderMarkdownInto(contentEl, displayMarkdown, false);

			if (!fileCtx) {
				return;
			}

			const partial = extractPartialSectionPreview(aiContent);
			if (!partial) {
				partialCard?.remove();
				partialCard = null;
				return;
			}

			if (!partialCard) {
				partialCard = aiEl.createDiv({cls: 'llm-file-preview llm-section-partial'});
				partialCard.createDiv({cls: 'llm-file-preview-title'});
				partialCard.createDiv({cls: 'llm-file-preview-content llm-selectable markdown-rendered'});
			}

			setPreviewCardContext(partialCard, `📝 正在生成：${partial.desc}`, partial.suggestion);
			const previewEl = partialCard.querySelector('.llm-file-preview-content') as HTMLElement;
			this.renderMarkdownInto(previewEl, partial.replacement, false);
		};

		const finalizeResponse = (rawContent: string): void => {
			if (renderTimer) {
				clearTimeout(renderTimer);
				renderTimer = null;
			}

			const response = this.normalizeAssistantResponse(rawContent, fileCtx, taskIntent, latestUserMessage);
			this.populateAssistantMessage(aiEl, response);
			this.messages.push({role: 'assistant', content: response.cleanedRaw});
			if (onResult) {
				onResult(response.displayMarkdown);
			}
			this.finishStreaming();
		};

		let aiContent = '';
		if (settings.streamOutput) {
			const scheduleRender = (): void => {
				if (renderTimer) {
					return;
				}

				renderTimer = setTimeout(() => {
					renderTimer = null;
					renderStreamingSections();
					renderStreamingMessage();
					this.autoScroll();
				}, 80);
			};

			await streamChat(
				toSend,
				settings,
				(chunk) => {
					aiContent += chunk;
					scheduleRender();
				},
				() => finalizeResponse(aiContent),
				(err) => {
					if (renderTimer) {
						clearTimeout(renderTimer);
						renderTimer = null;
					}
					contentEl.empty();
					contentEl.createSpan({cls: 'llm-error', text: `错误: ${err}`});
					this.finishStreaming();
				},
				this.abortController?.signal
			);
			return;
		}

		contentEl.createSpan({text: '等待响应...'});
		try {
			const result = await chatOnce(toSend, settings);
			finalizeResponse(result);
		} catch (error) {
			contentEl.empty();
			contentEl.createSpan({cls: 'llm-error', text: `错误: ${error}`});
			this.finishStreaming();
		}
	}

	private normalizeAssistantResponse(
		rawContent: string,
		fileCtx: FileContext | null,
		taskIntent: string,
		requestPrompt = ''
	): SanitizedAssistantResponse {
		if (taskIntent === 'note-polish-full' && fileCtx) {
			const payload = tryParseWholeNoteOptimizationPayload(rawContent);
			if (payload) {
				const lineCount = fileCtx.content.split('\n').length;
				const synthesizedRaw = [
					payload.replacementMarkdown,
					'==SECTION_START==',
					'说明：整体整理并优化当前笔记',
					`行范围：1-${lineCount}`,
					'原文：',
					fileCtx.content,
					'替换为：',
					payload.replacementMarkdown,
					'==SECTION_END==',
				].join('\n\n');

				const normalized = sanitizeAssistantResponse(synthesizedRaw);
				const issues = [...normalized.issues];
				if (payload.summary) {
					issues.unshift({severity: 'warning', message: `整理摘要：${payload.summary}`});
				}
				issues.unshift({severity: 'warning', message: '已按 JSON 全文优化结果自动封装为全文替换块，便于直接应用到当前文件'});
				return {
					...normalized,
					issues,
				};
			}
		}

		let response = sanitizeAssistantResponse(rawContent);
		const targetedScope = fileCtx ? this.extractTargetedEditScope(requestPrompt) : null;
		if (targetedScope) {
			response = this.normalizeTargetedEditResponse(response, targetedScope, fileCtx);
		}

		if (taskIntent === 'note-append') {
			response = this.normalizeAppendResponse(response, requestPrompt);
		}

		if (taskIntent === 'note-append' && fileCtx && response.sections.length === 0 && response.displayMarkdown.trim()) {
			const insertRange = this.extractAppendInsertRange(requestPrompt);
			if (insertRange) {
				const synthesizedRaw = [
					response.displayMarkdown,
					'==SECTION_START==',
					'说明：在指定位置继续补写当前笔记',
					`行范围：${insertRange.start}-${insertRange.end}`,
					'原文：',
					'',
					'替换为：',
					response.displayMarkdown,
					'==SECTION_END==',
				].join('\n');

				const normalized = sanitizeAssistantResponse(synthesizedRaw);
				return {
					...normalized,
					issues: [
						{severity: 'warning', message: '模型未按 section 契约返回，已回退为插入型修改块封装'},
						...normalized.issues,
					],
				};
			}
		}

		if (taskIntent !== 'note-polish-full' || !fileCtx || response.sections.length > 0 || !response.displayMarkdown.trim()) {
			return response;
		}

		const lineCount = fileCtx.content.split('\n').length;
		const synthesizedRaw = [
			response.displayMarkdown,
			'==SECTION_START==',
			'说明：整体整理并优化当前笔记',
			`行范围：1-${lineCount}`,
			'原文：',
			fileCtx.content,
			'替换为：',
			response.displayMarkdown,
			'==SECTION_END==',
		].join('\n\n');

		const normalized = sanitizeAssistantResponse(synthesizedRaw);
		return {
			...normalized,
			issues: [
				{severity: 'warning', message: '模型未按 JSON 契约返回，已回退为全文替换块封装'},
				...normalized.issues,
			],
		};
	}

	private extractTargetedEditScope(prompt: string): TargetedEditScope | null {
		const rangeMatch = prompt.match(/(?:^|\n)目标行范围：\s*(\d+)\s*-\s*(\d+)/);
		const originalMatch = prompt.match(/(?:^|\n)目标原文（必须逐字作为原文块）：\n([\s\S]*?)(?:\n\n结构块模板：|\n结构块模板：|$)/);
		if (!rangeMatch || !originalMatch) {
			return null;
		}

		const lineStart = parseInt(rangeMatch[1] ?? '', 10);
		const lineEnd = parseInt(rangeMatch[2] ?? '', 10);
		const original = (originalMatch[1] ?? '').trimEnd();
		if (!Number.isFinite(lineStart) || !Number.isFinite(lineEnd) || !original) {
			return null;
		}

		return {lineStart, lineEnd, original};
	}

	private normalizeTargetedEditResponse(
		response: SanitizedAssistantResponse,
		scope: TargetedEditScope,
		fileCtx: FileContext | null
	): SanitizedAssistantResponse {
		const issues: MarkdownIssue[] = [];
		const primarySection = response.sections[0];
		if (response.sections.length > 1) {
			issues.push({severity: 'warning', message: '引用修改只保留第 1 个 section，已忽略其余修改块'});
		}

		const replacementSource = (primarySection?.replacement || response.displayMarkdown).trim();
		if (!replacementSource) {
			return response;
		}

		const replacementResult = this.normalizeTargetedReplacement(replacementSource, scope, fileCtx);
		issues.push(...replacementResult.issues);

		if (!primarySection) {
			issues.unshift({severity: 'warning', message: '模型未按 section 契约返回，已按引用范围封装为定向替换块'});
		} else if (primarySection.lineStart !== scope.lineStart || primarySection.lineEnd !== scope.lineEnd || primarySection.original.trimEnd() !== scope.original.trimEnd()) {
			issues.unshift({severity: 'warning', message: '已将 section 的原文和行范围对齐到当前引用内容'});
		}

		const issueText = primarySection?.issue || primarySection?.desc || '引用内容需要按要求修改';
		const suggestionText = primarySection?.suggestion || '根据修改要求重写引用范围内的内容';
		const synthesizedRaw = [
			replacementResult.replacement,
			'==SECTION_START==',
			`问题：${issueText}`,
			`如何修改：${suggestionText}`,
			`行范围：${scope.lineStart}-${scope.lineEnd}`,
			'原文：',
			scope.original,
			'替换为：',
			replacementResult.replacement,
			'==SECTION_END==',
		].join('\n');

		const normalized = sanitizeAssistantResponse(synthesizedRaw);
		return {
			...normalized,
			issues: [...issues, ...normalized.issues],
		};
	}

	private normalizeTargetedReplacement(
		replacement: string,
		scope: TargetedEditScope,
		fileCtx: FileContext | null
	): {replacement: string; issues: MarkdownIssue[]} {
		let nextReplacement = replacement.trim();
		const issues: MarkdownIssue[] = [];
		const originalBlock = scope.original.trimEnd();
		const firstOriginalLine = scope.original.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
		if (originalBlock && nextReplacement.startsWith(`${originalBlock}\n`)) {
			const remainder = nextReplacement.slice(originalBlock.length).replace(/^\n+/, '');
			if (firstOriginalLine && remainder.startsWith(firstOriginalLine)) {
				nextReplacement = remainder.trimEnd();
				issues.push({severity: 'warning', message: '已移除替换内容前部重复的原文块'});
			}
		}

		if (fileCtx) {
			const trimResult = this.trimLeakedFollowingContext(nextReplacement, scope, fileCtx);
			nextReplacement = trimResult.replacement;
			issues.push(...trimResult.issues);
		}

		return {replacement: nextReplacement, issues};
	}

	private trimLeakedFollowingContext(
		replacement: string,
		scope: TargetedEditScope,
		fileCtx: FileContext
	): {replacement: string; issues: MarkdownIssue[]} {
		const issues: MarkdownIssue[] = [];
		const originalComparable = new Set(
			scope.original
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean)
		);
		const nextAnchors: string[] = [];
		for (const line of fileCtx.content.split('\n').slice(scope.lineEnd)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.length < 4 || originalComparable.has(trimmed) || nextAnchors.includes(trimmed)) {
				continue;
			}
			nextAnchors.push(trimmed);
			if (nextAnchors.length >= 6) {
				break;
			}
		}

		let cutIndex = -1;
		let matchedAnchor = '';
		for (const anchor of nextAnchors) {
			const index = replacement.indexOf(`\n${anchor}`);
			if (index >= 0 && (cutIndex === -1 || index < cutIndex)) {
				cutIndex = index;
				matchedAnchor = anchor;
			}
		}

		if (cutIndex >= 0) {
			issues.push({severity: 'warning', message: `已移除误带出的后续上下文：${matchedAnchor}`});
			return {replacement: replacement.slice(0, cutIndex).trimEnd(), issues};
		}

		return {replacement, issues};
	}

	private normalizeAppendResponse(
		response: SanitizedAssistantResponse,
		requestPrompt: string
	): SanitizedAssistantResponse {
		const selection = this.extractAppendSelection(requestPrompt);
		if (!selection) {
			return response;
		}

		let changed = false;
		const displayMarkdown = this.stripRepeatedContinuationPrefix(response.displayMarkdown, selection);
		if (displayMarkdown !== response.displayMarkdown) {
			changed = true;
		}

		const sections = response.sections.map((section) => {
			if (section.original.trim()) {
				return section;
			}

			const replacement = this.stripRepeatedContinuationPrefix(section.replacement, selection);
			if (replacement === section.replacement) {
				return section;
			}

			changed = true;
			return {...section, replacement};
		});

		if (!changed) {
			return response;
		}

		const rebuiltRaw = [
			displayMarkdown,
			...sections.map((section) => this.formatSanitizedSection(section)),
		]
			.filter((part) => part.trim().length > 0)
			.join('\n\n');

		const normalized = sanitizeAssistantResponse(rebuiltRaw);
		return {
			...normalized,
			issues: [
				{severity: 'warning', message: '已移除与选中内容重复的续写前缀'},
				...normalized.issues,
			],
		};
	}

	private extractAppendSelection(prompt: string): string | null {
		const match = prompt.match(/(?:^|\n)选中内容（只用于理解上下文，不要原样重复）：\n([\s\S]*)$/);
		const selection = (match?.[1] ?? '').trim();
		return selection || null;
	}

	private stripRepeatedContinuationPrefix(markdown: string, selection: string): string {
		const output = markdown.trim();
		const source = selection.trim();
		if (!output || !source) {
			return markdown;
		}

		const outputLines = output.split('\n');
		const selectionLines = source.split('\n');
		if (selectionLines.length > outputLines.length) {
			return markdown;
		}

		for (let index = 0; index < selectionLines.length; index++) {
			if ((outputLines[index] ?? '').trimEnd() !== (selectionLines[index] ?? '').trimEnd()) {
				return markdown;
			}
		}

		const remaining = outputLines.slice(selectionLines.length).join('\n').replace(/^\n+/, '');
		return remaining.trim() ? remaining.trimEnd() : markdown;
	}

	private formatSanitizedSection(section: SanitizedSection): string {
		return [
			'==SECTION_START==',
			`问题：${section.issue || section.desc || '继续补写当前内容'}`,
			`如何修改：${section.suggestion || '延续当前上下文补充后续内容'}`,
			`行范围：${section.lineStart}-${section.lineEnd}`,
			'原文：',
			section.original,
			'替换为：',
			section.replacement,
			'==SECTION_END==',
		].join('\n');
	}

	private extractAppendInsertRange(prompt: string): {start: number; end: number} | null {
		const match = prompt.match(/(?:^|\n)插入行范围：\s*(\d+)\s*-\s*(\d+)/);
		if (!match) {
			return null;
		}

		const start = parseInt(match[1] ?? '', 10);
		const end = parseInt(match[2] ?? '', 10);
		if (!Number.isFinite(start) || !Number.isFinite(end)) {
			return null;
		}

		return {start, end};
	}

	private populateAssistantMessage(aiEl: HTMLElement, response: SanitizedAssistantResponse): void {
		this.clearAssistantDecorations(aiEl);
		const contentEl = aiEl.querySelector('.llm-message-content') as HTMLElement;
		const copyBtn = aiEl.querySelector('.llm-action-copy') as HTMLButtonElement;

		this.renderMarkdownInto(contentEl, response.displayMarkdown);
		copyBtn.onclick = () => this.copyMarkdown(response.displayMarkdown);
		this.renderIssues(aiEl, response.issues);
		this.renderSectionCards(aiEl, response.sections);
	}

	private clearAssistantDecorations(aiEl: HTMLElement): void {
		aiEl.querySelectorAll('.llm-file-preview, .llm-preview-actions, .llm-warning-box').forEach((el) => el.remove());
	}

	private renderIssues(aiEl: HTMLElement, issues: MarkdownIssue[]): void {
		if (issues.length === 0) {
			return;
		}

		const warningEl = aiEl.createDiv({cls: 'llm-warning-box'});
		warningEl.createDiv({cls: 'llm-warning-title', text: '格式检查提醒'});
		const listEl = warningEl.createEl('ul', {cls: 'llm-warning-list'});
		issues.forEach((issue) => {
			listEl.createEl('li', {text: issue.message});
		});
	}

	private isPreviewActionApplied(actionRow: HTMLElement): boolean {
		return actionRow.querySelector('.llm-applied-label') !== null;
	}

	private markPreviewActionApplied(actionRow: HTMLElement, label: string): void {
		actionRow.empty();
		actionRow.createSpan({text: label, cls: 'llm-applied-label'});
	}

	private renderSectionCards(aiEl: HTMLElement, sections: SanitizedSection[]): void {
		const sectionActionRows: HTMLElement[] = [];
		let applyAllRow: HTMLElement | null = null;
		const syncApplyAllRow = () => {
			if (!applyAllRow || sectionActionRows.length === 0) {
				return;
			}

			if (sectionActionRows.every((row) => this.isPreviewActionApplied(row))) {
				this.markPreviewActionApplied(applyAllRow, '✓ 全部已应用');
			}
		};

		sections.forEach((section, index) => {
			const card = aiEl.createDiv({cls: 'llm-file-preview'});
			card.createDiv({cls: 'llm-file-preview-title'}).textContent = `📝 修改 ${index + 1}：${section.issue || section.desc}`;
			if (section.suggestion.trim()) {
				card.createDiv({cls: 'llm-file-preview-meta'}).textContent = `如何修改：${section.suggestion}`;
			}
			const previewEl = card.createDiv({cls: 'llm-file-preview-content llm-selectable markdown-rendered'});
			this.renderMarkdownInto(previewEl, section.replacement);

			const actionRow = card.createDiv({cls: 'llm-preview-actions'});
			sectionActionRows.push(actionRow);
			actionRow.createEl('button', {cls: 'llm-action-btn llm-action-confirm', text: '✓ 应用此段'}).onclick = () => {
				if (!this.applySectionToFile(section.original, section.replacement, section.lineStart, section.lineEnd)) {
					return;
				}

				this.markPreviewActionApplied(actionRow, '✓ 已应用');
				syncApplyAllRow();
			};
		});

		if (sections.length === 0) {
			return;
		}

		applyAllRow = aiEl.createDiv({cls: 'llm-preview-actions'});
		applyAllRow.createEl('button', {cls: 'llm-action-btn llm-action-apply', text: '⚡ 应用全部修改'}).onclick = () => {
			sections.forEach((section, index) => {
				const actionRow = sectionActionRows[index];
				if (!actionRow || this.isPreviewActionApplied(actionRow)) {
					return;
				}

				if (this.applySectionToFile(section.original, section.replacement, section.lineStart, section.lineEnd)) {
					this.markPreviewActionApplied(actionRow, '✓ 已应用');
				}
			});

			syncApplyAllRow();
		};
	}

	private applySectionToFile(original: string, replacement: string, lineStart?: number, lineEnd?: number): boolean {
		const leaves = this.app.workspace.getLeavesOfType('markdown');
		const mdLeaf = leaves.find((leaf) => (leaf.view as MarkdownView)?.editor);
		if (!mdLeaf) {
			new Notice('没有打开的笔记文件');
			return false;
		}

		const view = mdLeaf.view as MarkdownView;
		const editor = view.editor;
		const current = editor.getValue();
		const fileLines = current.split('\n');
		const cleanedReplacement = sanitizeMarkdownFragment(replacement).content;
		const hasExplicitRange = Number.isFinite(lineStart) && Number.isFinite(lineEnd) && !!lineStart && !!lineEnd && lineEnd >= lineStart;
		const requiresExactTargetMatch = hasExplicitRange && original.trim() !== '';

		const scrollToLine = (line: number) => {
			editor.setCursor({line, ch: 0});
			editor.scrollIntoView({from: {line, ch: 0}, to: {line, ch: 0}}, true);
		};

		const commitLines = (nextLines: string[], focusLine: number, noticeText: string): boolean => {
			editor.setValue(nextLines.join('\n'));
			scrollToLine(Math.max(focusLine, 0));
			new Notice(noticeText);
			return true;
		};

		const isPureInsert = original.trim() === '' && lineStart === lineEnd;
		const shouldNormalizeDeletion = cleanedReplacement === '' && !isPureInsert;
		const resolveAppliedLines = (nextLines: string[], focusLine: number) => {
			if (shouldNormalizeDeletion) {
				return normalizeBlankLinesAfterDeletion(nextLines, focusLine);
			}

			const maxFocusLine = Math.max(nextLines.length - 1, 0);
			return {
				lines: nextLines,
				focusLine: Math.min(Math.max(focusLine, 0), maxFocusLine),
			};
		};

		if (hasExplicitRange) {
			const canApplyByLine = lineEnd <= fileLines.length || (isPureInsert && lineStart <= fileLines.length + 1);
			if (canApplyByLine) {
				const startIdx = Math.min(lineStart - 1, fileLines.length);
				const replaceCount = isPureInsert ? 0 : lineEnd - lineStart + 1;
				const currentSlice = isPureInsert ? '' : fileLines.slice(startIdx, startIdx + replaceCount).join('\n').trimEnd();
				const originalMatchesRange = isPureInsert || !original.trim() || currentSlice === original.trimEnd();
				if (originalMatchesRange) {
					const replacementLines = cleanedReplacement === '' ? [] : cleanedReplacement.split('\n');
					fileLines.splice(startIdx, replaceCount, ...replacementLines);
					const resolved = resolveAppliedLines(fileLines, startIdx);
					return commitLines(resolved.lines, resolved.focusLine, isPureInsert ? '已插入新内容' : '已在原位置应用修改');
				}
			}
		}

		if (requiresExactTargetMatch) {
			const firstExactIndex = current.indexOf(original);
			const lastExactIndex = current.lastIndexOf(original);
			if (firstExactIndex >= 0 && firstExactIndex === lastExactIndex) {
				const linesBefore = current.slice(0, firstExactIndex).split('\n').length - 1;
				const nextText = current.replace(original, cleanedReplacement);
				const nextLines = nextText ? nextText.split('\n') : [];
				const resolved = resolveAppliedLines(nextLines, linesBefore);
				return commitLines(resolved.lines, resolved.focusLine, '原位置已变化，已按精确原文匹配应用修改');
			}

			new Notice('引用范围对应原文已变化，已停止自动应用，请重新生成这段修改');
			return false;
		}

		if (original && current.includes(original)) {
			const startIndex = current.indexOf(original);
			const linesBefore = current.slice(0, startIndex).split('\n').length - 1;
			const nextText = current.replace(original, cleanedReplacement);
			const nextLines = nextText ? nextText.split('\n') : [];
			const resolved = resolveAppliedLines(nextLines, linesBefore);
			return commitLines(resolved.lines, resolved.focusLine, '已在原位置应用修改');
		}

		const originalLines = original.split('\n');
		const anchorLines = originalLines.filter((line) => line.trim()).slice(0, 3);
		let bestIndex = -1;
		let bestScore = 0;
		for (let index = 0; index < fileLines.length; index++) {
			let score = 0;
			for (let anchorIndex = 0; anchorIndex < anchorLines.length; anchorIndex++) {
				if ((fileLines[index + anchorIndex] ?? '').trim() === (anchorLines[anchorIndex] ?? '').trim()) {
					score += 1;
				}
			}
			if (score > bestScore) {
				bestScore = score;
				bestIndex = index;
			}
		}

		if (bestIndex >= 0 && bestScore > 0) {
			const replacementLines = cleanedReplacement === '' ? [] : cleanedReplacement.split('\n');
			fileLines.splice(bestIndex, originalLines.length, ...replacementLines);
			const resolved = resolveAppliedLines(fileLines, bestIndex);
			return commitLines(resolved.lines, resolved.focusLine, '已在近似位置应用修改');
		}

		const appendLine = fileLines.length;
		editor.setValue(`${current.trimEnd()}\n\n${cleanedReplacement}`.trim());
		scrollToLine(Math.max(appendLine - 1, 0));
		new Notice('未找到匹配位置，已追加到文件末尾');
		return true;
	}

	private renderMarkdownInto(container: HTMLElement, markdown: string, addCodeCopyButtons = true): void {
		container.empty();
		MarkdownRenderer.render(this.app, markdown, container, '', this);
		if (addCodeCopyButtons) {
			this.addCodeCopyButtons(container);
		}
	}

	private addCodeCopyButtons(contentEl: HTMLElement): void {
		contentEl.querySelectorAll('pre').forEach((preEl) => {
			if (preEl.querySelector('.llm-code-copy')) {
				return;
			}

			const codeText = preEl.querySelector('code')?.textContent ?? '';
			const copyBtn = document.createElement('button');
			copyBtn.className = 'llm-code-copy';
			copyBtn.textContent = '复制代码';
			copyBtn.addEventListener('click', (event) => {
				event.preventDefault();
				event.stopPropagation();
				void navigator.clipboard.writeText(codeText).then(
					() => new Notice('代码已复制'),
					() => new Notice('复制失败')
				);
			});
			preEl.appendChild(copyBtn);
		});
	}

	private autoScroll(): void {
		const element = this.messagesEl;
		if (element.scrollHeight - element.scrollTop - element.clientHeight < 60) {
			element.scrollTop = element.scrollHeight;
		}
	}

	private scrollToBottom(): void {
		this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
	}

	private startStreaming(): void {
		this.isStreaming = true;
		this.sendBtn.style.display = 'none';
		this.stopBtn.style.display = '';
		this.abortController = new AbortController();
	}

	private finishStreaming(): void {
		this.isStreaming = false;
		this.sendBtn.style.display = '';
		this.stopBtn.style.display = 'none';
		this.abortController = null;
		this.scrollToBottom();
	}

	private renderUserMessageContent(container: HTMLElement, content: string, renderAsMarkdown: boolean): void {
		if (renderAsMarkdown) {
			this.renderMarkdownInto(container, content, false);
			return;
		}

		container.empty();
		container.createEl('pre', {cls: 'llm-message-plain-text', text: content});
	}

	private appendUserMessage(content: string, msgIndex: number, editable = true, renderAsMarkdown = true): void {
		const msgEl = this.messagesEl.createDiv({cls: 'llm-message llm-message-user'});
		const header = msgEl.createDiv({cls: 'llm-message-header'});
		header.createSpan({cls: 'llm-message-label', text: '你'});
		const actions = header.createDiv({cls: 'llm-message-actions'});
		if (editable) {
			actions.createEl('button', {cls: 'llm-action-btn', text: '复制 MD'}).onclick = () => this.copyMarkdown(content);
			actions.createEl('button', {cls: 'llm-action-btn', text: '编辑重发'}).onclick = () => this.startInlineEdit(msgEl, content, msgIndex);
		}
		const contentEl = msgEl.createDiv({cls: 'llm-message-content llm-selectable markdown-rendered'});
		this.renderUserMessageContent(contentEl, content, renderAsMarkdown);
		this.autoScroll();
	}

	private startInlineEdit(msgEl: HTMLElement, originalContent: string, msgIndex: number): void {
		const contentEl = msgEl.querySelector('.llm-message-content') as HTMLElement;
		const header = msgEl.querySelector('.llm-message-header') as HTMLElement;
		contentEl.style.display = 'none';
		const editArea = msgEl.createEl('textarea', {cls: 'llm-inline-edit', attr: {rows: '4'}});
		editArea.value = originalContent;
		editArea.focus();
		editArea.setSelectionRange(editArea.value.length, editArea.value.length);
		const actionsEl = header.querySelector('.llm-message-actions') as HTMLElement;
		actionsEl.empty();
		const confirmBtn = actionsEl.createEl('button', {cls: 'llm-action-btn llm-action-confirm', text: '发送'});
		const cancelBtn = actionsEl.createEl('button', {cls: 'llm-action-btn', text: '取消'});
		const cancel = () => {
			editArea.remove();
			contentEl.style.display = '';
			actionsEl.empty();
			actionsEl.createEl('button', {cls: 'llm-action-btn', text: '复制 MD'}).onclick = () => this.copyMarkdown(originalContent);
			actionsEl.createEl('button', {cls: 'llm-action-btn', text: '编辑重发'}).onclick = () => this.startInlineEdit(msgEl, originalContent, msgIndex);
		};
		const confirm = () => {
			const newText = editArea.value.trim();
			if (!newText) {
				return;
			}
			editArea.remove();
			void this.sendFrom(msgIndex, newText);
		};
		confirmBtn.onclick = confirm;
		cancelBtn.onclick = cancel;
		editArea.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' && event.ctrlKey) {
				event.preventDefault();
				confirm();
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				cancel();
			}
		});
	}

	private appendAIMessage(): HTMLElement {
		const msgEl = this.messagesEl.createDiv({cls: 'llm-message llm-message-assistant'});
		const header = msgEl.createDiv({cls: 'llm-message-header'});
		header.createSpan({cls: 'llm-message-label', text: 'AI'});
		const actions = header.createDiv({cls: 'llm-message-actions'});
		actions.createEl('button', {cls: 'llm-action-btn llm-action-copy', text: '复制 MD'});
		msgEl.createDiv({cls: 'llm-message-content llm-selectable markdown-rendered'});
		this.autoScroll();
		return msgEl;
	}

	private copyMarkdown(text: string): void {
		void navigator.clipboard.writeText(text).then(
			() => new Notice('已复制 Markdown'),
			() => new Notice('复制失败')
		);
	}
}

class HistoryModal extends Modal {
	private histories: {title: string; messages: Message[]}[];
	private onSelect: (idx: number) => void;

	constructor(app: App, histories: {title: string; messages: Message[]}[], onSelect: (idx: number) => void) {
		super(app);
		this.histories = histories;
		this.onSelect = onSelect;
	}

	onOpen(): void {
		const {contentEl} = this;
		contentEl.createEl('h3', {text: '历史对话'});
		if (this.histories.length === 0) {
			contentEl.createEl('p', {text: '暂无历史对话'});
			return;
		}
		const list = contentEl.createDiv({cls: 'llm-history-list'});
		this.histories.forEach((history, idx) => {
			const item = list.createDiv({cls: 'llm-history-item'});
			item.createSpan({cls: 'llm-history-title', text: history.title + (history.title.length >= 40 ? '...' : '')});
			item.createSpan({cls: 'llm-history-meta', text: `${history.messages.filter((message) => message.role === 'user').length} 条消息`});
			item.addEventListener('click', () => {
				this.onSelect(idx);
				this.close();
			});
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
