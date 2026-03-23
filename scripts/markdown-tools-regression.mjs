import { createJiti } from 'jiti';
import { strict as assert } from 'node:assert';

const jiti = createJiti(import.meta.url);
const { sanitizeAssistantResponse, sanitizeMarkdownFragment } = jiti('../src/markdown-tools.ts');
const { buildFileContextSystemPrompt, buildSelectionContinuationPrompt, buildSelectionQuoteDraft, buildSelectionQuoteDisplay, buildSelectionQuoteLabel, buildSelectionQuotePrompt, buildSelectionTargetedEditPrompt, detectFileTaskIntent } = jiti('../src/prompt-builder.ts');
const { normalizeBlankLinesAfterDeletion } = jiti('../src/file-edit-tools.ts');

const malformedSample = ['# C++ std::unordered_set 容器详解', '', 'std::unordered_set 是 C++ 标准模板库（STL）中的一种关联容器，基于**哈希表（Hash Table）**实现。它存储唯一的元素，且不保证元素的存储顺序。查找、插入和删除操作的平均时间复杂度为常数级 $O(1)$。', '', '> [!INFO] 头文件', '> ', '> ```cpp', '> #include <unordered_set>', '> #include <string>', '> ```', '## 核心特性', '', '- **唯一性**：自动去重，每个元素只存储一次', '（空）', '当需要存储自定义类型时，必须提供哈希函数和相等比较函数。', '', 'cpp', '#include <iostream>', '#include <string>', '#include <unordered_set>', '#include <cstddef>', '', '// 自定义类型示例：Person', 'struct Person {', '    std::string name;', '    int age;', '};', '', '```cpp', '```cpp', '// 调整最大负载因子，控制扩容时机', 'uset.max_load_factor(0.7);', '```', '', '### ⚡ 性能优化策略', '', '> [!WARNING] 最坏情况', '> 当哈希冲突严重时（例如所有元素哈希值相同），性能会退化为 $O(n)$。可通过自定义哈希函数或调整 `load_factor` 优化。', '### ⚡ 性能优化策略', '（空）', '#include <iostream>', '```cpp', '#include <iostream>', '#include <unordered_set>', '#include <vector>', '', 'int main() {', '    std::unordered_set<int> uset;', '    return 0;', '}', '    }', '## 选择指南：何时使用？'].join('\n');

const result = sanitizeMarkdownFragment(malformedSample);
const output = result.content;

assert(!output.includes('（空）'), 'should remove placeholder markers');
assert(!output.includes('```cpp\n```cpp'), 'should collapse duplicate consecutive code fences');
assert(!output.includes('\ncpp\n#include <iostream>'), 'should not leave a bare language label before code');
assert(!output.includes('\n### ⚡ 性能优化策略\n\n> [!WARNING] 最坏情况\n> 当哈希冲突严重时（例如所有元素哈希值相同），性能会退化为 $O(n)$。可通过自定义哈希函数或调整 `load_factor` 优化。\n### ⚡ 性能优化策略'), 'should remove duplicate heading repeated after a warning callout');
assert(output.includes('```cpp\n#include <iostream>\n#include <unordered_set>\n#include <vector>'), 'should merge stray include lines into the following fenced code block');
assert(output.includes('```cpp\n// 调整最大负载因子，控制扩容时机\nuset.max_load_factor(0.7);\n```'), 'should keep load factor example inside a valid fenced code block');

const boxArtifactResult = sanitizeMarkdownFragment('<|begin_of_box|>使用建议\n- 测试内容<|end_of_box|>');
assert(!boxArtifactResult.content.includes('<|begin_of_box|>'), 'should strip begin_of_box markers');
assert(!boxArtifactResult.content.includes('<|end_of_box|>'), 'should strip end_of_box markers');

const headingDriftSample = [
	'==SECTION_START==',
	'问题：说明性标签被错误改成三级标题',
	'如何修改：保持原有非标题结构',
	'行范围：10-14',
	'原文：',
	'**参数说明**',
	'- `socket_`: 用于读取数据的 TCP socket 对象',
	'- `handler`: 异步操作完成时调用的回调函数',
	'替换为：',
	'### 参数说明',
	'- `socket_`: 用于读取数据的 TCP socket 对象',
	'- `handler`: 异步操作完成时调用的回调函数',
	'==SECTION_END==',
].join('\n');

const headingDriftResult = sanitizeAssistantResponse(headingDriftSample);
assert(
	headingDriftResult.issues.some((issue) => issue.message.includes('没有 Markdown 标题，但替换内容新增了')),
	'should warn when a replacement adds headings to content that originally had no headings'
);
assert(
	headingDriftResult.issues.some((issue) => issue.message.includes('三级标题')),
	'should warn when a replacement introduces unexpected level-3 headings'
);

const prompt = buildFileContextSystemPrompt(
	'你是一个帮助整理笔记的助手。',
	{
		path: 'notes/http.md',
		content: ['## 参数', '', '**参数说明**', '- `socket_`', '- `handler`'].join('\n'),
	},
	'note-polish-full'
);
assert(prompt.includes('如果原文没有三级标题'), 'should explicitly forbid introducing new level-3 headings in full-note polish prompts');
assert(prompt.includes('如果原文不是标题'), 'should explicitly forbid converting non-heading content into headings');

const appendPrompt = buildFileContextSystemPrompt(
	'你是一个帮助续写笔记的助手。',
	{
		path: 'notes/http.md',
		content: ['**含义**', '- 不是读写数据', '- 新连接会存进 `socket_`'].join('\n'),
	},
	'note-append'
);
assert(appendPrompt.includes('续写模式默认输出一个插入型 section'), 'should require note-append prompts to prefer a single insert section');
assert(appendPrompt.includes('纯续写时可以使用 `说明：`'), 'should allow note-append prompts to use 说明 instead of fabricating a 问题');

const quoteDraft = buildSelectionQuoteDraft('**含义**\n- 不是读写数据\n- 新连接会存进 `socket_`', {
	filePath: 'notes/http.md',
	startLine: 12,
	endLine: 14,
});
assert(quoteDraft.includes('引用内容（http.md，第 12-14 行）：'), 'should build a quoted selection draft with file name and line range');
assert(quoteDraft.includes('~~~markdown'), 'should wrap quoted selections in a fenced markdown block');
assert(quoteDraft.includes('我的问题或修改要求：'), 'should leave room for the user to ask a question or request a change');

const quotePrompt = buildSelectionQuotePrompt('帮我添加含义这部分内容', '**参数说明**', {
	filePath: 'notes/http.md',
	startLine: 58,
	endLine: 62,
});
assert(quotePrompt.includes('我的问题或修改要求：\n帮我添加含义这部分内容'), 'should build a quoted prompt with the actual request content');

const quoteDisplay = buildSelectionQuoteDisplay('帮我添加含义这部分内容', {
	filePath: 'notes/http.md',
	startLine: 58,
	endLine: 62,
});
assert(quoteDisplay.includes('已引用内容：http.md，第 58-62 行'), 'should show only a compact quote marker in chat display');
assert(!quoteDisplay.includes('**参数说明**'), 'should not expose the full quoted content in compact display');
assert.equal(buildSelectionQuoteLabel({filePath: 'notes/http.md', startLine: 58, endLine: 62}), '已引用内容：http.md，第 58-62 行', 'should build a compact quote label');

const targetedEditPrompt = buildSelectionTargetedEditPrompt('帮我添加含义这部分内容', ['**参数说明**', '- `socket_`: 用于发送数据的 TCP socket 对象'].join('\n'), {
	filePath: 'notes/http.md',
	startLine: 58,
	endLine: 62,
});
assert(targetedEditPrompt.includes('不要把 `原文` 先复制一遍'), 'should explicitly forbid duplicating the original before appending edits');
assert(targetedEditPrompt.includes('目标行范围：58-62'), 'should include an explicit targeted line range marker');
assert(targetedEditPrompt.includes('目标原文（必须逐字作为原文块）：\n**参数说明**'), 'should include an explicit targeted original marker');
assert(targetedEditPrompt.includes('行范围：58-62'), 'should anchor targeted edit prompts to the quoted line range');

const quoteEditIntent = detectFileTaskIntent([
	'引用内容（第 58-62 行）：',
	'',
	'```markdown',
	'**参数说明**',
	'- `socket_`: 用于发送数据的 TCP socket 对象',
	'```',
	'',
	'我的问题或修改要求：',
	'帮我添加含义这部分内容',
].join('\n'));
assert.equal(quoteEditIntent, 'note-polish', 'should treat quoted edit requests as note-polish so section output is required');

const quoteQuestionIntent = detectFileTaskIntent([
	'引用内容（第 58-62 行）：',
	'',
	'```markdown',
	'**参数说明**',
	'```',
	'',
	'我的问题或修改要求：',
	'这段是什么意思？',
].join('\n'));
assert.equal(quoteQuestionIntent, 'general', 'should keep quoted question requests as general chat intent');

const selectionContinuationPrompt = buildSelectionContinuationPrompt('含义\n- 不是读写数据，而是接收新连接', 12, 14);
assert(selectionContinuationPrompt.includes('插入行范围：15-15'), 'should include the insert line range for selection continuation');
assert(selectionContinuationPrompt.includes('只允许输出一个 `==SECTION_START== ... ==SECTION_END==` 结构块'), 'should require selection continuation to return a single section block');
assert(selectionContinuationPrompt.includes('不要重复选中内容'), 'should explicitly forbid repeating the selected content in continuation output');
assert(selectionContinuationPrompt.includes('不要擅自新起“使用建议”'), 'should explicitly discourage drifting into a new subsection like 使用建议');
assert(selectionContinuationPrompt.includes('默认继续同一列表'), 'should explicitly prefer continuing the current list for list-shaped selections');
assert(selectionContinuationPrompt.includes('说明：<一句话说明这次是在当前位置后继续补写>'), 'should include an explicit continuation section template');
assert(selectionContinuationPrompt.includes('原文：\n\n替换为：'), 'should require empty original content for pure insert continuation sections');

const collapsedDeletion = normalizeBlankLinesAfterDeletion(['## 标题 A', '', '', '## 标题 B'], 1);
assert.deepEqual(collapsedDeletion.lines, ['## 标题 A', '', '## 标题 B'], 'should collapse duplicated blank lines left behind by deletions');
assert.equal(collapsedDeletion.focusLine, 2, 'should focus the next content line after collapsing deletion blanks');

const clearedFileDeletion = normalizeBlankLinesAfterDeletion(['', '', ''], 0);
assert.deepEqual(clearedFileDeletion.lines, [], 'should trim blank lines when a deletion leaves the file empty');
assert.equal(clearedFileDeletion.focusLine, 0, 'should keep focusLine stable for empty files');
console.log('markdown-tools regression passed');
