import { type CardChild, type CardElement, parseMarkdown } from "chat";
import { type AdfRenderOptions, mdastToAdf } from "./adf-converter.js";
import type { AdfDocument, AdfNode } from "./types.js";

/**
 * Renders a Chat SDK card (`Card()`, or `<Card>` in JSX) as an ADF document.
 *
 * Jira comments have no cards or buttons, so a card becomes formatted text:
 *
 * - **Title and subtitle:** a bold paragraph and an italic paragraph.
 * - **Text:** markdown, unless its style is `bold` or `muted`, which renders
 *   it as bold or italic plain text.
 * - **Fields:** one "**Label:** value" paragraph each.
 * - **Links, link buttons and images:** links. Jira needs an upload to show
 *   an image, so the image's alt text links to it.
 * - **Tables:** ADF tables. **Sections:** their children.
 * - **Divider:** a rule.
 * - **Buttons and selects:** left out. They need a callback that a Jira
 *   comment can't make.
 *
 * Text nodes are never empty, because Jira rejects a document that has one.
 */
export function cardToAdf(card: CardElement, options: AdfRenderOptions = {}): AdfDocument {
	const content: AdfNode[] = [];
	if (card.title) content.push(paragraph(textNode(card.title, "strong")));
	if (card.subtitle) content.push(paragraph(textNode(card.subtitle, "em")));
	if (card.imageUrl) content.push(paragraph(linkNode(card.imageUrl, card.imageUrl)));
	for (const child of card.children ?? []) {
		content.push(...childToAdf(child, options));
	}
	return { version: 1, type: "doc", content: content.filter(hasContent) };
}

function childToAdf(child: CardChild, options: AdfRenderOptions): AdfNode[] {
	switch (child.type) {
		case "text":
			if (!child.content?.trim()) return [];
			if (child.style === "bold") return [paragraph(textNode(child.content, "strong"))];
			if (child.style === "muted") return [paragraph(textNode(child.content, "em"))];
			return mdastToAdf(parseMarkdown(child.content), options).content;

		case "fields":
			return child.children.flatMap((field) =>
				field.label || field.value
					? [paragraph(textNode(`${field.label}: `, "strong"), textNode(field.value))]
					: [],
			);

		case "link":
			return [paragraph(linkNode(child.label || child.url, child.url))];

		case "image":
			return child.url ? [paragraph(linkNode(child.alt || child.url, child.url))] : [];

		case "divider":
			return [{ type: "rule" }];

		case "section":
			return child.children.flatMap((c) => childToAdf(c, options));

		case "actions":
			return child.children.flatMap((action) =>
				action.type === "link-button" && action.url
					? [paragraph(linkNode(action.label || action.url, action.url))]
					: [],
			);

		case "table":
			return tableToAdf(child.headers, child.rows);

		default:
			return [];
	}
}

function tableToAdf(headers: string[], rows: string[][]): AdfNode[] {
	if (headers.length === 0 && rows.length === 0) return [];
	const columns = Math.max(headers.length, ...rows.map((row) => row.length));
	const row = (cells: string[], cellType: "tableHeader" | "tableCell"): AdfNode => ({
		type: "tableRow",
		content: Array.from({ length: columns }, (_, i) => ({
			type: cellType,
			content: [paragraph(textNode(cells[i] ?? ""))],
		})),
	});
	return [
		{
			type: "table",
			content: [...(headers.length > 0 ? [row(headers, "tableHeader")] : []), ...rows.map((r) => row(r, "tableCell"))],
		},
	];
}

/** A paragraph of the given inline nodes, leaving out empty ones. */
function paragraph(...inline: Array<AdfNode | undefined>): AdfNode {
	const content = inline.filter((n): n is AdfNode => n !== undefined);
	return content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };
}

function textNode(text: string | undefined, mark?: "strong" | "em"): AdfNode | undefined {
	if (!text) return undefined;
	return mark ? { type: "text", text, marks: [{ type: mark }] } : { type: "text", text };
}

function linkNode(text: string, href: string): AdfNode | undefined {
	if (!text || !href) return undefined;
	return { type: "text", text, marks: [{ type: "link", attrs: { href } }] };
}

/** Leaves out top-level paragraphs that ended up with nothing in them. */
function hasContent(node: AdfNode): boolean {
	return node.type !== "paragraph" || (node.content?.length ?? 0) > 0;
}

/**
 * Renders a card as plain text, for logs or a fallback. A `PostableCard`'s own
 * `fallbackText` isn't needed for Jira: the card itself is rendered.
 */
export function cardToFallbackText(card: CardElement): string {
	const lines: string[] = [];
	if (card.title) lines.push(card.title);
	if (card.subtitle) lines.push(card.subtitle);
	const visit = (child: CardChild): void => {
		switch (child.type) {
			case "text":
				if (child.content) lines.push(child.content);
				return;
			case "fields":
				for (const field of child.children) lines.push(`${field.label}: ${field.value}`);
				return;
			case "link":
				lines.push(`${child.label} (${child.url})`);
				return;
			case "image":
				lines.push(child.alt ? `${child.alt} (${child.url})` : child.url);
				return;
			case "section":
				child.children.forEach(visit);
				return;
			case "actions":
				for (const action of child.children) {
					if (action.type === "link-button") lines.push(`${action.label} (${action.url})`);
				}
				return;
			case "table":
				if (child.headers.length > 0) lines.push(child.headers.join(" | "));
				for (const row of child.rows) lines.push(row.join(" | "));
				return;
			default:
				return;
		}
	};
	(card.children ?? []).forEach(visit);
	return lines.join("\n");
}
