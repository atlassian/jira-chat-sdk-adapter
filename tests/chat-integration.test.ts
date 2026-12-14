/**
 * Chat SDK integration tests: a real `Chat` instance, the Jira adapter and
 * memory state, driven by recorded Jira admin webhooks (REST v2 bodies).
 * Jira itself is mocked, so these run offline.
 */
import { createHmac } from "node:crypto";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, type Logger, type Message, type StreamChunk, stringifyMarkdown } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJiraAdapter } from "../src/adapter.js";
import { createJiraChatLogger } from "../src/logger.js";
import type { JiraRawMessage } from "../src/types.js";
import { permissionsReply, SAFE_PERMISSIONS } from "./helpers/fake-jira.js";
import v2ByBot from "./fixtures/v2/comment-created-by-bot.json";
import v2MentionBot from "./fixtures/v2/comment-created-mention-bot.json";
import v2MentionOther from "./fixtures/v2/comment-created-mention-other.json";
import v2Plain from "./fixtures/v2/comment-created-plain.json";

const SECRET = "test-secret";
const CLOUD_ID = "11111111-2222-4333-8444-555555555555";
const BOT_ID = "000000:account-2";
const BOT_NAME = "jirachatbot";
const API = `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3`;

/** ADF that Jira's v3 API returns for the mention fixture's comment. */
const MENTION_ADF = {
	version: 1,
	type: "doc",
	content: [
		{
			type: "paragraph",
			content: [
				{ type: "mention", attrs: { id: BOT_ID, text: `@${BOT_NAME}` } },
				{ type: "text", text: " hello" },
			],
		},
	],
};

/**
 * Fakes the Jira API the adapter calls. The fake serves the delivered revision, or a supplied ADF response.
 */
const currentComments = new Map<string, JiraRawMessage["comment"]>();

function mockJira({ refetch = false, refetchBody = MENTION_ADF as unknown, grants = SAFE_PERMISSIONS.permissions, refetchVisibility = undefined as JiraRawMessage["comment"]["visibility"] } = {}) {
	const posted: unknown[] = [];
	/** Comment edits, in order: the comment ID and the body sent. */
	const edited: Array<{ id: string; body: unknown; visibility?: unknown }> = [];
	/** Like Jira, refuses a comment with an empty body. */
	const emptyBody = (init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")).body;
		return !body?.content?.length
			? Response.json({ errorMessages: [], errors: { comment: "Comment body can not be empty!" } }, { status: 400 })
			: undefined;
	};
	const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
		const url = String(input);
		if (url === `${API}/myself`) {
			return Response.json({ accountId: BOT_ID, displayName: BOT_NAME, accountType: "app" });
		}
		const permissions = permissionsReply(url, { permissions: grants });
		if (permissions) return permissions;
		if (refetch && url === `${API}/issue/KAN-10/comment/10207`) {
			return Response.json({ ...v2MentionBot.comment, body: refetchBody, visibility: refetchVisibility });
		}
		if (init?.method === "GET" && url.startsWith(`${API}/issue/KAN-10/comment/`)) {
			return Response.json(currentComments.get(url.split("/").pop()!) ?? null);
		}
		if (init?.method === "PUT" && url.startsWith(`${API}/issue/KAN-10/comment/`)) {
			const rejected = emptyBody(init);
			if (rejected) return rejected;
			const id = url.slice(`${API}/issue/KAN-10/comment/`.length);
			edited.push({ id, ...JSON.parse(String(init.body)) });
			return Response.json({
				id,
				author: { accountId: BOT_ID, displayName: BOT_NAME, accountType: "app" },
				body: JSON.parse(String(init.body)).body,
				created: "2026-12-01T00:00:00.000+0000",
				updated: "2026-12-01T00:00:01.000+0000",
			});
		}
		if (url === `${API}/issue/KAN-10/comment` && init?.method === "POST") {
			const rejected = emptyBody(init);
			if (rejected) return rejected;
			posted.push(JSON.parse(String(init.body)));
			return Response.json({
				id: "99999",
				author: { accountId: BOT_ID, displayName: BOT_NAME, accountType: "app" },
				body: { version: 1, type: "doc", content: [] },
				created: "2026-12-01T00:00:00.000+0000",
				updated: "2026-12-01T00:00:00.000+0000",
			});
		}
		return new Response("{}", { status: 404 });
	});
	vi.stubGlobal("fetch", fetchMock);
	return { posted, edited };
}

function createBot(
	botName?: string,
	chatOptions: { logger?: Logger; streamingUpdateIntervalMs?: number; fallbackStreamingPlaceholderText?: string | null } = {},
	{ streaming = false } = {},
) {
	const adapter = createJiraAdapter({
		cloudId: CLOUD_ID,
		email: "e",
		apiToken: "t",
		webhookSecret: SECRET,
		streaming,
		...(botName ? { botName } : {}),
	});
	const chat = new Chat({
		userName: "chat-bot",
		adapters: { jira: adapter },
		state: createMemoryState(),
		logger: "silent",
		...chatOptions,
	});
	return { adapter, chat };
}

/** Sends a signed webhook through the Chat SDK and waits for the handlers. */
async function deliver(chat: Chat<{ jira: ReturnType<typeof createJiraAdapter> }>, fixture: unknown) {
	const { comment } = fixture as JiraRawMessage;
	currentComments.set(comment.id, comment);
	const body = JSON.stringify(fixture);
	const pending: Promise<unknown>[] = [];
	const response = await chat.webhooks.jira(
		new Request("https://example.com/api/webhooks/jira", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Hub-Signature": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
			},
			body,
		}),
		{ waitUntil: (p: Promise<unknown>) => pending.push(p) },
	);
	// Handlers can schedule more work, so drain until nothing new arrives.
	let done = 0;
	while (done < pending.length) {
		const batch = pending.slice(done);
		done = pending.length;
		await Promise.all(batch);
	}
	return response;
}

describe("Chat SDK integration", () => {
	afterEach(() => {
		currentComments.clear();
		vi.unstubAllGlobals();
	});

	it("keeps SDK routing diagnostics without emitting the message, identities or handler errors", async () => {
		mockJira();
		const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
		sink.child.mockReturnValue(sink);
		const { chat } = createBot(undefined, { logger: createJiraChatLogger(sink) });
		const body = "private comment content";
		const author = { ...v2MentionBot.comment.author, displayName: "Private Author", accountId: "private-account-id" };
		const handled = vi.fn();
		chat.onNewMention(async (_thread, message) => {
			handled(message.text, message.author.userId);
			throw new Error(body);
		});
		await deliver(chat, { ...v2MentionBot, comment: { ...v2MentionBot.comment, author, body: `[~accountid:${BOT_ID}] ${body}` } });

		expect(handled).toHaveBeenCalledWith(expect.stringContaining(body), author.accountId);
		expect(sink.debug).toHaveBeenCalled();
		expect(sink.error).toHaveBeenCalled();
		const calls = [...sink.debug.mock.calls, ...sink.info.mock.calls, ...sink.warn.mock.calls, ...sink.error.mock.calls];
		for (const call of calls) expect(call).toHaveLength(1);
		const log = JSON.stringify(calls);
		for (const value of [body, author.displayName, author.accountId, BOT_ID, BOT_NAME]) {
			expect(log).not.toContain(value);
		}
	});

	it.each([false, true])("preserves a restricted mention's audience on streamed posts (incremental=%s)", async (streaming) => {
		const { posted, edited } = mockJira();
		const { chat } = createBot(undefined, {}, { streaming });
		const visibility = { type: "role", value: "Member", identifier: "Member" };
		const expectedVisibility = { type: "role", identifier: "Member" };
		chat.onNewMention(async (thread) => { await thread.post(chunks("private reply")); });
		await deliver(chat, { ...v2MentionBot, comment: { ...v2MentionBot.comment, visibility } });
		expect(posted).toHaveLength(1);
		expect(posted[0]).toHaveProperty("visibility", expectedVisibility);
		if (streaming) expect(edited.length).toBeGreaterThan(0);
		for (const edit of edited) expect(edit.visibility).toEqual(expectedVisibility);
	});

	it("uses the REST restriction when only the fetched comment specifies one", async () => {
		const visibility = { type: "group", value: "Engineering", identifier: "group-id" };
		const { posted } = mockJira({ refetch: true, refetchVisibility: visibility });
		const { chat } = createBot();
		chat.onNewMention(async (thread) => { await thread.post("reply"); });
		await deliver(chat, v2MentionBot);
		expect(posted).toHaveLength(1);
		expect(posted[0]).toHaveProperty("visibility", { type: "group", identifier: "group-id" });
	});

	it.each([v2MentionBot.comment.body, MENTION_ADF])("skips a mention when Jira and the webhook name different groups", async (body) => {
		const { posted } = mockJira({ refetch: true, refetchVisibility: { type: "group", value: "QA" } });
		const { chat } = createBot();
		chat.onNewMention(async (thread) => { await thread.post("reply"); });
		await deliver(chat, { ...v2MentionBot, comment: { ...v2MentionBot.comment, body, visibility: { type: "group", value: "Dev" } } });
		expect(posted).toHaveLength(0);
	});

	it("keeps concurrent role, group and unrestricted replies on one issue separate", async () => {
		const { posted } = mockJira();
		const { chat } = createBot();
		const audiences = [undefined, { type: "role", value: "Developers" }, { type: "group", value: "QA" }];
		chat.onNewMention(async (thread, message) => { await thread.post(message.id); });
		await Promise.all(audiences.map((visibility, i) => deliver(chat, {
			...v2MentionBot, comment: { ...v2MentionBot.comment, id: String(2200 + i), visibility },
		})));
		expect(posted).toHaveLength(3);
		for (const [i, visibility] of audiences.entries()) {
			const reply = posted.find((item) => JSON.stringify(item).includes(String(2200 + i)));
			expect(reply).toBeDefined();
			expect((reply as { visibility?: unknown }).visibility).toEqual(visibility);
		}
	});

	it("calls onNewMention when the bot is @mentioned", async () => {
		mockJira();
		const { chat } = createBot();
		const mentions: Message<JiraRawMessage>[] = [];
		chat.onNewMention(async (_thread, message) => {
			mentions.push(message as Message<JiraRawMessage>);
		});

		const response = await deliver(chat, v2MentionBot);

		expect(response.status).toBe(200);
		expect(mentions).toHaveLength(1);
		expect(mentions[0]?.isMention).toBe(true);
		expect(mentions[0]?.threadId).toBe("jira:KAN-10");
		expect(mentions[0]?.text).toBe(`@${BOT_ID} hello`);
	});

	it("detects the mention from Jira's data even when the text doesn't match the bot's name", async () => {
		// botName differs from the Jira display name, so the Chat SDK's own
		// "@name" text check can't match "@jirachatbot". Only the adapter's
		// account-ID check finds the mention.
		mockJira({ refetch: true });
		const { chat } = createBot("assistant");
		const mentions: Message[] = [];
		chat.onNewMention(async (_thread, message) => {
			mentions.push(message);
		});

		await deliver(chat, v2MentionBot);

		expect(mentions).toHaveLength(1);
		expect(mentions[0]?.text).toBe(`@${BOT_NAME} hello`);
	});

	it("keeps an issue key that Jira turned into a smart link, and statuses and dates", async () => {
		// Typing KAN-15 in Jira's editor stores an inlineCard: a URL with no
		// text node. It used to vanish from message.text.
		mockJira({
			refetch: true,
			refetchBody: {
				version: 1,
				type: "doc",
				content: [
					{
						type: "paragraph",
						content: [
							{ type: "mention", attrs: { id: BOT_ID, text: `@${BOT_NAME}` } },
							{ type: "text", text: " what's the status of " },
							{ type: "inlineCard", attrs: { url: "https://example.atlassian.net/browse/KAN-15" } },
							{ type: "text", text: "? It was " },
							{ type: "status", attrs: { text: "IN PROGRESS", color: "blue" } },
							{ type: "text", text: " on " },
							{ type: "date", attrs: { timestamp: "1764633600000" } },
						],
					},
					{ type: "blockCard", attrs: { url: "https://example.atlassian.net/browse/KAN-16" } },
				],
			},
		});
		const { chat } = createBot();
		const mentions: Message[] = [];
		chat.onNewMention(async (_thread, message) => {
			mentions.push(message);
		});

		await deliver(chat, v2MentionBot);

		expect(mentions).toHaveLength(1);
		expect(mentions[0]?.text).toBe(
			`@${BOT_NAME} what's the status of https://example.atlassian.net/browse/KAN-15? It was [IN PROGRESS] on 2025-12-02\n\nhttps://example.atlassian.net/browse/KAN-16`,
		);
		expect(stringifyMarkdown(mentions[0]!.formatted)).toContain("<https://example.atlassian.net/browse/KAN-16>");
	});

	it("reads the bot's name from /myself", async () => {
		mockJira();
		const { adapter, chat } = createBot();
		await chat.initialize();

		expect(adapter.userName).toBe(BOT_NAME);
		expect(adapter.botUserId).toBe(BOT_ID);
	});

	it("doesn't call onNewMention when someone else is mentioned", async () => {
		mockJira();
		const { chat } = createBot();
		const mentions = vi.fn();
		chat.onNewMention(mentions);

		await deliver(chat, v2MentionOther);

		expect(mentions).not.toHaveBeenCalled();
	});

	it("doesn't react to the bot's own comments", async () => {
		mockJira();
		const { chat } = createBot();
		const mentions = vi.fn();
		const subscribed = vi.fn();
		chat.onNewMention(mentions);
		chat.onSubscribedMessage(subscribed);

		await deliver(chat, v2ByBot);

		expect(mentions).not.toHaveBeenCalled();
		expect(subscribed).not.toHaveBeenCalled();
	});

	it("follows the thread after a mention, and gets follow-ups via onSubscribedMessage", async () => {
		mockJira();
		const { chat } = createBot();
		const followUps: Message[] = [];
		chat.onNewMention(async (thread) => {
			await thread.subscribe();
		});
		chat.onSubscribedMessage(async (_thread, message) => {
			followUps.push(message);
		});

		await deliver(chat, v2MentionBot);
		await deliver(chat, v2Plain); // same issue, no mention

		expect(followUps).toHaveLength(1);
		expect(followUps[0]?.text).toBe("cmt");
		expect(followUps[0]?.isMention).toBe(false);
	});

	describe("edited comments", () => {
		const editOf = <T extends { comment: object }>(fixture: T, body: string, updated: string) => ({
			...fixture,
			webhookEvent: "comment_updated",
			comment: { ...fixture.comment, body, updated },
		});

		it("calls onNewMention when a mention is added by editing, within the SDK's duplicate window", async () => {
			mockJira();
			const { chat } = createBot();
			const mentions: Message[] = [];
			chat.onNewMention(async (_thread, message) => {
				mentions.push(message);
			});

			await deliver(chat, v2Plain); // no mention: no handler
			await deliver(chat, editOf(v2Plain, `cmt [~accountid:${BOT_ID}]`, "2026-12-01T14:53:00.000+1100"));

			expect(mentions).toHaveLength(1);
			expect(mentions[0]?.id).toMatch(/^10206:edit:\d+$/);
			expect(mentions[0]?.isMention).toBe(true);
		});

		it("attributes an edited mention and the reply to its editor, preserving the original writer", async () => {
			const { posted } = mockJira();
			const { chat, adapter } = createBot();
			const editor = { accountId: "editor-2", displayName: "Editor Two", accountType: "atlassian" };
			const mentions: Message<JiraRawMessage>[] = [];
			chat.onNewMention(async (thread, message) => {
				mentions.push(message as Message<JiraRawMessage>);
				await thread.post(thread.mentionUser(message.author.userId));
			});
			const edit = editOf(v2ByBot, `[~accountid:${BOT_ID}] please check`, "2026-12-02T00:00:00Z");
			await deliver(chat, { ...edit, comment: { ...edit.comment, updateAuthor: editor } });

			expect(mentions).toHaveLength(1);
			const message = mentions[0]!;
			expect(message.author).toMatchObject({
				userId: editor.accountId, userName: editor.displayName, fullName: editor.displayName,
				isBot: false, isMe: false,
			});
			expect(message.raw.comment.author).toEqual(v2ByBot.comment.author);
			expect(message.raw.comment.updateAuthor).toEqual(editor);
			expect(adapter.parseMessage(message.raw).author).toEqual(message.author);
			expect(posted).toMatchObject([{ body: { content: [{ content: [
				{ type: "mention", attrs: { id: editor.accountId, text: "@Editor Two" } },
			] }] } }]);
		});

		it("doesn't answer the same comment twice when a mention is edited", async () => {
			mockJira();
			const { chat } = createBot();
			const mentions = vi.fn();
			chat.onNewMention(mentions);

			await deliver(chat, v2MentionBot);
			await deliver(chat, editOf(v2MentionBot, `[~accountid:${BOT_ID}] hello again`, "2026-12-01T14:53:00.000+1100"));

			expect(mentions).toHaveBeenCalledTimes(1);
		});

		it("ignores the edit webhooks Jira sends while the bot streams a reply", async () => {
			mockJira();
			const { chat } = createBot();
			const mentions = vi.fn();
			const subscribed = vi.fn();
			chat.onNewMention(mentions);
			chat.onSubscribedMessage(subscribed);

			await deliver(chat, { ...v2ByBot, webhookEvent: "comment_updated" });

			expect(mentions).not.toHaveBeenCalled();
			expect(subscribed).not.toHaveBeenCalled();
		});
	});

	/** Yields text chunks with a short pause, like a model streaming tokens. */
	async function* chunks(...parts: Array<string | StreamChunk>) {
		for (const part of parts) {
			await new Promise((resolve) => setTimeout(resolve, 15));
			yield part;
		}
	}
	const textOf = (body: unknown) => JSON.stringify(body);

	describe("streamed replies, with streaming off (the default)", () => {
		it("waits for the whole answer and posts it as one comment, with no edits", async () => {
			const { posted, edited } = mockJira();
			const { chat } = createBot(undefined, { streamingUpdateIntervalMs: 5 });
			chat.onNewMention(async (thread) => {
				await thread.post(chunks("\n", "Looking ", "into **KAN-10**", "\n\n```ts\nconst x = 1;\n```"));
			});

			await deliver(chat, v2MentionBot);

			expect(posted).toHaveLength(1);
			expect(edited).toHaveLength(0);
			const body = textOf((posted[0] as { body: unknown }).body);
			expect(body).toContain('"text":"KAN-10","marks":[{"type":"strong"}]');
			expect(body).toContain('"type":"codeBlock","attrs":{"language":"ts"}');
			expect(body).not.toContain('"text":"..."');
		});

		it("is the default when neither the config nor JIRA_STREAMING turns streaming on", async () => {
			vi.stubEnv("JIRA_STREAMING", "");
			try {
				const { posted, edited } = mockJira();
				const adapter = createJiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t", webhookSecret: SECRET });
				const chat = new Chat({
					userName: "chat-bot",
					adapters: { jira: adapter },
					state: createMemoryState(),
					logger: "silent",
					streamingUpdateIntervalMs: 5,
				});
				chat.onNewMention(async (thread) => {
					await thread.post(chunks("one ", "two ", "three"));
				});

				await deliver(chat, v2MentionBot);

				expect(posted).toHaveLength(1);
				expect(edited).toHaveLength(0);
				expect(textOf((posted[0] as { body: unknown }).body)).toContain("one two three");
			} finally {
				vi.unstubAllEnvs();
			}
		});

		it("returns the posted comment, with the full answer as its text", async () => {
			mockJira();
			const { chat } = createBot();
			let sent: { id: string; text: string } | undefined;
			chat.onNewMention(async (thread) => {
				sent = await thread.post(chunks("Hello ", "**there**"));
			});

			await deliver(chat, v2MentionBot);

			expect(sent?.id).toBe("99999");
			expect(sent?.text).toBe("Hello there");
		});

		it("keeps text chunks and leaves out task and plan updates", async () => {
			const { posted } = mockJira();
			const { chat } = createBot();
			chat.onNewMention(async (thread) => {
				await thread.post(
					chunks(
						{ type: "plan_update", title: "Plan" },
						{ type: "task_update", id: "1", title: "Searching", status: "in_progress" },
						{ type: "markdown_text", text: "Found " },
						"it",
					),
				);
			});

			await deliver(chat, v2MentionBot);

			const body = textOf((posted[0] as { body: unknown }).body);
			expect(body).toContain("Found it");
			expect(body).not.toContain("Searching");
			expect(body).not.toContain("Plan");
		});

		it("turns a mention split across chunks into a real one", async () => {
			const { posted } = mockJira();
			const { chat } = createBot();
			chat.onNewMention(async (thread, message) => {
				const mention = thread.mentionUser(message.author.userId);
				await thread.post(chunks("Thanks ", mention.slice(0, 6), mention.slice(6), " done"));
			});

			await deliver(chat, v2MentionBot);

			const body = textOf((posted[0] as { body: unknown }).body);
			expect(body).toContain(`"type":"mention","attrs":{"id":"${v2MentionBot.comment.author.accountId}"`);
			expect(body).not.toContain("<@");
		});

		it("posts a placeholder instead of failing when the whole answer is whitespace", async () => {
			const { posted } = mockJira();
			const { chat } = createBot();
			let failure: unknown;
			chat.onNewMention(async (thread) => {
				await thread.post(chunks("  ", "\n")).catch((error: unknown) => {
					failure = error;
				});
			});

			await deliver(chat, v2MentionBot);

			expect(failure).toBeUndefined();
			expect(posted).toHaveLength(1);
			expect(textOf((posted[0] as { body: unknown }).body)).toContain('"text":"..."');
		});
	});

	describe("streaming replies, with streaming on", () => {
		const streamingBot = (chatOptions: { fallbackStreamingPlaceholderText?: string | null } = {}) =>
			createBot(undefined, { streamingUpdateIntervalMs: 5, ...chatOptions }, { streaming: true });

		it("posts only the finished reply when the bot cannot edit comments", async () => {
			const { posted, edited } = mockJira({ grants: {
				...SAFE_PERMISSIONS.permissions,
				EDIT_OWN_COMMENTS: { key: "EDIT_OWN_COMMENTS", havePermission: false },
			} });
			const { chat } = streamingBot();
			chat.onNewMention(async (thread) => {
				await thread.post(chunks("finished ", "reply"));
			});
			await deliver(chat, v2MentionBot);
			expect(posted).toHaveLength(1);
			expect(JSON.stringify(posted[0])).toContain("finished reply");
			expect(edited).toHaveLength(0);
		});

		it("posts a placeholder, edits it as text arrives, and ends with the full answer", async () => {
			const { posted, edited } = mockJira();
			const { chat } = streamingBot();
			chat.onNewMention(async (thread) => {
				await thread.post(chunks("Looking ", "into **KAN-10**", "\n\n```ts\nconst x = 1;\n```"));
			});

			await deliver(chat, v2MentionBot);

			expect(posted).toHaveLength(1);
			expect(textOf((posted[0] as { body: unknown }).body)).toContain('"text":"..."');
			expect(edited.length).toBeGreaterThanOrEqual(1);
			expect(new Set(edited.map((e) => e.id))).toEqual(new Set(["99999"]));
			const final = edited.at(-1)?.body;
			expect(textOf(final)).toContain('"text":"KAN-10","marks":[{"type":"strong"}]');
			expect(textOf(final)).toContain('"type":"codeBlock","attrs":{"language":"ts"}');
			expect(textOf(final)).toContain("const x = 1;");
		});

		it("works without a placeholder when the stream starts with a newline, as Cline's settings do", async () => {
			const { posted, edited } = mockJira();
			const { chat } = streamingBot({ fallbackStreamingPlaceholderText: null });
			let failure: unknown;
			chat.onNewMention(async (thread) => {
				await thread.post(chunks("\n", "Hello ", "there")).catch((error: unknown) => {
					failure = error;
				});
			});

			await deliver(chat, v2MentionBot);

			expect(failure).toBeUndefined();
			expect(posted).toHaveLength(1);
			expect(textOf(edited.at(-1)?.body)).toContain("Hello there");
		});

		it("doesn't fail when the whole answer is whitespace", async () => {
			const { posted } = mockJira();
			const { chat } = streamingBot();
			let failure: unknown;
			chat.onNewMention(async (thread) => {
				await thread.post(chunks("  ", "\n")).catch((error: unknown) => {
					failure = error;
				});
			});

			await deliver(chat, v2MentionBot);

			expect(failure).toBeUndefined();
			expect(posted).toHaveLength(1);
		});

		it("turns a mention into a real one once it's complete", async () => {
			const { edited } = mockJira();
			const { chat } = streamingBot();
			chat.onNewMention(async (thread, message) => {
				const mention = thread.mentionUser(message.author.userId);
				await thread.post(chunks("Thanks ", mention.slice(0, 6), mention.slice(6), " done"));
			});

			await deliver(chat, v2MentionBot);

			const final = textOf(edited.at(-1)?.body);
			expect(final).toContain(`"type":"mention","attrs":{"id":"${v2MentionBot.comment.author.accountId}"`);
			expect(final).not.toContain("<@");
		});

		it("ignores the edit webhooks its own streaming causes", async () => {
			mockJira();
			const { chat } = streamingBot();
			const mentions = vi.fn();
			chat.onNewMention(mentions);
			const streamedEdit = {
				...v2ByBot,
				webhookEvent: "comment_updated",
				comment: { ...v2ByBot.comment, id: "99999", body: `partial answer [~accountid:${BOT_ID}]` },
			};

			await deliver(chat, streamedEdit);

			expect(mentions).not.toHaveBeenCalled();
		});
	});

	describe("typing indicators", () => {
		it("answers when the handler shows typing first, as Cline's connectors do", async () => {
			const { posted } = mockJira();
			const { chat } = createBot();
			chat.onNewMention(async (thread) => {
				await thread.startTyping("Thinking...");
				await thread.post("Here's my answer");
			});

			await deliver(chat, v2MentionBot);

			expect(posted).toHaveLength(1);
			expect(JSON.stringify(posted[0])).toContain("Here's my answer");
		});
	});

	describe("mentioning people in replies", () => {
		const AUTHOR = v2MentionBot.comment.author.accountId;
		const AUTHOR_NAME = v2MentionBot.comment.author.displayName;
		const mentionsIn = (doc: unknown) => {
			const found: Array<{ id?: string; text?: string }> = [];
			const visit = (node: { type?: string; attrs?: { id?: string; text?: string }; content?: unknown[] }) => {
				if (node?.type === "mention") found.push(node.attrs ?? {});
				node?.content?.forEach((c) => visit(c as never));
			};
			visit(doc as never);
			return found;
		};

		it("turns thread.mentionUser() into a real Jira mention, with the author's name", async () => {
			const { posted } = mockJira();
			const { chat } = createBot();
			chat.onNewMention(async (thread, message) => {
				await thread.post(`Thanks ${thread.mentionUser(message.author.userId)}, on it`);
			});

			await deliver(chat, v2MentionBot);

			const body = (posted[0] as { body: unknown }).body;
			expect(mentionsIn(body)).toEqual([{ id: AUTHOR, text: `@${AUTHOR_NAME}` }]);
			expect(JSON.stringify(body)).not.toContain("<@");
		});

		it("works in markdown replies", async () => {
			const { posted } = mockJira();
			const { chat } = createBot();
			chat.onNewMention(async (thread, message) => {
				await thread.post({ markdown: `**Done**, ${thread.mentionUser(message.author.userId)}` });
			});

			await deliver(chat, v2MentionBot);

			expect(mentionsIn((posted[0] as { body: unknown }).body)).toEqual([{ id: AUTHOR, text: `@${AUTHOR_NAME}` }]);
		});

		it("leaves raw replies literal", async () => {
			const { posted } = mockJira();
			const { chat } = createBot();
			chat.onNewMention(async (thread) => {
				await thread.post({ raw: "literal <@someone>" });
			});

			await deliver(chat, v2MentionBot);

			const body = (posted[0] as { body: unknown }).body;
			expect(mentionsIn(body)).toEqual([]);
			expect(JSON.stringify(body)).toContain("literal <@someone>");
		});
	});

	it("replies to a mention as a comment on the issue", async () => {
		const { posted } = mockJira();
		const { chat } = createBot();
		chat.onNewMention(async (thread) => {
			await thread.post({ markdown: "**On it**" });
		});

		await deliver(chat, v2MentionBot);

		expect(posted).toHaveLength(1);
		expect(JSON.stringify(posted[0])).toContain("On it");
	});
});
