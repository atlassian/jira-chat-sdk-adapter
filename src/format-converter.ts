import { BaseFormatConverter, parseMarkdown } from "chat";
import type { Content, List, Root } from "mdast";

/**
 * The format converter for Jira, used by `renderFormatted()`.
 *
 * Jira's own format is ADF, which `adf-converter.ts` handles. This converter
 * works with markdown, the text form the Chat SDK passes around:
 *
 * - `toAst()` parses markdown into an mdast tree.
 * - `fromAst()` turns a tree back into markdown.
 * - `extractPlainText()` (from `BaseFormatConverter`) strips the markdown.
 */
export class JiraFormatConverter extends BaseFormatConverter {
	/** Renders an mdast tree as markdown, with blocks separated by a blank line. */
	fromAst(ast: Root): string {
		return this.fromAstWithNodeConverter(ast, (node) => this.nodeToMarkdown(node));
	}

	/** Parses markdown into an mdast tree. */
	toAst(text: string): Root {
		return parseMarkdown(text);
	}

	private nodeToMarkdown(node: Content): string {
		const convert = (child: Content) => this.nodeToMarkdown(child);
		switch (node.type) {
			case "paragraph":
				return this.inlinesToMarkdown(node.children);
			case "heading":
				return `${"#".repeat(node.depth)} ${this.inlinesToMarkdown(node.children)}`;
			case "blockquote":
				// A child block can span several lines, and each needs the marker.
				return node.children
					.map(convert)
					.join("\n\n")
					.split("\n")
					.map((line) => (line ? `> ${line}` : ">"))
					.join("\n");
			case "list":
				return this.renderList(node as List, 0, convert);
			case "code":
				return `\`\`\`${node.lang ?? ""}\n${node.value}\n\`\`\``;
			case "thematicBreak":
				return "---";
			default:
				return this.inlineToMarkdown(node);
		}
	}

	private inlinesToMarkdown(children: Content[]): string {
		return children.map((child) => this.inlineToMarkdown(child)).join("");
	}

	private inlineToMarkdown(node: Content): string {
		switch (node.type) {
			case "text":
				return node.value;
			case "strong":
				return `**${this.inlinesToMarkdown(node.children)}**`;
			case "emphasis":
				return `*${this.inlinesToMarkdown(node.children)}*`;
			case "inlineCode":
				return `\`${node.value}\``;
			case "link":
				return `[${this.inlinesToMarkdown(node.children)}](${node.url})`;
			case "image":
				return `![${node.alt || ""}](${node.url})`;
			case "break":
				return "\n";
			case "delete":
				return `~~${this.inlinesToMarkdown(node.children)}~~`;
			default:
				return this.defaultNodeToText(node, (child) => this.inlineToMarkdown(child));
		}
	}
}
