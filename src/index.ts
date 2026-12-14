// @atlassian/jira-chat-sdk-adapter
// Jira Cloud adapter for Vercel Chat SDK — issue comments as chat threads

export { JiraAdapter, createJiraAdapter } from "./adapter.js";
export { createJiraChatLogger } from "./logger.js";
export { JiraFormatConverter } from "./format-converter.js";
export { JiraClient } from "./jira-client.js";
export type { JiraClientOptions } from "./jira-client.js";
export { resolveApiBaseUrl } from "./site.js";
export type { CredentialResolver } from "./credentials.js";
export {
	ALL_GRANULAR_SCOPES,
	CLASSIC_SCOPES,
	ENDPOINT_SCOPES,
	FEATURE_LABELS,
	REQUIRED_GRANULAR_SCOPES,
	granularScopesFor,
	scopesForOperation,
} from "./scopes.js";
export type { EndpointScopes, ScopeFeature } from "./scopes.js";
export type { ApiLocationOptions } from "./site.js";
export {
	adfToMdast,
	adfToPlainText,
	mdastToAdf,
	textToAdf,
	textWithMentionsToAdf,
} from "./adf-converter.js";
export type { AdfRenderOptions } from "./adf-converter.js";
export { cardToAdf, cardToFallbackText } from "./cards.js";
export {
	encodeThreadId,
	decodeThreadId,
	channelIdFromThreadId,
	projectKeyFromChannelId,
} from "./thread-id.js";
export {
	handleJiraWebhook,
} from "./webhook-handler.js";
export type { WebhookIgnoredReason, WebhookResult } from "./webhook-handler.js";
export {
	commentIdFromMessageId,
	editMessageId,
	parseCommentWebhook,
	parseCommentResponse,
} from "./message-parser.js";
export {
	BotAccountError,
	BotIdentityError,
	handleJiraError,
	jiraErrorDetails,
	MissingScopeError,
	NotImplementedError,
} from "./errors.js";
export type { JiraErrorDetails } from "./errors.js";
export type {
	JiraAdapterConfig,
	JiraThreadId,
	JiraRawMessage,
	JiraComment,
	JiraWebhookComment,
	JiraUser,
	JiraIssueRef,
	JiraProject,
	JiraCommentWebhookPayload,
	JiraSearchResult,
	JiraCommentList,
	JiraMyPermissions,
	AdfDocument,
	AdfNode,
	AdfMark,
} from "./types.js";
