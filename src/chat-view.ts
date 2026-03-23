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
import {buildFileContextSystemPrompt, buildSelectionQuoteDisplay, buildSelectionQuoteLabel, buildSelectionQuotePrompt, buildSelectionTargetedEditPrompt, detectFileTaskIntent, type FileContext, type FileTaskIntent} from './prompt-builder';

export const VIEW_TYPE_CHAT = 'llm-chat-view';

const STREAM_RENDER_INTERVAL_MS = 160;
const STREAM_PREVIEW_CHAR_LIMIT = 12000;

interface ChatMessage extends Message {
	displayContent?: string;
	internal?: boolean;
}

interface SendUserMessageOptions {
	displayText?: string;
	fileCtxOverride?: FileContext | null;
	taskIntentOverride?: FileTaskIntent;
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

interface RenderAssistantMessageOptions {
	targetFilePath?: string;
}

interface RenderSectionCardOptions {
	targetFilePath?: string;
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
	private lastActiveMarkdownLeaf: WorkspaceLeaf | null = null;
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
			attr: {placeholder: '输入消息，Enter 发送，Shift+Enter 换行...', rows: '3'},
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
			if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				void this.send();
			}
		});

		const clearBtn = container.createEl('button', {
			cls: 'llm-clear-btn',
			text: '新建对话',
		});
		clearBtn.addEventListener('click', () => this.newConversation());

		this.captureActiveMarkdownLeaf();
		this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
			if (this.isMarkdownLeaf(leaf)) {
				this.lastActiveMarkdownLeaf = leaf;
			}
			this.syncFileContextButton();
		}));
		this.registerEvent(this.app.workspace.on('file-open', () => {
			this.captureActiveMarkdownLeaf();
			this.syncFileContextButton();
		}));
		this.syncFileContextButton();
	}

	async onClose(): Promise<void> {}

	private toggleFileContext(): void {
		if (this.useFileContext) {
			this.clearAttachedFileContext();
			new Notice('已取消固定文件上下文');
			return;
		}

		const currentFileCtx = this.getActiveFileContent();
		if (!currentFileCtx) {
			new Notice('没有可附加的当前文件');
			this.syncFileContextButton();
			return;
		}

		this.useFileContext = true;
		this.pinnedFileCtx = currentFileCtx;
		this.syncFileContextButton();
		new Notice(`已固定文件上下文：${currentFileCtx.path.split('/').pop() ?? currentFileCtx.path}`);
	}

	private syncFileContextButton(): void {
		if (!this.fileCtxBtn) {
			return;
		}

		const autoFileCtx = this.plugin.settings.autoAttachCurrentFile ? this.getActiveFileContent() : null;
		const label = this.useFileContext
			? `📌 已固定：${this.pinnedFileCtx?.path.split('/').pop() ?? '未知文件'}`
			: autoFileCtx
				? `📄 自动附加：${autoFileCtx.path.split('/').pop() ?? '当前文件'}`
				: this.plugin.settings.autoAttachCurrentFile
					? '📄 自动附加当前文件'
					: '📄 附加当前文件';
		this.fileCtxBtn.textContent = label;
		this.fileCtxBtn.toggleClass('llm-file-ctx-active', this.useFileContext || !!autoFileCtx);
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

	rememberMarkdownLeaf(leaf: WorkspaceLeaf | null): void {
		if (!this.isMarkdownLeaf(leaf)) {
			return;
		}

		this.lastActiveMarkdownLeaf = leaf;
		this.syncFileContextButton();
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
		await this.requestAI(options.fileCtxOverride ?? undefined, onResult, options.taskIntentOverride);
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
		new Notice(this.plugin.settings.autoAttachCurrentFile
			? '已清空当前会话、历史记录，并恢复默认的当前文件自动附加'
			: '已清空当前会话、历史记录和附加文件上下文');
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

	private isMarkdownLeaf(leaf: WorkspaceLeaf | null | undefined): leaf is WorkspaceLeaf {
		const view = leaf?.view;
		return !!(view instanceof MarkdownView && view.editor && view.file);
	}

	private getFileContextFromLeaf(leaf: WorkspaceLeaf | null | undefined): FileContext | null {
		const view = leaf?.view;
		if (!(view instanceof MarkdownView) || !view.editor || !view.file) {
			return null;
		}

		return {path: view.file.path, content: view.editor.getValue()};
	}

	private captureActiveMarkdownLeaf(): void {
		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!activeView) {
			return;
		}

		const activeLeaf = this.app.workspace.getLeavesOfType('markdown').find((leaf) => leaf.view === activeView);
		if (activeLeaf) {
			this.lastActiveMarkdownLeaf = activeLeaf;
		}
	}

	private getActiveFileContent(): FileContext | null {
		this.captureActiveMarkdownLeaf();

		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (activeView?.editor && activeView.file) {
			return {path: activeView.file.path, content: activeView.editor.getValue()};
		}

		const lastActiveFileCtx = this.getFileContextFromLeaf(this.lastActiveMarkdownLeaf);
		if (lastActiveFileCtx) {
			return lastActiveFileCtx;
		}

		const leaves = this.app.workspace.getLeavesOfType('markdown');
		for (const leaf of leaves) {
			const fileCtx = this.getFileContextFromLeaf(leaf);
			if (fileCtx) {
				return fileCtx;
			}
		}

		return null;
	}

	private getEffectiveFileContext(fileCtxOverride?: FileContext): FileContext | null {
		if (fileCtxOverride) {
			return fileCtxOverride;
		}

		if (this.useFileContext) {
			return this.pinnedFileCtx ?? this.getActiveFileContent();
		}

		if (this.plugin.settings.autoAttachCurrentFile) {
			return this.getActiveFileContent();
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

	private async requestAI(
		fileCtxOverride?: FileContext,
		onResult?: (result: string) => void,
		taskIntentOverride?: FileTaskIntent
	): Promise<void> {
		const settings = this.plugin.settings;
		const fileCtx = this.getEffectiveFileContext(fileCtxOverride);
		this.syncFileContextButton();

		const toSend: Message[] = [];
		const latestUserMessage = [...this.messages]
			.reverse()
			.find((message) => message.role === 'user')?.content ?? '';
		const taskIntent = taskIntentOverride ?? (fileCtx ? detectFileTaskIntent(latestUserMessage) : 'general');
		const systemPrompt = fileCtx
			? buildFileContextSystemPrompt(settings.systemPrompt || '', fileCtx, taskIntent)
			: (settings.systemPrompt || '').trim();
		if (systemPrompt) {
			toSend.push({role: 'system', content: systemPrompt});
		}
		toSend.push(...this.toApiMessages());

		const aiEl = this.appendAIMessage();
		const contentEl = aiEl.querySelector('.llm-message-content') as HTMLElement;
		let renderTimer: ReturnType<typeof setTimeout> | null = null;
		let bestAppendPreview = '';

		const clearStreamingPreviews = (): void => {
			aiEl.querySelectorAll('.llm-file-preview.llm-section-partial, .llm-file-preview.llm-streaming-preview-card').forEach((el) => el.remove());
		};

		const updateBestAppendPreview = (markdown: string): void => {
			if (taskIntent !== 'note-append') {
				return;
			}

			const candidate = markdown.trim();
			if (candidate.length > bestAppendPreview.trim().length) {
				bestAppendPreview = candidate;
			}
		};

		const renderStreamingMessage = (): void => {
			clearStreamingPreviews();
			const fallbackText = taskIntent === 'note-polish-full' ? '正在整理全文...' : '正在生成内容...';

			if (taskIntent === 'note-polish-full') {
				const wholeNotePreview = extractWholeNoteStreamingPreview(aiContent);
				this.renderStreamingPreview(contentEl, wholeNotePreview ?? '', fallbackText);
				return;
			}

			let displayMarkdown = stripSectionBlocks(aiContent).trim();
			if (taskIntent === 'note-append') {
				displayMarkdown = this.stripContinuationPromptArtifacts(displayMarkdown);
			}
			if (displayMarkdown) {
				updateBestAppendPreview(displayMarkdown);
				this.renderStreamingPreview(contentEl, displayMarkdown, fallbackText);
				return;
			}

			const partial = fileCtx ? extractPartialSectionPreview(aiContent) : null;
			let partialReplacement = partial?.replacement?.trim() ?? '';
			if (taskIntent === 'note-append') {
				partialReplacement = this.stripContinuationPromptArtifacts(partialReplacement);
			}
			updateBestAppendPreview(partialReplacement);
			this.renderStreamingPreview(contentEl, partialReplacement, fallbackText);
		};

		const finalizeResponse = (rawContent: string): void => {
			if (renderTimer) {
				clearTimeout(renderTimer);
				renderTimer = null;
			}

			const response = this.normalizeAssistantResponse(rawContent, fileCtx, taskIntent, latestUserMessage, bestAppendPreview);
			this.populateAssistantMessage(aiEl, response, {
				targetFilePath: fileCtx?.path,
			});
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
					renderStreamingMessage();
					this.autoScroll();
				}, STREAM_RENDER_INTERVAL_MS);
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
		requestPrompt = '',
		streamedAppendPreview = ''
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
			response = this.normalizeTargetedEditResponse(response, targetedScope, fileCtx, rawContent);
		}

		if (taskIntent === 'note-append') {
			response = this.normalizeAppendResponse(response, requestPrompt, fileCtx, streamedAppendPreview);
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
		fileCtx: FileContext | null,
		rawContent = ''
	): SanitizedAssistantResponse {
		const issues: MarkdownIssue[] = [];
		const primarySection = response.sections[0];
		const partialSection = rawContent ? extractPartialSectionPreview(rawContent) : null;
		if (response.sections.length > 1) {
			issues.push({severity: 'warning', message: '引用修改只保留第 1 个 section，已忽略其余修改块'});
		}

		const replacementSource = (primarySection?.replacement || response.displayMarkdown || partialSection?.replacement || '').trim();
		if (!replacementSource) {
			return response;
		}

		const replacementResult = this.normalizeTargetedReplacement(replacementSource, scope, fileCtx);
		issues.push(...replacementResult.issues);

		if (!primarySection && partialSection?.replacement.trim()) {
			issues.unshift({severity: 'warning', message: '模型返回的修改段未完整闭合，已提取可用替换内容恢复为可应用结果'});
		} else if (!primarySection) {
			issues.unshift({severity: 'warning', message: '模型未按 section 契约返回，已按引用范围封装为定向替换块'});
		} else if (primarySection.lineStart !== scope.lineStart || primarySection.lineEnd !== scope.lineEnd || primarySection.original.trimEnd() !== scope.original.trimEnd()) {
			issues.unshift({severity: 'warning', message: '已将 section 的原文和行范围对齐到当前引用内容'});
		}

		const issueText = primarySection?.issue || primarySection?.desc || partialSection?.desc || '引用内容需要按要求修改';
		const suggestionText = primarySection?.suggestion || partialSection?.suggestion || '根据修改要求重写引用范围内的内容';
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
		requestPrompt: string,
		fileCtx: FileContext | null,
		streamedAppendPreview = ''
	): SanitizedAssistantResponse {
		const selection = this.extractAppendSelection(requestPrompt);
		if (!selection) {
			return response;
		}

		const insertRange = fileCtx ? this.extractAppendInsertRange(requestPrompt) : null;
		const insertSectionCount = response.sections.filter((section) => !section.original.trim()).length;

		type AppendCandidateKind = 'display' | 'stream-preview' | 'append-section' | 'section';
		type AppendCandidate = {
			kind: AppendCandidateKind;
			content: string;
			issues: MarkdownIssue[];
			strippedPrefix: boolean;
			strippedArtifacts: boolean;
			score: number;
		};

		const cleanCandidate = (markdown: string): Omit<AppendCandidate, 'kind' | 'score'> => {
			const issues: MarkdownIssue[] = [];
			let next = this.stripContinuationPromptArtifacts(markdown);
			const strippedArtifacts = next !== markdown;

			const stripped = this.stripRepeatedContinuationPrefix(next, selection);
			const strippedPrefix = stripped !== next;
			next = stripped;

			if (fileCtx && insertRange && next.trim()) {
				const trimResult = this.trimAppendFollowingContext(next, insertRange.start, fileCtx);
				next = trimResult.replacement;
				issues.push(...trimResult.issues);
			}

			return {
				content: next.trim(),
				issues,
				strippedPrefix,
				strippedArtifacts,
			};
		};

		const scoreCandidate = (content: string, kind: AppendCandidateKind): number => {
			const lines = content.split('\n').map((line) => line.trim()).filter(Boolean);
			const headingLines = lines.filter((line) => /^#{1,6}\s+\S/.test(line)).length;
			const listLines = lines.filter((line) => /^(?:[-+*]|\d+[.)])\s+\S/.test(line)).length;
			const bodyLines = Math.max(lines.length - headingLines - listLines, 0);
			const longBodyLines = lines.filter((line) => line.length >= 24 && !/^#{1,6}\s+\S/.test(line)).length;
			const kindBonus = kind === 'append-section' ? 40 : kind === 'stream-preview' ? 30 : kind === 'display' ? 20 : 0;
			return content.length + lines.length * 30 + bodyLines * 80 + longBodyLines * 40 + kindBonus;
		};

		const candidates: AppendCandidate[] = [];
		const pushCandidate = (kind: AppendCandidateKind, markdown: string): void => {
			const cleaned = cleanCandidate(markdown);
			if (!cleaned.content) {
				return;
			}

			candidates.push({
				...cleaned,
				kind,
				score: scoreCandidate(cleaned.content, kind),
			});
		};

		pushCandidate('stream-preview', streamedAppendPreview);
		response.sections
			.filter((section) => !section.original.trim())
			.forEach((section) => pushCandidate('append-section', section.replacement));
		pushCandidate('display', response.displayMarkdown);
		response.sections
			.filter((section) => section.original.trim())
			.forEach((section) => pushCandidate('section', section.replacement));

		const rankedCandidates = [...candidates].sort((left, right) => right.score - left.score);
		const bestCandidate = rankedCandidates[0];
		if (!bestCandidate) {
			return {
				cleanedRaw: '',
				displayMarkdown: '',
				sections: [],
				issues: [
					{severity: 'warning', message: '模型未返回可用的续写内容，请重试'},
					...response.issues,
				],
			};
		}

		const bestInsertSection = rankedCandidates.find((candidate) => candidate.kind === 'append-section');
		const issues: MarkdownIssue[] = [];
		if (bestCandidate.strippedPrefix) {
			issues.push({severity: 'warning', message: '已移除与选中内容重复的续写前缀'});
		}
		if (bestCandidate.strippedArtifacts) {
			issues.push({severity: 'warning', message: '已移除模型误回显的续写提示信息'});
		}
		issues.push(...bestCandidate.issues);

		if (insertSectionCount > 1) {
			issues.push({severity: 'warning', message: '模型返回了多个续写块，已只保留最完整的 1 个结果'});
		}
		if (bestCandidate.kind === 'section') {
			issues.push({severity: 'warning', message: '模型返回了非插入型修改块，已提取其中更完整的新增正文作为续写结果'});
		}
		if (bestCandidate.kind === 'stream-preview') {
			issues.push({severity: 'warning', message: '已优先采用流式阶段中更完整的续写正文来封装 section'});
		}
		if ((bestCandidate.kind === 'display' || bestCandidate.kind === 'stream-preview') && bestInsertSection && bestCandidate.score > bestInsertSection.score + 80) {
			issues.push({severity: 'warning', message: '模型返回的续写结构块内容偏短，已改用更完整的正文结果'});
		}

		const content = bestCandidate.content;
		const normalized = sanitizeMarkdownFragment(content);
		return {
			cleanedRaw: normalized.content,
			displayMarkdown: normalized.content,
			sections: [],
			issues: [...issues, ...normalized.issues],
		};
	}
	private stripContinuationPromptArtifacts(markdown: string): string {
		const keptLines: string[] = [];
		let insideSelectionEcho = false;
		let skipNextRangeValue = false;

		for (const line of markdown.split('\n')) {
			const trimmed = line.trim();

			if (trimmed === '==CONTINUATION_SELECTION_START==') {
				insideSelectionEcho = true;
				continue;
			}
			if (trimmed === '==CONTINUATION_SELECTION_END==') {
				insideSelectionEcho = false;
				continue;
			}
			if (insideSelectionEcho) {
				continue;
			}

			if (trimmed === '==CONTINUATION_INSERT_RANGE==' || trimmed === '==CONTINUATION_SELECTION_RANGE==') {
				skipNextRangeValue = true;
				continue;
			}
			if (skipNextRangeValue && /^\d+\s*-\s*\d+$/.test(trimmed)) {
				skipNextRangeValue = false;
				continue;
			}
			skipNextRangeValue = false;

			if (!trimmed) {
				keptLines.push(line);
				continue;
			}

			if (/^(插入行范围|选中行范围|分析后的续写块范围)：\s*\d+\s*-\s*\d+\s*$/.test(trimmed)) {
				continue;
			}
			if (/^分析出的块类型：/.test(trimmed)) {
				continue;
			}
			if (/^(关键要求|模板|输出要求)：$/.test(trimmed)) {
				continue;
			}

			keptLines.push(line);
		}

		return keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
	}

	private trimAppendFollowingContext(
		replacement: string,
		insertLine: number,
		fileCtx: FileContext
	): {replacement: string; issues: MarkdownIssue[]} {
		const issues: MarkdownIssue[] = [];
		const isStructuralAnchor = (line: string): boolean => /^(#{1,6}\s+\S|(?:[-+*]|\d+[.)])\s+\S|>\s*\S|\|.+\||```|~~~)/.test(line);
		const followingAnchors: string[] = [];
		for (const line of fileCtx.content.split('\n').slice(Math.max(insertLine - 1, 0))) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.length < 4 || followingAnchors.includes(trimmed) || !isStructuralAnchor(trimmed)) {
				continue;
			}
			followingAnchors.push(trimmed);
			if (followingAnchors.length >= 6) {
				break;
			}
		}

		let cutIndex = -1;
		let matchedAnchor = '';
		const leadingWhitespaceLength = replacement.length - replacement.trimStart().length;
		const trimmedStart = replacement.slice(leadingWhitespaceLength);
		for (const anchor of followingAnchors) {
			let index = replacement.indexOf(`\n${anchor}`);
			if (trimmedStart === anchor || trimmedStart.startsWith(`${anchor}\n`)) {
				index = leadingWhitespaceLength;
			}
			if (index >= 0 && (cutIndex === -1 || index < cutIndex)) {
				cutIndex = index;
				matchedAnchor = anchor;
			}
		}

		if (cutIndex >= 0) {
			const preserved = replacement.slice(0, cutIndex).trimEnd();
			const preservedLineCount = preserved.split('\n').filter((line) => line.trim()).length;
			if (preserved.length >= 120 || preservedLineCount >= 4) {
				issues.push({severity: 'warning', message: `已移除续写结果中误带出的后续内容：${matchedAnchor}`});
				return {replacement: preserved, issues};
			}
		}

		return {replacement, issues};
	}
	private extractAppendSelection(prompt: string): string | null {
		const match = prompt.match(/==CONTINUATION_SELECTION_START==\n([\s\S]*?)\n==CONTINUATION_SELECTION_END==/);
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
		const match = prompt.match(/==CONTINUATION_INSERT_RANGE==\n(\d+)\s*-\s*(\d+)/)
			?? prompt.match(/(?:^|\n)插入行范围：\s*(\d+)\s*-\s*(\d+)/);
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

	private getPreferredMarkdownView(targetFilePath?: string): MarkdownView | null {
		const matchesTarget = (view: MarkdownView | null | undefined): view is MarkdownView => {
			return !!(view?.editor && view.file && (!targetFilePath || view.file.path === targetFilePath));
		};

		const lastView = this.lastActiveMarkdownLeaf?.view;
		if (lastView instanceof MarkdownView && matchesTarget(lastView)) {
			return lastView;
		}

		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (matchesTarget(activeView)) {
			return activeView;
		}

		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view;
			if (view instanceof MarkdownView && matchesTarget(view)) {
				return view;
			}
		}

		return null;
	}


	private populateAssistantMessage(
		aiEl: HTMLElement,
		response: SanitizedAssistantResponse,
		options: RenderAssistantMessageOptions = {}
	): void {
		this.clearAssistantDecorations(aiEl);
		const contentEl = aiEl.querySelector('.llm-message-content') as HTMLElement;
		const copyBtn = aiEl.querySelector('.llm-action-copy') as HTMLButtonElement;
		const copyText = response.displayMarkdown.trim()
			|| (response.sections.length === 1 ? response.sections[0]?.replacement?.trim() ?? '' : '')
			|| response.cleanedRaw;
		this.renderMarkdownInto(contentEl, response.displayMarkdown);
		copyBtn.onclick = () => this.copyMarkdown(copyText);
		this.renderIssues(aiEl, response.issues);
		this.renderSectionCards(aiEl, response.sections, {
			targetFilePath: options.targetFilePath,
		});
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

	private renderSectionCards(
		aiEl: HTMLElement,
		sections: SanitizedSection[],
		options: RenderSectionCardOptions = {}
	): void {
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
				if (!this.applySectionToFile(section.original, section.replacement, section.lineStart, section.lineEnd, options.targetFilePath)) {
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

				if (this.applySectionToFile(section.original, section.replacement, section.lineStart, section.lineEnd, options.targetFilePath)) {
					this.markPreviewActionApplied(actionRow, '✓ 已应用');
				}
			});

			syncApplyAllRow();
		};

		syncApplyAllRow();
	}

	private applySectionToFile(
		original: string,
		replacement: string,
		lineStart?: number,
		lineEnd?: number,
		targetFilePath?: string
	): boolean {
		const view = this.getPreferredMarkdownView(targetFilePath);
		if (!view) {
			new Notice(targetFilePath
				? `没有打开目标笔记：${targetFilePath.split('/').pop() ?? targetFilePath}`
				: '没有打开的笔记文件');
			return false;
		}

		const editor = view.editor;
		const current = editor.getValue();
		const fileLines = current.split('\n');
		const originalLines = original.split('\n');
		const cleanedReplacement = sanitizeMarkdownFragment(replacement).content;
		const hasExplicitRange = Number.isFinite(lineStart) && Number.isFinite(lineEnd) && !!lineStart && !!lineEnd && lineEnd >= lineStart;
		const hasOriginalText = original.trim() !== '';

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

		const getRangeStartIndex = () => Math.min(Math.max((lineStart ?? 1) - 1, 0), fileLines.length);
		const getRangeReplaceCount = () => isPureInsert ? 0 : Math.max((lineEnd ?? 0) - (lineStart ?? 0) + 1, 0);
		const applyAtRange = (startIdx: number, replaceCount: number, noticeText: string): boolean => {
			const nextLines = [...fileLines];
			const replacementLines = cleanedReplacement === '' ? [] : cleanedReplacement.split('\n');
			nextLines.splice(startIdx, replaceCount, ...replacementLines);
			const resolved = resolveAppliedLines(nextLines, startIdx);
			return commitLines(resolved.lines, resolved.focusLine, noticeText);
		};
		const findExactTextOffsets = (source: string, target: string): number[] => {
			if (!target) {
				return [];
			}

			const offsets: number[] = [];
			let searchFrom = 0;
			while (searchFrom <= source.length) {
				const index = source.indexOf(target, searchFrom);
				if (index < 0) {
					break;
				}

				offsets.push(index);
				searchFrom = index + Math.max(target.length, 1);
			}

			return offsets;
		};
		const lineIndexFromOffset = (source: string, offset: number): number => source.slice(0, offset).split('\n').length - 1;
		const findNearestExactMatchLine = (): number | null => {
			if (!hasOriginalText) {
				return null;
			}

			const offsets = findExactTextOffsets(current, original);
			if (offsets.length === 0) {
				return null;
			}

			if (!hasExplicitRange) {
				return lineIndexFromOffset(current, offsets[0] ?? 0);
			}

			const expectedLine = Math.max((lineStart ?? 1) - 1, 0);
			let bestLine = lineIndexFromOffset(current, offsets[0] ?? 0);
			let bestDistance = Math.abs(bestLine - expectedLine);
			for (const offset of offsets.slice(1)) {
				const candidateLine = lineIndexFromOffset(current, offset);
				const distance = Math.abs(candidateLine - expectedLine);
				if (distance < bestDistance) {
					bestLine = candidateLine;
					bestDistance = distance;
				}
			}

			return bestLine;
		};
		const findApproximateMatchIndex = (): number | null => {
			if (!hasOriginalText) {
				return null;
			}

			const sampleLines = originalLines
				.map((line, index) => ({index, text: line.trim()}))
				.filter((line) => line.text.length > 0);
			if (sampleLines.length === 0) {
				return null;
			}

			const expectedLine = Math.max((lineStart ?? 1) - 1, 0);
			let bestIndex = -1;
			let bestScore = 0;
			for (let index = 0; index < fileLines.length; index++) {
				let score = 0;
				for (const sample of sampleLines) {
					const candidate = (fileLines[index + sample.index] ?? '').trim();
					if (!candidate) {
						continue;
					}

					if (candidate === sample.text) {
						score += 3;
						continue;
					}

					if (sample.text.length >= 6 && candidate.length >= 6 && (candidate.includes(sample.text) || sample.text.includes(candidate))) {
						score += 1;
					}
				}

				if (hasExplicitRange) {
					const distance = Math.abs(index - expectedLine);
					score += Math.max(0, 2 - distance * 0.15);
				}

				if (score > bestScore) {
					bestScore = score;
					bestIndex = index;
				}
			}

			const minimumScore = hasExplicitRange ? 2 : 3;
			return bestScore >= minimumScore ? bestIndex : null;
		};

		if (hasExplicitRange) {
			const startIdx = getRangeStartIndex();
			const replaceCount = getRangeReplaceCount();
			const currentSlice = isPureInsert ? '' : fileLines.slice(startIdx, startIdx + replaceCount).join('\n').trimEnd();
			const originalMatchesRange = isPureInsert || !hasOriginalText || currentSlice === original.trimEnd();
			if (originalMatchesRange) {
				return applyAtRange(startIdx, replaceCount, isPureInsert ? '已插入新内容' : '已在原位置应用修改');
			}
		}

		const exactMatchLine = findNearestExactMatchLine();
		if (exactMatchLine !== null) {
			return applyAtRange(exactMatchLine, originalLines.length, hasExplicitRange ? '原位置已变化，已按最接近的原文位置应用修改' : '已在原位置应用修改');
		}

		const approximateMatchIndex = findApproximateMatchIndex();
		if (approximateMatchIndex !== null) {
			return applyAtRange(approximateMatchIndex, originalLines.length, hasExplicitRange ? '原文已变化，已按最接近位置应用修改' : '已在近似位置应用修改');
		}

		if (hasExplicitRange) {
			return applyAtRange(getRangeStartIndex(), getRangeReplaceCount(), isPureInsert ? '已按引用位置插入新内容' : '原文已变化，已按引用范围应用修改');
		}

		if (!cleanedReplacement) {
			new Notice('未找到匹配位置，当前文件未变更');
			return false;
		}

		const appendLine = fileLines.length;
		editor.setValue(`${current.trimEnd()}

${cleanedReplacement}`.trim());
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

	private renderStreamingPreview(container: HTMLElement, markdown: string, fallbackText: string): void {
		const previewMarkdown = this.buildStreamingPreviewText(markdown, fallbackText);
		if (container.dataset.streamingPreview === previewMarkdown) {
			return;
		}

		container.dataset.streamingPreview = previewMarkdown;
		this.renderMarkdownInto(container, previewMarkdown, false);
		container.addClass('llm-streaming-preview');
	}

	private buildStreamingPreviewText(markdown: string, fallbackText: string): string {
		const trimmed = markdown.trim();
		if (!trimmed) {
			return fallbackText;
		}

		if (trimmed.length <= STREAM_PREVIEW_CHAR_LIMIT) {
			return trimmed;
		}

		return `> ...（内容较长，流式预览仅显示最近 ${STREAM_PREVIEW_CHAR_LIMIT} 个字符）\n\n${trimmed.slice(-STREAM_PREVIEW_CHAR_LIMIT)}`;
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
			if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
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
