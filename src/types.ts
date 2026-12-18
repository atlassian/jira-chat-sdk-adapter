import type { Logger } from "chat";
import type { CredentialResolver } from "./credentials.js";

/**
 * Decoded thread identifier for Jira threads.
 */
export interface JiraThreadId {
	/** Issue key (e.g., "PROJ-42") */
	issueKey: string;
	/** Group or project role that may read comments in this thread. */
	visibility?: JiraComment["visibility"];
}

/**
 * Raw message type wrapping a Jira comment with its context.
 */
export interface JiraRawMessage {
	/** Present on webhook messages so an edit can retain its actor when reparsed. */
	webhookEvent?: JiraCommentWebhookPayload["webhookEvent"];
	/**
	 * The comment object. From a webhook, its body is ADF when the adapter
	 * could fetch it through the v3 API, otherwise the webhook's wiki-markup
	 * string.
	 */
	comment: JiraComment | JiraWebhookComment;
	/** Issue context */
	issue: JiraIssueRef;
	/** User who triggered the event (from webhook) */
	user?: JiraUser;
}

/**
 * ADF document node (Atlassian Document Format).
 */
export interface AdfDocument {
	version: 1;
	type: "doc";
	content: AdfNode[];
}

/**
 * ADF node — can be block or inline.
 */
export interface AdfNode {
	type: string;
	content?: AdfNode[];
	text?: string;
	marks?: AdfMark[];
	attrs?: Record<string, unknown>;
}

/**
 * ADF mark (bold, italic, link, etc.).
 */
export interface AdfMark {
	type: string;
	attrs?: Record<string, unknown>;
}

/**
 * Jira user object.
 */
export interface JiraUser {
	self?: string;
	accountId: string;
	displayName: string;
	emailAddress?: string;
	active?: boolean;
	avatarUrls?: Record<string, string>;
	/**
	 * `atlassian` for people, `app` for apps and service accounts, `customer`
	 * for Jira Service Management customers.
	 */
	accountType?: "atlassian" | "app" | "customer" | (string & {});
	timeZone?: string;
}

/**
 * Jira comment object (v3 API).
 */
export interface JiraComment {
	self?: string;
	id: string;
	author: JiraUser;
	/** The comment body, as ADF (REST API v3). */
	body: AdfDocument;
	updateAuthor?: JiraUser;
	created: string;
	updated: string;
	jsdPublic?: boolean;
	visibility?: {
		type: string;
		value: string;
		identifier?: string;
	};
}

/**
 * Jira comment object as sent in a webhook. Jira admin webhooks use the
 * REST API v2 format, where the body is a wiki-markup string.
 */
export interface JiraWebhookComment extends Omit<JiraComment, "body"> {
	/** A wiki-markup string (v2), or ADF. */
	body: AdfDocument | string;
}

/**
 * Jira issue reference (subset of fields from webhook/API).
 */
export interface JiraIssueRef {
	id: string;
	key: string;
	self?: string;
	fields?: {
		summary?: string;
		status?: { name: string; id?: string };
		project?: { key: string; name: string; id?: string };
		issuetype?: { name: string; id?: string; subtask?: boolean };
		assignee?: JiraUser | null;
		reporter?: JiraUser | null;
		priority?: { name: string; id?: string };
		created?: string;
		updated?: string;
		description?: AdfDocument | null;
	};
}

/**
 * Jira project object.
 */
export interface JiraProject {
	self?: string;
	id: string;
	key: string;
	name: string;
	description?: string;
	lead?: JiraUser;
	issueTypes?: Array<{ id: string; name: string; subtask: boolean }>;
	style?: string;
}

/**
 * Webhook payload for comment_created / comment_updated events.
 */
export interface JiraCommentWebhookPayload {
	timestamp: number;
	webhookEvent: "comment_created" | "comment_updated" | "comment_deleted";
	/** Present in some payloads; Jira admin webhooks for comments omit it. */
	user?: JiraUser;
	issue: JiraIssueRef;
	comment: JiraWebhookComment;
}

/**
 * Response of GET /rest/api/3/mypermissions.
 */
export interface JiraMyPermissions {
	permissions: Record<
		string,
		{ id?: string; key?: string; name?: string; type?: string; havePermission: boolean }
	>;
}

/**
 * Jira search response (JQL), from `GET /search/jql`. It pages with a token:
 * there's no `startAt` or `total`.
 */
export interface JiraSearchResult {
	issues: JiraIssueRef[];
	/** Pass back to get the next page. Absent on the last page. */
	nextPageToken?: string;
	/** Whether this is the last page. */
	isLast?: boolean;
}

/**
 * Jira comment list response.
 */
export interface JiraCommentList {
	startAt: number;
	maxResults: number;
	total: number;
	comments: JiraComment[];
}

/**
 * Settings for `createJiraAdapter()`. Each one falls back to an
 * environment variable, so all of them are optional in code.
 */
export interface JiraAdapterConfig {
	/**
	 * The Jira site: a subdomain (`mycompany`), a hostname
	 * (`mycompany.atlassian.net`), a site URL, or an
	 * API gateway URL (`https://api.atlassian.com/ex/jira/<cloudId>`).
	 *
	 * The adapter calls Jira through the Atlassian API gateway. It looks up the
	 * site's cloud ID at startup unless `cloudId` is set.
	 * Falls back to JIRA_SITE env var.
	 */
	site?: string;

	/**
	 * The site's cloud ID, which skips the lookup at startup.
	 * Falls back to JIRA_CLOUD_ID env var.
	 */
	cloudId?: string;

	/**
	 * Overrides the API address completely, for example to call the site URL
	 * directly or to go through a proxy. `/rest/api/3` is added to it.
	 * Falls back to JIRA_API_BASE_URL env var.
	 */
	apiBaseUrl?: string;

	/**
	 * Email of the bot account that owns the API token: a string, or a
	 * function that returns it.
	 * Falls back to JIRA_EMAIL env var.
	 */
	email?: CredentialResolver;

	/**
	 * The bot account's API token: a string, or a function that returns it.
	 * The adapter resolves credentials for each operation. When either value
	 * changes, it verifies the same bot account and its permissions before use.
	 * Falls back to JIRA_API_TOKEN, also read for each operation.
	 */
	apiToken?: CredentialResolver;

	/**
	 * Webhook secret for HMAC-SHA256 verification, as a string or a function.
	 * The adapter resolves it once per request. Falls back to JIRA_WEBHOOK_SECRET,
	 * also read for each request.
	 */
	webhookSecret?: CredentialResolver;

	/**
	 * The bot's name, which the Chat SDK matches as `@name` in message text.
	 * Falls back to JIRA_BOT_NAME or BOT_USERNAME env var, then to the bot
	 * account's display name from GET /myself.
	 */
	botName?: string;

	/**
	 * The bot's Atlassian account ID. Usually leave this unset: the adapter
	 * reads it from GET /myself at startup. If set, it must match the API
	 * token's account, or the adapter refuses to start.
	 * Falls back to JIRA_BOT_ACCOUNT_ID env var.
	 */
	botAccountId?: string;

	/**
	 * Whether to process edited comments. When on (the default), an edit that
	 * adds a mention of the bot is handled like a new mention, once per
	 * comment: editing a comment the bot already answered doesn't trigger it
	 * again. Other edits are ignored, and so are deleted comments.
	 */
	processEdits?: boolean;

	/**
	 * Whether a streamed reply (`thread.post()` with an async iterable) is
	 * shown as it's written. Off by default: the adapter waits for the whole
	 * answer and posts it as one comment.
	 *
	 * When on, the Chat SDK posts a comment and edits it as text arrives.
	 * Grant Edit own comments in each target project. If startup cannot
	 * confirm edit permission anywhere, the adapter buffers the reply.
	 * Jira's issue view doesn't show the edits until it's refreshed, each edit
	 * takes about 0.6s, and the comment is marked as edited.
	 * Falls back to JIRA_STREAMING env var (`true` or `1` turns it on).
	 */
	streaming?: boolean;

	/**
	 * Where the adapter logs. Defaults to the Chat SDK's logger
	 * (`chat.getLogger("jira")`) once `initialize()` runs, and to a console
	 * logger before that. Configure the root Chat logger with
	 * `createJiraChatLogger()` to omit SDK context such as incoming text and author IDs.
	 */
	logger?: Logger;
}
