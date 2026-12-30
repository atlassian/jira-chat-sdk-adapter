/**
 * Checks that every reply the adapter can send is valid ADF, against
 * Atlassian's published JSON schema (`@atlaskit/adf-schema`). Jira refuses a
 * comment with invalid ADF, so the whole reply fails.
 */
import { createRequire } from "node:module";
import Ajv from "ajv-draft-04";
import {
	Actions,
	Button,
	Card,
	CardLink,
	CardText,
	Divider,
	Field,
	Fields,
	Image,
	LinkButton,
	parseMarkdown,
	Section,
	Table,
} from "chat";
import { describe, expect, it } from "vitest";
import { mdastToAdf, textToAdf } from "../src/adf-converter.js";
import { cardToAdf } from "../src/cards.js";
import type { AdfDocument } from "../src/types.js";

const schema = createRequire(import.meta.url)("@atlaskit/adf-schema/dist/json-schema/v1/full.json");
const validate = new Ajv({ allErrors: false, strict: false }).compile(schema);

function errors(doc: AdfDocument): string | undefined {
	if (validate(doc)) return undefined;
	return JSON.stringify(validate.errors?.slice(0, 3));
}

/** Markdown a model or an app might send, including the awkward cases. */
const MARKDOWN: Record<string, string> = {
	"plain text": "Hello",
	headings: "# One\n\n## Two\n\n###### Six",
	"bold, italic, strike, code": "**b** *i* ~~s~~ `c` ***bi*** **`code in bold`**",
	links: "[label](https://example.com) and <https://example.com/auto>",
	"a link with formatting inside": "[**bold** link](https://example.com)",
	"bullet list": "- one\n- two\n  - nested\n    - deeper",
	"ordered list starting at 3": "3. three\n4. four",
	"task list": "- [ ] todo\n- [x] done",
	"list item with two paragraphs": "- first\n\n  second paragraph",
	"list item with code": "- item\n\n  ```\n  code\n  ```",
	"code block with language": "```ts\nconst x = 1;\n```",
	"empty code block": "```\n```",
	"code block of spaces": "```\n   \n```",
	blockquote: "> quoted\n> more",
	"heading in a quote": "> # Title in a quote",
	"list in a quote": "> - one\n> - two",
	"code in a quote": "> ```\n> code\n> ```",
	"nested quote": "> outer\n>> inner",
	"rule in a quote": "> above\n>\n> ---\n>\n> below",
	"table in a quote": "> | A | B |\n> | - | - |\n> | 1 | 2 |",
	"heading in a list": "- # Heading in a list",
	"quote in a list": "- > quoted in a list",
	"table in a list": "- | A |\n  | - |\n  | 1 |",
	"empty list item": "-\n- two",
	"empty quote": ">",
	"italic code and struck code": "*`a`* ~~`b`~~ [`c`](https://example.com)",
	"rule": "above\n\n---\n\nbelow",
	table: "| A | B |\n| - | - |\n| 1 | 2 |",
	"table with an empty cell": "| A | B |\n| - | - |\n| 1 |   |",
	"table with formatting": "| **A** | `b` |\n| - | - |\n| [l](https://e.com) | ~~x~~ |",
	"image": "![alt text](https://example.com/i.png)",
	"image without alt": "![](https://example.com/i.png)",
	"hard break": "line one  \nline two",
	html: "<b>not html</b>",
	"html block": "<div>\nblock\n</div>",
	mention: "Thanks <@5b10ac8d82e05b22cc7d4ef5>",
	"mention with a name": "Thanks <@5b10ac8d82e05b22cc7d4ef5|Ana>",
	"mention in bold": "**<@5b10ac8d82e05b22cc7d4ef5>**",
	"mention in a link": "[<@5b10ac8d82e05b22cc7d4ef5>](https://example.com)",
	"mention in a table": "| who |\n| - |\n| <@5b10ac8d82e05b22cc7d4ef5> |",
	emoji: ":rocket: :+1:",
	"only whitespace": "   \n\n  ",
	"only a newline": "\n",
	"footnote": "Text[^1]\n\n[^1]: The note",
	"link reference": "[ref]\n\n[ref]: https://example.com",
	"escaped characters": "\\*not bold\\* and a backslash \\\\",
	"long text": "word ".repeat(2000),
	"half-written stream": "Here is **bold and `code",
	"unclosed fence": "```ts\nconst x =",
};

describe("ADF schema: markdown replies", () => {
	it.each(Object.entries(MARKDOWN))("%s", (_, markdown) => {
		const doc = mdastToAdf(parseMarkdown(markdown), { mentionName: () => "Ana" });
		expect(errors(doc)).toBeUndefined();
	});
});

describe("ADF schema: plain-text replies", () => {
	it.each(Object.entries(MARKDOWN))("%s", (_, text) => {
		expect(errors(textToAdf(text, { mentionName: () => "Ana" }))).toBeUndefined();
	});
});

describe("ADF schema: cards", () => {
	it("a card with every element", () => {
		const card = Card({
			title: "Deploy",
			subtitle: "prod",
			imageUrl: "https://example.com/header.png",
			children: [
				CardText("Done with **bold** and <@5b10ac8d82e05b22cc7d4ef5>"),
				CardText("Bold", { style: "bold" }),
				CardText("Muted", { style: "muted" }),
				Fields([Field({ label: "Env", value: "prod" }), Field({ label: "Empty", value: "" })]),
				Section([CardText("# Heading in a section"), Divider()]),
				CardLink({ label: "Logs", url: "https://example.com" }),
				Table({ headers: ["A", "B"], rows: [["1", ""], ["only one"]] }),
				Image({ url: "https://example.com/i.png" }),
				Actions([Button({ id: "x", label: "X" }), LinkButton({ label: "Open", url: "https://example.com" })]),
			],
		});
		expect(errors(cardToAdf(card))).toBeUndefined();
	});
});

describe("a linked image", () => {
	it("has one link mark, to the outer URL", () => {
		const doc = mdastToAdf(parseMarkdown("[![badge](https://example.com/b.svg)](https://example.com)"));
		expect(errors(doc)).toBeUndefined();
		expect(doc.content[0]?.content).toEqual([
			{ type: "text", text: "badge", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
		]);
	});
});
