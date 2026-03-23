import {App, PluginSettingTab, Setting} from 'obsidian';
import type LLMPlugin from './main';

export interface LLMPluginSettings {
	apiKey: string;
	baseUrl: string;
	model: string;
	maxTokens: number;
	temperature: number;
	systemPrompt: string;
	streamOutput: boolean;
	autoAttachCurrentFile: boolean;
}

export const DEFAULT_SETTINGS: LLMPluginSettings = {
	apiKey: '',
	baseUrl: 'https://api.openai.com/v1',
	model: 'gpt-3.5-turbo',
	maxTokens: 2048,
	temperature: 0.7,
	systemPrompt: [
		'你是一个专业的 Obsidian Markdown 笔记助手。',
		'输出内容必须可直接写入笔记，除非用户明确要求，否则不要附加寒暄、解释或分析过程。',
		'不要用 ```markdown 包裹整篇答案，不要输出空代码块、占位文本（如“（空）”）、删除标记（如“（删除）”）或重复段落。',
		'严格保持原文的 Markdown 风格，包括标题层级、列表缩进、引用层级、表格结构与代码块语言标注。',
		'如果生成内容包含代码块、列表或表格，必须保证结构完整闭合，不要截断。',
		'修改笔记时只改用户要求的部分，不擅自重复整篇原文或扩写无关内容。',
	].join('\n'),
	streamOutput: true,
	autoAttachCurrentFile: true,
};

export class LLMSettingTab extends PluginSettingTab {
	plugin: LLMPlugin;

	constructor(app: App, plugin: LLMPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const {containerEl} = this;
		containerEl.empty();
		containerEl.createEl('h2', {text: 'LLM 笔记助手设置'});

		new Setting(containerEl)
			.setName('API Key')
			.setDesc('你的 API Key')
			.addText((text) => text
				.setPlaceholder('sk-...')
				.setValue(this.plugin.settings.apiKey)
				.onChange(async (value) => {
					this.plugin.settings.apiKey = value.trim();
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Base URL')
			.setDesc('OpenAI 兼容接口地址，如 https://api.deepseek.com/v1')
			.addText((text) => text
				.setPlaceholder('https://api.openai.com/v1')
				.setValue(this.plugin.settings.baseUrl)
				.onChange(async (value) => {
					this.plugin.settings.baseUrl = value.trim();
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('模型')
			.setDesc('模型名称，如 gpt-4、deepseek-chat、qwen-turbo')
			.addText((text) => text
				.setPlaceholder('gpt-3.5-turbo')
				.setValue(this.plugin.settings.model)
				.onChange(async (value) => {
					this.plugin.settings.model = value.trim();
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Max tokens')
			.setDesc('最大生成 token 数')
			.addText((text) => text
				.setPlaceholder('2048')
				.setValue(String(this.plugin.settings.maxTokens))
				.onChange(async (value) => {
					const num = parseInt(value, 10);
					if (!Number.isNaN(num) && num > 0) {
						this.plugin.settings.maxTokens = num;
						await this.plugin.saveSettings();
					}
				}));

		new Setting(containerEl)
			.setName('Temperature')
			.setDesc('生成随机性（0 到 2），推荐 0.7')
			.addText((text) => text
				.setPlaceholder('0.7')
				.setValue(String(this.plugin.settings.temperature))
				.onChange(async (value) => {
					const num = parseFloat(value);
					if (!Number.isNaN(num) && num >= 0 && num <= 2) {
						this.plugin.settings.temperature = num;
						await this.plugin.saveSettings();
					}
				}));

		new Setting(containerEl)
			.setName('流式输出')
			.setDesc('开启后实时显示生成内容，关闭则等待完整响应后一次性显示')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.streamOutput)
				.onChange(async (value) => {
					this.plugin.settings.streamOutput = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('自动附加当前文件')
			.setDesc('发送消息时默认附加当前打开的笔记内容，便于直接结合上下文生成和修改')
			.addToggle((toggle) => toggle
				.setValue(this.plugin.settings.autoAttachCurrentFile)
				.onChange(async (value) => {
					this.plugin.settings.autoAttachCurrentFile = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('系统提示词')
			.setDesc('设置 AI 的角色和输出约束，建议保留 Markdown 结构规则')
			.addTextArea((text) => {
				text.setPlaceholder('你是一个智能笔记助手...')
					.setValue(this.plugin.settings.systemPrompt)
					.onChange(async (value) => {
						this.plugin.settings.systemPrompt = value;
						await this.plugin.saveSettings();
					});
				text.inputEl.rows = 6;
				text.inputEl.style.width = '100%';
			});
	}
}
