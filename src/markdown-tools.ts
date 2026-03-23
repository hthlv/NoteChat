export interface MarkdownIssue {
	severity: 'warning' | 'error';
	message: string;
}

export interface ParsedSection {
	desc: string;
	issue: string;
	suggestion: string;
	lineStart: number;
	lineEnd: number;
	original: string;
	replacement: string;
}

export interface SanitizedSection extends ParsedSection {
	issues: MarkdownIssue[];
}

export interface SanitizedAssistantResponse {
	cleanedRaw: string;
	displayMarkdown: string;
	sections: SanitizedSection[];
	issues: MarkdownIssue[];
}

interface SanitizeMarkdownOptions {
	closeUnmatchedFences?: boolean;
	includeDiagnostics?: boolean;
}

export interface PartialSectionPreview {
	desc: string;
	suggestion: string;
	replacement: string;
}

export interface WholeNoteOptimizationPayload {
	summary: string;
	replacementMarkdown: string;
}

export function extractWholeNoteStreamingPreview(raw: string): string | null {
	const payload = tryParseWholeNoteOptimizationPayload(raw);
	if (payload) {
		return sanitizeMarkdownFragment(payload.replacementMarkdown, {
			closeUnmatchedFences: false,
			includeDiagnostics: false,
		}).content;
	}

	const normalized = normalizeText(raw).trim();
	if (!normalized) {
		return null;
	}

	const preview = extractReplacementLinesPreview(normalized) ?? extractReplacementMarkdownPreview(normalized);
	if (!preview) {
		return null;
	}

	return sanitizeMarkdownFragment(preview, {
		closeUnmatchedFences: false,
		includeDiagnostics: false,
	}).content;
}

const SECTION_BLOCK_RE = /==SECTION_START==\s*([\s\S]*?)==SECTION_END==/g;
const FULL_JSON_FENCE_RE = /^```(?:json)?\n([\s\S]*?)\n```$/i;
const COMPLETE_SECTION_RE = /==SECTION_START==[\s\S]*?==SECTION_END==/g;
const TRAILING_SECTION_RE = /==SECTION_START==[\s\S]*$/g;
const EMPTY_FENCE_RE = /(^|\n)```[^\n]*\n(?:[ \t]*\n)*```(?=\n|$)/g;
const FULL_MARKDOWN_FENCE_RE = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/i;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const MODEL_BOX_MARKER_RE = /<\|(?:begin|end)_of_box\|>/g;
const PLAIN_TEXT_LINE_RE = /^(?:[#>*`\-|+]|\d+\.|\|)/;
const KNOWN_CODE_LANGUAGES = new Set([
	'bash',
	'c',
	'cpp',
	'cxx',
	'c++',
	'css',
	'go',
	'html',
	'java',
	'javascript',
	'js',
	'json',
	'kotlin',
	'markdown',
	'md',
	'php',
	'plaintext',
	'plain',
	'python',
	'py',
	'rust',
	'sh',
	'shell',
	'sql',
	'text',
	'tsx',
	'typescript',
	'ts',
	'xml',
	'yaml',
	'yml',
]);
const LANGUAGE_LABEL_ALIASES = new Map<string, string>([
	['c++', 'cpp'],
	['cxx', 'cpp'],
	['js', 'javascript'],
	['ts', 'typescript'],
	['py', 'python'],
	['sh', 'bash'],
	['shell', 'bash'],
	['plain', 'text'],
	['plaintext', 'text'],
	['md', 'markdown'],
	['yml', 'yaml'],
]);

export function extractSections(raw: string): ParsedSection[] {
	const normalized = normalizeText(raw);
	const sections: ParsedSection[] = [];

	for (const match of normalized.matchAll(SECTION_BLOCK_RE)) {
		const section = parseSectionBlock(match[1] ?? '');
		if (section) {
			sections.push(section);
		}
	}

	return sections;
}

export function stripSectionBlocks(raw: string): string {
	return normalizeText(raw)
		.replace(COMPLETE_SECTION_RE, '')
		.replace(TRAILING_SECTION_RE, '')
		.trim();
}

export function extractPartialSectionPreview(raw: string): PartialSectionPreview | null {
	const normalized = normalizeText(raw);
	const afterComplete = normalized.replace(COMPLETE_SECTION_RE, '');
	const match = afterComplete.match(
		/==SECTION_START==\s*\n(?:问题|说明)：([^\n]*)(?:\n(?:如何修改|修改建议)：([^\n]*))?\n行范围：[^\n]*\n原文：\n[\s\S]*?\n替换为：\n([\s\S]*)$/m
	);

	if (!match) {
		return null;
	}

	const issue = (match[1] ?? '').trim();
	const suggestion = (match[2] ?? '').trim();
	return {
		desc: issue || suggestion || '未命名修改',
		suggestion,
		replacement: sanitizeMarkdownFragment(match[3] ?? '', {
			closeUnmatchedFences: false,
			includeDiagnostics: false,
		}).content,
	};
}

export function tryParseWholeNoteOptimizationPayload(raw: string): WholeNoteOptimizationPayload | null {
	const normalized = normalizeText(raw).trim();
	if (!normalized) {
		return null;
	}

	for (const candidate of extractJsonCandidates(normalized)) {
		try {
			const parsed = JSON.parse(candidate) as Record<string, unknown>;
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				continue;
			}

			const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
			const replacementMarkdown = getReplacementMarkdown(parsed);
			if (!replacementMarkdown) {
				continue;
			}

			return {
				summary,
				replacementMarkdown,
			};
		} catch {
			continue;
		}
	}

	return null;
}

export function sanitizeMarkdownFragment(
	markdown: string,
	options: SanitizeMarkdownOptions = {}
): {content: string; issues: MarkdownIssue[]} {
	const closeUnmatchedFences = options.closeUnmatchedFences ?? true;
	const includeDiagnostics = options.includeDiagnostics ?? true;

	let content = normalizeText(markdown).trim();
	const issues: MarkdownIssue[] = [];
	const modelBoxMarkerCount = content.match(MODEL_BOX_MARKER_RE)?.length ?? 0;
	if (modelBoxMarkerCount > 0) {
		content = content.replace(MODEL_BOX_MARKER_RE, '').trim();
		issues.push({
			severity: 'warning',
			message: `已移除 ${modelBoxMarkerCount} 个模型残留标记`,
		});
	}

	const unwrapResult = unwrapOuterMarkdownFence(content);
	content = unwrapResult.content;
	issues.push(...unwrapResult.issues);

	const cleanupResult = cleanupCommonNoteArtifacts(content);
	content = cleanupResult.content;
	issues.push(...cleanupResult.issues);

	const fenceRepairResult = repairMalformedCodeBlocks(content);
	content = fenceRepairResult.content;
	issues.push(...fenceRepairResult.issues);

	const postRepairCleanupResult = cleanupCommonNoteArtifacts(content);
	content = postRepairCleanupResult.content;
	issues.push(...postRepairCleanupResult.issues);

	const emptyFenceMatches = content.match(EMPTY_FENCE_RE);
	if (emptyFenceMatches?.length) {
		content = content.replace(EMPTY_FENCE_RE, '$1').trim();
		issues.push({
			severity: 'warning',
			message: `已移除 ${emptyFenceMatches.length} 个空代码块`,
		});
	}

	content = content.replace(/\n{4,}/g, '\n\n\n').trim();

	if (closeUnmatchedFences && hasOddFenceCount(content)) {
		content = `${content}\n\`\`\``.trim();
		issues.push({
			severity: 'error',
			message: '检测到未闭合代码块，已自动补全结束围栏',
		});
	}

	if (includeDiagnostics) {
		issues.push(...detectMarkdownIssues(content));
	}

	return {content, issues: dedupeIssues(issues)};
}

export function sanitizeAssistantResponse(raw: string): SanitizedAssistantResponse {
	const normalizedRaw = normalizeText(raw);
	const strippedDisplay = stripSectionBlocks(normalizedRaw);
	const partialPreview = extractPartialSectionPreview(normalizedRaw);
	const displaySource = strippedDisplay.trim()
		? strippedDisplay
		: (partialPreview?.replacement.trim() ? partialPreview.replacement : strippedDisplay);
	const displayResult = sanitizeMarkdownFragment(displaySource);

	const sections = extractSections(normalizedRaw).map<SanitizedSection>((section, index) => {
		const replacementResult = sanitizeMarkdownFragment(section.replacement);
		const structureIssues = collectHeadingStructureIssues(section.original, replacementResult.content);
		const sectionIssues = [...replacementResult.issues, ...structureIssues].map((issue) => ({
			...issue,
			message: `修改 ${index + 1}：${issue.message}`,
		}));

		return {
			...section,
			replacement: replacementResult.content,
			issues: sectionIssues,
		};
	});

	const issues: MarkdownIssue[] = [
		...displayResult.issues,
		...collectSectionMarkerIssues(normalizedRaw, sections.length),
		...sections.flatMap((section) => section.issues),
	];

	const rebuiltSections = sections.map(formatSectionBlock);
	const cleanedRaw = [displayResult.content, ...rebuiltSections]
		.filter((part) => part.trim().length > 0)
		.join('\n\n')
		.trim();

	return {
		cleanedRaw,
		displayMarkdown: displayResult.content,
		sections,
		issues: dedupeIssues(issues),
	};
}

function parseSectionBlock(block: string): ParsedSection | null {
	const issueMatch = block.match(/(?:^|\n)(?:问题|说明)：([^\n]*)/);
	const suggestionMatch = block.match(/(?:^|\n)(?:如何修改|修改建议)：([^\n]*)/);
	const rangeMatch = block.match(/(?:^|\n)行范围：\s*(\d+)\s*-\s*(\d+)/);
	const originalMatch = block.match(/(?:^|\n)原文：\n([\s\S]*?)(?:\n替换为：\n)/);
	const replacementMatch = block.match(/(?:^|\n)替换为：\n([\s\S]*)$/);

	if (!issueMatch || !rangeMatch || !originalMatch || !replacementMatch) {
		return null;
	}

	const issue = (issueMatch[1] ?? '').trim();
	const suggestion = (suggestionMatch?.[1] ?? '').trim();
	return {
		desc: issue || suggestion || '未命名修改',
		issue: issue || suggestion || '未命名修改',
		suggestion,
		lineStart: parseInt(rangeMatch[1] ?? '0', 10),
		lineEnd: parseInt(rangeMatch[2] ?? '0', 10),
		original: stripTrailingBlankLines(originalMatch[1] ?? ''),
		replacement: stripTrailingBlankLines(replacementMatch[1] ?? ''),
	};
}

function formatSectionBlock(section: SanitizedSection): string {
	const issue = section.issue.trim() || section.desc;
	const suggestion = section.suggestion.trim() || '按上述问题修正对应内容';
	return [
		'==SECTION_START==',
		`问题：${issue}`,
		`如何修改：${suggestion}`,
		`行范围：${section.lineStart}-${section.lineEnd}`,
		'原文：',
		section.original,
		'替换为：',
		section.replacement,
		'==SECTION_END==',
	].join('\n');
}

function extractJsonCandidates(raw: string): string[] {
	const candidates = new Set<string>();
	const normalized = raw.trim();
	candidates.add(normalized);

	const fenceMatch = normalized.match(FULL_JSON_FENCE_RE);
	if (fenceMatch?.[1]) {
		candidates.add((fenceMatch[1] ?? '').trim());
	}

	const firstBrace = normalized.indexOf('{');
	const lastBrace = normalized.lastIndexOf('}');
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		candidates.add(normalized.slice(firstBrace, lastBrace + 1).trim());
	}

	return [...candidates].filter(Boolean);
}

function extractReplacementLinesPreview(raw: string): string | null {
	for (const key of ['replacementLines', 'replacement_lines', 'lines']) {
		const keyIndex = raw.indexOf(`"${key}"`);
		if (keyIndex < 0) {
			continue;
		}

		const arrayStart = raw.indexOf('[', keyIndex);
		if (arrayStart < 0) {
			continue;
		}

		const lines: string[] = [];
		let cursor = arrayStart + 1;
		while (cursor < raw.length) {
			const nextQuote = raw.indexOf('"', cursor);
			const nextBracket = raw.indexOf(']', cursor);
			if (nextBracket >= 0 && (nextQuote < 0 || nextBracket < nextQuote)) {
				break;
			}
			if (nextQuote < 0) {
				break;
			}

			const parsed = readPossiblyIncompleteJsonString(raw, nextQuote);
			if (!parsed) {
				break;
			}
			if (parsed.value.length > 0) {
				lines.push(parsed.value);
			}
			cursor = parsed.nextIndex;
			if (!parsed.complete) {
				break;
			}
		}

		if (lines.length > 0) {
			return lines.join('\n').trim();
		}
	}

	return null;
}

function extractReplacementMarkdownPreview(raw: string): string | null {
	for (const key of ['replacementMarkdown', 'replacement_markdown', 'optimizedMarkdown', 'optimized_markdown', 'markdown']) {
		const keyIndex = raw.indexOf(`"${key}"`);
		if (keyIndex < 0) {
			continue;
		}

		const colonIndex = raw.indexOf(':', keyIndex);
		if (colonIndex < 0) {
			continue;
		}

		const quoteIndex = raw.indexOf('"', colonIndex);
		if (quoteIndex < 0) {
			continue;
		}

		const parsed = readPossiblyIncompleteJsonString(raw, quoteIndex);
		if (parsed?.value.trim()) {
			return parsed.value.trim();
		}
	}

	return null;
}

function readPossiblyIncompleteJsonString(raw: string, startQuoteIndex: number): {value: string; nextIndex: number; complete: boolean} | null {
	if (raw[startQuoteIndex] !== '"') {
		return null;
	}

	let value = '';
	let escape = false;
	for (let index = startQuoteIndex + 1; index < raw.length; index++) {
		const char = raw[index] ?? '';
		if (escape) {
			value += decodeJsonEscape(char);
			escape = false;
			continue;
		}

		if (char === '\\') {
			escape = true;
			continue;
		}

		if (char === '"') {
			return {value, nextIndex: index + 1, complete: true};
		}

		value += char;
	}

	if (escape) {
		value += '\\';
	}

	return {value, nextIndex: raw.length, complete: false};
}

function decodeJsonEscape(char: string): string {
	switch (char) {
		case 'n':
			return '\n';
		case 'r':
			return '\r';
		case 't':
			return '\t';
		case '"':
			return '"';
		case '\\':
			return '\\';
		case '/':
			return '/';
		default:
			return char;
	}
}

function getReplacementMarkdown(parsed: Record<string, unknown>): string {
	const lineArray = getReplacementLines(parsed);
	if (lineArray) {
		return lineArray.join('\n').trim();
	}

	const candidateKeys = [
		'replacementMarkdown',
		'replacement_markdown',
		'optimizedMarkdown',
		'optimized_markdown',
		'markdown',
	];

	for (const key of candidateKeys) {
		const value = parsed[key];
		if (typeof value === 'string' && value.trim()) {
			return value.trim();
		}
	}

	return '';
}

function getReplacementLines(parsed: Record<string, unknown>): string[] | null {
	const candidateKeys = [
		'replacementLines',
		'replacement_lines',
		'lines',
	];

	for (const key of candidateKeys) {
		const value = parsed[key];
		if (!Array.isArray(value) || value.length === 0) {
			continue;
		}
		if (value.every((item) => typeof item === 'string')) {
			return value.map((item) => normalizeText(item));
		}
	}

	return null;
}

function unwrapOuterMarkdownFence(content: string): {content: string; issues: MarkdownIssue[]} {
	const match = content.match(FULL_MARKDOWN_FENCE_RE);
	if (!match) {
		return {content, issues: []};
	}

	return {
		content: (match[1] ?? '').trim(),
		issues: [{
			severity: 'warning',
			message: '已移除包裹整篇内容的 Markdown 代码围栏',
		}],
	};
}

function cleanupCommonNoteArtifacts(content: string): {content: string; issues: MarkdownIssue[]} {
	const lines = content.split('\n');
	const cleaned: string[] = [];
	const issues: MarkdownIssue[] = [];
	let inFence = false;
	let removedMarkerCount = 0;
	let removedDuplicateHeadingCount = 0;
	let removedDuplicateCalloutCount = 0;
	let removedDuplicateLineCount = 0;
	let lastHeading = '';
	let lastCallout = '';
	let onlyBlankSinceHeading = false;
	let onlyBlankSinceCallout = false;
	let lastPlainText = '';
	let lastLineWasPlainText = false;

	for (const line of lines) {
		const trimmed = line.trim();
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			cleaned.push(line);
			onlyBlankSinceHeading = false;
			onlyBlankSinceCallout = false;
			lastLineWasPlainText = false;
			continue;
		}

		if (!inFence) {
			if (isStandaloneArtifactLine(trimmed)) {
				removedMarkerCount += 1;
				continue;
			}

			const headingText = getHeadingText(trimmed);
			if (headingText) {
				const normalizedHeading = normalizeComparableText(headingText);
				if (normalizedHeading && normalizedHeading === lastHeading && onlyBlankSinceHeading) {
					removedDuplicateHeadingCount += 1;
					continue;
				}

				lastHeading = normalizedHeading;
				onlyBlankSinceHeading = true;
				onlyBlankSinceCallout = false;
				lastLineWasPlainText = false;
				cleaned.push(line);
				continue;
			}

			const calloutHeader = getCalloutHeaderText(trimmed);
			if (calloutHeader) {
				if (calloutHeader === lastCallout && onlyBlankSinceCallout) {
					removedDuplicateCalloutCount += 1;
					continue;
				}

				lastCallout = calloutHeader;
				onlyBlankSinceCallout = true;
				lastLineWasPlainText = false;
				cleaned.push(line);
				continue;
			}

			if (isQuotedLine(line)) {
				cleaned.push(line);
				lastLineWasPlainText = false;
				continue;
			}

			if (trimmed === '') {
				cleaned.push(line);
				continue;
			}

			if (lastLineWasPlainText && isPlainTextLine(trimmed) && normalizeComparableText(trimmed) === lastPlainText) {
				removedDuplicateLineCount += 1;
				continue;
			}

			if (isPlainTextLine(trimmed)) {
				lastPlainText = normalizeComparableText(trimmed);
				lastLineWasPlainText = true;
			} else {
				lastLineWasPlainText = false;
			}

			onlyBlankSinceHeading = false;
			onlyBlankSinceCallout = false;
		}

		cleaned.push(line);
	}

	if (removedMarkerCount > 0) {
		issues.push({
			severity: 'warning',
			message: `已移除 ${removedMarkerCount} 行占位符或删除标记`,
		});
	}

	if (removedDuplicateHeadingCount > 0) {
		issues.push({
			severity: 'warning',
			message: `已移除 ${removedDuplicateHeadingCount} 个连续重复标题`,
		});
	}

	if (removedDuplicateCalloutCount > 0) {
		issues.push({
			severity: 'warning',
			message: `已移除 ${removedDuplicateCalloutCount} 个连续重复 callout 标题`,
		});
	}

	if (removedDuplicateLineCount > 0) {
		issues.push({
			severity: 'warning',
			message: `已移除 ${removedDuplicateLineCount} 行连续重复正文`,
		});
	}

	return {content: cleaned.join('\n').trim(), issues};
}

function repairMalformedCodeBlocks(content: string): {content: string; issues: MarkdownIssue[]} {
	const calloutResult = repairCalloutLanguageCodeBlocks(content);
	const languageResult = repairStandaloneLanguageCodeBlocks(calloutResult.content);
	const collapseBeforeResult = collapseRedundantFenceLines(languageResult.content);
	const mergeResult = mergeCodeLinesIntoFollowingFence(collapseBeforeResult.content);
	const closeResult = closeFenceBeforeStructuralMarkdown(mergeResult.content);
	const wrapResult = wrapBareCodeBlocks(closeResult.content);
	const collapseAfterResult = collapseRedundantFenceLines(wrapResult.content);

	return {
		content: collapseAfterResult.content,
		issues: dedupeIssues([
			...calloutResult.issues,
			...languageResult.issues,
			...mergeResult.issues,
			...collapseBeforeResult.issues,
			...closeResult.issues,
			...wrapResult.issues,
			...collapseAfterResult.issues,
		]),
	};
}

function repairCalloutLanguageCodeBlocks(content: string): {content: string; issues: MarkdownIssue[]} {
	const lines = content.split('\n');
	const repaired: string[] = [];
	let fixedCount = 0;

	for (let index = 0; index < lines.length; index++) {
		const repairedBlock = tryRepairCalloutLanguageCodeBlock(lines, index);
		if (repairedBlock) {
			repaired.push(...repairedBlock.lines);
			index = repairedBlock.nextIndex - 1;
			fixedCount += 1;
			continue;
		}

		repaired.push(lines[index] ?? '');
	}

	return {
		content: repaired.join('\n').trim(),
		issues: fixedCount > 0 ? [{
			severity: 'warning',
			message: `已修复 ${fixedCount} 处 callout 中损坏的代码块`,
		}] : [],
	};
}

function repairStandaloneLanguageCodeBlocks(content: string): {content: string; issues: MarkdownIssue[]} {
	const lines = content.split('\n');
	const repaired: string[] = [];
	let fixedCount = 0;
	let inFence = false;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? '';
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			repaired.push(line);
			continue;
		}

		if (!inFence) {
			const repairedBlock = tryRepairStandaloneLanguageCodeBlock(lines, index);
			if (repairedBlock) {
				repaired.push(...repairedBlock.lines);
				index = repairedBlock.nextIndex - 1;
				fixedCount += 1;
				continue;
			}
		}

		repaired.push(line);
	}

	return {
		content: repaired.join('\n').trim(),
		issues: fixedCount > 0 ? [{
			severity: 'warning',
			message: `已修复 ${fixedCount} 处裸露语言标记代码块`,
		}] : [],
	};
}

function tryRepairCalloutLanguageCodeBlock(
	lines: string[],
	headerIndex: number
): {lines: string[]; nextIndex: number} | null {
	const headerLine = lines[headerIndex] ?? '';
	if (!/^>\s*\[![^\]]+\]/.test(headerLine.trim())) {
		return null;
	}

	let languageIndex = headerIndex + 1;
	while (languageIndex < lines.length) {
		const candidateLine = lines[languageIndex] ?? '';
		if (isQuotedBlankLine(candidateLine) || candidateLine.trim() === '') {
			languageIndex += 1;
			continue;
		}
		break;
	}

	const language = getQuotedLanguageLabel(lines[languageIndex] ?? '') ?? getLanguageLabel(lines[languageIndex] ?? '');
	if (!language) {
		return null;
	}

	const collected = collectQuotedCodeLines(lines, languageIndex + 1);
	if (!collected || collected.lines.length === 0) {
		return null;
	}

	return {
		lines: [
			headerLine,
			`> \`\`\`${language}`,
			...collected.lines.map((line) => line.length > 0 ? `> ${line}` : '>'),
			'> ```',
		],
		nextIndex: collected.nextIndex,
	};
}

function tryRepairStandaloneLanguageCodeBlock(
	lines: string[],
	startIndex: number
): {lines: string[]; nextIndex: number} | null {
	const language = getLanguageLabel(lines[startIndex] ?? '');
	if (!language) {
		return null;
	}

	const collected = collectPlainCodeLines(lines, startIndex + 1);
	if (!collected || collected.lines.length === 0) {
		return null;
	}

	return {
		lines: [
			`\`\`\`${language}`,
			...collected.lines,
			'```',
		],
		nextIndex: collected.nextIndex,
	};
}

function mergeCodeLinesIntoFollowingFence(content: string): {content: string; issues: MarkdownIssue[]} {
	const lines = content.split('\n');
	const repaired: string[] = [];
	let mergedCount = 0;
	let inFence = false;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? '';
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			repaired.push(line);
			continue;
		}

		if (!inFence && isLikelyCodeLine(line.trim())) {
			let fenceIndex = index;
			while (fenceIndex < lines.length) {
				const candidate = lines[fenceIndex] ?? '';
				if (/^\s*```/.test(candidate)) {
					break;
				}
				const trimmed = candidate.trim();
				if (trimmed === '' || isLikelyCodeLine(trimmed)) {
					fenceIndex += 1;
					continue;
				}
				fenceIndex = -1;
				break;
			}

			const fenceInfo = fenceIndex > index ? getFenceLineInfo(lines[fenceIndex] ?? '') : null;
			if (fenceInfo && !fenceInfo.quotePrefix && hasCodeContentAfterFence(lines, fenceIndex + 1, fenceInfo.quotePrefix)) {
				const prefixLines = dedupePrefixAgainstFollowingFence(lines.slice(index, fenceIndex), lines, fenceIndex + 1);
				repaired.push(fenceInfo.raw);
				repaired.push(...prefixLines);
				mergedCount += 1;
				inFence = true;
				index = fenceIndex;
				continue;
			}
		}

		repaired.push(line);
	}

	return {
		content: repaired.join('\n').trim(),
		issues: mergedCount > 0 ? [{
			severity: 'warning',
			message: `已将 ${mergedCount} 处紧邻代码围栏的裸代码并入代码块`,
		}] : [],
	};
}

function collapseRedundantFenceLines(content: string): {content: string; issues: MarkdownIssue[]} {
	const lines = content.split('\n');
	const collapsed: string[] = [];
	let collapsedCount = 0;

	for (let index = 0; index < lines.length; index++) {
		const currentInfo = getFenceLineInfo(lines[index] ?? '');
		const nextInfo = getFenceLineInfo(lines[index + 1] ?? '');
		if (
			currentInfo &&
			nextInfo &&
			currentInfo.quotePrefix === nextInfo.quotePrefix &&
			(currentInfo.language || nextInfo.language) &&
			hasCodeContentAfterFence(lines, index + 2, currentInfo.quotePrefix)
		) {
			collapsed.push(selectPreferredFenceLine(currentInfo, nextInfo));
			collapsedCount += 1;
			index += 1;
			continue;
		}

		collapsed.push(lines[index] ?? '');
	}

	return {
		content: collapsed.join('\n').trim(),
		issues: collapsedCount > 0 ? [{
			severity: 'warning',
			message: `已折叠 ${collapsedCount} 处连续重复的代码围栏`,
		}] : [],
	};
}

function getFenceLineInfo(line: string): {quotePrefix: string; language: string; raw: string} | null {
	const match = line.match(/^(>\s?)?\s*```([A-Za-z0-9#+-]*)\s*$/);
	if (!match) {
		return null;
	}

	const rawLanguage = (match[2] ?? '').trim().toLowerCase();
	return {
		quotePrefix: match[1] ?? '',
		language: rawLanguage ? (LANGUAGE_LABEL_ALIASES.get(rawLanguage) ?? rawLanguage) : '',
		raw: line,
	};
}

function selectPreferredFenceLine(
	currentInfo: {quotePrefix: string; language: string; raw: string},
	nextInfo: {quotePrefix: string; language: string; raw: string}
): string {
	if (!currentInfo.language && nextInfo.language) {
		return nextInfo.raw;
	}
	if (currentInfo.language && !nextInfo.language) {
		return currentInfo.raw;
	}
	if (currentInfo.language === nextInfo.language) {
		return currentInfo.raw;
	}
	return nextInfo.raw;
}

function hasCodeContentAfterFence(lines: string[], startIndex: number, quotePrefix: string): boolean {
	const nextIndex = findNextNonEmptyIndex(lines, startIndex);
	if (nextIndex < 0) {
		return false;
	}
	return isCodeLikeLineForFence(lines[nextIndex] ?? '', quotePrefix);
}

function isCodeLikeLineForFence(line: string, quotePrefix: string): boolean {
	const candidate = quotePrefix ? stripQuotePrefix(line) : line;
	return isLikelyCodeLine(candidate.trim());
}

function dedupePrefixAgainstFollowingFence(prefixLines: string[], lines: string[], startIndex: number): string[] {
	let compareIndex = startIndex;
	let skipCount = 0;

	for (const prefixLine of prefixLines) {
		if (prefixLine.trim() === '') {
			skipCount += 1;
			continue;
		}
		const nextIndex = findNextNonEmptyIndex(lines, compareIndex);
		if (nextIndex < 0) {
			break;
		}
		if (normalizeComparableText(prefixLine) !== normalizeComparableText(lines[nextIndex] ?? '')) {
			break;
		}
		skipCount += 1;
		compareIndex = nextIndex + 1;
	}

	return prefixLines.slice(skipCount);
}

function findNextNonEmptyIndex(lines: string[], startIndex: number): number {
	for (let index = startIndex; index < lines.length; index++) {
		if ((lines[index] ?? '').trim() !== '') {
			return index;
		}
	}

	return -1;
}

function collectQuotedCodeLines(lines: string[], startIndex: number): {lines: string[]; nextIndex: number} | null {
	const collected: string[] = [];
	let seenCode = false;
	let index = startIndex;

	while (index < lines.length) {
		const line = lines[index] ?? '';
		if (!isQuotedLine(line)) {
			break;
		}

		const inner = stripQuotePrefix(line);
		const trimmed = inner.trim();
		if (trimmed === '') {
			const nextNonEmpty = findNextQuotedNonEmptyLine(lines, index + 1);
			if (!nextNonEmpty || !isLikelyCodeLine(nextNonEmpty.trim())) {
				break;
			}
			collected.push('');
			index += 1;
			continue;
		}

		if (!isLikelyCodeLine(trimmed)) {
			break;
		}

		collected.push(inner);
		seenCode = true;
		index += 1;
	}

	return seenCode ? {lines: collected, nextIndex: index} : null;
}

function collectPlainCodeLines(lines: string[], startIndex: number): {lines: string[]; nextIndex: number} | null {
	const collected: string[] = [];
	let seenCode = false;
	let index = startIndex;

	while (index < lines.length) {
		const line = lines[index] ?? '';
		const trimmed = line.trim();
		if (trimmed === '') {
			const nextNonEmpty = findNextNonEmptyLine(lines, index + 1);
			if (!nextNonEmpty || !isLikelyCodeLine(nextNonEmpty.trim())) {
				break;
			}
			collected.push('');
			index += 1;
			continue;
		}

		if (!isLikelyCodeLine(trimmed)) {
			break;
		}

		collected.push(line);
		seenCode = true;
		index += 1;
	}

	return seenCode ? {lines: collected, nextIndex: index} : null;
}

function findNextQuotedNonEmptyLine(lines: string[], startIndex: number): string | null {
	for (let index = startIndex; index < lines.length; index++) {
		const line = lines[index] ?? '';
		if (!isQuotedLine(line)) {
			return null;
		}
		const inner = stripQuotePrefix(line).trim();
		if (inner !== '') {
			return inner;
		}
	}

	return null;
}

function isQuotedLine(line: string): boolean {
	return /^>\s?/.test(line);
}

function isQuotedBlankLine(line: string): boolean {
	return isQuotedLine(line) && stripQuotePrefix(line).trim() === '';
}

function stripQuotePrefix(line: string): string {
	return line.replace(/^>\s?/, '');
}

function getQuotedLanguageLabel(line: string): string | null {
	if (!isQuotedLine(line)) {
		return null;
	}

	return getLanguageLabel(stripQuotePrefix(line));
}

function getLanguageLabel(line: string): string | null {
	const normalized = line.trim().toLowerCase();
	if (!normalized || normalized.includes(' ')) {
		return null;
	}
	if (!KNOWN_CODE_LANGUAGES.has(normalized)) {
		return null;
	}

	return LANGUAGE_LABEL_ALIASES.get(normalized) ?? normalized;
}

function getCalloutHeaderText(line: string): string | null {
	if (!/^>\s*\[![^\]]+\]/.test(line)) {
		return null;
	}

	return normalizeComparableText(line);
}

function collectSectionMarkerIssues(raw: string, parsedSectionCount: number): MarkdownIssue[] {
	const issues: MarkdownIssue[] = [];
	const startCount = raw.match(/==SECTION_START==/g)?.length ?? 0;
	const endCount = raw.match(/==SECTION_END==/g)?.length ?? 0;

	if (startCount !== endCount) {
		issues.push({
			severity: 'warning',
			message: '检测到未闭合的修改标记，已忽略不完整部分',
		});
	}

	if (startCount > parsedSectionCount) {
		issues.push({
			severity: 'warning',
			message: '部分修改段格式不完整，未进入可应用列表',
		});
	}

	return issues;
}

function detectMarkdownIssues(content: string): MarkdownIssue[] {
	const issues: MarkdownIssue[] = [];
	const lines = content.split('\n');

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]?.trim() ?? '';
		if (isStandaloneArtifactLine(line)) {
			issues.push({
				severity: 'warning',
				message: `第 ${index + 1} 行仍包含占位符或删除标记`,
			});
		}
	}

	let previousHeading = '';
	let previousHeadingLine = -1;
	for (let index = 0; index < lines.length; index++) {
		const headingMatch = lines[index]?.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/);
		if (!headingMatch) {
			continue;
		}

		const headingText = normalizeComparableText(headingMatch[1] ?? '');
		if (
			headingText &&
			previousHeading === headingText &&
			index - previousHeadingLine <= 6
		) {
			issues.push({
				severity: 'warning',
				message: `第 ${previousHeadingLine + 1} 行和第 ${index + 1} 行存在疑似重复标题`,
			});
		}

		previousHeading = headingText;
		previousHeadingLine = index;
	}

	for (let index = 1; index < lines.length; index++) {
		const current = lines[index]?.trim() ?? '';
		const previous = lines[index - 1]?.trim() ?? '';
		if (
			current.length >= 8 &&
			current === previous &&
			!/^[#>*`\-\d|]/.test(current)
		) {
			issues.push({
				severity: 'warning',
				message: `第 ${index} 行与第 ${index + 1} 行存在疑似重复正文`,
			});
		}
	}

	return dedupeIssues(issues);
}

function collectHeadingStructureIssues(original: string, replacement: string): MarkdownIssue[] {
	if (!original.trim() || !replacement.trim()) {
		return [];
	}

	const originalProfile = analyzeHeadingProfile(original);
	const replacementProfile = analyzeHeadingProfile(replacement);
	if (replacementProfile.total === 0) {
		return [];
	}

	const issues: MarkdownIssue[] = [];
	if (originalProfile.total === 0) {
		issues.push({
			severity: 'warning',
			message: `原文对应范围没有 Markdown 标题，但替换内容新增了 ${replacementProfile.total} 个标题，请确认没有把普通正文误改成标题`,
		});
	}

	const introducedLevel3Count = originalProfile.levelCounts[2] === 0 ? (replacementProfile.levelCounts[2] ?? 0) : 0;
	if (introducedLevel3Count > 0) {
		issues.push({
			severity: 'warning',
			message: `替换内容引入了 ${introducedLevel3Count} 个三级标题，但原文对应范围没有三级标题，请确认标题层级没有被误提升`,
		});
	}

	if (originalProfile.maxLevel > 0 && replacementProfile.maxLevel > originalProfile.maxLevel) {
		issues.push({
			severity: 'warning',
			message: `替换内容的最深标题层级从 H${originalProfile.maxLevel} 增加到 H${replacementProfile.maxLevel}，请确认这不是过度重构`,
		});
	}

	return dedupeIssues(issues);
}

function analyzeHeadingProfile(content: string): {levelCounts: [number, number, number, number, number, number]; maxLevel: number; total: number} {
	const levelCounts: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];
	let maxLevel = 0;
	let total = 0;
	let inFence = false;

	for (const line of content.split('\n')) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			continue;
		}

		const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/);
		if (!headingMatch) {
			continue;
		}

		const level = (headingMatch[1] ?? '').length;
		if (level < 1 || level > 6) {
			continue;
		}

		const levelIndex = (level - 1) as 0 | 1 | 2 | 3 | 4 | 5;
		levelCounts[levelIndex] += 1;
		maxLevel = Math.max(maxLevel, level);
		total += 1;
	}

	return {levelCounts, maxLevel, total};
}

function hasOddFenceCount(content: string): boolean {
	const fenceCount = content
		.split('\n')
		.filter((line) => /^\s*```/.test(line))
		.length;

	return fenceCount % 2 === 1;
}

function isStandaloneArtifactLine(line: string): boolean {
	return /^(?:[（(]?(?:空|删除)[)）]?|待补充|待完善|todo|tbd)$/i.test(line);
}

function isFenceBreakingMarkdownLine(line: string): boolean {
	return (
		/^#{1,6}\s+/.test(line) ||
		/^>\s*\[![^\]]+\]/.test(line) ||
		/^>\s+/.test(line) ||
		/^[-*+]\s+/.test(line) ||
		/^\d+\.\s+/.test(line) ||
		/^\|.+\|$/.test(line)
	);
}

function getHeadingText(line: string): string | null {
	const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/);
	return match?.[1]?.trim() ?? null;
}

function shouldStartBareCodeBlock(lines: string[], startIndex: number): boolean {
	const current = (lines[startIndex] ?? '').trim();
	if (!isLikelyCodeLine(current)) {
		return false;
	}

	let codeLikeCount = 0;
	let structuralBreakCount = 0;
	for (let index = startIndex; index < Math.min(lines.length, startIndex + 8); index++) {
		const line = (lines[index] ?? '').trim();
		if (line === '') {
			continue;
		}
		if (isLikelyCodeLine(line)) {
			codeLikeCount += 1;
			continue;
		}
		if (isFenceBreakingMarkdownLine(line) && structuralBreakCount === 0) {
			structuralBreakCount += 1;
			continue;
		}
		break;
	}

	return codeLikeCount >= 2;
}

function findBareCodeBlockEnd(lines: string[], startIndex: number): number {
	let index = startIndex;
	let seenCodeLine = false;

	while (index < lines.length) {
		const line = lines[index] ?? '';
		const trimmed = line.trim();

		if (trimmed === '') {
			const nextNonEmpty = findNextNonEmptyLine(lines, index + 1);
			if (!nextNonEmpty || (!isLikelyCodeLine(nextNonEmpty.trim()) && !isFenceBreakingMarkdownLine(nextNonEmpty.trim()))) {
				return index;
			}
			index += 1;
			continue;
		}

		if (isLikelyCodeLine(trimmed)) {
			seenCodeLine = true;
			index += 1;
			continue;
		}

		if (isFenceBreakingMarkdownLine(trimmed)) {
			const nextNonEmpty = findNextNonEmptyLine(lines, index + 1);
			if (nextNonEmpty && isLikelyCodeLine(nextNonEmpty.trim())) {
				index += 1;
				continue;
			}
		}

		return seenCodeLine ? index : startIndex;
	}

	return index;
}

function findNextNonEmptyLine(lines: string[], startIndex: number): string | null {
	for (let index = startIndex; index < lines.length; index++) {
		const line = (lines[index] ?? '').trim();
		if (line !== '') {
			return lines[index] ?? null;
		}
	}

	return null;
}

function closeFenceBeforeStructuralMarkdown(content: string): {content: string; issues: MarkdownIssue[]} {
	const lines = content.split('\n');
	const repaired: string[] = [];
	let inFence = false;
	let insertedFenceCount = 0;

	for (const line of lines) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			repaired.push(line);
			continue;
		}

		if (inFence && isFenceBreakingMarkdownLine(line.trim())) {
			repaired.push('```');
			inFence = false;
			insertedFenceCount += 1;
		}

		repaired.push(line);
	}

	return {
		content: repaired.join('\n').trim(),
		issues: insertedFenceCount > 0 ? [{
			severity: 'warning',
			message: `已在 ${insertedFenceCount} 处标题或说明文字前补上代码块结束围栏`,
		}] : [],
	};
}

function wrapBareCodeBlocks(content: string): {content: string; issues: MarkdownIssue[]} {
	const lines = content.split('\n');
	const wrapped: string[] = [];
	let inFence = false;
	let wrappedCount = 0;
	let removedIntrusionCount = 0;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? '';
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			wrapped.push(line);
			continue;
		}

		if (!inFence && shouldStartBareCodeBlock(lines, index)) {
			const end = findBareCodeBlockEnd(lines, index);
			const rawBlockLines = lines.slice(index, end);
			const blockLines = rawBlockLines.filter((blockLine, blockIndex) => {
				const trimmed = blockLine.trim();
				if (!isFenceBreakingMarkdownLine(trimmed)) {
					return true;
				}
				const prev = rawBlockLines[blockIndex - 1]?.trim() ?? '';
				const next = rawBlockLines[blockIndex + 1]?.trim() ?? '';
				const isIntrusion = isLikelyCodeLine(prev) && isLikelyCodeLine(next);
				if (isIntrusion) {
					removedIntrusionCount += 1;
					return false;
				}
				return true;
			});
			const language = detectCodeFenceLanguage(blockLines);
			wrapped.push(language ? `\`\`\`${language}` : '```');
			wrapped.push(...blockLines);
			wrapped.push('```');
			wrappedCount += 1;
			index = end - 1;
			continue;
		}

		wrapped.push(line);
	}

	const issues: MarkdownIssue[] = [];
	if (wrappedCount > 0) {
		issues.push({
			severity: 'warning',
			message: `已为 ${wrappedCount} 段裸露代码补上 fenced code block`,
		});
	}
	if (removedIntrusionCount > 0) {
		issues.push({
			severity: 'warning',
			message: `已移除 ${removedIntrusionCount} 行夹在代码中的说明性 Markdown`,
		});
	}

	return {
		content: wrapped.join('\n').trim(),
		issues,
	};
}

function isLikelyCodeLine(line: string): boolean {
	if (!line || isFenceBreakingMarkdownLine(line) || /^[-*+]\s+/.test(line)) {
		return false;
	}

	return (
		/^\/\//.test(line) ||
		/^\/\*/.test(line) ||
		/^\*/.test(line) ||
		/^(#include\b|using\s+namespace\b|template\s*<|class\s+\w|struct\s+\w|enum\s+\w|namespace\s+\w)/.test(line) ||
		/^(int|void|bool|char|float|double|auto|const|std::[\w:<>]+)\s+\w+\s*\(/.test(line) ||
		/^(if|for|while|switch)\s*\(/.test(line) ||
		/^(return|break|continue)\b/.test(line) ||
		/^(public:|private:|protected:)$/.test(line) ||
		/^(?:unsigned|signed|short|long|int|char|bool|float|double|size_t|std::size_t|[A-Z]\w*|[\w:<>]+)\s+\w+\s*(?:=\s*.+)?;$/.test(line) ||
		/^[{}]+$/.test(line) ||
		/;$/.test(line) ||
		/[{}]$/.test(line) ||
		/^\w[\w:<>,\s*&]*\s+\w+\s*=\s*.+;$/.test(line) ||
		line.includes('std::')
	);
}

function detectCodeFenceLanguage(lines: string[]): string {
	const joined = lines.join('\n');
	if (/(#include\b|std::|int main\s*\(|struct\s+\w|class\s+\w)/.test(joined)) {
		return 'cpp';
	}

	return '';
}

function isPlainTextLine(line: string): boolean {
	return !PLAIN_TEXT_LINE_RE.test(line);
}

function normalizeComparableText(value: string): string {
	return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function stripTrailingBlankLines(value: string): string {
	return normalizeText(value).replace(/\n+$/g, '');
}

function normalizeText(value: string): string {
	return value.replace(/\r\n?/g, '\n').replace(ZERO_WIDTH_RE, '');
}

function dedupeIssues(issues: MarkdownIssue[]): MarkdownIssue[] {
	const seen = new Set<string>();
	return issues.filter((issue) => {
		const key = `${issue.severity}:${issue.message}`;
		if (seen.has(key)) {
			return false;
		}
		seen.add(key);
		return true;
	});
}
