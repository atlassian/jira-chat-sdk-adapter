import type { AdfDocument, AdfMark, AdfNode } from "./types.js";

/**
 * Converts Jira wiki markup to ADF.
 *
 * Jira admin webhooks send comment bodies as REST API v2 wiki-markup strings,
 * not ADF. The adapter normally fetches the comment again through the v3 API
 * to get real ADF. This converter is the fallback when that fetch fails, so a
 * comment's text is never lost.
 *
 * It covers the markup people type in comments: paragraphs, line breaks,
 * headings, bullet and numbered lists (nested), quotes, code and noformat
 * blocks, tables, rules, bold, italic, strikethrough, inline code, links,
 * smart links and mentions. Anything else is kept as plain text.
 *
 * Mentions become ADF mention nodes with only an account ID, because v2
 * bodies don't include display names.
 */
export function wikiToAdf(wiki: string): AdfDocument {
	const lines = wiki.replace(/\r\n?/g, "\n").split("\n");
	return { version: 1, type: "doc", content: parseBlocks(lines) };
}

// --- Blocks ---

const HEADING = /^h([1-6])\.\s+(.*)$/;
const QUOTE_LINE = /^bq\.\s+(.*)$/;
const LIST_ITEM = /^([*#-]+)\s+(.*)$/;
const RULE = /^-{4,}\s*$/;
const BLOCK_START = /^\{(code|noformat|quote)(?::([^}|]*))?(?:\|[^}]*)?\}(.*)$/;

function parseBlocks(lines: string[]): AdfNode[] {
	const blocks: AdfNode[] = [];
	let paragraph: string[] = [];

	const flushParagraph = () => {
		if (paragraph.length > 0) {
			blocks.push(paragraphNode(paragraph));
			paragraph = [];
		}
	};

	let i = 0;
	while (i < lines.length) {
		const line = lines[i] as string;
		const trimmed = line.trim();

		const blockStart = trimmed.match(BLOCK_START);
		if (blockStart) {
			flushParagraph();
			const [, kind, param, rest] = blockStart as unknown as [string, string, string | undefined, string];
			const { body, next } = readUntil(lines, i, rest, `{${kind}}`);
			if (kind === "quote") {
				blocks.push({ type: "blockquote", content: parseBlocks(body) });
			} else {
				const attrs = kind === "code" && param?.trim() ? { language: param.trim() } : undefined;
				const text = body.join("\n").replace(/^\n+|\n+$/g, "");
				blocks.push({
					type: "codeBlock",
					...(attrs ? { attrs } : {}),
					content: text ? [{ type: "text", text }] : [],
				});
			}
			i = next;
			continue;
		}

		if (!trimmed) {
			flushParagraph();
			i += 1;
			continue;
		}

		const heading = trimmed.match(HEADING);
		if (heading) {
			flushParagraph();
			blocks.push({
				type: "heading",
				attrs: { level: Number(heading[1]) },
				content: parseInline(heading[2] as string),
			});
			i += 1;
			continue;
		}

		const quote = trimmed.match(QUOTE_LINE);
		if (quote) {
			flushParagraph();
			blocks.push({ type: "blockquote", content: [paragraphNode([quote[1] as string])] });
			i += 1;
			continue;
		}

		if (RULE.test(trimmed)) {
			flushParagraph();
			blocks.push({ type: "rule" });
			i += 1;
			continue;
		}

		if (LIST_ITEM.test(trimmed)) {
			flushParagraph();
			const items: Array<{ markers: string; text: string }> = [];
			while (i < lines.length) {
				const item = (lines[i] as string).trim().match(LIST_ITEM);
				if (!item || RULE.test((lines[i] as string).trim())) break;
				items.push({ markers: item[1] as string, text: item[2] as string });
				i += 1;
			}
			blocks.push(...buildLists(items));
			continue;
		}

		if (trimmed.startsWith("|")) {
			flushParagraph();
			const rows: string[] = [];
			while (i < lines.length && (lines[i] as string).trim().startsWith("|")) {
				rows.push((lines[i] as string).trim());
				i += 1;
			}
			blocks.push(tableNode(rows));
			continue;
		}

		paragraph.push(line);
		i += 1;
	}

	flushParagraph();
	return blocks;
}

/**
 * Reads lines until `end` appears, starting with the text after the opening
 * tag on line `start`. Handles a block that opens and closes on one line.
 */
function readUntil(
	lines: string[],
	start: number,
	firstLineRest: string,
	end: string,
): { body: string[]; next: number } {
	const sameLine = firstLineRest.indexOf(end);
	if (sameLine >= 0) {
		return { body: [firstLineRest.slice(0, sameLine)], next: start + 1 };
	}
	const body: string[] = firstLineRest ? [firstLineRest] : [];
	let i = start + 1;
	while (i < lines.length) {
		const line = lines[i] as string;
		const at = line.indexOf(end);
		if (at >= 0) {
			const before = line.slice(0, at);
			if (before.trim()) body.push(before);
			return { body, next: i + 1 };
		}
		body.push(line);
		i += 1;
	}
	// No closing tag: treat the rest of the comment as the block.
	return { body, next: i };
}

function paragraphNode(lines: string[]): AdfNode {
	const content: AdfNode[] = [];
	lines.forEach((line, index) => {
		if (index > 0) content.push({ type: "hardBreak" });
		content.push(...parseInline(line.trimEnd()));
	});
	return { type: "paragraph", content };
}

/**
 * Builds nested ADF lists from wiki list lines. Each marker character sets
 * the type at its depth: `*` or `-` is a bullet, `#` is a number. So `#*`
 * is a bullet item inside a numbered list.
 */
function buildLists(items: Array<{ markers: string; text: string }>): AdfNode[] {
	const roots: AdfNode[] = [];
	// stack[level] is the open list at that level (0 is the outermost).
	const stack: AdfNode[] = [];

	const listType = (marker: string | undefined) =>
		marker === "#" ? "orderedList" : "bulletList";

	const attach = (list: AdfNode, level: number) => {
		const parent = stack[level - 1];
		if (!parent) {
			roots.push(list);
			return;
		}
		let item = parent.content?.at(-1);
		if (!item) {
			item = { type: "listItem", content: [] };
			parent.content?.push(item);
		}
		item.content?.push(list);
	};

	for (const { markers, text } of items) {
		const depth = markers.length;
		stack.length = Math.min(stack.length, depth);

		for (let level = stack.length; level < depth; level++) {
			const list: AdfNode = { type: listType(markers[level]), content: [] };
			attach(list, level);
			stack.push(list);
		}

		const level = depth - 1;
		const type = listType(markers[level]);
		if (stack[level]?.type !== type) {
			// The list type changed at this level: start a new list.
			const list: AdfNode = { type, content: [] };
			attach(list, level);
			stack[level] = list;
		}

		stack[level]?.content?.push({
			type: "listItem",
			content: [{ type: "paragraph", content: parseInline(text) }],
		});
	}

	return roots;
}

function tableNode(rows: string[]): AdfNode {
	return {
		type: "table",
		content: rows.map((row) => {
			const isHeader = row.startsWith("||");
			const cells = splitCells(row.replace(/^\|\|?/, "").replace(/\|\|?\s*$/, ""));
			return {
				type: "tableRow",
				content: cells.map((cell) => ({
					type: isHeader ? "tableHeader" : "tableCell",
					content: [{ type: "paragraph", content: parseInline(cell.trim()) }],
				})),
			};
		}),
	};
}

/** Splits a table row on `|` and `||`, but not on the `|` inside `[text|url]`. */
function splitCells(row: string): string[] {
	const cells = [""];
	for (const [token] of row.matchAll(/\[[^[\]]*\]|\|\|?|[^[|]+|\[/g)) {
		if (token === "|" || token === "||") cells.push("");
		else cells[cells.length - 1] += token;
	}
	return cells;
}

// --- Inline ---

const INLINE = new RegExp(
	[
		String.raw`\[~accountid:([^\]]+)\]`, // 1: mention by account ID
		String.raw`\[~([^\]|]+)\]`, // 2: legacy mention by username
		String.raw`\[([^\]|]*)\|((?:https?|mailto):[^\]|]+)(?:\|[^\]]*)?\]`, // 3,4: [text|url] or [text|url|smart-link]
		String.raw`\[((?:https?|mailto):[^\]|]+)\]`, // 5: [url]
		String.raw`\{\{(.+?)\}\}`, // 6: {{monospace}}
		String.raw`\{color(?::[^}]*)?\}`, // color tags: dropped
		String.raw`\\\\`, // forced line break
		String.raw`\\([\\*_\-{}\[\]|~^+?#])`, // 7: escaped character
		String.raw`(?<![\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])`, // 8: *bold*
		String.raw`(?<![\w_])_(?=\S)(.+?)(?<=\S)_(?![\w_])`, // 9: _italic_
		String.raw`(?<![\w-])-(?=\S)(.+?)(?<=\S)-(?![\w-])`, // 10: -strike-
	].join("|"),
	"g",
);

function parseInline(text: string): AdfNode[] {
	const nodes: AdfNode[] = [];
	let last = 0;

	const pushText = (value: string, marks?: AdfMark[]) => {
		if (!value) return;
		const prev = nodes.at(-1);
		if (prev?.type === "text" && !prev.marks && !marks) {
			prev.text = `${prev.text ?? ""}${value}`;
			return;
		}
		nodes.push(marks ? { type: "text", text: value, marks } : { type: "text", text: value });
	};

	for (const match of text.matchAll(INLINE)) {
		const index = match.index ?? 0;
		pushText(text.slice(last, index));
		last = index + match[0].length;

		const [whole, accountId, username, linkText, linkUrl, bareUrl, mono, escaped, bold, italic, strike] = match;

		if (accountId !== undefined) {
			nodes.push({ type: "mention", attrs: { id: accountId.trim() } });
		} else if (username !== undefined) {
			nodes.push({ type: "mention", attrs: { id: username.trim() } });
		} else if (linkUrl !== undefined) {
			pushText(linkText?.trim() || linkUrl, [{ type: "link", attrs: { href: linkUrl } }]);
		} else if (bareUrl !== undefined) {
			pushText(bareUrl, [{ type: "link", attrs: { href: bareUrl } }]);
		} else if (mono !== undefined) {
			pushText(mono, [{ type: "code" }]);
		} else if (escaped !== undefined) {
			pushText(escaped);
		} else if (bold !== undefined) {
			nodes.push(...withMark(parseInline(bold), { type: "strong" }));
		} else if (italic !== undefined) {
			nodes.push(...withMark(parseInline(italic), { type: "em" }));
		} else if (strike !== undefined) {
			nodes.push(...withMark(parseInline(strike), { type: "strike" }));
		} else if (whole === "\\\\") {
			nodes.push({ type: "hardBreak" });
		}
		// {color} tags fall through and are dropped.
	}

	pushText(text.slice(last));
	return nodes;
}

/** Adds a mark to every text node; other nodes (mentions, breaks) are kept. */
function withMark(nodes: AdfNode[], mark: AdfMark): AdfNode[] {
	return nodes.map((node) =>
		node.type === "text" ? { ...node, marks: [...(node.marks ?? []), mark] } : node,
	);
}
