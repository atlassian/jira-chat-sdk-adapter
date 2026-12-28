/**
 * Bidirectional conversion between Atlassian Document Format (ADF) and mdast.
 *
 * ADF is a JSON tree: doc > block nodes > inline nodes/text with marks.
 * mdast is the Chat SDK's AST format (unified/remark).
 * The two are structurally similar, making conversion straightforward.
 */

import type { Content, Root, RootContent } from "mdast";
import type { AdfDocument, AdfMark, AdfNode } from "./types.js";

// mdast's strict type hierarchy makes some conversions fiddly.
// We use type assertions where the runtime values are correct
// but the static types don't capture the dynamic ADF → mdast mapping.
type AnyMdastChildren = Content[];

// --- ADF → mdast ---

/**
 * Convert an ADF document to an mdast AST.
 */
export function adfToMdast(adf: AdfDocument): Root {
	if (!adf.content) {
		return { type: "root", children: [] };
	}
	return { type: "root", children: adfBlocksToMdast(adf.content) };
}

/** Blocks that only group other blocks. Their contents are read one by one. */
const CONTAINER_BLOCKS = new Set(["expand", "nestedExpand", "layoutSection", "layoutColumn"]);

function adfBlocksToMdast(nodes: AdfNode[]): RootContent[] {
	return nodes.flatMap((node) => {
		if (CONTAINER_BLOCKS.has(node.type)) return adfBlocksToMdast(node.content ?? []);
		const block = adfBlockToMdast(node);
		return block ? [block] : [];
	});
}

/** A task or decision list. A nested task list belongs to the item before it. */
function adfTaskListToMdast(node: AdfNode): RootContent {
	const items: Array<{ type: "listItem"; spread: boolean; checked?: boolean; children: RootContent[] }> = [];
	for (const child of node.content ?? []) {
		if (child.type === "taskList") {
			const nested = adfTaskListToMdast(child);
			const previous = items.at(-1);
			if (previous) previous.children.push(nested);
			else items.push({ type: "listItem", spread: false, children: [nested] });
			continue;
		}
		items.push({
			type: "listItem",
			spread: false,
			...(child.type === "taskItem" ? { checked: child.attrs?.state === "DONE" } : {}),
			children: [
				{ type: "paragraph", children: adfInlinesToMdast(child.content) } as unknown as RootContent,
			],
		});
	}
	return { type: "list", ordered: false, spread: false, children: items } as unknown as RootContent;
}

function adfBlockToMdast(node: AdfNode): RootContent | null {
	switch (node.type) {
		case "paragraph":
			return {
				type: "paragraph",
				children: adfInlinesToMdast(node.content) as AnyMdastChildren,
			} as unknown as RootContent;

		case "heading": {
			const level = (node.attrs?.level as number) || 1;
			return {
				type: "heading",
				depth: Math.min(Math.max(level, 1), 6) as 1 | 2 | 3 | 4 | 5 | 6,
				children: adfInlinesToMdast(node.content) as AnyMdastChildren,
			} as unknown as RootContent;
		}

		case "bulletList":
			return {
				type: "list",
				ordered: false,
				spread: false,
				children: (node.content || []).map((item) => ({
					type: "listItem" as const,
					spread: false,
					children: adfBlocksToMdast(item.content || []),
				})),
			} as unknown as RootContent;

		case "orderedList":
			return {
				type: "list",
				ordered: true,
				start: (node.attrs?.order as number) ?? 1,
				spread: false,
				children: (node.content || []).map((item) => ({
					type: "listItem" as const,
					spread: false,
					children: adfBlocksToMdast(item.content || []),
				})),
			} as unknown as RootContent;

		case "blockquote":
			return {
				type: "blockquote",
				children: adfBlocksToMdast(node.content || []),
			} as unknown as RootContent;

		case "codeBlock":
			return {
				type: "code",
				lang: (node.attrs?.language as string) || null,
				value: extractText(node),
			};

		case "rule":
			return { type: "thematicBreak" };

		case "taskList":
		case "decisionList":
			return adfTaskListToMdast(node);

		case "panel":
			// Render as blockquote with panel type prefix
			return {
				type: "blockquote",
				children: adfBlocksToMdast(node.content || []),
			} as unknown as RootContent;

		case "table":
			return adfTableToMdast(node);

		case "blockCard":
		case "embedCard": {
			const url = cardUrl(node);
			return url
				? { type: "paragraph", children: [{ type: "link", url, children: [{ type: "text", value: url }] }] }
				: null;
		}

		default:
			// Unknown block type — try to extract text as a paragraph
			if (node.content) {
				const text = extractText(node);
				if (text) {
					return {
						type: "paragraph",
						children: [{ type: "text", value: text }],
					};
				}
			}
			return null;
	}
}

function isoDate(timestamp: unknown): string {
	const date = new Date(Number(timestamp));
	return timestamp != null && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : "";
}

/**
 * A smart link's URL. Jira's editor turns a typed issue key (`KAN-15`) or a
 * pasted URL into a smart link: an `inlineCard`, or a `blockCard` or
 * `embedCard` on its own line. It holds only the URL, in `attrs.url`, or in
 * `attrs.data.url` for a card stored with its data. There's no text node.
 */
function cardUrl(node: AdfNode): string {
	const attrs = node.attrs as { url?: unknown; data?: { url?: unknown } } | undefined;
	const url = attrs?.url ?? attrs?.data?.url;
	return typeof url === "string" ? url : "";
}

/** A status lozenge as text: `[DONE]`. */
function statusLabel(node: AdfNode): string {
	return `[${(node.attrs?.text as string) || "status"}]`;
}

function adfInlinesToMdast(nodes?: AdfNode[]): Content[] {
	if (!nodes) return [];
	const result: Content[] = [];

	for (const node of nodes) {
		switch (node.type) {
			case "text": {
				const textValue = node.text || "";
				if (!node.marks || node.marks.length === 0) {
					result.push({ type: "text", value: textValue });
				} else {
					result.push(wrapWithMarks(textValue, node.marks));
				}
				break;
			}

			case "hardBreak":
				result.push({ type: "break" });
				break;

			case "mention":
				result.push({ type: "text", value: mentionLabel(node) });
				break;

			case "emoji":
				result.push({
					type: "text",
					value: `:${(node.attrs?.shortName as string) || "emoji"}:`,
				});
				break;

			case "inlineCard": {
				const url = cardUrl(node);
				if (url) result.push({ type: "link", url, children: [{ type: "text", value: url }] });
				break;
			}

			case "date":
				result.push({
					type: "text",
					// An ISO date (2026-12-02), so the text doesn't depend on the server's locale.
					value: isoDate(node.attrs?.timestamp),
				});
				break;

			case "status":
				result.push({
					type: "text",
					value: statusLabel(node),
				});
				break;

			default:
				if (node.text) {
					result.push({ type: "text", value: node.text });
				}
				break;
		}
	}

	return result;
}

function wrapWithMarks(text: string, marks: AdfMark[]): Content {
	let node: Content = { type: "text", value: text };

	for (const mark of marks) {
		switch (mark.type) {
			case "strong":
				node = { type: "strong", children: [node] };
				break;
			case "em":
				node = { type: "emphasis", children: [node] };
				break;
			case "code":
				node = { type: "inlineCode", value: text };
				break;
			case "strike":
				node = { type: "delete", children: [node] };
				break;
			case "link":
				node = {
					type: "link",
					url: (mark.attrs?.href as string) || "",
					children: [node],
				};
				break;
			// underline, textColor, subsup — no mdast equivalent, pass through
		}
	}

	return node;
}

function adfTableToMdast(node: AdfNode): RootContent | null {
	if (!node.content) return null;

	const rows = node.content
		.filter((r) => r.type === "tableRow")
		.map((row) => ({
			type: "tableRow" as const,
			children: (row.content || [])
				.filter(
					(c) =>
						c.type === "tableCell" ||
						c.type === "tableHeader",
				)
				.map((cell) => ({
					type: "tableCell" as const,
					children: adfCellToMdast(cell.content),
				})),
		}));

	if (rows.length === 0) return null;

	return {
		type: "table",
		align: null,
		children: rows,
	} as unknown as RootContent;
}

/**
 * A table cell's blocks as one line: mdast cells only hold inline content, so
 * paragraphs, list items and the like are separated by a space.
 */
function adfCellToMdast(blocks: AdfNode[] = []): Content[] {
	return blocks.reduce<Content[]>((inlines, block) => {
		let next: Content[];
		if (["paragraph", "heading", "taskItem", "decisionItem"].includes(block.type)) {
			next = adfInlinesToMdast(block.content);
		} else if (block.type === "codeBlock") {
			const value = extractText(block);
			next = value ? [{ type: "inlineCode", value }] : [];
		} else if (block.type === "blockCard" || block.type === "embedCard") {
			next = adfInlinesToMdast([{ ...block, type: "inlineCard" }]);
		} else {
			next = adfCellToMdast(block.content);
		}
		if (next.length === 0) return inlines;
		return inlines.length > 0 ? [...inlines, { type: "text", value: " " }, ...next] : next;
	}, []);
}

// --- ADF → plain text ---

/**
 * Extract plain text from an ADF document.
 */
export function adfToPlainText(adf: AdfDocument): string {
	if (!adf.content) return "";
	return adf.content.map(extractBlockText).filter(Boolean).join("\n\n");
}

function extractBlockText(node: AdfNode): string {
	switch (node.type) {
		case "paragraph":
		case "heading":
			return extractText(node);
		case "bulletList":
		case "orderedList":
			return (node.content || [])
				.map((item, i) => {
					const start = (node.attrs?.order as number) ?? 1;
					const prefix = node.type === "orderedList" ? `${start + i}. ` : "- ";
					return `${prefix}${joinBlocks(item.content, "\n").replace(/\n/g, "\n  ")}`;
				})
				.join("\n");
		case "blockquote":
			return (node.content || [])
				.map(extractBlockText)
				.map((line) => `> ${line}`)
				.join("\n");
		case "codeBlock":
			return extractText(node);
		case "rule":
			return "---";
		case "taskList":
		case "decisionList":
			return (node.content || [])
				.map((item) =>
					item.type === "taskList"
						? `  ${extractBlockText(item).replace(/\n/g, "\n  ")}`
						: `- ${extractText(item)}`,
				)
				.join("\n");
		case "table":
			return (node.content || [])
				.map((row) =>
					(row.content || []).map((cell) => joinBlocks(cell.content, " ").replace(/\n\s*/g, " ")).join(" | "),
				)
				.join("\n");
		case "expand":
		case "nestedExpand":
		case "layoutSection":
		case "layoutColumn":
			return joinBlocks(node.content, "\n");
		default:
			return extractText(node);
	}
}

function joinBlocks(nodes: AdfNode[] = [], separator: string): string {
	return nodes.map(extractBlockText).filter(Boolean).join(separator);
}

/**
 * The text for a mention node: `@` plus its display text, or its account ID
 * when there's no display text (mentions converted from wiki markup).
 * Jira stores the display text with a leading `@` ("@Alice"), so it isn't
 * added twice.
 */
function mentionLabel(node: AdfNode): string {
	const label =
		(node.attrs?.text as string | undefined)?.trim() ||
		(node.attrs?.id as string | undefined)?.trim() ||
		"unknown";
	return label.startsWith("@") ? label : `@${label}`;
}

function extractText(node: AdfNode): string {
	if (node.text) return node.text;
	if (node.type === "hardBreak") return "\n";
	if (node.type === "mention") return mentionLabel(node);
	if (node.type === "emoji")
		return `:${(node.attrs?.shortName as string) || ""}:`;
	// Nodes without text of their own, so they'd otherwise read as nothing.
	// They read the same as in the markdown (adfInlinesToMdast).
	if (node.type === "inlineCard" || node.type === "blockCard" || node.type === "embedCard") return cardUrl(node);
	if (node.type === "status") return statusLabel(node);
	if (node.type === "date") return isoDate(node.attrs?.timestamp);
	if (!node.content) return "";
	return node.content.map(extractText).join("");
}

// --- mdast → ADF ---

/**
 * Convert an mdast AST to an ADF document.
 */
export function mdastToAdf(ast: Root, options: AdfRenderOptions = {}): AdfDocument {
	const content = ast.children
		.map((node) => mdastBlockToAdf(node, options))
		.filter((n): n is AdfNode => n !== null);
	return { version: 1, type: "doc", content };
}

function mdastBlockToAdf(node: RootContent, options: AdfRenderOptions): AdfNode | null {
	switch (node.type) {
		case "paragraph":
			return {
				type: "paragraph",
				content: mdastInlinesToAdf(node.children, options),
			};

		case "heading":
			return {
				type: "heading",
				attrs: { level: node.depth },
				content: mdastInlinesToAdf(node.children, options),
			};

		case "list":
			return {
				type: node.ordered ? "orderedList" : "bulletList",
				...(node.ordered && node.start != null
					? { attrs: { order: node.start } }
					: {}),
				content: node.children.map((item) => {
					const content = fitBlocks(
						item.children
							.map((c) => mdastBlockToAdf(c as RootContent, options))
							.filter((n): n is AdfNode => n !== null),
						LIST_ITEM_BLOCKS,
					);
					// A list item needs at least one block.
					return { type: "listItem", content: content.length > 0 ? content : [{ type: "paragraph" }] };
				}),
			};

		case "blockquote": {
			const content = fitBlocks(
				node.children.map((c) => mdastBlockToAdf(c, options)).filter((n): n is AdfNode => n !== null),
				QUOTE_BLOCKS,
			);
			return { type: "blockquote", content: content.length > 0 ? content : [{ type: "paragraph" }] };
		}

		case "code":
			return {
				type: "codeBlock",
				...(node.lang ? { attrs: { language: node.lang } } : {}),
				// Jira rejects an empty text node, so an empty block has no content.
				...(node.value ? { content: [{ type: "text", text: node.value }] } : {}),
			};

		case "thematicBreak":
			return { type: "rule" };

		case "table":
			return mdastTableToAdf(node, options);

		default:
			// Try to handle as inline content in a paragraph
			if ("children" in node && Array.isArray(node.children)) {
				return {
					type: "paragraph",
					content: mdastInlinesToAdf(node.children as Content[], options),
				};
			}
			if ("value" in node && typeof node.value === "string") {
				return {
					type: "paragraph",
					content: [{ type: "text", text: node.value }],
				};
			}
			return null;
	}
}

function mdastInlinesToAdf(nodes: Content[], options: AdfRenderOptions): AdfNode[] {
	const result: AdfNode[] = [];

	for (const node of nodes) {
		switch (node.type) {
			case "text":
				result.push(...textWithMentionsToAdf(node.value, options));
				break;

			case "strong":
				for (const adfNode of mdastInlinesToAdf(node.children, options)) {
					result.push(addMark(adfNode, { type: "strong" }));
				}
				break;

			case "emphasis":
				for (const adfNode of mdastInlinesToAdf(node.children, options)) {
					result.push(addMark(adfNode, { type: "em" }));
				}
				break;

			case "delete":
				for (const adfNode of mdastInlinesToAdf(node.children, options)) {
					result.push(addMark(adfNode, { type: "strike" }));
				}
				break;

			case "inlineCode":
				result.push({
					type: "text",
					text: node.value,
					marks: [{ type: "code" }],
				});
				break;

			case "link":
				for (const adfNode of mdastInlinesToAdf(node.children, options)) {
					result.push(
						addMark(adfNode, {
							type: "link",
							attrs: { href: node.url },
						}),
					);
				}
				break;

			case "image":
				// Render as link text since ADF media requires upload
				result.push({
					type: "text",
					text: node.alt || node.url,
					marks: [
						{
							type: "link",
							attrs: { href: node.url },
						},
					],
				});
				break;

			case "break":
				result.push({ type: "hardBreak" });
				break;

			default:
				if ("value" in node && typeof node.value === "string") {
					result.push({ type: "text", text: node.value });
				} else if (
					"children" in node &&
					Array.isArray(node.children)
				) {
					result.push(
						...mdastInlinesToAdf(node.children as Content[], options),
					);
				}
				break;
		}
	}

	return result;
}

function addMark(node: AdfNode, mark: AdfMark): AdfNode {
	// Only text takes marks in ADF; mentions and breaks stay as they are.
	if (node.type !== "text") return node;
	// Code only combines with a link, so **`code`** stays plain code.
	if (mark.type !== "link" && node.marks?.some((m) => m.type === "code")) return node;
	return {
		...node,
		marks: [...(node.marks || []), mark],
	};
}

/** Blocks ADF allows in a quote. */
const QUOTE_BLOCKS = new Set(["paragraph", "bulletList", "orderedList", "codeBlock"]);
/** Blocks ADF allows in a list item. */
const LIST_ITEM_BLOCKS = new Set([...QUOTE_BLOCKS, "taskList"]);

/**
 * Fits blocks into a container that only allows some types, as ADF requires
 * for quotes and list items. Jira refuses the whole comment otherwise.
 *
 * - A heading becomes a bold paragraph.
 * - A quote is flattened into its blocks.
 * - A table becomes one paragraph per row, with cells separated by " | ".
 * - A rule, or anything else that doesn't fit, is left out.
 */
function fitBlocks(nodes: AdfNode[], allowed: Set<string>): AdfNode[] {
	return nodes.flatMap((node): AdfNode[] => {
		if (allowed.has(node.type)) return [node];
		switch (node.type) {
			case "heading":
				return [{ type: "paragraph", content: (node.content ?? []).map((n) => addMark(n, { type: "strong" })) }];
			case "blockquote":
				return fitBlocks(node.content ?? [], allowed);
			case "table":
				return (node.content ?? []).map((row) => ({
					type: "paragraph",
					content: (row.content ?? []).flatMap((cell, i) => [
						...(i > 0 ? [{ type: "text", text: " | " }] : []),
						...(cell.content ?? []).flatMap((block) => block.content ?? []),
					]),
				}));
			default:
				return [];
		}
	});
}

function mdastTableToAdf(
	node: RootContent & { children: Array<{ children: Array<{ children: Content[] }> }> },
	options: AdfRenderOptions,
): AdfNode {
	const rows = node.children.map((row, rowIdx) => ({
		type: rowIdx === 0 ? "tableRow" : "tableRow",
		content: row.children.map((cell) => ({
			type: rowIdx === 0 ? "tableHeader" : "tableCell",
			content: [
				{
					type: "paragraph",
					content: mdastInlinesToAdf(cell.children, options),
				},
			],
		})),
	}));

	return { type: "table", content: rows };
}

// --- Convenience: plain text → ADF ---

/**
 * Wrap a plain text string in a simple ADF document. `<@accountId>` becomes a
 * mention, as in markdown.
 */
export function textToAdf(text: string, options: AdfRenderOptions = {}): AdfDocument {
	const paragraphs = text.split(/\n\n+/).filter((p) => p.trim());
	return {
		version: 1,
		type: "doc",
		content: paragraphs.map((p) => ({
			type: "paragraph",
			content: textWithMentionsToAdf(p.trim(), options),
		})),
	};
}

// --- Outbound mentions ---

/** Options for converting outgoing messages to ADF. */
export interface AdfRenderOptions {
	/**
	 * Looks up a display name for a mention written without one. Jira shows a
	 * mention by its account ID either way; the name is what's stored as text.
	 */
	mentionName?: (accountId: string) => string | undefined;
	/** Set to false to keep `<@...>` as literal text. Default true. */
	mentions?: boolean;
}

/**
 * Outbound mention syntax, as returned by the Chat SDK's
 * `thread.mentionUser(id)`: `<@accountId>`, or `<@accountId|Display Name>`.
 */
const MENTION_SYNTAX = /<@([A-Za-z0-9][A-Za-z0-9:_-]*)(?:\|([^<>|]+))?>/g;

/**
 * Splits text into text nodes and ADF mention nodes for each
 * `<@accountId>`. The mention text is "@Name" when a name is given or known.
 */
export function textWithMentionsToAdf(text: string, options: AdfRenderOptions = {}): AdfNode[] {
	if (options.mentions === false) return text ? [{ type: "text", text }] : [];
	const nodes: AdfNode[] = [];
	let last = 0;
	for (const match of text.matchAll(MENTION_SYNTAX)) {
		const index = match.index ?? 0;
		if (index > last) nodes.push({ type: "text", text: text.slice(last, index) });
		const id = match[1] as string;
		const name = match[2]?.trim() || options.mentionName?.(id)?.trim();
		nodes.push({
			type: "mention",
			attrs: name ? { id, text: name.startsWith("@") ? name : `@${name}` } : { id },
		});
		last = index + match[0].length;
	}
	if (last < text.length) nodes.push({ type: "text", text: text.slice(last) });
	return nodes;
}
