import { describe, expect, it } from "vitest";
import {
	commentBodyToAdf,
	isBotAccount,
	isServiceAccount,
	mentionsAccount,
	parseCommentResponse,
	parseCommentWebhook,
} from "../src/message-parser.js";
import type { JiraCommentWebhookPayload, JiraComment, AdfDocument } from "../src/types.js";
import commentCreatedFixture from "./fixtures/comment-created.json";
import v2ByBot from "./fixtures/v2/comment-created-by-bot.json";
import v2Formatted from "./fixtures/v2/comment-created-formatted.json";
import v2MentionBot from "./fixtures/v2/comment-created-mention-bot.json";
import v2MentionOther from "./fixtures/v2/comment-created-mention-other.json";
import v2Plain from "./fixtures/v2/comment-created-plain.json";
import v2Updated from "./fixtures/v2/comment-updated-mention-added.json";

describe("parseCommentWebhook", () => {
	it("parses a comment_created payload into a Message", () => {
		const msg = parseCommentWebhook(
			commentCreatedFixture as unknown as JiraCommentWebhookPayload,
		);
		expect(msg.id).toBe("10100");
		expect(msg.threadId).toBe("jira:PROJ-42");
		expect(msg.text).toContain("root cause");
		expect(msg.text).toContain("session timeout");
		expect(msg.author.userId).toBe("557058:user-001");
		expect(msg.author.userName).toBe("Alice Smith");
		expect(msg.author.isMe).toBe(false);
	});

	it("sets isMe when bot account matches", () => {
		const msg = parseCommentWebhook(
			commentCreatedFixture as unknown as JiraCommentWebhookPayload,
			"557058:user-001",
		);
		expect(msg.author.isMe).toBe(true);
	});

	it("detects edited comments", () => {
		const payload = {
			...commentCreatedFixture,
			comment: {
				...commentCreatedFixture.comment,
				updated: "2026-04-10T13:00:00.000+0000",
			},
		};
		const msg = parseCommentWebhook(
			payload as unknown as JiraCommentWebhookPayload,
		);
		expect(msg.metadata.edited).toBe(true);
		expect(msg.metadata.editedAt).toBeDefined();
	});

	it("preserves raw data", () => {
		const msg = parseCommentWebhook(
			commentCreatedFixture as unknown as JiraCommentWebhookPayload,
		);
		expect(msg.raw.comment).toBeDefined();
		expect(msg.raw.issue).toBeDefined();
		expect(msg.raw.issue.key).toBe("PROJ-42");
	});

	it("generates formatted mdast content", () => {
		const msg = parseCommentWebhook(
			commentCreatedFixture as unknown as JiraCommentWebhookPayload,
		);
		expect(msg.formatted.type).toBe("root");
		expect(msg.formatted.children.length).toBeGreaterThan(0);
	});
});

describe("parseCommentResponse", () => {
	it("parses a comment API response into a Message", () => {
		const comment: JiraComment = {
			id: "200",
			author: {
				accountId: "557058:bot-001",
				displayName: "Bot",
			},
			body: {
				version: 1,
				type: "doc",
				content: [
					{
						type: "paragraph",
						content: [{ type: "text", text: "Bot reply" }],
					},
				],
			},
			created: "2026-04-10T14:00:00.000+0000",
			updated: "2026-04-10T14:00:00.000+0000",
		};

		const msg = parseCommentResponse(comment, "ENG-100", "557058:bot-001");
		expect(msg.id).toBe("200");
		expect(msg.threadId).toBe("jira:ENG-100");
		expect(msg.text).toBe("Bot reply");
		expect(msg.author.isMe).toBe(true);
		expect(msg.author.userName).toBe("Bot");
	});

	it("keeps history attributed to the original writer after someone else edits", () => {
		const { comment, issue } = v2Updated;
		const updateAuthor = { ...comment.updateAuthor, accountId: "editor-2" };
		const msg = parseCommentResponse({ ...comment, updateAuthor }, issue.key, updateAuthor.accountId);
		expect(msg.author.userId).toBe(comment.author.accountId);
		expect(msg.author.isMe).toBe(false);
		expect(msg.raw.comment.updateAuthor).toEqual(updateAuthor);
	});
});

describe("real admin webhook payloads (REST v2 string bodies)", () => {
	const asPayload = (fixture: unknown) => fixture as JiraCommentWebhookPayload;

	it("reads the text of a plain comment", () => {
		const msg = parseCommentWebhook(asPayload(v2Plain));
		expect(typeof v2Plain.comment.body).toBe("string");
		expect(msg.text).toBe("cmt");
		expect(msg.formatted.children[0]?.type).toBe("paragraph");
	});

	it("keeps a mention of the bot as @<accountId>", () => {
		const msg = parseCommentWebhook(asPayload(v2MentionBot), "000000:account-2");
		expect(msg.text).toBe("@000000:account-2 hello");
	});

	it("keeps the formatting of a formatted comment", () => {
		const msg = parseCommentWebhook(asPayload(v2Formatted));
		expect(msg.formatted.children.map((n) => n.type)).toEqual(["paragraph", "list", "paragraph"]);
		expect(msg.text).toContain("my code");
	});

	it("reads the text of an edited comment", () => {
		const msg = parseCommentWebhook(asPayload(v2Updated));
		expect(msg.text).toBe("cmt @000000:account-2");
		expect(msg.metadata.edited).toBe(true);
	});

	it("accepts a payload without a top-level user", () => {
		expect("user" in v2Plain).toBe(false);
		expect(() => parseCommentWebhook(asPayload(v2Plain))).not.toThrow();
	});

	it("never returns empty text for a non-empty body", () => {
		for (const fixture of [v2Plain, v2MentionBot, v2MentionOther, v2Formatted, v2Updated, v2ByBot]) {
			expect(parseCommentWebhook(asPayload(fixture)).text.trim()).not.toBe("");
		}
	});
});

describe("commentBodyToAdf", () => {
	it("returns ADF unchanged", () => {
		const adf: AdfDocument = { version: 1, type: "doc", content: [] };
		expect(commentBodyToAdf(adf)).toBe(adf);
	});

	it("converts a wiki-markup string", () => {
		expect(commentBodyToAdf("*hi*").content?.[0]?.type).toBe("paragraph");
	});

	it("returns an empty doc for a missing body", () => {
		expect(commentBodyToAdf(undefined)).toEqual({ version: 1, type: "doc", content: [] });
		expect(commentBodyToAdf(null)).toEqual({ version: 1, type: "doc", content: [] });
	});
});

describe("parseCommentResponse with a string body", () => {
	it("converts the string", () => {
		const comment = { ...v2Plain.comment, body: "*from v2*" } as unknown as JiraComment;
		expect(parseCommentResponse(comment, "KAN-10").text).toBe("from v2");
	});
});

describe("isMention", () => {
	const BOT = "000000:account-2";
	const asPayload = (fixture: unknown) => fixture as JiraCommentWebhookPayload;

	it("is true when the bot is mentioned (v2 string body)", () => {
		expect(parseCommentWebhook(asPayload(v2MentionBot), BOT).isMention).toBe(true);
	});

	it("is false when someone else is mentioned", () => {
		expect(parseCommentWebhook(asPayload(v2MentionOther), BOT).isMention).toBe(false);
	});

	it("is false when nobody is mentioned", () => {
		expect(parseCommentWebhook(asPayload(v2Plain), BOT).isMention).toBe(false);
	});

	it("is true for an edited comment that mentions the bot", () => {
		expect(parseCommentWebhook(asPayload(v2Updated), BOT).isMention).toBe(true);
	});

	it("is undefined when the bot's ID is unknown, so the SDK can check the text", () => {
		expect(parseCommentWebhook(asPayload(v2MentionBot)).isMention).toBeUndefined();
	});

	it("is true for an ADF mention node", () => {
		const comment = {
			...v2Plain.comment,
			body: {
				version: 1,
				type: "doc",
				content: [
					{
						type: "paragraph",
						content: [{ type: "mention", attrs: { id: BOT, text: "@jirachatbot" } }],
					},
				],
			},
		} as unknown as JiraComment;
		expect(parseCommentResponse(comment, "KAN-10", BOT).isMention).toBe(true);
	});

	it("doesn't match the bot's name without a real mention", () => {
		const comment = { ...v2Plain.comment, body: "hey @jirachatbot" } as unknown as JiraComment;
		expect(parseCommentResponse(comment, "KAN-10", BOT).isMention).toBe(false);
	});

	it("ignores an account ID inside a code block", () => {
		const comment = {
			...v2Plain.comment,
			body: `{code}[~accountid:${BOT}]{code}`,
		} as unknown as JiraComment;
		expect(parseCommentResponse(comment, "KAN-10", BOT).isMention).toBe(false);
	});
});

describe("mentionsAccount", () => {
	const doc = (content: AdfDocument["content"]): AdfDocument => ({ version: 1, type: "doc", content });

	it("finds a mention nested in lists and tables", () => {
		const adf = doc([
			{
				type: "bulletList",
				content: [
					{
						type: "listItem",
						content: [
							{ type: "paragraph", content: [{ type: "mention", attrs: { id: "bot" } }] },
						],
					},
				],
			},
		]);
		expect(mentionsAccount(adf, "bot")).toBe(true);
		expect(mentionsAccount(adf, "someone-else")).toBe(false);
	});

	it("needs an exact ID match", () => {
		const adf = doc([{ type: "paragraph", content: [{ type: "mention", attrs: { id: "bot-2" } }] }]);
		expect(mentionsAccount(adf, "bot")).toBe(false);
	});

	it("handles an empty document", () => {
		expect(mentionsAccount(doc([]), "bot")).toBe(false);
	});
});

describe("isBot", () => {
	const asPayload = (fixture: unknown) => fixture as JiraCommentWebhookPayload;

	it("is true for a service account (accountType app)", () => {
		expect(v2ByBot.comment.author.accountType).toBe("app");
		expect(parseCommentWebhook(asPayload(v2ByBot)).author.isBot).toBe(true);
	});

	it("is false for a person (accountType atlassian)", () => {
		expect(parseCommentWebhook(asPayload(v2Plain)).author.isBot).toBe(false);
	});

	it.each([
		["app", true],
		["atlassian", false],
		["customer", false],
		["something-new", "unknown"],
		[undefined, "unknown"],
	])("maps accountType %j to %j", (accountType, expected) => {
		expect(isBotAccount({ accountType })).toBe(expected);
	});
});

describe("isServiceAccount", () => {
	it.each([
		[{ accountType: "app" }, true],
		[{ accountType: "atlassian" }, false],
		[{ accountType: "customer" }, false],
		[{ emailAddress: "jirabot-a1b2@serviceaccount.atlassian.com" }, true],
		[{ emailAddress: "Bot@ServiceAccount.Atlassian.com" }, true],
		[{ emailAddress: "bot@serviceaccount.atlassian.com.evil.example" }, false],
		[{ emailAddress: "bot@evil-serviceaccount.atlassian.com" }, false],
		[{}, false],
	])("treats %j as %j", (user, expected) => {
		expect(isServiceAccount(user)).toBe(expected);
	});

	it("is false without a user", () => {
		expect(isServiceAccount(undefined)).toBe(false);
	});
});
