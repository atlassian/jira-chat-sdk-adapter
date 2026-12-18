import type {
	Adapter,
	AdapterPostableMessage,
	CardElement,
	ChannelInfo,
	EmojiValue,
	FetchOptions,
	FetchResult,
	FormattedContent,
	ListThreadsOptions,
	ListThreadsResult,
	RawMessage,
	StreamChunk,
	ThreadInfo,
	WebhookOptions,
} from "chat";
import { ConsoleLogger, type Logger, Message, parseMarkdown } from "chat";
import { type AdfRenderOptions, mdastToAdf, textToAdf } from "./adf-converter.js";
import { cardToAdf } from "./cards.js";
import { AuthenticationError, PermissionError, ValidationError } from "@chat-adapter/shared";
import { credentialFromConfig, resolveCredential } from "./credentials.js";
import {
	BotAccountError,
	BotIdentityError,
	jiraErrorDetails,
	NotImplementedError,
	SERVICE_ACCOUNTS_DOCS_URL,
} from "./errors.js";
import { JiraFormatConverter } from "./format-converter.js";
import { type JiraClient, verifiedClientProvider } from "./jira-client.js";
import { cloudIdFromGatewayUrl, resolveApiBaseUrl } from "./site.js";
import {
	commentActor,
	commentIdFromMessageId,
	editMessageId,
	isServiceAccount,
	parseCommentResponse,
	parseCommentWebhook,
	parseRawMessage,
} from "./message-parser.js";
import {
	channelIdFromThreadId,
	decodeChannelId,
	decodeThreadId,
	encodeThreadId,
	projectKeyFromChannelId,
} from "./thread-id.js";
import type {
	AdfDocument,
	JiraAdapterConfig,
	JiraComment,
	JiraCommentWebhookPayload,
	JiraMyPermissions,
	JiraRawMessage,
	JiraThreadId,
	JiraUser,
} from "./types.js";
import { handleJiraWebhook, type WebhookResult } from "./webhook-handler.js";

/**
 * Sent instead of an empty comment, which Jira rejects. It matches the Chat
 * SDK's default streaming placeholder.
 */
const EMPTY_COMMENT_PLACEHOLDER = "...";

/** How long to remember that a comment's mention was handled: 30 days. */
const MENTION_RECORD_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** How many handled mentions to remember without Chat SDK state. */
const HANDLED_MENTIONS_LIMIT = 10_000;
const POSTED_COMMENTS_LIMIT = 10_000;

/** How many display names to remember for outbound mentions. */
const KNOWN_NAMES_LIMIT = 1000;

/** Permissions that mean admin rights: the adapter refuses to run with them. */
const ADMIN_PERMISSIONS = [
	{ key: "ADMINISTER", label: "the Administer Jira global permission" },
	{ key: "ADMINISTER_PROJECTS", label: "Administer projects on at least one project" },
];

/** Permissions the bot needs to work: the adapter warns without them. */
const WORK_PERMISSIONS = [
	{ key: "BROWSE_PROJECTS", label: "Browse projects" },
	{ key: "ADD_COMMENTS", label: "Add comments" },
];

const CHECKED_PERMISSIONS = [...ADMIN_PERMISSIONS, ...WORK_PERMISSIONS].map(({ key }) => key);
const BROAD_COMMENT_PERMISSIONS = ["EDIT_ALL_COMMENTS", "DELETE_ALL_COMMENTS"];
const EDIT_PERMISSIONS = ["EDIT_OWN_COMMENTS", "EDIT_ALL_COMMENTS"];

/** The parts of the Chat SDK's `ChatInstance` the adapter uses. */
interface ChatInstance {
	processMessage(
		adapter: Adapter,
		threadId: string,
		message: Message,
		options?: WebhookOptions,
	): void;
	/** The Chat SDK's logger, with a child prefix. */
	getLogger?(prefix?: string): Logger;
	/** The Chat SDK's state, used to remember which mentions were answered. */
	getState?(): {
		setIfNotExists(key: string, value: unknown, ttlMs?: number): Promise<boolean>;
	};
}

/**
 * The Chat SDK adapter for Jira Cloud. Each issue is a thread, its comments
 * are the messages, and each project is a channel.
 *
 * Create it with {@link createJiraAdapter} and pass it to `new Chat()`.
 * `initialize()`, which the Chat SDK calls, checks the bot account and its
 * permissions, and refuses to start when they're wrong. Webhooks reach it
 * through `bot.webhooks.jira(request)`.
 */
export class JiraAdapter
	implements Adapter<JiraThreadId, JiraRawMessage>
{
	readonly name = "jira";
	/**
	 * The bot's name. Set from `botName` (or `JIRA_BOT_NAME`) when configured,
	 * otherwise from the bot account's display name at startup. The Chat SDK
	 * uses it to match `@name` in message text.
	 */
	userName: string;
	private readonly userNameConfigured: boolean;
	/**
	 * The adapter's logger: `config.logger` if given, otherwise the Chat SDK's
	 * logger from initialize(), and a console logger before that.
	 */
	private logger: Logger;
	readonly persistMessageHistory = false;

	private _botAccountId: string | undefined;
	private chat: ChatInstance | null = null;
	readonly config: JiraAdapterConfig;
	private readonly formatConverter = new JiraFormatConverter();
	private getClient: () => Promise<JiraClient> = async () => {
		throw new Error("Adapter not initialized");
	};
	/** Display names seen in comments, by account ID, for outbound mentions. */
	private readonly knownNames = new Map<string, string>();
	/** Handled mentions, when the Chat SDK has no state: key to expiry time. */
	private readonly handledMentions = new Map<string, number>();
	private readonly postedComments = new Set<string>();

	/** Whether edits that add a mention of the bot are processed. */
	private get processEdits(): boolean {
		return this.config.processEdits ?? true;
	}

	get botUserId(): string | undefined {
		return this._botAccountId;
	}

	private readonly streamingRequested: boolean;
	private canEditComments = true;

	/** The SDK posts and edits when streaming is enabled and Jira permits edits. */
	get stream() {
		return this.streamingRequested && this.canEditComments ? undefined : this.postWholeStream;
	}

	constructor(config: JiraAdapterConfig) {
		this.config = config;
		this.logger = config.logger ?? new ConsoleLogger("info", "jira");
		const configuredName =
			config.botName ||
			process.env.JIRA_BOT_NAME ||
			process.env.BOT_USERNAME;
		this.userNameConfigured = Boolean(configuredName);
		// Placeholder until initialize() reads the real name from /myself.
		this.userName = configuredName || "jira-bot";
		// An empty string (e.g. a blank line in .env) counts as not set.
		this._botAccountId =
			config.botAccountId || process.env.JIRA_BOT_ACCOUNT_ID || undefined;
		this.streamingRequested =
			config.streaming ?? /^(1|true)$/i.test(process.env.JIRA_STREAMING?.trim() ?? "");
	}

	// --- Lifecycle ---

	async initialize(chat: ChatInstance): Promise<void> {
		if (!this.config.logger && chat.getLogger) {
			this.logger = chat.getLogger("jira");
		}

		const site = this.config.site || process.env.JIRA_SITE;
		const cloudId = this.config.cloudId || process.env.JIRA_CLOUD_ID;
		const apiBaseUrl =
			this.config.apiBaseUrl || process.env.JIRA_API_BASE_URL;
		const email = credentialFromConfig(this.config.email, "JIRA_EMAIL");
		const apiToken = credentialFromConfig(this.config.apiToken, "JIRA_API_TOKEN");

		const missing = [
			...(site || cloudId || apiBaseUrl ? [] : ["site (JIRA_SITE), or cloudId (JIRA_CLOUD_ID) or apiBaseUrl (JIRA_API_BASE_URL)"]),
			...(email ? [] : ["email (JIRA_EMAIL)"]),
			...(apiToken ? [] : ["apiToken (JIRA_API_TOKEN)"]),
		];
		if (!email || !apiToken || missing.length > 0) {
			throw new ValidationError(
				"jira",
				`Missing required credentials: ${missing.join(", ")}. Pass them in config or set the environment variables.`,
			);
		}

		const baseUrl = await resolveApiBaseUrl({ site, cloudId, apiBaseUrl });
		const getClient = verifiedClientProvider(
			{ baseUrl, email, apiToken },
			(client) => this.resolveBotIdentity(client),
		);
		this.logger.info(`Calling Jira at ${baseUrl}`);

		try {
			await getClient();
		} catch (error) {
			if (error instanceof AuthenticationError || error instanceof ValidationError) {
				throw new BotIdentityError(`Could not resolve Jira credentials for GET /myself. ${error.message}`, { cause: error });
			}
			throw error;
		}
		this.getClient = getClient;
		this.chat = chat;
	}

	/**
	 * Confirms which account the adapter runs as, with GET /myself.
	 *
	 * The bot's account ID drives mention detection and the check that stops
	 * the bot replying to itself. If it can't be confirmed, or doesn't match a
	 * configured `botAccountId`, the adapter refuses to start rather than run
	 * without those protections.
	 *
	 * @throws BotIdentityError
	 */
	private async resolveBotIdentity(client: JiraClient): Promise<void> {
		let user: Awaited<ReturnType<JiraClient["getCurrentUser"]>>;
		try {
			user = await client.getCurrentUser();
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new BotIdentityError(
				`Could not identify the bot account with GET /myself, so the adapter can't detect mentions or ignore its own comments. ${reason}`,
				{ cause: error },
			);
		}

		if (!user?.accountId) {
			throw new BotIdentityError(
				"GET /myself returned no account ID, so the adapter can't detect mentions or ignore its own comments.",
			);
		}

		this.checkAccountId(user.accountId);
		const permissions = await this.verifyBotAccount(client, user);

		// A concurrent initialize() may have pinned the account during the permission check.
		this.checkAccountId(user.accountId);
		this._botAccountId = user.accountId;
		if (this.streamingRequested) {
			this.canEditComments = EDIT_PERMISSIONS.some((key) => permissions.permissions[key]?.havePermission === true);
			if (!this.canEditComments) {
				this.logger.warn(
					"Jira did not confirm permission to edit the bot's comments in any project. Streaming replies will be posted once complete. " +
					"Grant Edit own comments in each project that uses incremental streaming.",
				);
			}
		}
		if (!this.userNameConfigured && user.displayName) {
			this.userName = user.displayName;
		}
		this.logger.info("Resolved bot user");
	}

	private checkAccountId(accountId: string): void {
		if (this._botAccountId && this._botAccountId !== accountId) {
			throw new BotIdentityError(
				"The API token belongs to a different account than the adapter expects. " +
					"Check JIRA_BOT_ACCOUNT_ID and rotate credentials only for the same account.",
			);
		}
	}

	/**
	 * Checks the bot account is safe to run as.
	 *
	 * Comment text from anyone who can comment reaches the bot, and often an
	 * agent behind it, so a prompt-injected comment can act with the
	 * account's permissions. The adapter refuses an account with admin
	 * rights. It runs as a regular account too, because not every team can
	 * get an admin to create a service account, but it warns and recommends
	 * one.
	 *
	 * @throws BotAccountError
	 */
	private async verifyBotAccount(client: JiraClient, user: JiraUser): Promise<JiraMyPermissions> {
		// 1. A service account is recommended. Jira reports them as app
		// accounts, and their email is on serviceaccount.atlassian.com. People
		// are "atlassian" accounts, which an API token can also belong to.
		if (!isServiceAccount(user)) {
			this.logger.warn(
				"The API token is not a service account token. Replies appear to come from this account; " +
					"comments written by this account are ignored, so if it's your own account, you can't talk to the bot; " +
					"and a leaked token or a prompt-injected comment acts with everything this account can do. " +
					"Use a service account if you can. An organisation admin can create one in Admin Hub (Directory > Service accounts). " +
					`Otherwise, use an account only the bot uses, with a scoped API token: ${SERVICE_ACCOUNTS_DOCS_URL}`,
			);
		}

		// 2. Least privilege.
		let result: JiraMyPermissions;
		try {
			const keys = [...CHECKED_PERMISSIONS, ...BROAD_COMMENT_PERMISSIONS];
			if (this.streamingRequested) keys.push("EDIT_OWN_COMMENTS");
			result = await client.getMyPermissions(keys);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new BotAccountError(
				`Could not check the bot account's permissions with GET /mypermissions, so the adapter can't confirm it has no admin rights. ${reason}`,
				{ cause: error },
			);
		}
		const has = (key: string): boolean | undefined => result?.permissions?.[key]?.havePermission;

		const admin = ADMIN_PERMISSIONS.filter(({ key }) => has(key) === true);
		if (admin.length > 0) {
			throw new BotAccountError(
				`The bot account has ${admin.map(({ label }) => label).join(" and ")}. ` +
					"The adapter refuses to run with admin rights: a prompt-injected comment could use them. " +
					"Remove admin rights and grant the project permissions needed for the bot's comment operations.",
			);
		}
		const unknown = ADMIN_PERMISSIONS.filter(({ key }) => has(key) === undefined);
		if (unknown.length > 0) {
			throw new BotAccountError(
				`GET /mypermissions didn't report ${unknown.map(({ key }) => key).join(" or ")}, so the adapter can't confirm the bot account has no admin rights.`,
			);
		}

		for (const { key, label } of WORK_PERMISSIONS) {
			if (has(key) !== true) {
				this.logger.warn(
					`The bot account doesn't have ${label} in any project. Grant it on the projects it serves, or replies fail (Jira answers 404 when an account can't browse a project).`,
				);
			}
		}

		if (BROAD_COMMENT_PERMISSIONS.some((key) => has(key) === true)) {
			this.logger.warn(
				"The bot account has Edit all comments or Delete all comments. " +
				"The adapter only edits or deletes the bot's own comments, but a leaked token can still use those rights. " +
				"Grant only Edit own comments and Delete own comments as needed.",
			);
		}

		// 3. The API gateway: scoped tokens, which service accounts always
		// have, only work there.
		if (!cloudIdFromGatewayUrl(new URL(client.baseUrl))) {
			this.logger.warn(
				`Calling Jira at ${client.baseUrl}, not the Atlassian API gateway. Scoped API tokens, including every service-account token, only work through the gateway, so they only work here through a proxy to it.`,
			);
		}

		// 4. Token scopes and expiry can't be read through the API.
		this.logger.info(
			"Reminder: use a scoped API token with an expiry date for the bot account. The adapter can't check a token's scopes or expiry.",
		);
		return result;
	}

	async disconnect(): Promise<void> {
		// No persistent connections to clean up
	}

	// --- Thread ID ---

	encodeThreadId(platformData: JiraThreadId): string {
		return encodeThreadId(platformData);
	}

	decodeThreadId(threadId: string): JiraThreadId {
		return decodeThreadId(threadId);
	}

	channelIdFromThreadId(threadId: string): string {
		return channelIdFromThreadId(threadId);
	}

	// --- Webhook ---

	async handleWebhook(
		request: Request,
		options?: WebhookOptions,
	): Promise<Response> {
		const credential = credentialFromConfig(this.config.webhookSecret, "JIRA_WEBHOOK_SECRET");
		let secret = "";
		if (credential !== undefined) {
			try {
				secret = await resolveCredential(credential, "webhookSecret");
			} catch (error) {
				if (error instanceof AuthenticationError) {
					this.logger.error(error.message);
					return new Response(null, { status: 500 });
				}
				if (!(error instanceof ValidationError)) throw error;
			}
		}

		const result = await handleJiraWebhook(request, secret);

		if (result.type === "ignored") {
			this.logIgnoredWebhook(result);
			return result.response;
		}

		if (result.type === "comment_deleted") {
			this.logger.debug("Ignored comment_deleted webhook: deleted comments aren't processed", {
				...this.webhookContext(result.payload),
			});
			return result.response;
		}
		if (!result.payload) {
			this.logger.warn(`Ignored ${result.type} webhook: it has no payload`);
			return result.response;
		}

		const isEdit = result.type === "comment_updated";
		if (isEdit && !this.processEdits) {
			this.logger.debug("Ignored comment_updated webhook: processEdits is off", {
				...this.webhookContext(result.payload),
			});
			return result.response;
		}

		const payload = result.payload;
		if (!payload.comment?.id || !payload.comment.author?.accountId || !payload.issue?.key) {
			this.logger.warn(
				`Ignored ${result.type} webhook: the payload has no comment ID, author or issue key`,
			);
			return result.response;
		}

		const actor = commentActor(payload);
		if (!actor?.accountId) {
			this.logger.warn("Ignored comment edit: Jira did not identify the editor", this.webhookContext(payload));
			return result.response;
		}
		if (actor.accountId === this._botAccountId) {
			this.logger.debug(
				isEdit ? "Ignored an edit by the bot" : "Ignored the bot's own comment",
				this.webhookContext(payload),
			);
			return result.response;
		}

		const processingPromise = this.processComment(payload, options, isEdit);
		if (options?.waitUntil) {
			options.waitUntil(processingPromise);
		} else {
			processingPromise.catch(() => {
				this.logger.error("Comment processing failed", this.webhookContext(payload));
			});
		}

		return result.response;
	}

	/**
	 * Records that a mention in a comment is being handled. Returns false if
	 * it already was. Uses the Chat SDK's state when it has one, so the record
	 * survives restarts with a persistent state adapter, otherwise memory.
	 */
	private async claimMention(commentId: string): Promise<boolean> {
		const key = `jira:mention-handled:${commentId}`;
		const state = this.chat?.getState?.();
		if (state) {
			try {
				return await state.setIfNotExists(key, true, MENTION_RECORD_TTL_MS);
			} catch {
				this.logger.warn("Could not record a handled mention in the Chat SDK state; using memory", { commentId });
			}
		}
		const now = Date.now();
		const expires = this.handledMentions.get(key);
		if (expires !== undefined && expires > now) return false;
		// Delete first, so a re-recorded entry moves to the end (newest).
		this.handledMentions.delete(key);
		this.handledMentions.set(key, now + MENTION_RECORD_TTL_MS);
		if (this.handledMentions.size > HANDLED_MENTIONS_LIMIT) {
			const oldest = this.handledMentions.keys().next().value;
			if (oldest !== undefined) this.handledMentions.delete(oldest);
		}
		return true;
	}

	/** Logs why a webhook was ignored: misconfiguration as a warning, the rest at debug. */
	private logIgnoredWebhook(result: WebhookResult): void {
		switch (result.reason) {
			case "missing-secret":
				this.logger.warn(
					"Rejected webhook (HTTP 401): no webhook secret is configured. Set webhookSecret (JIRA_WEBHOOK_SECRET) to the secret on the Jira webhook.",
				);
				return;
			case "missing-signature":
				this.logger.warn(
					"Rejected webhook (HTTP 401): no X-Hub-Signature header. Set a secret on the Jira webhook, and the same value as webhookSecret (JIRA_WEBHOOK_SECRET).",
				);
				return;
			case "bad-signature":
				this.logger.warn(
					"Rejected webhook (HTTP 401): the signature doesn't match. Check that the secret on the Jira webhook is exactly webhookSecret (JIRA_WEBHOOK_SECRET).",
				);
				return;
			case "body-too-large":
				this.logger.warn("Rejected webhook (HTTP 413): the body exceeds 1 MiB");
				return;
			case "invalid-json":
				this.logger.warn("Rejected webhook (HTTP 400): the body is not a JSON object");
				return;
			default:
				this.logger.debug("Ignored unsupported webhook: the adapter only handles comment events");
		}
	}

	/** Non-personal details for logging a webhook: issue key and comment ID. */
	private webhookContext(payload?: JiraCommentWebhookPayload): Record<string, string | undefined> {
		return { issueKey: payload?.issue?.key, commentId: payload?.comment?.id };
	}

	private async processComment(
		payload: JiraCommentWebhookPayload,
		options?: WebhookOptions,
		isEdit = false,
	): Promise<void> {
		if (!this.chat) {
			this.logger.warn(
				"Ignored a comment: the adapter received a webhook before initialize() finished",
				this.webhookContext(payload),
			);
			return;
		}

		const comment = await this.resolveCommentForDispatch(payload);
		if (!comment) return;

		const message = parseCommentWebhook(comment, this._botAccountId, {
			messageId: isEdit ? editMessageId(comment.comment) : comment.comment.id,
		});
		if (isEdit) {
			// An edit only counts when it mentions the bot, and only the first
			// time a mention in that comment is seen. Editing a comment the bot
			// already answered doesn't trigger it again.
			if (message.isMention !== true) {
				this.logger.debug("Ignored an edit that doesn't mention the bot", this.webhookContext(comment));
				return;
			}
			if (!(await this.claimMention(comment.comment.id))) {
				this.logger.debug(
					"Ignored an edit: the bot already handled a mention in this comment",
					this.webhookContext(comment),
				);
				return;
			}
		} else if (message.isMention === true && !(await this.claimMention(comment.comment.id))) {
			// Recording it stops a later edit of this comment triggering the bot
			// again. If an edit got there first (posted and edited within
			// seconds, so both webhooks arrived together), the edit was answered.
			this.logger.debug(
				"Ignored a comment: the bot already handled its mention through an edit",
				this.webhookContext(comment),
			);
			return;
		}
		this.rememberNames(message.raw);
		this.chat.processMessage(
			this,
			message.threadId,
			message,
			options,
		);
	}

	/**
	 * Jira admin webhooks send comment bodies as REST API v2 wiki-markup
	 * strings. Fetch the comment through the v3 API to get its ADF body, which
	 * keeps formatting, mentions and display names. Drop comments Jira says
	 * the bot cannot read or find. A missing webhook audience must be confirmed
	 * against the same revision before dispatch.
	 */
	private async resolveCommentForDispatch(
		payload: JiraCommentWebhookPayload,
	): Promise<JiraCommentWebhookPayload | undefined> {
		let client: JiraClient;
		try {
			client = await this.getClient();
		} catch {
			this.logger.warn(
				"Ignored comment: could not verify the bot's Jira credentials",
				this.webhookContext(payload),
			);
			return undefined;
		}

		if (payload.comment.jsdPublic === false) return undefined;
		let fetched: JiraComment;
		try {
			fetched = await client.getComment(payload.issue.key, payload.comment.id);
		} catch (error) {
			this.logger.warn("Ignored comment whose visibility could not be confirmed", {
				...this.webhookContext(payload),
				status: jiraErrorDetails(error)?.statusCode,
			});
			return undefined;
		}

		if (!fetched || fetched.id !== payload.comment.id || fetched.jsdPublic === false) return undefined;
		const sameRevision = Date.parse(fetched.updated) === Date.parse(payload.comment.updated);
		const previous = payload.comment.visibility;
		const current = fetched.visibility;
		if (!previous && !sameRevision) {
			this.logger.warn("Ignored comment whose original visibility could not be confirmed", this.webhookContext(payload));
			return undefined;
		}
		if (previous && current) {
			const sameAudience = previous.identifier && current.identifier
				? previous.identifier === current.identifier
				: Boolean(previous.value && previous.value === current.value);
			if (!sameAudience || previous.type !== current.type) {
				this.logger.warn("Ignored comment whose visibility changed", this.webhookContext(payload));
				return undefined;
			}
		}

		// Preserve the original restriction even if Jira has since removed it.
		const visibility = previous?.identifier && !current?.identifier ? previous : current ?? previous;
		// A later edit may have different text and a different author.
		const body = sameRevision && fetched.body && typeof fetched.body === "object"
			? fetched.body
			: payload.comment.body;
		if (sameRevision && typeof body === "string") {
			this.logger.warn("Comment has no ADF body; converting the webhook's wiki markup instead", this.webhookContext(payload));
		}
		return { ...payload, comment: { ...payload.comment, visibility, body } };
	}

	// --- Message Parsing ---

	parseMessage(raw: JiraRawMessage): Message<JiraRawMessage> {
		return parseRawMessage(raw, this._botAccountId);
	}

	// --- Messaging ---

	async postMessage(
		threadId: string,
		message: AdapterPostableMessage,
	): Promise<RawMessage<JiraRawMessage>> {
		const client = await this.getClient();

		const decoded = decodeThreadId(threadId);
		const adf = this.commentBody(message);

		const comment = await client.addComment(
			decoded.issueKey,
			adf,
			decoded.visibility,
		);

		// Incremental streaming also posts through this method before editing.
		this.postedComments.add(comment.id);
		if (this.postedComments.size > POSTED_COMMENTS_LIMIT) {
			const oldest = this.postedComments.values().next();
			if (!oldest.done) this.postedComments.delete(oldest.value);
		}

		return {
			id: comment.id,
			threadId,
			raw: { comment, issue: { id: "", key: decoded.issueKey } },
		};
	}

	/**
	 * Collects a streamed reply and posts it as one markdown comment. Only
	 * text is kept: Jira has nothing to show task or plan updates with.
	 */
	private readonly postWholeStream = async (
		threadId: string,
		textStream: AsyncIterable<string | StreamChunk>,
	): Promise<RawMessage<JiraRawMessage>> => {
		let text = "";
		for await (const chunk of textStream) {
			if (typeof chunk === "string") text += chunk;
			else if (chunk.type === "markdown_text") text += chunk.text;
		}
		return this.postMessage(threadId, { markdown: text });
	};

	/** Edits a comment only if it was authored by the bot account. */
	async editMessage(
		threadId: string,
		messageId: string,
		message: AdapterPostableMessage,
	): Promise<RawMessage<JiraRawMessage>> {
		const client = await this.getClient();

		const decoded = decodeThreadId(threadId);
		const adf = this.commentBody(message);

		const commentId = commentIdFromMessageId(messageId);
		await this.checkCommentOwnership(client, decoded.issueKey, commentId);
		const comment = await client.updateComment(
			decoded.issueKey,
			commentId,
			adf,
			decoded.visibility,
		);

		return {
			id: comment.id,
			threadId,
			raw: { comment, issue: { id: "", key: decoded.issueKey } },
		};
	}

	/** Deletes a comment only if it was authored by the bot account. */
	async deleteMessage(
		threadId: string,
		messageId: string,
	): Promise<void> {
		const client = await this.getClient();

		const decoded = decodeThreadId(threadId);
		const commentId = commentIdFromMessageId(messageId);
		await this.checkCommentOwnership(client, decoded.issueKey, commentId);
		await client.deleteComment(decoded.issueKey, commentId);
	}

	private async checkCommentOwnership(client: JiraClient, issueKey: string, commentId: string): Promise<void> {
		const botAccountId = this._botAccountId;
		if (botAccountId) {
			if (this.postedComments.has(commentId)) return;
			const comment = await client.getComment(issueKey, commentId);
			if (comment?.author?.accountId === botAccountId) return;
		}
		const error = new PermissionError("jira", "edit or delete comment");
		error.message = "The Jira adapter only edits or deletes the bot's own comments.";
		throw error;
	}

	// --- Reactions (not supported — no public API) ---

	addReaction(
		_threadId: string,
		_messageId: string,
		_emoji: EmojiValue | string,
	): Promise<void> {
		throw new NotImplementedError("addReaction");
	}

	removeReaction(
		_threadId: string,
		_messageId: string,
		_emoji: EmojiValue | string,
	): Promise<void> {
		throw new NotImplementedError("removeReaction");
	}

	// --- Typing (not applicable) ---

	/**
	 * Does nothing: Jira has no typing indicator. It doesn't throw, because
	 * bots such as Cline's connectors call it before every answer, and an
	 * error here would fail the whole reply. Vercel's Linear adapter does the
	 * same for comment threads.
	 */
	async startTyping(threadId: string, _status?: string): Promise<void> {
		this.logger.debug("Ignored startTyping: Jira has no typing indicator", { threadId });
	}

	// --- History ---

	async fetchMessages(
		threadId: string,
		options?: FetchOptions,
	): Promise<FetchResult<JiraRawMessage>> {
		const client = await this.getClient();

		const decoded = decodeThreadId(threadId);
		const limit = options?.limit ?? 50;
		const startAt = options?.cursor
			? Number.parseInt(options.cursor, 10)
			: 0;
		// "backward", the Chat SDK's default, wants the most recent comments
		// first, with the cursor moving to older ones. The cursor is an offset
		// into Jira's list in the requested order.
		const backward = (options?.direction ?? "backward") === "backward";

		let offset = startAt;
		while (true) {
			const result = await client.listComments(decoded.issueKey, {
				startAt: offset, maxResults: limit, orderBy: backward ? "-created" : "+created",
			});
			const visible = result.comments.filter((comment) =>
				comment.jsdPublic !== false &&
				encodeThreadId({ issueKey: decoded.issueKey, visibility: comment.visibility }) === threadId,
			);
			const messages = (backward ? visible.reverse() : visible).map((comment) => {
				const message = parseCommentResponse(comment, decoded.issueKey, this._botAccountId);
				this.rememberNames(message.raw);
				return message;
			});
			const next = result.startAt + result.comments.length;
			const more = result.comments.length > 0 && next > offset && next < result.total;
			if (messages.length || !more) return { messages, nextCursor: more ? String(next) : undefined };
			// The SDK stops on an empty page. Skip pages belonging to other audiences.
			offset = next;
		}
	}

	async fetchThread(threadId: string): Promise<ThreadInfo> {
		const client = await this.getClient();

		const decoded = decodeThreadId(threadId);
		const issue = await client.getIssue(decoded.issueKey);

		return {
			id: threadId,
			channelId: channelIdFromThreadId(threadId),
			metadata: {
				issueKey: decoded.issueKey,
				summary: issue.fields?.summary,
				status: issue.fields?.status?.name,
				issueType: issue.fields?.issuetype?.name,
				assignee: issue.fields?.assignee?.displayName,
				reporter: issue.fields?.reporter?.displayName,
				priority: issue.fields?.priority?.name,
				projectKey: issue.fields?.project?.key,
				projectName: issue.fields?.project?.name,
			},
		};
	}

	async listThreads(
		channelId: string,
		options?: ListThreadsOptions,
	): Promise<ListThreadsResult<JiraRawMessage>> {
		const client = await this.getClient();

		const { projectKey, visibility } = decodeChannelId(channelId);
		const limit = options?.limit ?? 20;

		// The cursor is Jira's nextPageToken: /search/jql has no startAt.
		const result = await client.search(
			`project = "${projectKey}" ORDER BY updated DESC`,
			{ nextPageToken: options?.cursor || undefined, maxResults: limit },
		);

		const threads = result.issues.map((issue) => {
			const threadId = encodeThreadId({ issueKey: issue.key, visibility });
			const summary =
				issue.fields?.summary || issue.key;

			const rootMessage = new Message<JiraRawMessage>({
				id: `issue-${issue.key}`,
				threadId,
				text: summary,
				formatted: parseMarkdown(summary),
				raw: {
					comment: {
						id: "0",
						author: {
							accountId: "",
							displayName: "",
						},
						body: textToAdf(summary),
						created:
							issue.fields?.created || "",
						updated:
							issue.fields?.updated || "",
					},
					issue,
				},
				author: {
					userId: "",
					userName: "",
					fullName: "",
					isBot: false,
					isMe: false,
				},
				metadata: {
					dateSent: new Date(
						issue.fields?.created || Date.now(),
					),
					edited: false,
				},
				attachments: [],
			});

			return { id: threadId, threadId, rootMessage };
		});

		const nextCursor = result.isLast ? undefined : result.nextPageToken || undefined;

		return { threads, nextCursor };
	}

	// --- Channel ---

	async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
		const client = await this.getClient();

		const projectKey = projectKeyFromChannelId(channelId);
		const project = await client.getProject(projectKey);

		return {
			id: channelId,
			name: project.name,
			metadata: {
				key: project.key,
				description: project.description,
				lead: project.lead?.displayName,
				issueTypes: project.issueTypes?.map((t) => t.name),
			},
		};
	}

	// --- Formatting ---

	renderFormatted(content: FormattedContent): string {
		return this.formatConverter.fromAst(content);
	}

	// --- Helpers ---

	/**
	 * Remembers display names from a comment: its author, and any mentions
	 * with a name. A reply that mentions someone as `<@accountId>` then gets
	 * their name as the mention's text.
	 */
	private rememberNames(raw: JiraRawMessage): void {
		const { comment } = raw;
		const remember = (id: unknown, name: unknown) => {
			if (typeof id !== "string" || typeof name !== "string") return;
			const clean = name.replace(/^@/, "").trim();
			if (!id || !clean) return;
			this.knownNames.delete(id);
			this.knownNames.set(id, clean);
			if (this.knownNames.size > KNOWN_NAMES_LIMIT) {
				const oldest = this.knownNames.keys().next().value;
				if (oldest !== undefined) this.knownNames.delete(oldest);
			}
		};
		remember(comment.author?.accountId, comment.author?.displayName);
		if (raw.webhookEvent === "comment_updated") {
			const editor = commentActor(raw);
			remember(editor?.accountId, editor?.displayName);
		}
		const visit = (node: unknown): void => {
			if (!node || typeof node !== "object") return;
			const n = node as { type?: string; attrs?: { id?: unknown; text?: unknown }; content?: unknown };
			if (n.type === "mention") remember(n.attrs?.id, n.attrs?.text);
			if (Array.isArray(n.content)) n.content.forEach(visit);
		};
		visit(comment.body);
	}

	/** Options for rendering a reply: mention names the adapter has seen. */
	private get renderOptions(): AdfRenderOptions {
		return { mentionName: (accountId) => this.knownNames.get(accountId) };
	}

	/**
	 * The ADF body for a post or an edit. Jira can't store an empty comment,
	 * so empty content becomes a placeholder. This happens when streaming: the
	 * Chat SDK posts the first chunk as it is, and model output often starts
	 * with a newline. The next edit replaces the placeholder.
	 */
	private commentBody(message: AdapterPostableMessage): AdfDocument {
		const adf = this.renderPostableToAdf(message);
		if (adf.content.length > 0) return adf;
		this.logger.debug(`Jira can't store an empty comment; sending "${EMPTY_COMMENT_PLACEHOLDER}" instead`);
		return textToAdf(EMPTY_COMMENT_PLACEHOLDER, { mentions: false });
	}

	private renderPostableToAdf(
		message: AdapterPostableMessage,
	): AdfDocument {
		const options = this.renderOptions;
		if (typeof message === "string") {
			return textToAdf(message, options);
		}

		// CardElement directly
		if (
			"type" in message &&
			"children" in message &&
			!("card" in message) &&
			!("raw" in message) &&
			!("markdown" in message) &&
			!("ast" in message)
		) {
			return cardToAdf(message as CardElement, options);
		}

		if ("raw" in message && typeof message.raw === "string") {
			// Raw text is sent as it is, so <@...> stays literal.
			return textToAdf(message.raw, { mentions: false });
		}

		if (
			"markdown" in message &&
			typeof message.markdown === "string"
		) {
			const ast = parseMarkdown(message.markdown);
			return mdastToAdf(ast, options);
		}

		if ("ast" in message && message.ast) {
			return mdastToAdf(message.ast as FormattedContent, options);
		}

		if ("card" in message && message.card) {
			return cardToAdf(message.card as CardElement, options);
		}

		return textToAdf("");
	}
}

/**
 * Creates a Jira adapter. Every setting is optional in code and falls back to
 * its environment variable: `JIRA_SITE`, `JIRA_EMAIL`, `JIRA_API_TOKEN`,
 * `JIRA_WEBHOOK_SECRET` and the others listed in {@link JiraAdapterConfig}.
 * Nothing is read or checked until `initialize()`, which throws a
 * `ValidationError` naming any required setting that is missing from both.
 */
export function createJiraAdapter(
	config: JiraAdapterConfig = {},
): JiraAdapter {
	return new JiraAdapter(config);
}
