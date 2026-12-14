import { describe, expect, it } from "vitest";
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
	Section,
	Table,
} from "chat";
import { cardToAdf, cardToFallbackText } from "../src/cards.js";
import type { AdfNode } from "../src/types.js";

/** Every text node in a document, depth first. */
function textNodes(nodes: AdfNode[] | undefined): AdfNode[] {
	return (nodes ?? []).flatMap((n) => (n.type === "text" ? [n] : textNodes(n.content)));
}

/** Cards built with the Chat SDK's own builders, so the shapes are the real ones. */
describe("cardToAdf", () => {
	it("renders the title in bold and the subtitle in italics", () => {
		const adf = cardToAdf(Card({ title: "Deploy finished", subtitle: "production", children: [] }));

		expect(adf.content).toEqual([
			{ type: "paragraph", content: [{ type: "text", text: "Deploy finished", marks: [{ type: "strong" }] }] },
			{ type: "paragraph", content: [{ type: "text", text: "production", marks: [{ type: "em" }] }] },
		]);
	});

	it("renders text as markdown", () => {
		const adf = cardToAdf(Card({ children: [CardText("All **good**, see [logs](https://example.com)")] }));

		expect(adf.content[0]!.content).toEqual([
			{ type: "text", text: "All " },
			{ type: "text", text: "good", marks: [{ type: "strong" }] },
			{ type: "text", text: ", see " },
			{ type: "text", text: "logs", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
		]);
	});

	it.each([
		["bold", "strong"],
		["muted", "em"],
	] as const)("renders %s text as plain text with a %s mark", (style, mark) => {
		const adf = cardToAdf(Card({ children: [CardText("**not markdown**", { style })] }));

		expect(adf.content[0]!.content).toEqual([{ type: "text", text: "**not markdown**", marks: [{ type: mark }] }]);
	});

	it("renders mentions in text, with the name it knows", () => {
		const adf = cardToAdf(Card({ children: [CardText("Over to <@acc-1>")] }), {
			mentionName: (id) => (id === "acc-1" ? "Ana" : undefined),
		});

		expect(adf.content[0]!.content).toContainEqual({ type: "mention", attrs: { id: "acc-1", text: "@Ana" } });
	});

	it("renders fields as bold labels with their values", () => {
		const adf = cardToAdf(Card({ children: [Fields([Field({ label: "Status", value: "OK" }), Field({ label: "Owner", value: "Ana" })])] }));

		expect(adf.content).toEqual([
			{ type: "paragraph", content: [{ type: "text", text: "Status: ", marks: [{ type: "strong" }] }, { type: "text", text: "OK" }] },
			{ type: "paragraph", content: [{ type: "text", text: "Owner: ", marks: [{ type: "strong" }] }, { type: "text", text: "Ana" }] },
		]);
	});

	it("renders links, link buttons and images as links, and leaves out buttons", () => {
		const adf = cardToAdf(
			Card({
				children: [
					CardLink({ label: "Logs", url: "https://example.com/logs" }),
					Image({ url: "https://example.com/chart.png", alt: "Chart" }),
					Actions([Button({ id: "approve", label: "Approve" }), LinkButton({ label: "Open", url: "https://example.com/run" })]),
				],
			}),
		);

		const link = (text: string, href: string) => ({
			type: "paragraph",
			content: [{ type: "text", text, marks: [{ type: "link", attrs: { href } }] }],
		});
		expect(adf.content).toEqual([
			link("Logs", "https://example.com/logs"),
			link("Chart", "https://example.com/chart.png"),
			link("Open", "https://example.com/run"),
		]);
	});

	it("renders a table with a header row", () => {
		const adf = cardToAdf(Card({ children: [Table({ headers: ["Name", "Score"], rows: [["Ana", "3"], ["Bo", ""]] })] }));

		const cell = (type: string, text: string) => ({
			type,
			content: [text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" }],
		});
		expect(adf.content).toEqual([
			{
				type: "table",
				content: [
					{ type: "tableRow", content: [cell("tableHeader", "Name"), cell("tableHeader", "Score")] },
					{ type: "tableRow", content: [cell("tableCell", "Ana"), cell("tableCell", "3")] },
					{ type: "tableRow", content: [cell("tableCell", "Bo"), cell("tableCell", "")] },
				],
			},
		]);
	});

	it("renders a section's children and a divider", () => {
		const adf = cardToAdf(Card({ children: [Section([CardText("Inside")]), Divider()] }));

		expect(adf.content).toEqual([{ type: "paragraph", content: [{ type: "text", text: "Inside" }] }, { type: "rule" }]);
	});

	it("never writes an empty text node, which Jira rejects", () => {
		const adf = cardToAdf(
			Card({
				title: "",
				children: [CardText(""), CardText("   "), Fields([Field({ label: "", value: "" })]), Section([]), Actions([Button({ id: "x", label: "X" })])],
			}),
		);

		expect(adf.content).toEqual([]);
		expect(textNodes(adf.content).every((n) => typeof n.text === "string" && n.text.length > 0)).toBe(true);
	});

	it("renders every element of a full card without empty text", () => {
		const adf = cardToAdf(
			Card({
				title: "Deploy",
				children: [
					CardText("Done"),
					Fields([Field({ label: "Env", value: "prod" })]),
					Section([CardText("Notes")]),
					CardLink({ label: "Logs", url: "https://example.com" }),
					Table({ headers: ["A"], rows: [["1"]] }),
					Image({ url: "https://example.com/i.png" }),
					Divider(),
					Actions([LinkButton({ label: "Open", url: "https://example.com" })]),
				],
			}),
		);

		expect(adf.content.map((n) => n.type)).toEqual([
			"paragraph",
			"paragraph",
			"paragraph",
			"paragraph",
			"paragraph",
			"table",
			"paragraph",
			"rule",
			"paragraph",
		]);
		expect(textNodes(adf.content).every((n) => (n.text ?? "").length > 0)).toBe(true);
	});
});

describe("cardToFallbackText", () => {
	it("lists the card's text, fields, links and table", () => {
		const card = Card({
			title: "Deploy",
			subtitle: "prod",
			children: [
				CardText("Done"),
				Fields([Field({ label: "Status", value: "OK" })]),
				Section([CardLink({ label: "Logs", url: "https://example.com/logs" })]),
				Table({ headers: ["A", "B"], rows: [["1", "2"]] }),
				Image({ url: "https://example.com/i.png", alt: "Chart" }),
				Actions([Button({ id: "x", label: "Approve" }), LinkButton({ label: "Open", url: "https://example.com" })]),
				Divider(),
			],
		});

		expect(cardToFallbackText(card)).toBe(
			[
				"Deploy",
				"prod",
				"Done",
				"Status: OK",
				"Logs (https://example.com/logs)",
				"A | B",
				"1 | 2",
				"Chart (https://example.com/i.png)",
				"Open (https://example.com)",
			].join("\n"),
		);
	});
});
