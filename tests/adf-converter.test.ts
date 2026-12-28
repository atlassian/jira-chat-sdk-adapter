import { describe, expect, it, vi } from "vitest";
import { parseMarkdown, stringifyMarkdown, toPlainText } from "chat";
import {
	adfToMdast,
	adfToPlainText,
	mdastToAdf,
	textToAdf,
} from "../src/adf-converter.js";
import type { AdfDocument } from "../src/types.js";
import type { Root } from "mdast";
import adfRich from "./fixtures/adf-rich.json";

describe("adfToPlainText", () => {
	it("extracts text from a simple paragraph", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [{ type: "text", text: "Hello world" }],
				},
			],
		};
		expect(adfToPlainText(adf)).toBe("Hello world");
	});

	it("extracts text from multiple paragraphs", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [{ type: "text", text: "First" }],
				},
				{
					type: "paragraph",
					content: [{ type: "text", text: "Second" }],
				},
			],
		};
		expect(adfToPlainText(adf)).toBe("First\n\nSecond");
	});

	it("extracts text from bold/italic nodes", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [
						{ type: "text", text: "bold", marks: [{ type: "strong" }] },
						{ type: "text", text: " text" },
					],
				},
			],
		};
		expect(adfToPlainText(adf)).toBe("bold text");
	});

	it("extracts text from lists", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "bulletList",
					content: [
						{
							type: "listItem",
							content: [
								{
									type: "paragraph",
									content: [{ type: "text", text: "Item A" }],
								},
							],
						},
						{
							type: "listItem",
							content: [
								{
									type: "paragraph",
									content: [{ type: "text", text: "Item B" }],
								},
							],
						},
					],
				},
			],
		};
		const result = adfToPlainText(adf);
		expect(result).toContain("- Item A");
		expect(result).toContain("- Item B");
	});

	it("extracts text from mentions", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [
						{ type: "mention", attrs: { text: "Alice", id: "123" } },
						{ type: "text", text: " said hi" },
					],
				},
			],
		};
		expect(adfToPlainText(adf)).toBe("@Alice said hi");
	});

	it("extracts text from the rich fixture", () => {
		const text = adfToPlainText(adfRich as AdfDocument);
		expect(text).toContain("Summary");
		expect(text).toContain("bold");
		expect(text).toContain("First item");
		expect(text).toContain("const x = 1;");
		expect(text).toContain("@Alice");
	});

	it("handles empty document", () => {
		const adf: AdfDocument = { version: 1, type: "doc", content: [] };
		expect(adfToPlainText(adf)).toBe("");
	});
});

describe("adfToMdast", () => {
	it("converts a paragraph", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [{ type: "text", text: "Hello" }],
				},
			],
		};
		const ast = adfToMdast(adf);
		expect(ast.type).toBe("root");
		expect(ast.children[0]!.type).toBe("paragraph");
	});

	it("converts headings with correct depth", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "heading",
					attrs: { level: 3 },
					content: [{ type: "text", text: "Title" }],
				},
			],
		};
		const ast = adfToMdast(adf);
		const heading = ast.children[0] as { type: string; depth: number };
		expect(heading.type).toBe("heading");
		expect(heading.depth).toBe(3);
	});

	it("converts bold marks to strong", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [
						{ type: "text", text: "bold", marks: [{ type: "strong" }] },
					],
				},
			],
		};
		const ast = adfToMdast(adf);
		const para = ast.children[0] as { children: Array<{ type: string }> };
		expect(para.children[0]!.type).toBe("strong");
	});

	it("converts link marks", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [
						{
							type: "text",
							text: "click",
							marks: [{ type: "link", attrs: { href: "https://example.com" } }],
						},
					],
				},
			],
		};
		const ast = adfToMdast(adf);
		const para = ast.children[0] as {
			children: Array<{ type: string; url?: string }>;
		};
		expect(para.children[0]!.type).toBe("link");
		expect(para.children[0]!.url).toBe("https://example.com");
	});

	it("converts code blocks", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "codeBlock",
					attrs: { language: "js" },
					content: [{ type: "text", text: "const x = 1;" }],
				},
			],
		};
		const ast = adfToMdast(adf);
		const code = ast.children[0] as {
			type: string;
			lang: string;
			value: string;
		};
		expect(code.type).toBe("code");
		expect(code.lang).toBe("js");
		expect(code.value).toBe("const x = 1;");
	});

	it("converts bullet lists", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "bulletList",
					content: [
						{
							type: "listItem",
							content: [
								{
									type: "paragraph",
									content: [{ type: "text", text: "Item" }],
								},
							],
						},
					],
				},
			],
		};
		const ast = adfToMdast(adf);
		const list = ast.children[0] as { type: string; ordered: boolean };
		expect(list.type).toBe("list");
		expect(list.ordered).toBe(false);
	});

	it("converts thematic breaks", () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [{ type: "rule" }],
		};
		const ast = adfToMdast(adf);
		expect(ast.children[0]!.type).toBe("thematicBreak");
	});

	it("handles the rich fixture", () => {
		const ast = adfToMdast(adfRich as AdfDocument);
		expect(ast.children.length).toBeGreaterThan(0);
		const types = ast.children.map((c) => c.type);
		expect(types).toContain("heading");
		expect(types).toContain("paragraph");
		expect(types).toContain("list");
		expect(types).toContain("code");
		expect(types).toContain("blockquote");
		expect(types).toContain("thematicBreak");
	});
});

describe("mdastToAdf", () => {
	it("converts a paragraph", () => {
		const ast: Root = {
			type: "root",
			children: [
				{
					type: "paragraph",
					children: [{ type: "text", value: "Hello" }],
				},
			],
		};
		const adf = mdastToAdf(ast);
		expect(adf.version).toBe(1);
		expect(adf.type).toBe("doc");
		expect(adf.content[0]!.type).toBe("paragraph");
		expect(adf.content[0]!.content![0]!.text).toBe("Hello");
	});

	it("converts strong to bold mark", () => {
		const ast: Root = {
			type: "root",
			children: [
				{
					type: "paragraph",
					children: [
						{
							type: "strong",
							children: [{ type: "text", value: "bold" }],
						},
					],
				},
			],
		};
		const adf = mdastToAdf(ast);
		const textNode = adf.content[0]!.content![0]!;
		expect(textNode.text).toBe("bold");
		expect(textNode.marks).toContainEqual({ type: "strong" });
	});

	it("converts links to link marks", () => {
		const ast: Root = {
			type: "root",
			children: [
				{
					type: "paragraph",
					children: [
						{
							type: "link",
							url: "https://example.com",
							children: [{ type: "text", value: "click" }],
						},
					],
				},
			],
		};
		const adf = mdastToAdf(ast);
		const textNode = adf.content[0]!.content![0]!;
		expect(textNode.text).toBe("click");
		expect(textNode.marks).toContainEqual({
			type: "link",
			attrs: { href: "https://example.com" },
		});
	});

	it("converts code blocks", () => {
		const ast: Root = {
			type: "root",
			children: [
				{ type: "code", lang: "ts", value: "const x = 1;" },
			],
		};
		const adf = mdastToAdf(ast);
		expect(adf.content[0]!.type).toBe("codeBlock");
		expect(adf.content[0]!.attrs?.language).toBe("ts");
	});

	it("converts headings", () => {
		const ast: Root = {
			type: "root",
			children: [
				{
					type: "heading",
					depth: 2,
					children: [{ type: "text", value: "Title" }],
				},
			],
		};
		const adf = mdastToAdf(ast);
		expect(adf.content[0]!.type).toBe("heading");
		expect(adf.content[0]!.attrs?.level).toBe(2);
	});

	it("converts bullet lists", () => {
		const ast: Root = {
			type: "root",
			children: [
				{
					type: "list",
					ordered: false,
					spread: false,
					children: [
						{
							type: "listItem",
							spread: false,
							children: [
								{
									type: "paragraph",
									children: [{ type: "text", value: "Item" }],
								},
							],
						},
					],
				},
			],
		};
		const adf = mdastToAdf(ast);
		expect(adf.content[0]!.type).toBe("bulletList");
	});

	it("roundtrips simple content through ADF", () => {
		const ast: Root = {
			type: "root",
			children: [
				{
					type: "paragraph",
					children: [{ type: "text", value: "Hello world" }],
				},
			],
		};
		const adf = mdastToAdf(ast);
		const backToMdast = adfToMdast(adf);
		expect(backToMdast.children[0]!.type).toBe("paragraph");
		const para = backToMdast.children[0] as {
			children: Array<{ value: string }>;
		};
		expect(para.children[0]!.value).toBe("Hello world");
	});
});

describe("textToAdf", () => {
	it("wraps text in an ADF paragraph", () => {
		const adf = textToAdf("Hello");
		expect(adf.version).toBe(1);
		expect(adf.type).toBe("doc");
		expect(adf.content[0]!.type).toBe("paragraph");
		expect(adf.content[0]!.content![0]!.text).toBe("Hello");
	});

	it("splits double newlines into paragraphs", () => {
		const adf = textToAdf("First\n\nSecond");
		expect(adf.content).toHaveLength(2);
	});

	it("handles empty string", () => {
		const adf = textToAdf("");
		expect(adf.content).toHaveLength(0);
	});
});

describe("mention labels", () => {
	const doc = (attrs: Record<string, string>): AdfDocument => ({
		version: 1,
		type: "doc",
		content: [{ type: "paragraph", content: [{ type: "mention", attrs }] }],
	});

	it("doesn't double the @ that Jira stores in the display text", () => {
		expect(adfToPlainText(doc({ id: "1", text: "@Alice" }))).toBe("@Alice");
		expect(toPlainText(adfToMdast(doc({ id: "1", text: "@Alice" })))).toBe("@Alice");
	});

	it("adds @ when the display text has none", () => {
		expect(adfToPlainText(doc({ id: "1", text: "Alice" }))).toBe("@Alice");
	});

	it("uses the account ID when there is no display text", () => {
		expect(adfToPlainText(doc({ id: "712020:abc" }))).toBe("@712020:abc");
		expect(toPlainText(adfToMdast(doc({ id: "712020:abc" })))).toBe("@712020:abc");
	});
});

describe("outbound mentions", () => {
	const ID = "712020:00000000-0000-4000-8000-000000000001";
	const inline = (markdown: string, options?: Parameters<typeof mdastToAdf>[1]) =>
		mdastToAdf(parseMarkdown(markdown), options).content[0]?.content ?? [];

	it("turns <@accountId> into a mention node", () => {
		expect(inline(`hi <@${ID}> there`)).toEqual([
			{ type: "text", text: "hi " },
			{ type: "mention", attrs: { id: ID } },
			{ type: "text", text: " there" },
		]);
	});

	it("uses the name in <@accountId|Name>", () => {
		expect(inline(`<@${ID}|Alex Example>`)).toEqual([
			{ type: "mention", attrs: { id: ID, text: "@Alex Example" } },
		]);
	});

	it("doesn't double an @ in the name", () => {
		expect(inline(`<@${ID}|@Alex Example>`)[0]?.attrs?.text).toBe("@Alex Example");
	});

	it("looks up a name with mentionName when none is given", () => {
		const mentionName = vi.fn((id: string) => (id === ID ? "Alex Example" : undefined));
		expect(inline(`<@${ID}> and <@other>`, { mentionName })).toEqual([
			{ type: "mention", attrs: { id: ID, text: "@Alex Example" } },
			{ type: "text", text: " and " },
			{ type: "mention", attrs: { id: "other" } },
		]);
	});

	it("prefers the name written in the message over mentionName", () => {
		expect(inline(`<@${ID}|Written>`, { mentionName: () => "Known" })[0]?.attrs?.text).toBe("@Written");
	});

	it("accepts a legacy account ID", () => {
		expect(inline("<@5b10ac8d82e05b22cc7d4ef5>")[0]).toEqual({
			type: "mention",
			attrs: { id: "5b10ac8d82e05b22cc7d4ef5" },
		});
	});

	it("doesn't put marks on a mention inside bold text", () => {
		expect(inline(`**ask <@${ID}>**`)).toEqual([
			{ type: "text", text: "ask ", marks: [{ type: "strong" }] },
			{ type: "mention", attrs: { id: ID } },
		]);
	});

	it("leaves <@...> in inline code and code blocks alone", () => {
		expect(inline(`\`<@${ID}>\``)).toEqual([
			{ type: "text", text: `<@${ID}>`, marks: [{ type: "code" }] },
		]);
		const block = mdastToAdf(parseMarkdown(`\`\`\`\n<@${ID}>\n\`\`\``)).content[0];
		expect(block?.type).toBe("codeBlock");
		expect(JSON.stringify(block)).not.toContain('"mention"');
	});

	it.each(["<@>", "<@ abc>", "<@-abc>", "email <a@b.com>"])("leaves %j as text", (markdown) => {
		expect(inline(markdown).some((n) => n.type === "mention")).toBe(false);
	});

	it("ignores an empty name", () => {
		expect(inline(`<@${ID}|  >`)[0]).toEqual({ type: "mention", attrs: { id: ID } });
	});

	it("works in plain text posts too", () => {
		expect(textToAdf(`Hey <@${ID}>, done`).content[0]?.content).toEqual([
			{ type: "text", text: "Hey " },
			{ type: "mention", attrs: { id: ID } },
			{ type: "text", text: ", done" },
		]);
	});

	it("keeps <@...> literal when mentions are turned off", () => {
		expect(textToAdf(`Hey <@${ID}>`, { mentions: false }).content[0]?.content).toEqual([
			{ type: "text", text: `Hey <@${ID}>` },
		]);
	});

	it("reads back as @name or @accountId", () => {
		expect(adfToPlainText(mdastToAdf(parseMarkdown(`<@${ID}|Alex Example> hi`)))).toBe("@Alex Example hi");
		expect(adfToPlainText(textToAdf(`<@${ID}> hi`))).toBe(`@${ID} hi`);
	});
});

describe("ADF rules Jira enforces on replies", () => {
	const adf = (markdown: string) => mdastToAdf(parseMarkdown(markdown)).content;

	it("keeps bold, italic or struck code as plain code, because code only combines with a link", () => {
		expect(adf("**`a`** *`b`* ~~`c`~~ [`d`](https://e.com)")[0]!.content).toEqual([
			{ type: "text", text: "a", marks: [{ type: "code" }] },
			{ type: "text", text: " " },
			{ type: "text", text: "b", marks: [{ type: "code" }] },
			{ type: "text", text: " " },
			{ type: "text", text: "c", marks: [{ type: "code" }] },
			{ type: "text", text: " " },
			{ type: "text", text: "d", marks: [{ type: "code" }, { type: "link", attrs: { href: "https://e.com" } }] },
		]);
	});

	it("sends an empty code block without an empty text node", () => {
		expect(adf("```\n```")).toEqual([{ type: "codeBlock" }]);
	});

	it("turns a heading in a quote into a bold paragraph", () => {
		expect(adf("> # Title")).toEqual([
			{ type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "Title", marks: [{ type: "strong" }] }] }] },
		]);
	});

	it("flattens a nested quote and drops a rule in it", () => {
		expect(adf("> outer\n>\n> ---\n>> inner")).toEqual([
			{
				type: "blockquote",
				content: [
					{ type: "paragraph", content: [{ type: "text", text: "outer" }] },
					{ type: "paragraph", content: [{ type: "text", text: "inner" }] },
				],
			},
		]);
	});

	it("turns a table in a quote into one paragraph per row", () => {
		expect(adf("> | A | B |\n> | - | - |\n> | 1 | 2 |")[0]!.content).toEqual([
			{ type: "paragraph", content: [{ type: "text", text: "A" }, { type: "text", text: " | " }, { type: "text", text: "B" }] },
			{ type: "paragraph", content: [{ type: "text", text: "1" }, { type: "text", text: " | " }, { type: "text", text: "2" }] },
		]);
	});

	it("gives an empty list item an empty paragraph", () => {
		expect(adf("-\n- two")[0]!.content![0]).toEqual({ type: "listItem", content: [{ type: "paragraph" }] });
	});
});

describe("adfToMdast: other Jira nodes", () => {
	const doc = (...content: AdfDocument["content"]): AdfDocument => ({ version: 1, type: "doc", content });
	const text = (adf: AdfDocument) => toPlainText(adfToMdast(adf));

	it("keeps an ordered list's start number", () => {
		const ast = adfToMdast(
			doc({ type: "orderedList", attrs: { order: 3 }, content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "three" }] }] }] }),
		);
		expect(ast.children[0]).toMatchObject({ type: "list", ordered: true, start: 3 });
	});

	it("reads a panel as a quote", () => {
		const ast = adfToMdast(doc({ type: "panel", attrs: { panelType: "info" }, content: [{ type: "paragraph", content: [{ type: "text", text: "Note" }] }] }));
		expect(ast.children[0]).toMatchObject({ type: "blockquote" });
		expect(toPlainText(ast)).toBe("Note");
	});

	it("reads a smart link, a status and a date", () => {
		const adf = doc({
			type: "paragraph",
			content: [
				{ type: "inlineCard", attrs: { url: "https://example.com/x" } },
				{ type: "text", text: " " },
				{ type: "status", attrs: { text: "DONE", color: "green" } },
				{ type: "text", text: " " },
				{ type: "date", attrs: { timestamp: "1764633600000" } },
			],
		});
		expect(text(adf)).toBe("https://example.com/x [DONE] 2025-12-02");
	});

	it("leaves out a date without a valid timestamp", () => {
		expect(text(doc({ type: "paragraph", content: [{ type: "date", attrs: { timestamp: "soon" } }] }))).toBe("");
	});

	it("reads the text of a block type it doesn't know", () => {
		expect(text(doc({ type: "expand", attrs: { title: "More" }, content: [{ type: "paragraph", content: [{ type: "text", text: "Hidden" }] }] }))).toBe(
			"Hidden",
		);
	});
});

describe("adfToPlainText: nodes without their own text", () => {
	const doc = (...content: AdfDocument["content"]): AdfDocument => ({ version: 1, type: "doc", content });
	const para = (...content: AdfDocument["content"]) => doc({ type: "paragraph", content });

	it("reads a smart link (a typed issue key) as its URL", () => {
		expect(adfToPlainText(para({ type: "text", text: "See " }, { type: "inlineCard", attrs: { url: "https://e.atlassian.net/browse/KAN-15" } }))).toBe(
			"See https://e.atlassian.net/browse/KAN-15",
		);
	});

	it("reads a smart link stored with its data", () => {
		expect(adfToPlainText(para({ type: "inlineCard", attrs: { data: { url: "https://e.com/x", name: "X" } } }))).toBe("https://e.com/x");
	});

	it.each(["blockCard", "embedCard"])("reads a card on its own line (%s) as its URL, in text and markdown", (type) => {
		const adf = doc({ type: "paragraph", content: [{ type: "text", text: "Above" }] }, { type, attrs: { url: "https://e.com/card" } });

		expect(adfToPlainText(adf)).toBe("Above\n\nhttps://e.com/card");
		expect(adfToMdast(adf).children[1]).toEqual({
			type: "paragraph",
			children: [{ type: "link", url: "https://e.com/card", children: [{ type: "text", value: "https://e.com/card" }] }],
		});
	});

	it("reads a status and a date the same way as the markdown does", () => {
		const adf = para(
			{ type: "status", attrs: { text: "DONE" } },
			{ type: "text", text: " " },
			{ type: "date", attrs: { timestamp: "1764633600000" } },
		);

		expect(adfToPlainText(adf)).toBe("[DONE] 2025-12-02");
		expect(adfToPlainText(adf)).toBe(toPlainText(adfToMdast(adf)));
	});

	it("reads a smart link without a URL as nothing", () => {
		expect(adfToPlainText(para({ type: "inlineCard", attrs: {} }))).toBe("");
		expect(adfToMdast(doc({ type: "blockCard", attrs: {} })).children).toEqual([]);
	});
});

describe("blocks that hold several lines", () => {
	const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
	const list = (type: string, ...items: AdfDocument["content"]) => ({ type, content: items });
	const item = (...content: AdfDocument["content"]) => ({ type: "listItem", content });
	const read = (...content: AdfDocument["content"]) => {
		const adf: AdfDocument = { version: 1, type: "doc", content };
		return { markdown: stringifyMarkdown(adfToMdast(adf)), text: adfToPlainText(adf) };
	};

	it("keeps every block in a table cell", () => {
		const cell = { type: "tableCell", content: [paragraph("first"), list("bulletList", item(paragraph("x")), item(paragraph("y")))] };
		const { markdown, text } = read({ type: "table", content: [{ type: "tableRow", content: [cell] }] });

		expect(markdown).toContain("| first x y |");
		expect(text).toBe("first - x - y");
	});

	it("reads task items as a task list, including nested ones", () => {
		const task = (text: string, state: string) => ({ type: "taskItem", attrs: { state }, content: [{ type: "text", text }] });
		const { markdown, text } = read(list("taskList", task("buy milk", "TODO"), list("taskList", task("call Bo", "DONE"))));

		expect(markdown).toContain("[ ] buy milk");
		expect(markdown).toContain("[x] call Bo");
		expect(text).toBe("- buy milk\n  - call Bo");
	});

	it("keeps the paragraphs of an expand apart", () => {
		const { markdown, text } = read({ type: "expand", content: [paragraph("one"), paragraph("two")] });

		expect(markdown).toBe("one\n\ntwo\n");
		expect(text).toBe("one\ntwo");
	});

	it("keeps nested list items apart in plain text", () => {
		const { text } = read(list("bulletList", item(paragraph("a"), list("bulletList", item(paragraph("b"))))));

		expect(text).toBe("- a\n  - b");
	});
});
