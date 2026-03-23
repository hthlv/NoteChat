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

interface SelectionContinuationPlan {
	insertLine: number;
	insertAfterLine: number;
	anchorStartLine: number;
	anchorEndLine: number;
	blockTypeLabel: string;
	contextBefore: string;
	contextAfter: string;
	nextAnchor: string;
}

const CONTINUATION_SELECTION_START = '==CONTINUATION_SELECTION_START==';
const CONTINUATION_SELECTION_END = '==CONTINUATION_SELECTION_END==';
const CONTINUATION_INSERT_RANGE = '==CONTINUATION_INSERT_RANGE==';
const CONTINUATION_SELECTION_RANGE = '==CONTINUATION_SELECTION_RANGE==';

export function buildSelectionContinuationPrompt(
	selection: string,
	startLine: number,
	endLine: number,
	fileCtx?: FileContext | null
): string {
	const plan = buildSelectionContinuationPlan(fileCtx?.content ?? '', startLine, endLine);
	const promptSections = [
		'请继续补写我选中的笔记内容。',
		'输出要求：',
		'- 只输出要新增的 Markdown 正文。',
		'- 不要重复选中内容，不要回写原文。',
		'- 不要输出解释、前言、总结、section 标记、行号、范围说明或任何元信息。',
		'- 如果只选中了标题且该标题下面已经有正文、列表或子标题，请接在这一节现有内容的末尾继续写。',
		'- 如果只选中了标题且标题下面还是空的，再直接写在这个标题下面。',
		'- 如果选中的是列表、引用、表格、代码块或段落开头，请把新增内容接到该结构真正结束的位置之后。',
		'- 默认沿用当前结构和主题，不要突然切换到新的小节。',
		'- 不要重复插入点后面已经存在的标题、编号、列表项或说明文字。',
		`- 这次属于“${plan.blockTypeLabel}”续写，分析出的续写块范围是第 ${plan.anchorStartLine}-${plan.anchorEndLine} 行。`,
		plan.nextAnchor
			? `- 插入点后第一条现有内容是：${plan.nextAnchor}。不要把它重写出来。`
			: '- 插入点后没有明显的后续结构，内容可以自然收尾。',
		CONTINUATION_INSERT_RANGE,
		`${plan.insertLine}-${plan.insertLine}`,
		CONTINUATION_SELECTION_RANGE,
		`${startLine}-${endLine}`,
		CONTINUATION_SELECTION_START,
		selection,
		CONTINUATION_SELECTION_END,
	];

	if (plan.contextBefore) {
		promptSections.push('', '插入点前的邻近上下文（只用于衔接，不要整段抄回）：', trimContinuationContext(plan.contextBefore));
	}

	return promptSections.filter(Boolean).join('\n');
}

function trimContinuationContext(context: string): string {
	const lines = context
		.split('\n')
		.slice(-4)
		.map((line) => line.slice(0, 160));
	return lines.join('\n').trim();
}

function buildSelectionContinuationPlan(
	fileContent: string,
	startLine: number,
	endLine: number
): SelectionContinuationPlan {
	const fallbackInsertLine = Math.max(endLine + 1, 1);
	if (!fileContent.trim()) {
		return {
			insertLine: fallbackInsertLine,
			insertAfterLine: Math.max(fallbackInsertLine - 1, 0),
			anchorStartLine: Math.max(startLine, 1),
			anchorEndLine: Math.max(endLine, startLine),
			blockTypeLabel: '普通内容',
			contextBefore: '',
			contextAfter: '',
			nextAnchor: '',
		};
	}

	const lines = fileContent.split('\n');
	const lastIndex = Math.max(lines.length - 1, 0);
	const safeStartIdx = clampLineIndex(startLine - 1, lastIndex);
	const safeEndIdx = clampLineIndex(Math.max(endLine - 1, safeStartIdx), lastIndex);
	const firstMeaningfulIdx = findFirstMeaningfulLineIndex(lines, safeStartIdx, safeEndIdx) ?? safeStartIdx;
	const lastMeaningfulIdx = findLastMeaningfulLineIndex(lines, safeStartIdx, safeEndIdx) ?? safeEndIdx;

	let anchorStartIdx = safeStartIdx;
	let anchorEndIdx = safeEndIdx;
	let insertIndex = Math.min(safeEndIdx + 1, lines.length);
	let blockTypeLabel = '普通内容';

	const headingLevel = getHeadingLevel(lines[firstMeaningfulIdx] ?? '');
	if (headingLevel !== null) {
		anchorStartIdx = firstMeaningfulIdx;
		const nextHeadingIdx = findNextHeadingAtOrAbove(lines, Math.max(lastMeaningfulIdx + 1, safeEndIdx + 1), headingLevel);
		const sectionEndExclusive = nextHeadingIdx ?? lines.length;
		if (isSingleHeadingSelection(lines, safeStartIdx, safeEndIdx) && !hasMeaningfulSectionContent(lines, safeEndIdx + 1, sectionEndExclusive)) {
			anchorEndIdx = safeEndIdx;
			insertIndex = Math.min(safeEndIdx + 1, lines.length);
			blockTypeLabel = `标题下续写（${'#'.repeat(headingLevel)}）`;
		} else {
			anchorEndIdx = sectionEndExclusive - 1;
			insertIndex = sectionEndExclusive;
			blockTypeLabel = `标题章节（${'#'.repeat(headingLevel)}）`;
		}
	} else if (isInsideFencedCodeBlock(lines, safeEndIdx)) {
		anchorStartIdx = findFencedCodeBlockStart(lines, safeStartIdx);
		anchorEndIdx = findFencedCodeBlockEnd(lines, safeEndIdx);
		insertIndex = Math.min(anchorEndIdx + 1, lines.length);
		blockTypeLabel = '代码块';
	} else if (rangeContainsListLine(lines, safeStartIdx, safeEndIdx)) {
		anchorStartIdx = findListBlockStart(lines, safeStartIdx);
		insertIndex = findListBlockEndExclusive(lines, safeEndIdx);
		anchorEndIdx = Math.max(insertIndex - 1, safeEndIdx);
		blockTypeLabel = '列表';
	} else if (rangeContainsBlockquoteLine(lines, safeStartIdx, safeEndIdx)) {
		anchorStartIdx = findBlockquoteStart(lines, safeStartIdx);
		insertIndex = findBlockquoteEndExclusive(lines, safeEndIdx);
		anchorEndIdx = Math.max(insertIndex - 1, safeEndIdx);
		blockTypeLabel = '引用 / Callout';
	} else if (rangeContainsTableLine(lines, safeStartIdx, safeEndIdx)) {
		anchorStartIdx = findTableBlockStart(lines, safeStartIdx);
		insertIndex = findTableBlockEndExclusive(lines, safeEndIdx);
		anchorEndIdx = Math.max(insertIndex - 1, safeEndIdx);
		blockTypeLabel = '表格';
	} else {
		anchorStartIdx = findParagraphStart(lines, safeStartIdx);
		insertIndex = findParagraphEndExclusive(lines, safeEndIdx);
		anchorEndIdx = Math.max(insertIndex - 1, safeEndIdx);
		blockTypeLabel = '正文段落';
	}

	insertIndex = Math.max(insertIndex, safeEndIdx + 1);
	anchorEndIdx = Math.max(anchorEndIdx, safeEndIdx);

	const contextBefore = lines.slice(Math.max(0, insertIndex - 6), insertIndex).join('\n').trim();
	const contextAfter = lines.slice(insertIndex, Math.min(lines.length, insertIndex + 8)).join('\n').trim();
	const nextAnchor = findNextAnchorLine(lines, insertIndex);

	return {
		insertLine: insertIndex + 1,
		insertAfterLine: insertIndex,
		anchorStartLine: anchorStartIdx + 1,
		anchorEndLine: anchorEndIdx + 1,
		blockTypeLabel,
		contextBefore,
		contextAfter,
		nextAnchor,
	};
}


function clampLineIndex(index: number, lastIndex: number): number {
	if (lastIndex <= 0) {
		return 0;
	}
	return Math.max(0, Math.min(index, lastIndex));
}

function findFirstMeaningfulLineIndex(lines: string[], startIdx: number, endIdx: number): number | null {
	for (let index = startIdx; index <= endIdx; index++) {
		if (lines[index]?.trim()) {
			return index;
		}
	}
	return null;
}

function findLastMeaningfulLineIndex(lines: string[], startIdx: number, endIdx: number): number | null {
	for (let index = endIdx; index >= startIdx; index--) {
		if (lines[index]?.trim()) {
			return index;
		}
	}
	return null;
}

function findNextMeaningfulLineIndex(lines: string[], startIdx: number): number | null {
	for (let index = startIdx; index < lines.length; index++) {
		if (lines[index]?.trim()) {
			return index;
		}
	}
	return null;
}

function findNextAnchorLine(lines: string[], startIdx: number): string {
	const nextIndex = findNextMeaningfulLineIndex(lines, startIdx);
	return nextIndex === null ? '' : (lines[nextIndex] ?? '').trim();
}

function isSingleHeadingSelection(lines: string[], startIdx: number, endIdx: number): boolean {
	const meaningfulLines = lines.slice(startIdx, endIdx + 1).map((line) => line.trim()).filter(Boolean);
	return meaningfulLines.length === 1 && getHeadingLevel(meaningfulLines[0] ?? '') !== null;
}

function hasMeaningfulSectionContent(lines: string[], startIdx: number, endExclusive: number): boolean {
	for (let index = Math.max(startIdx, 0); index < Math.min(endExclusive, lines.length); index++) {
		if (lines[index]?.trim()) {
			return true;
		}
	}
	return false;
}

function getHeadingLevel(line: string): number | null {
	const match = line.match(/^\s{0,3}(#{1,6})\s+\S/);
	const hashes = match?.[1];
	return hashes ? hashes.length : null;
}

function findNextHeadingAtOrAbove(lines: string[], startIdx: number, currentLevel: number): number | null {
	for (let index = startIdx; index < lines.length; index++) {
		const level = getHeadingLevel(lines[index] ?? '');
		if (level !== null && level <= currentLevel) {
			return index;
		}
	}
	return null;
}

function isFenceLine(line: string): boolean {
	return /^\s*(```+|~~~+)/.test(line);
}

function parseFenceMarker(line: string): {char: '`' | '~'; length: number} | null {
	const match = line.match(/^\s*([`~]{3,})/);
	const marker = match?.[1];
	if (!marker) {
		return null;
	}

	const char = marker.startsWith('~') ? '~' : '`';
	return {char, length: marker.length};
}

function isInsideFencedCodeBlock(lines: string[], targetIdx: number): boolean {
	let openFence: {char: '`' | '~'; length: number} | null = null;
	for (let index = 0; index <= targetIdx; index++) {
		const fence = parseFenceMarker(lines[index] ?? '');
		if (!fence) {
			continue;
		}

		if (!openFence) {
			openFence = fence;
			continue;
		}

		if (openFence.char === fence.char && fence.length >= openFence.length) {
			openFence = null;
		}
	}

	return openFence !== null;
}

function findFencedCodeBlockStart(lines: string[], targetIdx: number): number {
	for (let index = targetIdx; index >= 0; index--) {
		if (isFenceLine(lines[index] ?? '')) {
			return index;
		}
	}
	return targetIdx;
}

function findFencedCodeBlockEnd(lines: string[], targetIdx: number): number {
	const startIdx = findFencedCodeBlockStart(lines, targetIdx);
	const openingFence = parseFenceMarker(lines[startIdx] ?? '');
	if (!openingFence) {
		return targetIdx;
	}

	for (let index = Math.max(targetIdx + 1, startIdx + 1); index < lines.length; index++) {
		const fence = parseFenceMarker(lines[index] ?? '');
		if (fence && fence.char === openingFence.char && fence.length >= openingFence.length) {
			return index;
		}
	}

	return lines.length - 1;
}

function isListLine(line: string): boolean {
	return /^\s*(?:[-+*]|\d+[.)])\s+\S/.test(line);
}

function isIndentedContinuationLine(line: string): boolean {
	return /^\s{2,}\S/.test(line);
}

function rangeContainsListLine(lines: string[], startIdx: number, endIdx: number): boolean {
	for (let index = startIdx; index <= endIdx; index++) {
		if (isListLine(lines[index] ?? '')) {
			return true;
		}
	}
	return false;
}

function findListBlockStart(lines: string[], startIdx: number): number {
	let index = startIdx;
	while (index > 0) {
		const previous = lines[index - 1] ?? '';
		if (isListLine(previous) || isIndentedContinuationLine(previous)) {
			index -= 1;
			continue;
		}
		break;
	}
	return index;
}

function findListBlockEndExclusive(lines: string[], endIdx: number): number {
	let index = Math.min(endIdx + 1, lines.length);
	while (index < lines.length) {
		const current = lines[index] ?? '';
		if (isListLine(current) || isIndentedContinuationLine(current)) {
			index += 1;
			continue;
		}

		if (!current.trim()) {
			const nextMeaningful = findNextMeaningfulLineIndex(lines, index + 1);
			if (nextMeaningful !== null) {
				const nextLine = lines[nextMeaningful] ?? '';
				if (isListLine(nextLine) || isIndentedContinuationLine(nextLine)) {
					index = nextMeaningful + 1;
					continue;
				}
			}
		}

		break;
	}
	return index;
}

function isBlockquoteLine(line: string): boolean {
	return /^\s*>/.test(line);
}

function rangeContainsBlockquoteLine(lines: string[], startIdx: number, endIdx: number): boolean {
	for (let index = startIdx; index <= endIdx; index++) {
		if (isBlockquoteLine(lines[index] ?? '')) {
			return true;
		}
	}
	return false;
}

function findBlockquoteStart(lines: string[], startIdx: number): number {
	let index = startIdx;
	while (index > 0) {
		const previous = lines[index - 1] ?? '';
		if (isBlockquoteLine(previous)) {
			index -= 1;
			continue;
		}
		break;
	}
	return index;
}

function findBlockquoteEndExclusive(lines: string[], endIdx: number): number {
	let index = Math.min(endIdx + 1, lines.length);
	while (index < lines.length) {
		const current = lines[index] ?? '';
		if (isBlockquoteLine(current)) {
			index += 1;
			continue;
		}

		if (!current.trim()) {
			const nextMeaningful = findNextMeaningfulLineIndex(lines, index + 1);
			if (nextMeaningful !== null && isBlockquoteLine(lines[nextMeaningful] ?? '')) {
				index = nextMeaningful + 1;
				continue;
			}
		}

		break;
	}
	return index;
}

function isTableDividerLine(line: string): boolean {
	return /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line);
}

function isTableLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed || isFenceLine(line)) {
		return false;
	}
	return trimmed.includes('|') || isTableDividerLine(trimmed);
}

function rangeContainsTableLine(lines: string[], startIdx: number, endIdx: number): boolean {
	for (let index = startIdx; index <= endIdx; index++) {
		if (isTableLine(lines[index] ?? '')) {
			return true;
		}
	}
	return false;
}

function findTableBlockStart(lines: string[], startIdx: number): number {
	let index = startIdx;
	while (index > 0 && isTableLine(lines[index - 1] ?? '')) {
		index -= 1;
	}
	return index;
}

function findTableBlockEndExclusive(lines: string[], endIdx: number): number {
	let index = Math.min(endIdx + 1, lines.length);
	while (index < lines.length && isTableLine(lines[index] ?? '')) {
		index += 1;
	}
	return index;
}

function isParagraphBoundaryLine(line: string): boolean {
	return !line.trim() || getHeadingLevel(line) !== null || isListLine(line) || isBlockquoteLine(line) || isTableLine(line) || isFenceLine(line);
}

function findParagraphStart(lines: string[], startIdx: number): number {
	let index = startIdx;
	while (index > 0 && !isParagraphBoundaryLine(lines[index - 1] ?? '')) {
		index -= 1;
	}
	return index;
}

function findParagraphEndExclusive(lines: string[], endIdx: number): number {
	let index = Math.min(endIdx + 1, lines.length);
	while (index < lines.length && !isParagraphBoundaryLine(lines[index] ?? '')) {
		index += 1;
	}
	return index;
}


export function detectFileTaskIntent(userText: string): FileTaskIntent {
	const normalized = userText.trim().toLowerCase();
	if (!normalized) {
		return 'general';
	}

	const requestText = extractQuotedSelectionRequest(normalized) ?? normalized;

	if (isSelectionContinuationPrompt(requestText)) {
		return 'note-append';
	}

	if (containsKeyword(requestText, NOTE_POLISH_KEYWORDS) && containsKeyword(requestText, FULL_NOTE_POLISH_HINTS)) {
		return 'note-polish-full';
	}

	if (containsKeyword(requestText, NOTE_APPEND_KEYWORDS)) {
		return 'note-append';
	}

	if (containsKeyword(requestText, NOTE_POLISH_KEYWORDS)) {
		return 'note-polish';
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

function isSelectionContinuationPrompt(text: string): boolean {
	return text.includes('==continuation_insert_range==')
		|| text.includes('==continuation_selection_start==')
		|| text.includes('请继续补写我选中的笔记内容');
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
			'- 续写模式直接输出需要新增的 Markdown 正文，插件会直接展示这段结果。',
			'- 不要输出 section 标记、行范围、原文/替换为字段或其他元信息。',
			'- 不要重复原文，不要把续写结果突然改写成新的“使用建议”“注意事项”“总结”等小节，除非这些标题在原文里已经存在。',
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
			'输出契约：',
			'- 默认只输出需要新增的 Markdown 内容，不要输出 `==SECTION_START==`、`行范围：`、`原文：`、`替换为：` 等模板字段。',
			'- 若你已经生成了结构块，插件也会尽量提取其中的新增正文，但正文本身仍然必须干净可直接写入。',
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
