/**
 * Integration tests against a real Jira Cloud instance.
 *
 * Exercises the full API path: authenticate, post/edit/delete comments,
 * fetch history, issue metadata, project info, and JQL search.
 *
 * Requires .env.test with valid credentials: JIRA_SITE (or JIRA_CLOUD_ID or
 * JIRA_API_BASE_URL), JIRA_EMAIL, JIRA_API_TOKEN, JIRA_TEST_PROJECT and
 * JIRA_TEST_ISSUE_KEY. Use a test issue: the tests add and delete comments.
 * JIRA_BOT_ACCOUNT_ID is optional; if set, it must match the token's account.
 *
 * Skipped, with the missing variables listed, if credentials are missing.
 * Run with: pnpm test:integration
 */
import { createMemoryState } from "@chat-adapter/state-memory";
import {
	Actions,
	Button,
	Card,
	CardLink,
	CardText,
	Divider,
	Field,
	Fields,
	LinkButton,
	parseMarkdown,
	Section,
	Table,
	ThreadImpl,
} from "chat";
import { config } from "dotenv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createJiraAdapter } from "../src/adapter.js";
import { JiraClient } from "../src/jira-client.js";
import { resolveApiBaseUrl } from "../src/site.js";
import { adfToPlainText, adfToMdast, mdastToAdf, textToAdf } from "../src/adf-converter.js";
import { parseCommentResponse } from "../src/message-parser.js";
import { encodeThreadId, decodeThreadId, channelIdFromThreadId } from "../src/thread-id.js";
import type { AdfDocument } from "../src/types.js";

config({ path: ".env.test" });

const site = process.env.JIRA_SITE;
const cloudId = process.env.JIRA_CLOUD_ID;
const apiBaseUrl = process.env.JIRA_API_BASE_URL;
const email = process.env.JIRA_EMAIL;
const apiToken = process.env.JIRA_API_TOKEN;
const configuredBotAccountId = process.env.JIRA_BOT_ACCOUNT_ID;
const testProject = process.env.JIRA_TEST_PROJECT;
const testIssueKey = process.env.JIRA_TEST_ISSUE_KEY;

const missing = [
	...(site || cloudId || apiBaseUrl ? [] : ["JIRA_SITE (or JIRA_CLOUD_ID or JIRA_API_BASE_URL)"]),
	...(email ? [] : ["JIRA_EMAIL"]),
	...(apiToken ? [] : ["JIRA_API_TOKEN"]),
	...(testProject ? [] : ["JIRA_TEST_PROJECT"]),
	...(testIssueKey ? [] : ["JIRA_TEST_ISSUE_KEY"]),
];
const canRun = missing.length === 0;

const skipReason = `missing ${missing.join(", ")} in .env.test or the environment`;
if (!canRun) {
	// Vitest hides console output from fully skipped files, so write directly.
	process.stderr.write(`Skipping the Jira integration tests: ${skipReason}\n`);
}

const suiteName = canRun
	? "Integration: Jira Cloud API"
	: `Integration: Jira Cloud API (skipped: ${skipReason})`;

describe.skipIf(!canRun)(suiteName, () => {
	let client: JiraClient;
	/** The token owner's account ID, from GET /myself. */
	let botAccountId: string;
	const createdCommentIds: string[] = [];

	beforeAll(async () => {
		const baseUrl = await resolveApiBaseUrl({ site, cloudId, apiBaseUrl });
		client = new JiraClient({ baseUrl, email: email!, apiToken: apiToken! });
		botAccountId = (await client.getCurrentUser()).accountId;
	});

	// --- Authentication ---

	it("authenticates and resolves current user", async () => {
		const user = await client.getCurrentUser();
		expect(user.accountId).toBeTruthy();
		expect(user.displayName).toBeTruthy();
	});

	it.skipIf(!configuredBotAccountId)(
		"JIRA_BOT_ACCOUNT_ID matches the token's account",
		() => {
			expect(
				configuredBotAccountId,
				"JIRA_BOT_ACCOUNT_ID doesn't match GET /myself. Remove it or fix it: a wrong value stops the bot recognising its own comments.",
			).toBe(botAccountId);
		},
	);

	it("runs as a service account or a regular account", async () => {
		const user = await client.getCurrentUser();
		expect(["app", "atlassian"], `Unexpected accountType ${JSON.stringify(user.accountType)} from GET /myself.`).toContain(
			user.accountType,
		);
		if (user.accountType !== "app") {
			process.stderr.write(
				`Note: .env.test uses ${user.accountType} account "${user.displayName}", not a service account. The adapter runs, but warns. A service account is recommended.\n`,
			);
		}
	});

	it("can check its own permissions, and has no admin rights", async () => {
		const result = await client.getMyPermissions([
			"ADMINISTER",
			"ADMINISTER_PROJECTS",
			"BROWSE_PROJECTS",
			"ADD_COMMENTS",
		]);
		expect(result.permissions.ADMINISTER?.havePermission).toBe(false);
		expect(result.permissions.ADMINISTER_PROJECTS?.havePermission).toBe(false);
		expect(result.permissions.BROWSE_PROJECTS?.havePermission).toBe(true);
		expect(result.permissions.ADD_COMMENTS?.havePermission).toBe(true);
	});

	it("starts the adapter and confirms the bot's identity", async () => {
		const adapter = createJiraAdapter({ site, cloudId, apiBaseUrl, email, apiToken });
		await adapter.initialize({ processMessage: () => {} } as never);

		expect(adapter.botUserId).toBe(botAccountId);
		expect(adapter.userName).toBeTruthy();
		expect(adapter.userName).not.toBe("jira-bot");
	});

	// --- Project Info ---

	it("fetches project info", async () => {
		const project = await client.getProject(testProject!);
		expect(project.key).toBe(testProject!);
		expect(project.name).toBeTruthy();
	});

	// --- Issue Info ---

	it("fetches issue metadata", async () => {
		const issue = await client.getIssue(testIssueKey!);
		expect(issue.key).toBe(testIssueKey!);
		expect(issue.fields?.summary).toBeTruthy();
		expect(issue.fields?.project?.key).toBe(testProject!);
	});

	// --- Comments CRUD ---

	let commentId: string;

	it("creates a comment with ADF body", async () => {
		const adf = textToAdf(`Integration test comment: ${Date.now()}`);
		const comment = await client.addComment(testIssueKey!, adf);
		commentId = comment.id;
		createdCommentIds.push(commentId);

		expect(comment.id).toBeTruthy();
		expect(comment.author.accountId).toBe(botAccountId);
		const text = adfToPlainText(comment.body);
		expect(text).toContain("Integration test comment");
	});

	it("creates a comment with rich ADF (bold, code, link)", async () => {
		const adf: AdfDocument = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [
						{ type: "text", text: "This is " },
						{ type: "text", text: "bold", marks: [{ type: "strong" }] },
						{ type: "text", text: " and " },
						{ type: "text", text: "code", marks: [{ type: "code" }] },
						{ type: "text", text: " with a " },
						{
							type: "text",
							text: "link",
							marks: [{ type: "link", attrs: { href: "https://example.com" } }],
						},
					],
				},
			],
		};
		const comment = await client.addComment(testIssueKey!, adf);
		createdCommentIds.push(comment.id);

		const text = adfToPlainText(comment.body);
		expect(text).toContain("bold");
		expect(text).toContain("code");
		expect(text).toContain("link");
	});

	it("edits the comment", async () => {
		const newAdf = textToAdf(`Edited comment: ${Date.now()}`);
		const updated = await client.updateComment(testIssueKey!, commentId, newAdf);

		const text = adfToPlainText(updated.body);
		expect(text).toContain("Edited comment");
		expect(updated.id).toBe(commentId);
	});

	// --- Fetch Comments ---

	it("lists comments on the issue", async () => {
		// Newest first: the test issue collects comments from every run, so the
		// one just posted may not be in the oldest 50.
		const result = await client.listComments(testIssueKey!, {
			orderBy: "-created",
			maxResults: 10,
		});
		expect(result.comments.length).toBeGreaterThanOrEqual(1);

		const found = result.comments.find((c) => c.id === commentId);
		expect(found).toBeTruthy();
	});

	it("fetches a single comment", async () => {
		const comment = await client.getComment(testIssueKey!, commentId);
		expect(comment.id).toBe(commentId);
		expect(comment.author.accountId).toBeTruthy();
		// The adapter re-fetches v2 webhook comments this way to get ADF.
		expect(typeof comment.body).toBe("object");
		expect((comment.body as AdfDocument).type).toBe("doc");
	});

	// --- Parse Comment into Message ---

	it("parses a comment into a Chat SDK Message", async () => {
		const comment = await client.getComment(testIssueKey!, commentId);
		const msg = parseCommentResponse(comment, testIssueKey!, botAccountId);

		expect(msg.id).toBe(commentId);
		expect(msg.threadId).toBe(`jira:${testIssueKey!}`);
		expect(msg.text).toContain("Edited comment");
		expect(msg.author.isMe).toBe(true);
		expect(msg.formatted.type).toBe("root");
	});

	// --- ADF Round-trip ---

	it("round-trips markdown through mdast → ADF → mdast", () => {
		const originalAst = {
			type: "root" as const,
			children: [
				{
					type: "paragraph" as const,
					children: [
						{ type: "text" as const, value: "Hello " },
						{
							type: "strong" as const,
							children: [{ type: "text" as const, value: "world" }],
						},
					],
				},
			],
		};

		const adf = mdastToAdf(originalAst);
		expect(adf.type).toBe("doc");

		const backToMdast = adfToMdast(adf);
		expect(backToMdast.children[0]!.type).toBe("paragraph");
	});

	// --- Thread ID with real data ---

	it("encodes and decodes thread ID with real issue key", () => {
		const threadId = encodeThreadId({ issueKey: testIssueKey! });
		expect(threadId).toBe(`jira:${testIssueKey!}`);

		const decoded = decodeThreadId(threadId);
		expect(decoded.issueKey).toBe(testIssueKey!);

		const channel = channelIdFromThreadId(threadId);
		expect(channel).toBe(`jira:${testProject!}`);
	});

	// --- JQL Search ---

	it("searches issues via JQL", async () => {
		// By key: the test issue isn't necessarily among the project's newest.
		const result = await client.search(
			`project = "${testProject!}" AND key = "${testIssueKey!}" ORDER BY created DESC`,
			{ maxResults: 5 },
		);
		expect(result.issues.length).toBeGreaterThanOrEqual(1);

		const found = result.issues.find((i) => i.key === testIssueKey!);
		expect(found).toBeTruthy();
	});

	// --- Delete Comments ---

	it("posts a real mention from <@accountId>, which Jira keeps", async () => {
		const adf = mdastToAdf(parseMarkdown(`Mention test: <@${botAccountId}>`));
		const created = await client.addComment(testIssueKey!, adf);
		createdCommentIds.push(created.id);

		const read = await client.getComment(testIssueKey!, created.id);
		const mention = JSON.stringify(read.body).match(/"type":"mention","attrs":\{[^}]*"id":"([^"]+)"/);
		expect(mention?.[1]).toBe(botAccountId);
	});

	it("streams a reply through the Chat SDK's post-then-edit fallback, with streaming on", async () => {
		const adapter = createJiraAdapter({ site, cloudId, apiBaseUrl, email, apiToken, streaming: true });
		await adapter.initialize({ processMessage: () => {} } as never);
		const state = createMemoryState();
		await state.connect();
		const thread = new ThreadImpl({
			adapter,
			id: `jira:${testIssueKey}`,
			channelId: `jira:${testProject}`,
			stateAdapter: state,
			streamingUpdateIntervalMs: 500,
			fallbackStreamingPlaceholderText: null,
		});
		async function* answer() {
			for (const part of ["\n", "Streaming ", "test: ", "**done**"]) {
				await new Promise((resolve) => setTimeout(resolve, 400));
				yield part;
			}
		}

		const sent = await thread.post(answer());
		createdCommentIds.push(sent.id);

		const read = await client.getComment(testIssueKey!, sent.id);
		expect(adfToPlainText(read.body as AdfDocument)).toContain("Streaming test: done");
		expect(read.created).not.toBe(read.updated);
	}, 30000);

	it("posts a streamed reply as one comment, never edited, with streaming off", async () => {
		const adapter = createJiraAdapter({ site, cloudId, apiBaseUrl, email, apiToken, streaming: false });
		await adapter.initialize({ processMessage: () => {} } as never);
		const state = createMemoryState();
		await state.connect();
		const thread = new ThreadImpl({
			adapter,
			id: `jira:${testIssueKey}`,
			channelId: `jira:${testProject}`,
			stateAdapter: state,
			streamingUpdateIntervalMs: 500,
			fallbackStreamingPlaceholderText: null,
		});
		async function* answer() {
			for (const part of ["\n", "One-comment ", "test: ", "**done**"]) {
				await new Promise((resolve) => setTimeout(resolve, 200));
				yield part;
			}
		}

		const sent = await thread.post(answer());
		createdCommentIds.push(sent.id);

		const read = await client.getComment(testIssueKey!, sent.id);
		expect(adfToPlainText(read.body as AdfDocument)).toContain("One-comment test: done");
		expect(read.created).toBe(read.updated);
	}, 30000);

	// --- Through the adapter (Phase 4) ---

	it("posts markdown that breaks ADF rules unless the adapter fixes it", async () => {
		const adapter = createJiraAdapter({ site, cloudId, apiBaseUrl, email, apiToken });
		await adapter.initialize({ processMessage: () => {} } as never);
		const markdown = [
			"Phase 4 check: **`bold code`**, *`italic code`*",
			"```\n```",
			"> # Heading in a quote\n>\n> ---\n>> nested quote",
			"> | A | B |\n> | - | - |\n> | 1 | 2 |",
			"- # Heading in a list\n-\n- > quote in a list",
		].join("\n\n");

		const sent = await adapter.postMessage(`jira:${testIssueKey}`, { markdown });
		createdCommentIds.push(sent.id);

		const read = await client.getComment(testIssueKey!, sent.id);
		const text = adfToPlainText(read.body as AdfDocument);
		expect(text).toContain("bold code");
		expect(text).toContain("Heading in a quote");
		expect(text).toContain("nested quote");
	});

	it("posts a Chat SDK card", async () => {
		const adapter = createJiraAdapter({ site, cloudId, apiBaseUrl, email, apiToken });
		await adapter.initialize({ processMessage: () => {} } as never);
		const card = Card({
			title: "Phase 4 card",
			subtitle: "integration test",
			children: [
				CardText("Text with **bold**"),
				Fields([Field({ label: "Status", value: "OK" })]),
				Section([CardText("In a section")]),
				CardLink({ label: "Example", url: "https://example.com" }),
				Table({ headers: ["A", "B"], rows: [["1", ""]] }),
				Divider(),
				Actions([Button({ id: "x", label: "Left out" }), LinkButton({ label: "Open", url: "https://example.com" })]),
			],
		});

		const sent = await adapter.postMessage(`jira:${testIssueKey}`, card);
		createdCommentIds.push(sent.id);

		const text = adfToPlainText((await client.getComment(testIssueKey!, sent.id)).body as AdfDocument);
		for (const part of ["Phase 4 card", "integration test", "bold", "Status", "In a section", "Example", "Open"]) {
			expect(text).toContain(part);
		}
		expect(text).not.toContain("Left out");
	});

	it("pages comment history with the adapter's cursor", async () => {
		const adapter = createJiraAdapter({ site, cloudId, apiBaseUrl, email, apiToken });
		await adapter.initialize({ processMessage: () => {} } as never);
		const tag = `[paging ${Date.now()}]`;
		for (const n of [1, 2, 3]) {
			const sent = await adapter.postMessage(`jira:${testIssueKey}`, `${tag} ${n}`);
			createdCommentIds.push(sent.id);
		}

		// The default direction starts from the most recent comments, and the
		// cursor moves to older ones. Each page is oldest first.
		const recent = await adapter.fetchMessages(`jira:${testIssueKey}`, { limit: 2 });
		expect(recent.messages.map((m) => m.text)).toEqual([`${tag} 2`, `${tag} 3`]);
		expect(recent.nextCursor).toBeDefined();
		const older = await adapter.fetchMessages(`jira:${testIssueKey}`, { limit: 2, cursor: recent.nextCursor });
		expect(older.messages.at(-1)?.text).toBe(`${tag} 1`);

		// Forward starts from the oldest comment. The issue keeps comments from
		// earlier runs, so check only that the second page continues the first.
		const first = await adapter.fetchMessages(`jira:${testIssueKey}`, { limit: 2, direction: "forward" });
		expect(first.nextCursor).toBeDefined();
		const second = await adapter.fetchMessages(`jira:${testIssueKey}`, {
			limit: 2,
			direction: "forward",
			cursor: first.nextCursor,
		});
		const both = [...first.messages, ...second.messages];
		expect(both).toHaveLength(4);
		expect(new Set(both.map((m) => m.id)).size).toBe(4);
		const times = both.map((m) => m.metadata.dateSent.getTime());
		expect(times).toEqual([...times].sort((a, b) => a - b));
	});

	it("pages thread lists with Jira's nextPageToken", async () => {
		const adapter = createJiraAdapter({ site, cloudId, apiBaseUrl, email, apiToken });
		await adapter.initialize({ processMessage: () => {} } as never);
		const available = (await client.search(`project = "${testProject!}"`, { maxResults: 2 })).issues.length;

		const first = await adapter.listThreads(`jira:${testProject}`, { limit: 1 });
		expect(first.threads).toHaveLength(1);
		if (available < 2) {
			expect(first.nextCursor).toBeUndefined();
			return;
		}
		expect(first.nextCursor).toBeTruthy();
		const second = await adapter.listThreads(`jira:${testProject}`, { limit: 1, cursor: first.nextCursor });
		expect(second.threads).toHaveLength(1);
		expect(second.threads[0]!.id).not.toBe(first.threads[0]!.id);
	});

	it("edits and deletes through the adapter with an edit's message ID", async () => {
		const adapter = createJiraAdapter({ site, cloudId, apiBaseUrl, email, apiToken });
		await adapter.initialize({ processMessage: () => {} } as never);
		const sent = await adapter.postMessage(`jira:${testIssueKey}`, "[adapter edit] before");
		createdCommentIds.push(sent.id);
		const editId = `${sent.id}:edit:${Date.now()}`;

		await adapter.editMessage(`jira:${testIssueKey}`, editId, "[adapter edit] after");
		expect(adfToPlainText((await client.getComment(testIssueKey!, sent.id)).body as AdfDocument)).toBe("[adapter edit] after");

		await adapter.deleteMessage(`jira:${testIssueKey}`, editId);
		await expect(client.getComment(testIssueKey!, sent.id)).rejects.toThrow();
		createdCommentIds.splice(createdCommentIds.indexOf(sent.id), 1);
	});

	it("deletes the test comment", async () => {
		await client.deleteComment(testIssueKey!, commentId);

		// Verify it's gone. Newest first, because the test issue keeps comments
		// from earlier runs and the oldest 50 would never include it.
		const result = await client.listComments(testIssueKey!, { orderBy: "-created", maxResults: 50 });
		const found = result.comments.find((c) => c.id === commentId);
		expect(found).toBeUndefined();

		// Remove from cleanup list
		const idx = createdCommentIds.indexOf(commentId);
		if (idx !== -1) createdCommentIds.splice(idx, 1);
	});

	// --- Cleanup ---

	afterAll(async () => {
		if (!client || !testIssueKey) return;

		for (const id of createdCommentIds) {
			try {
				await client.deleteComment(testIssueKey, id);
			} catch {
				// Best-effort cleanup
			}
		}
	});
});
