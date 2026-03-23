import {Editor, EditorPosition, MarkdownView, Notice, Plugin, WorkspaceLeaf} from 'obsidian';
import {ChatView, VIEW_TYPE_CHAT} from './chat-view';
import {buildInlineContinuationPrompt, buildSelectionContinuationPrompt, buildSelectionTargetedEditPrompt, type FileContext, type FileTaskIntent} from './prompt-builder';
import {DEFAULT_SETTINGS, LLMPluginSettings, LLMSettingTab} from './settings';

export default class LLMPlugin extends Plugin {
	settings: LLMPluginSettings;

	async onload() {
		await this.loadSettings();
		this.registerView(VIEW_TYPE_CHAT, (leaf) => new ChatView(leaf, this));
		this.registerCommands();
		this.addSettingTab(new LLMSettingTab(this.app, this));
	}

	onunload() {
		this.app.workspace.detachLeavesOfType(VIEW_TYPE_CHAT);
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData() as Partial<LLMPluginSettings>);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private registerCommands(): void {
		this.addRibbonIcon('message-square', '打开 LLM 助手', () => {
			void this.activateChatView();
		});

		this.addCommand({
			id: 'llm-open-chat',
			name: '打开 LLM 助手面板',
			callback: () => {
				void this.activateChatView();
			},
		});

		this.addCommand({
			id: 'llm-send-selection-to-chat',
			name: '引用选中内容到 LLM 助手',
			editorCallback: (editor: Editor) => {
				const selection = editor.getSelection();
				if (!selection) {
					new Notice('请先选中文本');
					return;
				}
				void this.quoteSelectionInChat(selection, editor);
			},
		});

		this.addCommand({
			id: 'llm-polish-selection',
			name: 'LLM 一键润色选中内容',
			editorCallback: (editor: Editor) => {
				void this.polishSelection(editor);
			},
		});

		this.addCommand({
			id: 'llm-inline-complete',
			name: 'LLM 内联续写',
			editorCallback: async (editor: Editor) => {
				if (!this.settings.apiKey) {
					new Notice('请先在插件设置中填写 API Key');
					return;
				}

				const cursor = editor.getCursor();
				const beforeCursor = editor.getRange({line: 0, ch: 0}, cursor);
				const prompt = buildInlineContinuationPrompt(beforeCursor.slice(-3000));
				await this.runPromptInChat(prompt, {
					displayText: 'LLM 内联续写',
					taskIntentOverride: 'note-append',
					onResult: (result) => {
						editor.replaceRange(`\n\n${result}`, cursor);
					},
				});
			},
		});

		this.registerEvent(
			this.app.workspace.on('editor-menu', (menu, editor: Editor) => {
				const selection = editor.getSelection();
				if (!selection) {
					return;
				}

				menu.addItem((item) => {
					item.setTitle('引用到 LLM 助手')
						.setIcon('message-square')
						.onClick(() => {
							void this.quoteSelectionInChat(selection, editor);
						});
				});

				menu.addItem((item) => {
					item.setTitle('LLM 一键润色选中内容')
						.setIcon('highlighter')
						.onClick(() => {
							void this.polishSelection(editor);
						});
				});

				menu.addItem((item) => {
					item.setTitle('LLM 续写选中内容')
						.setIcon('wand')
						.onClick(async () => {
							if (!this.settings.apiKey) {
								new Notice('请先在插件设置中填写 API Key');
								return;
							}

							const fileCtx = this.getEditorFileContext(editor);
							if (!fileCtx) {
								new Notice('无法获取当前文件上下文');
								return;
							}

							const selectionStart = editor.getCursor('from');
							const selectionEnd = editor.getCursor('to');
							const prompt = buildSelectionContinuationPrompt(
								selection,
								selectionStart.line + 1,
								selectionEnd.line + 1,
								fileCtx
							);
							await this.runPromptInChat(prompt, {
								displayText: this.buildSelectionContinuationDisplay(selection),
								fileCtxOverride: fileCtx,
								taskIntentOverride: 'note-append',
							});
						});
				});
			})
		);
	}

	private buildSelectionContinuationDisplay(selection: string): string {
		return [
			'LLM 续写选中内容',
			'',
			'选中内容：',
			'',
			selection,
		].join('\n');
	}

	private buildSelectionPolishDisplay(selection: string): string {
		return [
			'LLM 一键润色选中内容',
			'',
			'选中内容：',
			'',
			selection,
		].join('\n');
	}

	private async runPromptInChat(
		text: string,
		options: {
			displayText?: string;
			fileCtxOverride?: FileContext | null;
			onResult?: (result: string) => void;
			taskIntentOverride?: FileTaskIntent;
		} = {}
	): Promise<void> {
		await this.activateChatView();
		const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
		if (!leaf) {
			new Notice('无法打开 LLM 助手面板');
			return;
		}

		await (leaf.view as ChatView).sendTextAsUser(text, options.onResult, {
			displayText: options.displayText,
			fileCtxOverride: options.fileCtxOverride,
			taskIntentOverride: options.taskIntentOverride,
		});
	}

	private async polishSelection(editor: Editor): Promise<void> {
		const selectionInfo = this.getEditorSelectionInfo(editor);
		if (!selectionInfo) {
			return;
		}

		if (!this.settings.apiKey) {
			new Notice('请先在插件设置中填写 API Key');
			return;
		}

		const {selection, fileCtx, selectionStart, selectionEnd} = selectionInfo;
		const prompt = buildSelectionTargetedEditPrompt(
			'请润色并优化这段选中内容，保持原意和原有 Markdown 结构，重点修正病句、语气生硬、表达重复和格式细节问题。',
			selection,
			{
				filePath: fileCtx.path,
				startLine: selectionStart.line + 1,
				endLine: selectionEnd.line + 1,
			}
		);

		await this.runPromptInChat(prompt, {
			displayText: this.buildSelectionPolishDisplay(selection),
			fileCtxOverride: fileCtx,
			taskIntentOverride: 'note-polish',
		});
	}

	private getEditorSelectionInfo(editor: Editor): {
		selection: string;
		fileCtx: FileContext;
		selectionStart: EditorPosition;
		selectionEnd: EditorPosition;
	} | null {
		const selection = editor.getSelection();
		if (!selection) {
			new Notice('请先选中文本');
			return null;
		}

		const fileCtx = this.getEditorFileContext(editor);
		if (!fileCtx) {
			new Notice('无法获取当前文件上下文');
			return null;
		}

		return {
			selection,
			fileCtx,
			selectionStart: editor.getCursor('from'),
			selectionEnd: editor.getCursor('to'),
		};
	}

	private getEditorFileContext(editor: Editor): FileContext | null {
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view as MarkdownView;
			if (view?.editor === editor && view.file) {
				return {path: view.file.path, content: editor.getValue()};
			}
		}

		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!activeView?.file) {
			return null;
		}

		return {path: activeView.file.path, content: editor.getValue()};
	}

	private getActiveMarkdownLeaf(): WorkspaceLeaf | null {
		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!activeView) {
			return null;
		}

		return this.app.workspace.getLeavesOfType('markdown').find((leaf) => leaf.view === activeView) ?? null;
	}

	private async activateChatView(): Promise<ChatView | null> {
		const sourceLeaf = this.getActiveMarkdownLeaf();
		const existingLeaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
		if (existingLeaf) {
			(existingLeaf.view as ChatView).rememberMarkdownLeaf(sourceLeaf);
			this.app.workspace.revealLeaf(existingLeaf);
			return existingLeaf.view as ChatView;
		}

		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) {
			return null;
		}

		await leaf.setViewState({type: VIEW_TYPE_CHAT, active: true});
		(leaf.view as ChatView).rememberMarkdownLeaf(sourceLeaf);
		this.app.workspace.revealLeaf(leaf);
		return leaf.view as ChatView;
	}

	private async quoteSelectionInChat(selection: string, editor: Editor): Promise<void> {
		const fileCtx = this.getEditorFileContext(editor);
		const selectionStart = editor.getCursor('from');
		const selectionEnd = editor.getCursor('to');

		await this.activateChatView();
		const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
		if (!leaf) {
			new Notice('无法打开 LLM 助手面板');
			return;
		}

		(leaf.view as ChatView).setQuotedSelection(selection, {
			fileCtx,
			startLine: selectionStart.line + 1,
			endLine: selectionEnd.line + 1,
		});

		if (!fileCtx) {
			new Notice('未能自动关联当前文件，如需精确生成 section，可手动附加当前文件');
		}
	}
}
