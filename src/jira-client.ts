import { createHash } from "node:crypto";
import { type CredentialResolver, resolveCredential } from "./credentials.js";
import { ValidationError } from "@chat-adapter/shared";
import { handleJiraError } from "./errors.js";
import { normaliseApiBaseUrl, REST_API_PATH } from "./site.js";
import type {
	AdfDocument,
	JiraComment,
	JiraCommentList,
	JiraIssueRef,
	JiraMyPermissions,
	JiraProject,
	JiraSearchResult,
	JiraUser,
} from "./types.js";

/**
 * Jira's error text from an error response. Jira uses `message`,
 * `errorMessages` (a list) or `errors` (field name to message), or a mix.
 */
export function jiraErrorText(body: unknown): string | undefined {
	if (!body || typeof body !== "object") return undefined;
	const b = body as {
		message?: unknown;
		errorMessage?: unknown;
		errorMessages?: unknown;
		errors?: unknown;
	};
	const parts: string[] = [];
	for (const value of [b.message, b.errorMessage]) {
		if (typeof value === "string" && value.trim()) parts.push(value.trim());
	}
	if (Array.isArray(b.errorMessages)) {
		for (const value of b.errorMessages) {
			if (typeof value === "string" && value.trim()) parts.push(value.trim());
		}
	}
	if (b.errors && typeof b.errors === "object") {
		for (const [field, value] of Object.entries(b.errors)) {
			if (typeof value === "string" && value.trim()) parts.push(`${field}: ${value.trim()}`);
		}
	}
	return parts.length > 0 ? parts.join("; ") : undefined;
}

/**
 * Reads a Retry-After header, in seconds. It can be a number of seconds or an
 * HTTP date.
 */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | undefined {
	if (!header?.trim()) return undefined;
	const value = header.trim();
	if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value));
	const date = Date.parse(value);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, Math.ceil((date - now) / 1000));
}

/** Options for {@link JiraClient}. */
export interface JiraClientOptions {
	/**
	 * Base URL for API calls, without `/rest/api/3`. Usually the API gateway,
	 * `https://api.atlassian.com/ex/jira/<cloudId>`. Use
	 * {@link resolveApiBaseUrl} to build it from a site.
	 */
	baseUrl: string;
	/** Email of the account that owns the API token, or a function that returns it. */
	email: CredentialResolver;
	/**
	 * API token for that account, or a function that returns it. A function is
	 * called on every request this client makes, so a rotated token is used
	 * without a restart. The adapter builds a client for each operation instead
	 * (see {@link verifiedClientProvider}).
	 */
	apiToken: CredentialResolver;
}

const ADAPTER_NAME = "jira";

/**
 * One URL path segment, encoded. `encodeURIComponent` leaves `.` and `..`
 * as they are, and URLs resolve them, so `/issue/..` would reach a different
 * endpoint. Those are refused.
 */
function pathSegment(value: string, what: string): string {
	if (value === "" || value === "." || value === "..") {
		throw new ValidationError(ADAPTER_NAME, `Invalid Jira ${what}: ${JSON.stringify(value)}.`);
	}
	return encodeURIComponent(value);
}

/**
 * The URL path of a comment. Jira comment IDs are numeric. Anything else is
 * refused, because an ID like `x/../..` would turn
 * `DELETE /issue/KAN-1/comment/<id>` into `DELETE /issue/KAN-1`, and message
 * IDs can come from an agent.
 */
function commentPath(issueKey: string, commentId: string): string {
	if (!/^\d+$/.test(commentId)) {
		throw new ValidationError(ADAPTER_NAME, `Invalid Jira comment ID: ${JSON.stringify(commentId)}. Comment IDs are numeric.`);
	}
	return `/issue/${pathSegment(issueKey, "issue key")}/comment/${commentId}`;
}

// Jira returns both fields on reads but accepts only one on comment writes.
function commentWriteBody(body: AdfDocument, visibility?: JiraComment["visibility"]) {
	if (!visibility) return { body };
	const { type, identifier, value } = visibility;
	return { body, visibility: identifier?.trim() ? { type, identifier } : { type, value } };
}

function resolveCredentials(email: CredentialResolver, apiToken: CredentialResolver) {
	return Promise.all([resolveCredential(email, "email"), resolveCredential(apiToken, "apiToken")]);
}

/** Resolve credentials for each operation and bind verification and the API call to the same pair. */
export function verifiedClientProvider(
	options: JiraClientOptions,
	verify: (client: JiraClient) => Promise<void>,
): () => Promise<JiraClient> {
	let lastCheck: { fingerprint: string; result: Promise<void> } | undefined;

	return async () => {
		const [email, apiToken] = await resolveCredentials(options.email, options.apiToken);
		const client = new JiraClient({ baseUrl: options.baseUrl, email, apiToken });
		const fingerprint = createHash("sha256").update(JSON.stringify([email, apiToken])).digest("hex");
		if (lastCheck?.fingerprint !== fingerprint) {
			lastCheck = { fingerprint, result: verify(client) };
		}

		// Concurrent callers can share a check, but each uses its own snapshot.
		const check = lastCheck;
		try {
			await check.result;
		} catch (error) {
			if (lastCheck === check) lastCheck = undefined;
			throw error;
		}
		return client;
	};
}

/**
 * A thin client for the Jira Cloud REST API v3, with basic auth (an email and
 * an API token). The adapter uses it for every call; it's exported for apps
 * that need a call the adapter doesn't make.
 *
 * Errors are the Chat SDK's shared error types, with Jira's own message
 * added (see {@link handleJiraError}). Path segments are validated, so an ID
 * from an agent can't reach a different endpoint.
 */
export class JiraClient {
	/** Base URL for API calls, without `/rest/api/3`. */
	readonly baseUrl: string;
	private readonly apiBase: string;
	private readonly email: CredentialResolver;
	private readonly apiToken: CredentialResolver;

	constructor(options: JiraClientOptions) {
		this.baseUrl = normaliseApiBaseUrl(options.baseUrl);
		this.apiBase = `${this.baseUrl}${REST_API_PATH}`;
		this.email = options.email;
		this.apiToken = options.apiToken;
	}

	/** Builds the Basic auth header from the credentials' current values. */
	private async authorization(): Promise<string> {
		const [email, apiToken] = await resolveCredentials(this.email, this.apiToken);
		return `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;
	}

	private async request<T>(
		method: string,
		path: string,
		body?: unknown,
	): Promise<T> {
		const url = `${this.apiBase}${path}`;
		const authorization = await this.authorization();

		const response = await fetch(url, {
			method,
			headers: {
				Authorization: authorization,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});

		if (!response.ok) {
			const errorBody = await response.json().catch(() => null);
			const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));

			handleJiraError(
				{
					statusCode: response.status,
					message: jiraErrorText(errorBody) || response.statusText,
					...(retryAfter !== undefined ? { retryAfter } : {}),
				},
				`${method} ${path.split("?")[0]}`,
			);
		}

		if (response.status === 204) {
			return undefined as unknown as T;
		}

		const text = await response.text();
		if (!text) {
			return undefined as unknown as T;
		}

		return JSON.parse(text) as T;
	}

	// --- Current User ---

	async getCurrentUser(): Promise<JiraUser> {
		return this.request<JiraUser>("GET", "/myself");
	}

	/**
	 * Which of the given permissions the token's account has. Without a
	 * project, a project permission is true if the account has it in at least
	 * one project.
	 */
	async getMyPermissions(
		permissions: string[],
		options?: { projectKey?: string },
	): Promise<JiraMyPermissions> {
		const project = options?.projectKey
			? `&projectKey=${encodeURIComponent(options.projectKey)}`
			: "";
		return this.request(
			"GET",
			`/mypermissions?permissions=${permissions.map(encodeURIComponent).join(",")}${project}`,
		);
	}

	// --- Comments ---

	async listComments(
		issueKey: string,
		options?: {
			startAt?: number;
			maxResults?: number;
			orderBy?: string;
		},
	): Promise<JiraCommentList> {
		const startAt = options?.startAt ?? 0;
		const maxResults = options?.maxResults ?? 50;
		const orderBy = options?.orderBy ?? "+created";
		return this.request(
			"GET",
			`/issue/${pathSegment(issueKey, "issue key")}/comment?startAt=${startAt}&maxResults=${maxResults}&orderBy=${encodeURIComponent(orderBy)}`,
		);
	}

	async getComment(
		issueKey: string,
		commentId: string,
	): Promise<JiraComment> {
		return this.request(
			"GET",
			commentPath(issueKey, commentId),
		);
	}

	async addComment(
		issueKey: string,
		body: AdfDocument,
		visibility?: JiraComment["visibility"],
	): Promise<JiraComment> {
		return this.request(
			"POST",
			`/issue/${pathSegment(issueKey, "issue key")}/comment`,
			commentWriteBody(body, visibility),
		);
	}

	async updateComment(
		issueKey: string,
		commentId: string,
		body: AdfDocument,
		visibility?: JiraComment["visibility"],
	): Promise<JiraComment> {
		return this.request(
			"PUT",
			commentPath(issueKey, commentId),
			commentWriteBody(body, visibility),
		);
	}

	async deleteComment(
		issueKey: string,
		commentId: string,
	): Promise<void> {
		return this.request(
			"DELETE",
			commentPath(issueKey, commentId),
		);
	}

	// --- Issues ---

	async getIssue(
		issueKey: string,
		fields?: string[],
	): Promise<JiraIssueRef> {
		const fieldsParam = fields
			? `?fields=${fields.join(",")}`
			: "?fields=summary,status,project,issuetype,assignee,reporter,priority,created,updated";
		return this.request(
			"GET",
			`/issue/${pathSegment(issueKey, "issue key")}${fieldsParam}`,
		);
	}

	// --- Search (JQL) ---

	/**
	 * Searches issues with JQL (`GET /search/jql`). It pages with
	 * `nextPageToken`, not `startAt`: pass the previous result's token.
	 */
	async search(
		jql: string,
		options?: {
			nextPageToken?: string;
			maxResults?: number;
			fields?: string[];
		},
	): Promise<JiraSearchResult> {
		const fields = options?.fields ?? [
			"summary",
			"status",
			"issuetype",
			"assignee",
			"created",
			"updated",
		];
		const maxResults = options?.maxResults ?? 50;
		const page = options?.nextPageToken ? `&nextPageToken=${encodeURIComponent(options.nextPageToken)}` : "";
		return this.request(
			"GET",
			`/search/jql?jql=${encodeURIComponent(jql)}&maxResults=${maxResults}&fields=${fields.join(",")}${page}`,
		);
	}

	// --- Projects ---

	async getProject(projectKey: string): Promise<JiraProject> {
		return this.request(
			"GET",
			`/project/${pathSegment(projectKey, "project key")}`,
		);
	}
}
