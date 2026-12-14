/**
 * The API token scopes each Jira endpoint the adapter calls needs.
 *
 * Taken from Jira's REST API v3 OpenAPI spec
 * (https://developer.atlassian.com/cloud/jira/platform/swagger-v3.v3.json,
 * `x-atlassian-oauth2-scopes`, 1 Dec 2026). "Classic" scopes are the spec's
 * current scopes; "granular" scopes are the ones it still labels beta.
 * Regenerate this table when the adapter calls a new endpoint.
 */

/** Which adapter feature an endpoint serves. Only "required" endpoints are needed to receive comments and reply. */
export type ScopeFeature =
	| "required"
	| "history"
	| "delete"
	| "threadInfo"
	| "listThreads"
	| "channelInfo";

/** One Jira endpoint the adapter calls, and the token scopes it needs. */
export interface EndpointScopes {
	/** The endpoint, e.g. "POST /issue/{key}/comment". */
	endpoint: string;
	/** Matches the adapter's operation names, e.g. "POST /issue/KAN-1/comment". */
	pattern: RegExp;
	/** The adapter feature that needs it. */
	feature: ScopeFeature;
	/** What the adapter uses it for. */
	usedFor: string;
	/** Classic scopes: any one set is enough. */
	classic: string[];
	/** Granular scopes: all are needed. */
	granular: string[];
}

/** Every Jira endpoint the adapter calls, with its scopes. */
export const ENDPOINT_SCOPES: readonly EndpointScopes[] = [
	{
		endpoint: "GET /myself",
		pattern: /^GET \/myself$/,
		feature: "required",
		usedFor: "Startup: confirm the bot's identity",
		classic: ["read:jira-user"],
		granular: ["read:application-role:jira", "read:avatar:jira", "read:group:jira", "read:user:jira"],
	},
	{
		endpoint: "GET /mypermissions",
		pattern: /^GET \/mypermissions$/,
		feature: "required",
		usedFor: "Startup: check the bot has no admin rights",
		classic: ["read:jira-work"],
		granular: ["read:permission:jira"],
	},
	{
		endpoint: "GET /issue/{key}/comment/{id}",
		pattern: /^GET \/issue\/[^\/]+\/comment\/[^\/]+$/,
		feature: "required",
		usedFor: "Read a comment as ADF when a webhook sends wiki markup",
		classic: ["read:jira-work"],
		granular: ["read:avatar:jira", "read:comment.property:jira", "read:comment:jira", "read:group:jira", "read:project-role:jira", "read:project:jira", "read:user:jira"],
	},
	{
		endpoint: "POST /issue/{key}/comment",
		pattern: /^POST \/issue\/[^\/]+\/comment$/,
		feature: "required",
		usedFor: "Reply (postMessage)",
		classic: ["write:jira-work"],
		granular: ["read:avatar:jira", "read:comment.property:jira", "read:comment:jira", "read:group:jira", "read:project-role:jira", "read:project:jira", "read:user:jira", "write:comment:jira"],
	},
	{
		endpoint: "PUT /issue/{key}/comment/{id}",
		pattern: /^PUT \/issue\/[^\/]+\/comment\/[^\/]+$/,
		feature: "required",
		usedFor: "Edit a reply (editMessage), also used for streaming",
		classic: ["write:jira-work"],
		granular: ["read:avatar:jira", "read:comment.property:jira", "read:comment:jira", "read:group:jira", "read:project-role:jira", "read:project:jira", "read:user:jira", "write:comment:jira"],
	},
	{
		endpoint: "GET /issue/{key}/comment",
		pattern: /^GET \/issue\/[^\/]+\/comment$/,
		feature: "history",
		usedFor: "Read thread history (fetchMessages)",
		classic: ["read:jira-work"],
		granular: ["read:avatar:jira", "read:comment.property:jira", "read:comment:jira", "read:group:jira", "read:project-role:jira", "read:project:jira", "read:user:jira"],
	},
	{
		endpoint: "DELETE /issue/{key}/comment/{id}",
		pattern: /^DELETE \/issue\/[^\/]+\/comment\/[^\/]+$/,
		feature: "delete",
		usedFor: "Delete a reply (deleteMessage)",
		classic: ["write:jira-work"],
		granular: ["delete:comment.property:jira", "delete:comment:jira"],
	},
	{
		endpoint: "GET /issue/{key}",
		pattern: /^GET \/issue\/[^\/]+$/,
		feature: "threadInfo",
		usedFor: "Thread information (fetchThread)",
		classic: ["read:jira-work"],
		granular: ["read:avatar:jira", "read:field-configuration:jira", "read:issue-meta:jira", "read:issue-security-level:jira", "read:issue.changelog:jira", "read:issue.vote:jira", "read:issue:jira", "read:status:jira", "read:user:jira"],
	},
	{
		endpoint: "GET /search/jql",
		pattern: /^GET \/search\/jql$/,
		feature: "listThreads",
		usedFor: "List threads in a channel (listThreads)",
		classic: ["read:jira-work"],
		granular: ["read:audit-log:jira", "read:avatar:jira", "read:field-configuration:jira", "read:issue-details:jira", "read:issue-meta:jira"],
	},
	{
		endpoint: "GET /project/{key}",
		pattern: /^GET \/project\/[^\/]+$/,
		feature: "channelInfo",
		usedFor: "Channel information (fetchChannelInfo)",
		classic: ["read:jira-work"],
		granular: ["read:application-role:jira", "read:avatar:jira", "read:group:jira", "read:issue-type-hierarchy:jira", "read:issue-type:jira", "read:project-category:jira", "read:project-version:jira", "read:project.component:jira", "read:project.property:jira", "read:project:jira", "read:user:jira"],
	},
];

/** The classic scopes that cover everything the adapter does. */
export const CLASSIC_SCOPES = unique(ENDPOINT_SCOPES.flatMap((e) => e.classic));

/** What each optional feature adds, for a granular token. */
export const FEATURE_LABELS: Record<ScopeFeature, string> = {
	required: "Receive comments, reply and stream replies",
	history: "Read thread history (thread.messages)",
	delete: "Delete the bot's replies (message.delete())",
	threadInfo: "Thread information (fetchThread)",
	listThreads: "List threads in a channel (channel.threads)",
	channelInfo: "Channel information (channel.info)",
};

/**
 * The granular scopes a set of features needs. With no argument, the minimum
 * set: receiving comments, replying and streaming.
 */
export function granularScopesFor(features: readonly ScopeFeature[] = ["required"]): string[] {
	const wanted = new Set<ScopeFeature>(["required", ...features]);
	return unique(ENDPOINT_SCOPES.filter((e) => wanted.has(e.feature)).flatMap((e) => e.granular));
}

/** The minimum granular scopes: receive comments, reply and stream replies. */
export const REQUIRED_GRANULAR_SCOPES = granularScopesFor();

/** Every granular scope the adapter can use. */
export const ALL_GRANULAR_SCOPES = granularScopesFor([
	"history",
	"delete",
	"threadInfo",
	"listThreads",
	"channelInfo",
]);

/** The scopes for one of the adapter's operations, e.g. "POST /issue/KAN-1/comment". */
export function scopesForOperation(operation: string): EndpointScopes | undefined {
	const call = operation.trim().split("?")[0] ?? "";
	return ENDPOINT_SCOPES.find((e) => e.pattern.test(call));
}

function unique(values: string[]): string[] {
	return [...new Set(values)].sort();
}
