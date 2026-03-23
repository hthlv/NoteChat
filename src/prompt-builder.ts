export interface FileContext {
	path: string;
	content: string;
}

export type FileTaskIntent = 'general' | 'note-polish' | 'note-polish-full' | 'note-append';

const NOTE_WRITING_RULES = [
	'只输出可直接写入 Obsidian 的 Markdown 内容，除非用户明确要求，否则不要写寒暄、解释或分析过程。',
	'不要用 ```markdown 或其他围栏把整篇答案包起来。',
	'不要输出空代码块、占位文本（如“（空）”）或删除标记（如“（删除）”）。',
	'保持上下文已有的标题层级、列表缩进、引用样式、表格结构、Obsidian callout、wiki 链接和代码块语言标注。',
	'标题层级属于结构约束；除非用户明确要求，否则不要新增标题、提升标题级别，或把原本不是标题的内容改成标题。',
	'像“参数说明”“含义”“使用建议”这类说明性标签，如果原文不是标题，就继续保持为普通段落、加粗提示或列表项，不要擅自改成 `###`/`####`。',
	'如果输出包含代码块、表格或列表，必须保证结构完整，不要截断。',
	'所有代码示例都必须放在成对的 fenced code block 中，标题、正文和列表不能落进代码块里。',
];

const NOTE_POLISH_KEYWORDS = [
	'优化',
	'润色',
	'整理',
	'改写',
	'重写',
	'精简',
	'纠错',
	'修复',
	'修正',
	'完善',
	'规范',
	'去重',
	'修改',
	'调整',
	'替换',
	'删除',
	'删掉',
	'移除',
	'添加',
	'新增',
	'插入',
	'补充',
	'补全',
	'补齐',
	'合并',
	'改成',
	'改为',
];

const NOTE_APPEND_KEYWORDS = [
	'续写',
	'补写',
	'接着写',
	'扩写',
	'补充下一段',
	'继续写',
	'往下写',
];

const FULL_NOTE_POLISH_HINTS = [
	'当前的笔记',
	'当前笔记',
	'当前文件',
	'整篇笔记',
	'全文',
];

export function buildInlineContinuationPrompt(context: string): string {
	return [
		'请基于以下笔记内容续写下一段。',
		'要求：',
		...NOTE_WRITING_RULES.map((rule) => `- ${rule}`),
		'- 续写时不要重复输入里已经出现的句子或标题。',
		'- 直接输出续写后的正文，不要添加前言或总结。',
		'',
		'已有内容：',
		context,
	].join('\n');
}

export interface SelectionQuoteDraftOptions {
	filePath?: string;
	startLine?: number;
	endLine?: number;
}

export function buildSelectionQuoteDraft(selection: string, options: SelectionQuoteDraftOptions = {}): string {
	return buildSelectionQuotePrompt('', selection, options);
}

export function buildSelectionQuotePrompt(
	request: string,
	selection: string,
	options: SelectionQuoteDraftOptions = {}
): string {
	const location = formatQuotedSelectionLocation(options);
	const fence = buildSafeQuoteFence(selection);
	return [
		location ? `引用内容（${location}）：` : '引用内容：',
		'',
		`${fence}markdown`,
		selection,
		fence,
		'',
		'我的问题或修改要求：',
		request.trim(),
	].join('\n').trimEnd();
}

export function buildSelectionQuoteLabel(options: SelectionQuoteDraftOptions = {}): string {
	const location = formatQuotedSelectionLocation(options);
	return location ? `已引用内容：${location}` : '已引用选中内容';
}

export function buildSelectionQuoteDisplay(
	request: string,
	options: SelectionQuoteDraftOptions = {}
): string {
	return [
		buildSelectionQuoteLabel(options),
		'',
		'我的问题或修改要求：',
		request.trim(),
	].join('\n').trimEnd();
}

export function buildSelectionTargetedEditPrompt(
	request: string,
	selection: string,
	options: SelectionQuoteDraftOptions = {}
): string {
	const location = formatQuotedSelectionLocation(options);
	const lineRange = formatQuotedSelectionLineRange(options);
	return [
		'请基于当前文件和下面的引用内容完成修改请求。',
		'要求：',
		...NOTE_WRITING_RULES.map((rule) => `- ${rule}`),
		'- 默认把“引用内容”视为本次修改的目标范围，优先直接改写这段原文。',
		'- 如果需求是“添加、补充、修改、删除或替换”，`替换为` 必须给出这段原文的完整修订版。',
		'- 不要把 `原文` 先复制一遍，再在后面追加修改后的版本。',
		'- 优先只输出一个针对引用范围的 `==SECTION_START== ... ==SECTION_END==` 结构块。',
		lineRange ? `- section 的 \`行范围\` 优先使用 \`${lineRange}\`。` : '- section 的 `行范围` 应与引用内容对应。',
		'- section 的 `原文` 必须逐字填写下面的引用内容。',
		'- section 的 `替换为` 必须是修改后的完整 Markdown 片段，而不是增量补丁说明。',
		'',
		lineRange ? `目标行范围：${lineRange}` : '目标行范围：<开始行号>-<结束行号>',
		'目标原文（必须逐字作为原文块）：',
		selection,
		'',
		'结构块模板：',
		'==SECTION_START==',
		'问题：<一句话指出引用内容需要补充或修正的问题>',
		'如何修改：<一句话说明应如何改写这段引用内容>',
		`行范围：${lineRange ?? '<开始行号>-<结束行号>'}`,
		'原文：',
		'<这里必须逐字填入上面的目标原文>',
		'替换为：',
		'<修改后的完整 Markdown 片段>',
		'==SECTION_END==',
		'',
		location ? `引用内容位置：${location}` : '',
		'我的修改要求：',
		request.trim(),
	].filter(Boolean).join('\n').trimEnd();
}

export function buildSelectionContinuationPrompt(selection: string, startLine: number, endLine: number): string {
	const insertLine = endLine + 1;
	return [
		'请基于当前文件中我选中的内容继续补写，并把结果作为一个插入型 section 返回。',
		'要求：',
		...NOTE_WRITING_RULES.map((rule) => `- ${rule}`),
		'- 新增内容要延续选中内容的语气、结构和主题。',
		'- 不要重复选中内容，不要回写原文，只输出新增部分。',
		'- 优先把当前小节或当前列表继续写完整，不要突然切换到新的主题。',
		'- 如果选中内容已经位于某个标签、加粗小标题或列表之下，默认继续该结构，不要擅自新起“使用建议”“注意事项”“总结”等同级小节。',
		'- 如果选中内容最后已经是列表项，默认继续同一列表，而不是改写成新的标题或新段落主题。',
		'- 只允许输出一个 `==SECTION_START== ... ==SECTION_END==` 结构块，不要输出聊天式解释或额外正文。',
		`- 插入位置在第 ${endLine} 行之后，所以 section 的 \`行范围\` 必须写成 \`${insertLine}-${insertLine}\`。`,
		'- `原文` 必须留空，表示这是纯插入，不修改现有内容。',
		'- `替换为` 只写要新增的 Markdown 内容。',
		'- 如果选中内容本身已经是列表、标题后的说明、引用、callout 或代码讲解，新增内容必须自然衔接，不要把原文重新抄一遍。',
		'- 输出时严格使用下面这个模板，不要改字段名，也不要补充模板外的内容：',
		'',
		'==SECTION_START==',
		'说明：<一句话说明这次是在当前位置后继续补写>',
		'如何修改：<一句话说明如何与当前上下文自然衔接>',
		`行范围：${insertLine}-${insertLine}`,
		'原文：',
		'',
		'替换为：',
		'<只包含新增的 Markdown 内容>',
		'==SECTION_END==',
		'',
		`插入行范围：${insertLine}-${insertLine}`,
		`选中行范围：${startLine}-${endLine}`,
		'选中内容（只用于理解上下文，不要原样重复）：',
		selection,
	].join('\n');
}

export function detectFileTaskIntent(userText: string): FileTaskIntent {
	const normalized = userText.trim().toLowerCase();
	if (!normalized) {
		return 'general';
	}

	const requestText = extractQuotedSelectionRequest(normalized) ?? normalized;

	if (containsKeyword(requestText, NOTE_POLISH_KEYWORDS) && containsKeyword(requestText, FULL_NOTE_POLISH_HINTS)) {
		return 'note-polish-full';
	}

	if (containsKeyword(requestText, NOTE_POLISH_KEYWORDS)) {
		return 'note-polish';
	}

	if (containsKeyword(requestText, NOTE_APPEND_KEYWORDS)) {
		return 'note-append';
	}

	return 'general';
}

export function buildFileContextSystemPrompt(
	basePrompt: string,
	fileCtx: FileContext,
	intent: FileTaskIntent = 'general'
): string {
	const numberedContent = fileCtx.content
		.split('\n')
		.map((line, index) => `${index + 1}: ${line}`)
		.join('\n');

	const promptSections = [
		basePrompt.trim(),
		'你当前正在协助修改一个 Obsidian Markdown 笔记。',
		intentDescription(intent),
		`当前文件路径：${fileCtx.path}`,
		'当前文件全文如下（已带行号，行号从 1 开始）：',
		numberedContent,
		'输出规则：',
		'- 如果用户只是提问或讨论，可以正常回答。',
		...buildCommonOutputRules(intent),
		...buildIntentSpecificRules(intent),
		...buildOutputContract(intent),
	];

	return promptSections.filter(Boolean).join('\n\n');
}

function formatQuotedSelectionLineRange(options: SelectionQuoteDraftOptions): string | null {
	const {startLine, endLine} = options;
	if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || !startLine || !endLine) {
		return null;
	}

	return `${startLine}-${endLine}`;
}

function formatQuotedSelectionLocation(options: SelectionQuoteDraftOptions): string {
	const parts: string[] = [];
	const fileName = options.filePath?.split('/').pop()?.trim();
	if (fileName) {
		parts.push(fileName);
	}

	const {startLine, endLine} = options;
	if (Number.isFinite(startLine) && Number.isFinite(endLine) && startLine && endLine) {
		parts.push(startLine === endLine ? `第 ${startLine} 行` : `第 ${startLine}-${endLine} 行`);
	}

	return parts.join('，');
}

function buildSafeQuoteFence(selection: string): string {
	const tildeRuns: string[] = selection.match(/~+/g) ?? [];
	const maxRun = tildeRuns.reduce((longest, run) => Math.max(longest, run.length), 0);
	return '~'.repeat(Math.max(3, maxRun + 1));
}

function extractQuotedSelectionRequest(text: string): string | null {
	const marker = '我的问题或修改要求：';
	const markerIndex = text.indexOf(marker);
	if (markerIndex < 0) {
		return null;
	}

	const request = text.slice(markerIndex + marker.length).trim();
	return request || '';
}

function containsKeyword(text: string, keywords: string[]): boolean {
	return keywords.some((keyword) => text.includes(keyword));
}

function intentDescription(intent: FileTaskIntent): string {
	switch (intent) {
		case 'note-polish':
			return '当前任务是“笔记优化/润色/整理”，你要像技术编辑一样做局部精修，而不是自由发挥。';
		case 'note-polish-full':
			return '当前任务是“整理优化当前整篇笔记”，你要输出可直接替换全文的稳定结果，而不是聊天式回答。';
		case 'note-append':
			return '当前任务是“基于已有笔记继续补写”，你要延续现有结构和风格，不要回头重写整篇。';
		default:
			return '请优先保持笔记现有结构与风格，按用户意图做最小必要修改。';
	}
}

function buildCommonOutputRules(intent: FileTaskIntent): string[] {
	if (intent === 'note-polish-full') {
		return [
			'- 当前请求默认是对整篇文件进行整理优化。',
			'- 这一模式下不要输出聊天式正文，不要输出 section 标记，不要输出 Markdown 代码围栏包住整篇结果。',
			'- 标题层级属于结构约束；除非用户明确要求，否则不要新增标题、提升标题级别，或把原本不是标题的内容改成标题。',
			'- 如果原文不是标题，就继续保持为普通段落、加粗提示或列表项，不要擅自改成 `###`/`####`。',
		];
	}

	if (intent === 'note-append') {
		return [
			'- 如果用户要求续写、补写或接着写笔记，不要整篇重写，只返回需要新增的内容。',
			'- 续写模式默认输出一个插入型 section，让用户决定是否应用，不要拆成多个无关修改。',
			'- 纯续写时可以使用 `说明：` 描述这次补写，不必臆造原文“有问题”。',
			'- 如果用户已给出插入位置或选中内容，不要重复原文；`原文` 保持为空，`替换为` 只写新增 Markdown。',
			'- 不要把续写结果突然改写成新的“使用建议”“注意事项”“总结”等小节，除非这些标题在原文里已经存在。',
		];
	}

	return [
		'- 如果用户要求修改、重写、补充、整理或优化笔记，优先输出精确的修改段，而不是整篇重写。',
		'- 修改模式下必须逐条工作：先指出问题，再说明如何修改，最后给出对应的 section。',
		'- 每个 section 只处理一个明确问题，不要把多个无关问题混在同一段里。',
		'- 标题层级属于结构约束；除非用户明确要求，否则不要新增标题、提升标题级别，或把原本不是标题的内容改成标题。',
		'- 如果原文不是标题，就继续保持为普通段落、加粗提示或列表项，不要擅自改成 `###`/`####`。',
		'- 行范围只能写成 `开始行号-结束行号`，不要附加解释文字。',
		'- `原文` 必须逐字引用源文件对应行的内容，不要带行号。',
		'- `替换为` 必须是可直接写回文件的完整 Markdown，不要截断代码块、表格或列表。',
		'- 不要重复输出同一段修改，不要在结构块内部嵌套其他特殊标记。',
		'- 如果无需修改文件，就不要输出任何 `==SECTION_START==` 标记。',
	];
}

function buildIntentSpecificRules(intent: FileTaskIntent): string[] {
	switch (intent) {
		case 'note-polish':
			return [
				'- 这是笔记精修任务：优先修正格式错误、重复内容、表达冗余和结构混乱，避免无关扩写。',
				'- 每一条修改都要明确写出“问题”和“如何修改”，不能只给替换结果。',
				'- 必须主动移除空代码块、单独的“（空）”或“（删除）”标记、重复标题、重复段落和残留调试文本。',
				'- 标题层级是强约束：不要为了“更整齐”把普通正文、加粗标签、参数说明或列表说明升级成二级/三级标题。',
				'- 若原文对应范围没有三级标题，就不要在该段替换内容里凭空新增 `###`；优先沿用原有结构组织内容。',
				'- 若原文中存在 Obsidian callout、wiki 链接、公式、代码块或表格，修订后必须保持其语法可用。',
				'- 输出前请自检：不要整篇包在 markdown 代码围栏中；不要留下占位符；不要重复同一小节。',
				'- 遇到代码示例时必须补齐开始和结束围栏；若是 C++ 代码，优先使用 ```cpp。',
				'- 不要输出裸露的语言标记行（如单独一行 `cpp` 或 `python`）；语言标记只能出现在 fenced code block 的开头。',
				'- 如果代码块位于引用或 Obsidian callout 内，开始和结束围栏都必须带同样的 `>` 前缀。',
				'- 任何标题、表格、callout 或普通说明文字都不得出现在代码围栏内部。',
			];
		case 'note-polish-full':
			return [
				'- 这是整篇笔记整理任务：默认将整篇笔记视为一个整体进行重组与精修。',
				'- 你的目标是生成“整理后的完整最终笔记”，插件会在本地把它包装成全文替换操作。',
				'- 绝对不要再输出多份正文，不要一边解释一边重复整篇笔记。',
				'- 默认保留原文的标题层级分布；如果原文没有三级标题，整理后通常也不应新增三级标题，除非用户明确要求重构结构。',
				'- 不要把原本只是加粗提示、参数说明、含义说明、步骤说明的内容改写成新的三级标题。',
				'- 整篇替换内容必须是完整可渲染的 Markdown，尤其要保证代码块、标题、表格、引用和列表全部闭合。',
			];
		case 'note-append':
			return [
				'- 这是续写任务：新增内容要接在现有上下文之后，不要回写前文，也不要重复已有标题或标签。',
				'- 若用户提供“选中内容”作为续写起点，优先沿用该段的标签、列表、引用或段落结构。',
				'- 若选中内容最后是列表项，只补后续列表项或补充说明，不要把它改写成新的小节标题。',
				'- 如果新增内容紧跟列表、引用、表格或代码块，必须延续现有语法结构与缩进。',
				'- 如果你拿不准，宁可短一些，也要自然衔接当前段落，不要跳到新的主题。',
			];
		default:
			return [
				'- 默认采用最小修改原则：只改动和用户请求直接相关的部分。',
			];
	}
}

function buildOutputContract(intent: FileTaskIntent): string[] {
	if (intent === 'note-polish-full') {
		return [
			'JSON 输出契约：',
			'- 只允许输出一个合法 JSON 对象，不要输出额外说明，不要使用代码围栏。',
			'- 为了便于实时预览，请优先先输出 `replacementLines`，最后再输出 `summary`。',
			'- 优先使用 `replacementLines` 数组来承载整理后的全文，每个数组元素对应最终笔记的一行。',
			'- 若你确实使用 `replacementMarkdown` 字符串，则必须保证它仍然是合法 JSON 字符串，换行要正确转义。',
			'- 推荐结构：',
			'{',
			'  "replacementLines": ["第 1 行", "第 2 行"],',
			'  "summary": "一句话概述本次整理，可为空字符串"',
			'}',
			'- 兼容结构：',
			'{',
			'  "replacementMarkdown": "整理后的完整 Markdown 笔记全文",',
			'  "summary": "一句话概述本次整理，可为空字符串"',
			'}',
			'- 无论使用哪种结构，整理后的标题、代码块、表格、引用和列表都必须完整闭合。',
		];
	}

	if (intent === 'note-append') {
		return [
			'结构块模板：',
			'==SECTION_START==',
			'说明：<一句话说明这次是在当前位置后继续补写>',
			'如何修改：<一句话说明如何与当前上下文自然衔接>',
			'行范围：<开始行号>-<结束行号>',
			'原文：',
			'',
			'替换为：',
			'<只包含新增的 Markdown 内容>',
			'==SECTION_END==',
		];
	}

	return [
		'结构块模板：',
		'==SECTION_START==',
		'问题：<一句话指出这一段的具体问题>',
		'如何修改：<一句话说明应该怎样修改>',
		'行范围：<开始行号>-<结束行号>',
		'原文：',
		'<对应原文>',
		'替换为：',
		'<替换后的完整 Markdown；若删除则留空>',
		'==SECTION_END==',
	];
}
