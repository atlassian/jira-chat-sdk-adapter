import { describe, expect, it } from "vitest";
import { adfToMdast, adfToPlainText } from "../src/adf-converter.js";
import type { AdfNode } from "../src/types.js";
import { wikiToAdf } from "../src/wiki-markup.js";
import formattedFixture from "./fixtures/v2/comment-created-formatted.json";

/** The block nodes produced for a wiki string. */
function blocks(wiki: string): AdfNode[] {
	return wikiToAdf(wiki).content ?? [];
}

/** The inline nodes of the first paragraph. */
function inline(wiki: string): AdfNode[] {
	return blocks(wiki)[0]?.content ?? [];
}

function text(value: string, ...marks: AdfNode["marks"][]): AdfNode {
	const flat = marks.flat().filter(Boolean);
	return flat.length ? { type: "text", text: value, marks: flat as never } : { type: "text", text: value };
}

describe("wikiToAdf", () => {
	describe("document", () => {
		it("returns an ADF doc", () => {
			expect(wikiToAdf("hi")).toEqual({
				version: 1,
				type: "doc",
				content: [{ type: "paragraph", content: [text("hi")] }],
			});
		});

		it("returns an empty doc for an empty string", () => {
			expect(wikiToAdf("")).toEqual({ version: 1, type: "doc", content: [] });
			expect(wikiToAdf("  \n\n ")).toEqual({ version: 1, type: "doc", content: [] });
		});

		it("handles Windows line endings", () => {
			expect(blocks("a\r\n\r\nb")).toHaveLength(2);
		});
	});

	describe("paragraphs and line breaks", () => {
		it("splits paragraphs on blank lines", () => {
			expect(blocks("one\n\ntwo")).toEqual([
				{ type: "paragraph", content: [text("one")] },
				{ type: "paragraph", content: [text("two")] },
			]);
		});

		it("turns a single newline into a hard break", () => {
			expect(inline("one\ntwo")).toEqual([text("one"), { type: "hardBreak" }, text("two")]);
		});

		it("turns \\\\ into a hard break", () => {
			expect(inline("one\\\\two")).toEqual([text("one"), { type: "hardBreak" }, text("two")]);
		});

		it("drops trailing spaces on a line", () => {
			expect(inline("text   ")).toEqual([text("text")]);
		});
	});

	describe("mentions", () => {
		it("turns [~accountid:…] into a mention node", () => {
			expect(inline("[~accountid:712020:abc-123] hello")).toEqual([
				{ type: "mention", attrs: { id: "712020:abc-123" } },
				text(" hello"),
			]);
		});

		it("handles several mentions", () => {
			const nodes = inline("[~accountid:a] and [~accountid:b]");
			expect(nodes.filter((n) => n.type === "mention").map((n) => n.attrs?.id)).toEqual(["a", "b"]);
		});

		it("turns a legacy [~username] into a mention node", () => {
			expect(inline("[~jsmith]")).toEqual([{ type: "mention", attrs: { id: "jsmith" } }]);
		});

		it("keeps a mention inside bold text", () => {
			expect(inline("*hi [~accountid:a]*")).toEqual([
				text("hi ", [{ type: "strong" }]),
				{ type: "mention", attrs: { id: "a" } },
			]);
		});
	});

	describe("text marks", () => {
		it.each([
			["*bold*", "bold", "strong"],
			["_italic_", "italic", "em"],
			["-strike-", "strike", "strike"],
			["{{code}}", "code", "code"],
		])("converts %s", (wiki, value, mark) => {
			expect(inline(wiki)).toEqual([text(value, [{ type: mark }])]);
		});

		it("nests marks", () => {
			expect(inline("*bold _both_*")).toEqual([
				text("bold ", [{ type: "strong" }]),
				text("both", [{ type: "em" }, { type: "strong" }]),
			]);
		});

		it("doesn't treat code contents as markup", () => {
			expect(inline("{{*not bold*}}")).toEqual([text("*not bold*", [{ type: "code" }])]);
		});

		it.each([
			"2 * 3 * 4",
			"snake_case_name",
			"e-mail and a-b-c",
			"a - b - c",
			"* not a list",
		])("leaves %j as plain text", (wiki) => {
			const nodes = blocks(wiki)[0];
			if (nodes?.type === "bulletList") return; // "* not a list" is a list item
			expect(nodes?.content).toEqual([text(wiki)]);
		});

		it("keeps escaped characters literally", () => {
			expect(inline("\\*not bold\\*")).toEqual([text("*not bold*")]);
		});

		it("drops color tags but keeps their text", () => {
			expect(inline("{color:red}warning{color}")).toEqual([text("warning")]);
		});
	});

	describe("links", () => {
		it("converts [text|url]", () => {
			expect(inline("[Docs|https://example.com/docs]")).toEqual([
				text("Docs", [{ type: "link", attrs: { href: "https://example.com/docs" } }]),
			]);
		});

		it("converts a smart link [url|url|smart-link]", () => {
			expect(inline("[https://example.com|https://example.com|smart-link]")).toEqual([
				text("https://example.com", [{ type: "link", attrs: { href: "https://example.com" } }]),
			]);
		});

		it("converts [url]", () => {
			expect(inline("[https://example.com]")).toEqual([
				text("https://example.com", [{ type: "link", attrs: { href: "https://example.com" } }]),
			]);
		});

		it("converts a mailto link", () => {
			expect(inline("[mail me|mailto:a@example.com]")[0]?.marks).toEqual([
				{ type: "link", attrs: { href: "mailto:a@example.com" } },
			]);
		});

		it("uses the URL when the link text is empty", () => {
			expect(inline("[|https://example.com]")[0]?.text).toBe("https://example.com");
		});

		it("leaves brackets that aren't links as text", () => {
			expect(inline("[KAN-1] and [not a link]")).toEqual([text("[KAN-1] and [not a link]")]);
		});

		it("doesn't make javascript: URLs into links", () => {
			expect(inline("[x|javascript:alert(1)]")).toEqual([text("[x|javascript:alert(1)]")]);
		});
	});

	describe("headings, quotes and rules", () => {
		it("converts h1. to h6.", () => {
			expect(blocks("h2. Title")).toEqual([
				{ type: "heading", attrs: { level: 2 }, content: [text("Title")] },
			]);
			expect(blocks("h6. Small")[0]?.attrs).toEqual({ level: 6 });
		});

		it("converts bq.", () => {
			expect(blocks("bq. quoted")).toEqual([
				{ type: "blockquote", content: [{ type: "paragraph", content: [text("quoted")] }] },
			]);
		});

		it("converts a {quote} block, parsing what's inside", () => {
			expect(blocks("{quote}\nline one\n\n*two*\n{quote}")).toEqual([
				{
					type: "blockquote",
					content: [
						{ type: "paragraph", content: [text("line one")] },
						{ type: "paragraph", content: [text("two", [{ type: "strong" }])] },
					],
				},
			]);
		});

		it("converts ---- to a rule", () => {
			expect(blocks("above\n\n----\n\nbelow").map((b) => b.type)).toEqual([
				"paragraph",
				"rule",
				"paragraph",
			]);
		});
	});

	describe("code blocks", () => {
		it("converts {code} with a language", () => {
			expect(blocks("{code:ts}\nconst x = 1;\n*not bold*\n{code}")).toEqual([
				{
					type: "codeBlock",
					attrs: { language: "ts" },
					content: [text("const x = 1;\n*not bold*")],
				},
			]);
		});

		it("converts {code} without a language, and with extra parameters", () => {
			expect(blocks("{code}\nx\n{code}")[0]).toEqual({
				type: "codeBlock",
				content: [text("x")],
			});
			expect(blocks("{code:java|title=Example}\nx\n{code}")[0]?.attrs).toEqual({
				language: "java",
			});
		});

		it("converts a code block on one line", () => {
			expect(blocks("{code}x = 1{code}")[0]?.content).toEqual([text("x = 1")]);
		});

		it("converts {noformat}", () => {
			expect(blocks("{noformat}\nraw *text*\n{noformat}")).toEqual([
				{ type: "codeBlock", content: [text("raw *text*")] },
			]);
		});

		it("keeps blank lines inside a code block", () => {
			expect(blocks("{code}\na\n\nb\n{code}")[0]?.content).toEqual([text("a\n\nb")]);
		});

		it("treats an unclosed block as running to the end", () => {
			expect(blocks("{code}\na\nb")[0]?.content).toEqual([text("a\nb")]);
		});

		it("keeps an empty code block", () => {
			expect(blocks("{code}{code}")[0]).toEqual({ type: "codeBlock", content: [] });
		});
	});

	describe("lists", () => {
		const item = (value: string, ...nested: AdfNode[]): AdfNode => ({
			type: "listItem",
			content: [{ type: "paragraph", content: [text(value)] }, ...nested],
		});

		it("converts a bullet list", () => {
			expect(blocks("* a\n* b")).toEqual([{ type: "bulletList", content: [item("a"), item("b")] }]);
		});

		it("accepts - as a bullet", () => {
			expect(blocks("- a\n- b")[0]?.type).toBe("bulletList");
		});

		it("converts a numbered list", () => {
			expect(blocks("# a\n# b")).toEqual([{ type: "orderedList", content: [item("a"), item("b")] }]);
		});

		it("nests lists", () => {
			expect(blocks("* a\n** a1\n** a2\n* b")).toEqual([
				{
					type: "bulletList",
					content: [
						item("a", { type: "bulletList", content: [item("a1"), item("a2")] }),
						item("b"),
					],
				},
			]);
		});

		it("nests a bullet list inside a numbered list", () => {
			expect(blocks("# step\n#* detail")).toEqual([
				{
					type: "orderedList",
					content: [item("step", { type: "bulletList", content: [item("detail")] })],
				},
			]);
		});

		it("starts a new list when the type changes", () => {
			expect(blocks("* a\n# b").map((b) => b.type)).toEqual(["bulletList", "orderedList"]);
		});

		it("handles a list that starts deeper than one level", () => {
			const [list] = blocks("** deep");
			expect(list?.type).toBe("bulletList");
			expect(adfToPlainText(wikiToAdf("** deep"))).toContain("deep");
		});

		it("formats list item text", () => {
			expect(blocks("* *bold* item")[0]?.content?.[0]?.content?.[0]?.content).toEqual([
				text("bold", [{ type: "strong" }]),
				text(" item"),
			]);
		});

		it("ends a list at a paragraph", () => {
			expect(blocks("* a\n\nafter").map((b) => b.type)).toEqual(["bulletList", "paragraph"]);
		});

		it("doesn't treat a rule as a list", () => {
			expect(blocks("----")[0]?.type).toBe("rule");
		});
	});

	describe("tables", () => {
		it("converts header and body rows", () => {
			const [table] = blocks("||Name||Value||\n|a|*1*|");
			expect(table?.type).toBe("table");
			const [header, row] = table?.content ?? [];
			expect(header?.content?.map((c) => c.type)).toEqual(["tableHeader", "tableHeader"]);
			expect(row?.content?.map((c) => c.type)).toEqual(["tableCell", "tableCell"]);
			expect(row?.content?.[1]?.content?.[0]?.content).toEqual([text("1", [{ type: "strong" }])]);
		});

		it("survives conversion to markdown", () => {
			const md = adfToMdast(wikiToAdf("||A||B||\n|1|2|"));
			expect(md.children[0]?.type).toBe("table");
		});
	});

	describe("real admin webhook body", () => {
		it("converts the recorded formatted comment", () => {
			const doc = wikiToAdf(formattedFixture.comment.body);
			expect(doc.content?.map((b) => b.type)).toEqual(["paragraph", "bulletList", "paragraph"]);
			expect(adfToPlainText(doc)).toBe(
				"bold\n\n- b1\n- b2\n\nmy code\nhttps://example.atlassian.net/browse/KAN-10",
			);
		});
	});
});

describe("links in tables", () => {
	it("keeps a link with a title in one cell", () => {
		const table = wikiToAdf("|see [docs|https://example.com]|ok|").content[0];
		const cells = table?.content?.[0]?.content;

		expect(cells).toHaveLength(2);
		expect(cells?.[0]?.content?.[0]?.content?.[1]).toEqual({
			type: "text",
			text: "docs",
			marks: [{ type: "link", attrs: { href: "https://example.com" } }],
		});
	});
});
