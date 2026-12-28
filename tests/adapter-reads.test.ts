/**
 * The adapter's read operations (history, thread and project info, thread
 * listing), card replies, and IDs it must refuse, against a fake Jira.
 */
import { ValidationError } from "@chat-adapter/shared";
import { createMemoryState } from "@chat-adapter/state-memory";
import { BaseFormatConverter, Card, CardText, parseMarkdown as parseAst, ThreadImpl } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JiraAdapter } from "../src/adapter.js";
import { JiraFormatConverter } from "../src/format-converter.js";
import { permissionsReply, serviceAccount } from "./helpers/fake-jira.js";

const CLOUD_ID = "11111111-2222-4333-8444-555555555555";
const BOT_ID = "bot-1";

type Route = (url: URL, init: RequestInit | undefined) => Response | undefined;

/** A started adapter whose Jira answers with the given routes. */
async function started(route: Route) {
	const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("/myself")) return Response.json(serviceAccount({ accountId: BOT_ID }));
		const permissions = permissionsReply(url.href);
		if (permissions) return permissions;
		return route(url, init) ?? new Response(JSON.stringify({ message: "not faked" }), { status: 404 });
	});
	vi.stubGlobal("fetch", fetchMock);
	const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
	const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t", logger: logger as never });
	await adapter.initialize({ processMessage: vi.fn() } as never);
	const calls = () =>
		fetchMock.mock.calls
			.map(([input, init]) => ({ method: init?.method ?? "GET", url: new URL(String(input)), body: init?.body }))
			.filter(({ url }) => !url.pathname.endsWith("/myself") && !url.pathname.endsWith("/mypermissions"));
	return { adapter, calls };
}

const comment = (id: string, accountId: string, text: string) => ({
	id,
	author: { accountId, displayName: accountId === BOT_ID ? "Bot" : "Ana", accountType: accountId === BOT_ID ? "app" : "atlassian" },
	body: { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
	created: "2026-12-01T10:00:00.000+0000",
	updated: "2026-12-01T10:00:00.000+0000",
});

afterEach(() => {
	vi.unstubAllGlobals();
});

/** A fake comments endpoint over `all` (oldest first), honouring startAt, maxResults and orderBy. */
function commentsRoute(all: ReturnType<typeof comment>[]) {
	return (url: URL) => {
		if (!url.pathname.endsWith("/issue/KAN-1/comment")) return undefined;
		const startAt = Number(url.searchParams.get("startAt"));
		const max = Number(url.searchParams.get("maxResults"));
		const ordered = url.searchParams.get("orderBy") === "-created" ? [...all].reverse() : all;
		return Response.json({ startAt, maxResults: max, total: all.length, comments: ordered.slice(startAt, startAt + max) });
	};
}

describe("fetchMessages", () => {
	it("maps comments to messages, oldest first, and marks the bot's own", async () => {
		const { adapter, calls } = await started(commentsRoute([comment("10001", "ana", "Hi"), comment("10002", BOT_ID, "Hello")]));

		const { messages, nextCursor } = await adapter.fetchMessages("jira:KAN-1");

		expect(messages.map((m) => [m.id, m.text, m.author.isMe])).toEqual([
			["10001", "Hi", false],
			["10002", "Hello", true],
		]);
		expect(messages[0]!.threadId).toBe("jira:KAN-1");
		expect(nextCursor).toBeUndefined();
		const [call] = calls();
		expect(call!.url.searchParams.get("startAt")).toBe("0");
		expect(call!.url.searchParams.get("maxResults")).toBe("50");
		expect(call!.url.searchParams.get("orderBy")).toBe("-created");
	});

	it("skips pages from other audiences without ending history early", async () => {
		const visibility = { type: "group", value: "Engineering" };
		const all = [comment("101", "ana", "open"), { ...comment("102", "ana", "restricted"), visibility }];
		const { adapter } = await started(commentsRoute(all));
		const publicPage = await adapter.fetchMessages("jira:KAN-1", { limit: 1 });
		expect(publicPage.messages.map((m) => m.text)).toEqual(["open"]);
		const restricted = adapter.encodeThreadId({ issueKey: "KAN-1", visibility });
		const rolePage = await adapter.fetchMessages(restricted, { direction: "forward", limit: 1 });
		expect(rolePage.messages.map((m) => [m.threadId, m.text])).toEqual([[restricted, "restricted"]]);
	});

	it("returns the most recent comments by default, and pages to older ones", async () => {
		const all = Array.from({ length: 5 }, (_, i) => comment(String(10001 + i), "ana", `c${i}`));
		const { adapter, calls } = await started(commentsRoute(all));

		const pages: string[][] = [];
		let cursor: string | undefined;
		do {
			const page = await adapter.fetchMessages("jira:KAN-1", { limit: 2, cursor });
			pages.push(page.messages.map((m) => m.text));
			cursor = page.nextCursor;
		} while (cursor);

		expect(pages).toEqual([["c3", "c4"], ["c1", "c2"], ["c0"]]);
		expect(calls().map((c) => c.url.searchParams.get("startAt"))).toEqual(["0", "2", "4"]);
	});

	it("pages forward from the oldest comment", async () => {
		const all = Array.from({ length: 5 }, (_, i) => comment(String(10001 + i), "ana", `c${i}`));
		const { adapter, calls } = await started(commentsRoute(all));

		const seen: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await adapter.fetchMessages("jira:KAN-1", { limit: 2, cursor, direction: "forward" });
			seen.push(...page.messages.map((m) => m.text));
			cursor = page.nextCursor;
		} while (cursor);

		expect(seen).toEqual(["c0", "c1", "c2", "c3", "c4"]);
		expect(calls().map((c) => c.url.searchParams.get("orderBy"))).toEqual(["+created", "+created", "+created"]);
	});

	it("gives the Chat SDK's thread.messages newest first and allMessages oldest first", async () => {
		const all = Array.from({ length: 120 }, (_, i) => comment(String(10001 + i), "ana", `c${i}`));
		const { adapter } = await started(commentsRoute(all));
		const thread = new ThreadImpl({ adapter, id: "jira:KAN-1", channelId: "jira:KAN", stateAdapter: createMemoryState() });

		const newest: string[] = [];
		for await (const message of thread.messages) {
			newest.push(message.text);
			if (newest.length === 3) break;
		}
		const oldest: string[] = [];
		for await (const message of thread.allMessages) oldest.push(message.text);

		expect(newest).toEqual(["c119", "c118", "c117"]);
		expect(oldest).toHaveLength(120);
		expect(oldest.slice(0, 2)).toEqual(["c0", "c1"]);
		expect(oldest.at(-1)).toBe("c119");
	});

	it("refuses a bad thread ID without calling Jira", async () => {
		const { adapter, calls } = await started(() => undefined);

		await expect(adapter.fetchMessages("jira:../myself")).rejects.toBeInstanceOf(ValidationError);
		expect(calls()).toEqual([]);
	});
});

describe("fetchThread", () => {
	it("returns the issue's details as metadata", async () => {
		const { adapter } = await started((url) =>
			url.pathname.endsWith("/issue/KAN-1")
				? Response.json({
						id: "1",
						key: "KAN-1",
						fields: {
							summary: "Fix login",
							status: { name: "In Progress" },
							issuetype: { name: "Bug" },
							assignee: { accountId: "a", displayName: "Ana" },
							reporter: { accountId: "b", displayName: "Bo" },
							priority: { name: "High" },
							project: { key: "KAN", name: "Kanban" },
						},
					})
				: undefined,
		);

		expect(await adapter.fetchThread("jira:KAN-1")).toEqual({
			id: "jira:KAN-1",
			channelId: "jira:KAN",
			metadata: {
				issueKey: "KAN-1",
				summary: "Fix login",
				status: "In Progress",
				issueType: "Bug",
				assignee: "Ana",
				reporter: "Bo",
				priority: "High",
				projectKey: "KAN",
				projectName: "Kanban",
			},
		});
	});
});

describe("listThreads", () => {
	const issue = (n: number) => ({ id: String(n), key: `KAN-${n}`, fields: { summary: `Issue ${n}`, created: "2026-12-01T10:00:00.000+0000" } });

	it("searches the project with JQL and pages with Jira's nextPageToken", async () => {
		const pages: Record<string, unknown> = {
			"": { issues: [issue(3), issue(2)], nextPageToken: "page-2", isLast: false },
			"page-2": { issues: [issue(1)], isLast: true },
		};
		const { adapter, calls } = await started((url) =>
			url.pathname.endsWith("/search/jql") ? Response.json(pages[url.searchParams.get("nextPageToken") ?? ""]) : undefined,
		);

		const first = await adapter.listThreads("jira:KAN", { limit: 2 });
		const second = await adapter.listThreads("jira:KAN", { limit: 2, cursor: first.nextCursor });

		expect(first.threads.map((t) => t.id)).toEqual(["jira:KAN-3", "jira:KAN-2"]);
		expect(first.nextCursor).toBe("page-2");
		expect(second.threads.map((t) => t.id)).toEqual(["jira:KAN-1"]);
		expect(second.nextCursor).toBeUndefined();
		expect(first.threads[0]!.rootMessage.text).toBe("Issue 3");

		const [call] = calls();
		expect(call!.url.searchParams.get("jql")).toBe('project = "KAN" ORDER BY updated DESC');
		expect(call!.url.searchParams.get("maxResults")).toBe("2");
		expect(call!.url.searchParams.has("startAt")).toBe(false);
	});

	it("stops when Jira gives no token, even without isLast", async () => {
		const { adapter } = await started((url) => (url.pathname.endsWith("/search/jql") ? Response.json({ issues: [issue(1)] }) : undefined));

		expect((await adapter.listThreads("jira:KAN")).nextCursor).toBeUndefined();
	});

	it("uses the issue key when an issue has no summary", async () => {
		const { adapter } = await started((url) =>
			url.pathname.endsWith("/search/jql") ? Response.json({ issues: [{ id: "9", key: "KAN-9", fields: {} }], isLast: true }) : undefined,
		);

		expect((await adapter.listThreads("jira:KAN")).threads[0]!.rootMessage.text).toBe("KAN-9");
	});

	it("refuses a channel ID that would change the JQL, without calling Jira", async () => {
		const { adapter, calls } = await started(() => undefined);

		await expect(adapter.listThreads('jira:KAN" OR project = "SECRET')).rejects.toBeInstanceOf(ValidationError);
		expect(calls()).toEqual([]);
	});
});

describe("fetchChannelInfo", () => {
	it("returns the project's details", async () => {
		const { adapter } = await started((url) =>
			url.pathname.endsWith("/project/KAN")
				? Response.json({
						id: "1",
						key: "KAN",
						name: "Kanban",
						description: "Team board",
						lead: { accountId: "a", displayName: "Ana" },
						issueTypes: [{ id: "1", name: "Task", subtask: false }],
					})
				: undefined,
		);

		expect(await adapter.fetchChannelInfo("jira:KAN")).toEqual({
			id: "jira:KAN",
			name: "Kanban",
			metadata: { key: "KAN", description: "Team board", lead: "Ana", issueTypes: ["Task"] },
		});
	});
});

describe("card replies", () => {
	const posted = () => {
		const bodies: unknown[] = [];
		const route: Route = (url, init) => {
			if (init?.method !== "POST" || !url.pathname.endsWith("/issue/KAN-1/comment")) return undefined;
			const { body } = JSON.parse(String(init.body));
			bodies.push(body);
			return Response.json({ ...comment("10009", BOT_ID, "x"), body });
		};
		return { bodies, route };
	};

	it.each([
		["a card", (card: ReturnType<typeof Card>) => card],
		["{ card }", (card: ReturnType<typeof Card>) => ({ card, fallbackText: "Deploy finished" })],
	])("renders %s as formatted text", async (_, wrap) => {
		const { bodies, route } = posted();
		const { adapter } = await started(route);

		await adapter.postMessage("jira:KAN-1", wrap(Card({ title: "Deploy finished", children: [CardText("All **good**")] })) as never);

		expect(bodies).toEqual([
			{
				version: 1,
				type: "doc",
				content: [
					{ type: "paragraph", content: [{ type: "text", text: "Deploy finished", marks: [{ type: "strong" }] }] },
					{ type: "paragraph", content: [{ type: "text", text: "All " }, { type: "text", text: "good", marks: [{ type: "strong" }] }] },
				],
			},
		]);
	});

	it("sends an empty card as the placeholder, not an empty comment", async () => {
		const { bodies, route } = posted();
		const { adapter } = await started(route);

		await adapter.postMessage("jira:KAN-1", Card({ children: [] }) as never);

		expect(JSON.stringify(bodies[0])).toContain('"text":"..."');
	});
});

describe("IDs it refuses", () => {
	it.each(["x/../..", "..", "10001/../10002", "abc"])("won't edit or delete with message ID %j, and calls nothing", async (messageId) => {
		const { adapter, calls } = await started(() => Response.json({}));

		await expect(adapter.editMessage("jira:KAN-1", messageId, "hi")).rejects.toBeInstanceOf(ValidationError);
		await expect(adapter.deleteMessage("jira:KAN-1", messageId)).rejects.toBeInstanceOf(ValidationError);
		expect(calls()).toEqual([]);
	});

	it("still edits and deletes with a comment ID and with an edit's message ID", async () => {
		const { adapter, calls } = await started((_url, init) =>
			init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json(comment("10001", BOT_ID, "hi")),
		);

		await adapter.editMessage("jira:KAN-1", "10001", "hi");
		await adapter.deleteMessage("jira:KAN-1", "10001:edit:1764583463401");

		expect(calls().map((c) => `${c.method} ${c.url.pathname.replace(/^.*\/rest\/api\/3/, "")}`)).toEqual([
			"GET /issue/KAN-1/comment/10001",
			"PUT /issue/KAN-1/comment/10001",
			"GET /issue/KAN-1/comment/10001",
			"DELETE /issue/KAN-1/comment/10001",
		]);
	});
});

describe("renderFormatted", () => {
	it("turns an AST back into markdown", () => {
		const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t" });
		const markdown = [
			"# Title",
			"Some **bold**, *italic*, ~~gone~~, `code` and [a link](https://example.com).",
			"> quoted",
			"- one\n- two",
			"3. three\n4. four",
			"```ts\nconst x = 1;\n```",
			"---",
		].join("\n\n");

		expect(adapter.renderFormatted(parseAst(markdown))).toBe(markdown);
	});

	it("indents nested lists and keeps an image", () => {
		const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t" });
		const markdown = "- one\n  - nested\n- two\n\n![alt](https://example.com/a.png)";

		expect(adapter.renderFormatted(parseAst(markdown))).toBe(markdown);
	});
});

describe("JiraFormatConverter", () => {
	it("is a Chat SDK BaseFormatConverter", () => {
		expect(new JiraFormatConverter()).toBeInstanceOf(BaseFormatConverter);
	});

	it("extracts plain text from markdown", () => {
		expect(new JiraFormatConverter().extractPlainText("Some **bold** and [a link](https://example.com)")).toBe(
			"Some bold and a link",
		);
	});

	it("round-trips markdown through its convenience methods", () => {
		const converter = new JiraFormatConverter();
		expect(converter.fromMarkdown("**hi**")).toBe("**hi**");
		expect(converter.toMarkdown("**hi**").trim()).toBe("**hi**");
	});
});


describe("renderFormatted tables", () => {
	it("keeps a table as a markdown table", () => {
		const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t" });

		const markdown = adapter.renderFormatted(parseAst("| a | b |\n| - | - |\n| 1 | 2 |"));

		expect(markdown).toBe("| a | b |\n| - | - |\n| 1 | 2 |");
	});
});
