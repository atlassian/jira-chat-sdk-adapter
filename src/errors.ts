import {
	AdapterError,
	AdapterRateLimitError,
	AuthenticationError,
	NetworkError,
	PermissionError,
	ResourceNotFoundError,
} from "@chat-adapter/shared";

import { CLASSIC_SCOPES, scopesForOperation } from "./scopes.js";

const ADAPTER_NAME = "jira";

/** Where Jira lists the scopes each REST API v3 endpoint needs. */
export const SCOPES_DOCS_URL =
	"https://developer.atlassian.com/cloud/jira/platform/rest/v3/";

export { CLASSIC_SCOPES } from "./scopes.js";

/**
 * Thrown when the API token is valid but lacks a scope an endpoint needs.
 * The Atlassian API gateway answers 401 "Unauthorized; scope does not match".
 *
 * It extends {@link AuthenticationError}, so code that handles authentication
 * failures still catches it.
 */
export class MissingScopeError extends AuthenticationError {
	/** The call that failed, e.g. "GET /myself". */
	readonly operation: string;
	/** The scopes that call needs, when the adapter knows the endpoint. */
	readonly requiredScopes?: { classic: string[]; granular: string[] };

	constructor(operation: string, jiraMessage: string) {
		const scopes = scopesForOperation(operation);
		const needs = scopes
			? `This call needs the classic scope ${scopes.classic.join(" or ")}, or all of these granular scopes: ${scopes.granular.join(", ")}. `
			: `Its scopes are listed for the endpoint at ${SCOPES_DOCS_URL}. `;
		super(
			ADAPTER_NAME,
			`The API token is valid but doesn't have the scope ${operation} needs (Jira: "${jiraMessage}"). ` +
				needs +
				"Scopes can't be added to an existing token, so create a new one. " +
				`The classic scopes ${CLASSIC_SCOPES.join(", ")} cover everything the adapter does.`,
		);
		this.name = "MissingScopeError";
		this.operation = operation;
		if (scopes) this.requiredScopes = { classic: scopes.classic, granular: scopes.granular };
	}
}

/**
 * Thrown at startup when the adapter can't confirm which account it runs as.
 * Without the bot's account ID, it can't detect mentions or ignore its own
 * comments, so it refuses to start.
 */
export class BotIdentityError extends AdapterError {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, ADAPTER_NAME, "BOT_IDENTITY");
		this.name = "BotIdentityError";
		if (options?.cause !== undefined) {
			Object.defineProperty(this, "cause", {
				value: options.cause,
				enumerable: false,
				configurable: true,
				writable: true,
			});
		}
	}
}

/** Atlassian's guide to service accounts. */
export const SERVICE_ACCOUNTS_DOCS_URL =
	"https://support.atlassian.com/user-management/docs/understand-service-accounts/";

/**
 * Thrown at startup when the bot account isn't safe to run as: it has admin
 * rights, or its permissions couldn't be checked. Comment text from anyone
 * reaches an agent that can act with the account's permissions, so the
 * adapter only runs as an account without admin rights. A service account
 * is recommended, and the adapter warns when it runs as any other account.
 */
export class BotAccountError extends AdapterError {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, ADAPTER_NAME, "BOT_ACCOUNT");
		this.name = "BotAccountError";
		if (options?.cause !== undefined) {
			Object.defineProperty(this, "cause", {
				value: options.cause,
				enumerable: false,
				configurable: true,
				writable: true,
			});
		}
	}
}

const SCOPE_MISMATCH = /scope does not match/i;

/**
 * Details of a failed Jira API call, attached to errors from
 * {@link handleJiraError} as `error.jira`.
 */
export interface JiraErrorDetails {
	/** The call, e.g. "POST /issue/KAN-1/comment". */
	operation: string;
	/** The HTTP status, when Jira answered. */
	statusCode?: number;
	/** Jira's own error text, when it sent one. */
	jiraMessage?: string;
}

/** Reads the details {@link handleJiraError} attached to an error, if any. */
export function jiraErrorDetails(error: unknown): JiraErrorDetails | undefined {
	return error && typeof error === "object" && "jira" in error
		? ((error as { jira?: JiraErrorDetails }).jira ?? undefined)
		: undefined;
}

/**
 * Works out what a call was about from its path, for not-found errors:
 * `/issue/KAN-1/comment/10020` is comment 10020, `/issue/KAN-1/comment` is
 * issue KAN-1.
 */
function resourceFromOperation(operation: string): { type: string; id?: string } {
	const path = operation.replace(/^[A-Z]+\s+/, "").split("?")[0] ?? "";
	const comment = path.match(/\/comment\/([^/]+)/);
	if (comment) return { type: "comment", id: decodeURIComponent(comment[1] as string) };
	const issue = path.match(/\/issue\/([^/]+)/);
	if (issue) return { type: "issue", id: decodeURIComponent(issue[1] as string) };
	const project = path.match(/\/project\/([^/]+)/);
	if (project) return { type: "project", id: decodeURIComponent(project[1] as string) };
	return { type: "resource" };
}

/** Attaches the details as `error.jira`. */
function attachDetails<T extends Error>(error: T, details: JiraErrorDetails): T {
	Object.defineProperty(error, "jira", {
		value: details,
		enumerable: true,
		configurable: true,
		writable: true,
	});
	return error;
}

/** Adds the call, Jira's text and a hint to an error's message, and attaches the details. */
function withDetails<T extends Error>(error: T, details: JiraErrorDetails, hint?: string): T {
	const parts = [`${error.message} (${details.operation}).`];
	if (details.jiraMessage) parts.push(`Jira: "${details.jiraMessage}".`);
	if (hint) parts.push(hint);
	error.message = parts.join(" ");
	return attachDetails(error, details);
}

/**
 * Map Jira HTTP errors to Chat SDK shared error types.
 *
 * Each error keeps the shared type, so callers can catch it as usual, and its
 * message adds the call, Jira's own error text and, where it helps, a hint.
 * The same details are attached as `error.jira` ({@link jiraErrorDetails}).
 */
export function handleJiraError(
	error: unknown,
	operation: string,
): never {
	if (error && typeof error === "object") {
		const err = error as Record<string, unknown>;
		const statusCode =
			(err.statusCode as number) ||
			(err.status as number) ||
			(err.code as number);
		const jiraMessage =
			typeof err.message === "string" && err.message.trim() ? err.message.trim() : undefined;
		const details: JiraErrorDetails = { operation, statusCode, jiraMessage };

		if (statusCode === 401) {
			if (jiraMessage && SCOPE_MISMATCH.test(jiraMessage)) {
				// Its message already names the call and quotes Jira.
				throw attachDetails(new MissingScopeError(operation, jiraMessage), details);
			}
			throw withDetails(
				new AuthenticationError(ADAPTER_NAME, "Jira rejected the credentials"),
				details,
				"Check the email and API token. A token only works with the account that created it.",
			);
		}

		if (statusCode === 403) {
			let hint = "Check the bot account's permissions on the project, for example Add comments.";
			if (/^PUT \/issue\/[^/]+\/comment\//.test(operation)) {
				hint = "To edit or stream the bot's replies, grant Edit own comments in this project.";
			} else if (/^DELETE \/issue\/[^/]+\/comment\//.test(operation)) {
				hint = "To delete the bot's replies, grant Delete own comments in this project.";
			}
			throw withDetails(
				new PermissionError(ADAPTER_NAME, operation),
				details,
				hint,
			);
		}

		if (statusCode === 404) {
			const resource = resourceFromOperation(operation);
			throw withDetails(
				new ResourceNotFoundError(ADAPTER_NAME, resource.type, resource.id),
				details,
				`Either it doesn't exist, or the bot account can't see it: Jira answers 404, not 403, when an account lacks the Browse projects permission.`,
			);
		}

		if (statusCode === 429) {
			const retryAfter =
				typeof err.retryAfter === "number"
					? err.retryAfter
					: undefined;
			throw withDetails(new AdapterRateLimitError(ADAPTER_NAME, retryAfter), details);
		}

		if (jiraMessage || statusCode) {
			throw withDetails(
				new NetworkError(
					ADAPTER_NAME,
					`Jira API error${statusCode ? ` (HTTP ${statusCode})` : ""}`,
					error instanceof Error ? error : undefined,
				),
				details,
			);
		}
	}

	throw withDetails(
		new NetworkError(
			ADAPTER_NAME,
			`Jira API error: ${String(error)}`,
			error instanceof Error ? error : undefined,
		),
		{ operation },
	);
}

/**
 * Error thrown when an adapter method is not supported.
 */
export class NotImplementedError extends Error {
	constructor(method: string) {
		super(`${method} is not supported by the Jira adapter`);
		this.name = "NotImplementedError";
	}
}
