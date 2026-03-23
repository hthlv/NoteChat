export interface BlankLineNormalizationResult {
	lines: string[];
	focusLine: number;
}

export function normalizeBlankLinesAfterDeletion(lines: string[], boundaryIndex: number): BlankLineNormalizationResult {
	const nextLines = [...lines];
	let nextBoundary = clamp(boundaryIndex, 0, nextLines.length);

	while (nextLines.length > 0 && isBlankLine(nextLines[0])) {
		nextLines.shift();
		nextBoundary = Math.max(0, nextBoundary - 1);
	}

	while (nextLines.length > 0 && isBlankLine(nextLines[nextLines.length - 1])) {
		nextLines.pop();
	}

	const runStart = findBlankRunStart(nextLines, nextBoundary);
	const runEnd = findBlankRunEnd(nextLines, nextBoundary);
	if (runEnd - runStart > 1) {
		nextLines.splice(runStart, runEnd - runStart, '');
		nextBoundary = runStart;
	}

	const maxFocusLine = Math.max(nextLines.length - 1, 0);
	let focusLine = Math.min(nextBoundary, maxFocusLine);
	if (nextLines[focusLine] === '' && focusLine + 1 < nextLines.length) {
		focusLine += 1;
	}

	return {
		lines: nextLines,
		focusLine,
	};
}

function findBlankRunStart(lines: string[], boundaryIndex: number): number {
	let index = clamp(boundaryIndex, 0, lines.length);
	while (index > 0 && isBlankLine(lines[index - 1])) {
		index -= 1;
	}
	return index;
}

function findBlankRunEnd(lines: string[], boundaryIndex: number): number {
	let index = clamp(boundaryIndex, 0, lines.length);
	while (index < lines.length && isBlankLine(lines[index])) {
		index += 1;
	}
	return index;
}

function isBlankLine(line: string | undefined): boolean {
	return (line ?? '').trim() === '';
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}
