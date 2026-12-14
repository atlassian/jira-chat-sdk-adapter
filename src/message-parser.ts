import { Message } from "chat";
import { adfToMdast, adfToPlainText } from "./adf-converter.js";
import { encodeThreadId } from "./thread-id.js";
import { wikiToAdf } from "./wiki-markup.js";
import type {
	AdfDocument,
	AdfNode,
	JiraComment,
	JiraCommentWebhookPayload,
	JiraRawMessage,
	JiraUser,
	JiraWebhookComment,
} from "./types.js";

/**
 * Returns a comment body as ADF. A wiki-markup string, as sent by Jira admin
 * webhooks, is converted with {@link wikiToAdf}.
 */
export function commentBodyToAdf(body: AdfDocument | string | null | undefined): AdfDocument {
	if (typeof body === "string") return wikiToAdf(body);
	if (body && typeof body === "object") return body;
	return { version: 1, type: "doc", content: [] };
}

/**
 * Whether an ADF document mentions an account, by account ID.
 *
 * Jira puts the account ID in every mention: `attrs.id` on ADF mention
 * nodes, and `[~accountid:<id>]` in wiki markup, which
 * {@link commentBodyToAdf} turns into mention nodes. Matching the ID avoids
 * the problems of matching display names, which change and can collide.
 */
export function mentionsAccount(adf: AdfDocument, accountId: string): boolean {
	const visit = (nodes: AdfNode[] | undefined): boolean =>
		(nodes ?? []).some(
			(node) =>
				(node.type === "mention" && node.attrs?.id === accountId) || visit(node.content),
		);
	return visit(adf.content);
}

/**
 * Whether a Jira account is a bot, from its `accountType`: `app` accounts,
 * which include service accounts, are bots. People are `atlassian`, or
 * `customer` for Jira Service Management customers.
 */
export function isBotAccount(user: Pick<JiraUser, "accountType"> | undefined): boolean | "unknown" {
	switch (user?.accountType) {
		case "app":
			return true;
		case "atlassian":
		case "customer":
			return false;
		default:
			return "unknown";
	}
}

/**
 * Whether a Jira account is an Atlassian service account: its `accountType`
 * is `app`, or its email is on `serviceaccount.atlassian.com`. A look-alike
 * domain doesn't count.
 */
export function isServiceAccount(user: Pick<JiraUser, "accountType" | "emailAddress"> | undefined): boolean {
	return (
		user?.accountType === "app" ||
		Boolean(user?.emailAddress?.toLowerCase().endsWith("@serviceaccount.atlassian.com"))
	);
}

/** Separates a comment ID from the edit part of an edit's message ID. */
const EDIT_ID_SEPARATOR = ":edit:";

/**
 * The message ID for an edit of a comment: `<commentId>:edit:<time>`.
 *
 * The Chat SDK drops a message whose ID it saw in the last few minutes, so an
 * edit can't reuse the comment's ID. The same edit delivered twice gets the
 * same ID, so retries are still dropped.
 */
export function editMessageId(comment: Pick<JiraComment, "id" | "updated">): string {
	const time = Date.parse(comment.updated);
	return `${comment.id}${EDIT_ID_SEPARATOR}${Number.isNaN(time) ? comment.updated : time}`;
}

/** The Jira comment ID in a message ID, which may be an edit's ID. */
export function commentIdFromMessageId(messageId: string): string {
	const at = messageId.indexOf(EDIT_ID_SEPARATOR);
	return at === -1 ? messageId : messageId.slice(0, at);
}

/** The author of a create or history entry, or the user who triggered an edit. */
export function commentActor(raw: JiraRawMessage): JiraUser | undefined {
	if (raw.webhookEvent !== "comment_updated") return raw.comment.author;
	return raw.comment.updateAuthor?.accountId ? raw.comment.updateAuthor : raw.user;
}

export function parseRawMessage(
	raw: JiraRawMessage,
	botAccountId: string | undefined,
	messageId = raw.webhookEvent === "comment_updated" ? editMessageId(raw.comment) : raw.comment.id,
): Message<JiraRawMessage> {
	const comment = raw.comment;
	const actor = commentActor(raw);
	if (!actor?.accountId) throw new Error("Jira comment event has no identifiable actor");
	const body = commentBodyToAdf(comment.body);
	const edited = comment.created !== comment.updated;

	return new Message<JiraRawMessage>({
		id: messageId,
		threadId: encodeThreadId({ issueKey: raw.issue.key, visibility: comment.visibility }),
		text: adfToPlainText(body),
		formatted: adfToMdast(body),
		raw,
		author: {
			userId: actor.accountId,
			userName: actor.displayName,
			fullName: actor.displayName,
			isBot: isBotAccount(actor),
			isMe: actor.accountId === botAccountId,
		},
		// Decided from Jira's own mention data when the bot's ID is known.
		// Left undefined otherwise, so the Chat SDK falls back to its text check.
		isMention: botAccountId ? mentionsAccount(body, botAccountId) : undefined,
		metadata: {
			dateSent: new Date(comment.created),
			edited,
			...(edited ? { editedAt: new Date(comment.updated) } : {}),
		},
		attachments: [],
	});
}

/**
 * Parse a Jira comment webhook payload into a Chat SDK Message.
 */
export function parseCommentWebhook(
	payload: JiraCommentWebhookPayload,
	botAccountId?: string,
	options?: {
		/** Overrides the message ID, e.g. with {@link editMessageId} for an edit. */
		messageId?: string;
	},
): Message<JiraRawMessage> {
	const { comment, issue, user, webhookEvent } = payload;
	return parseRawMessage({ comment, issue, user, webhookEvent }, botAccountId, options?.messageId ?? comment.id);
}

/**
 * Parse a Jira comment API response into a Chat SDK Message.
 * Used for fetchMessages (comment objects from the Comments API).
 */
export function parseCommentResponse(
	comment: JiraComment | JiraWebhookComment,
	issueKey: string,
	botAccountId?: string,
): Message<JiraRawMessage> {
	return parseRawMessage({ comment, issue: { id: "", key: issueKey } }, botAccountId);
}
