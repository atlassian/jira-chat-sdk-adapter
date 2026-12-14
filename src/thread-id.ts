import { ValidationError } from "@chat-adapter/shared";
import type { JiraComment, JiraThreadId } from "./types.js";

const PREFIX = "jira";

// jira:{ISSUEKEY} — e.g., jira:PROJ-42
const THREAD_RE = /^([A-Z][A-Z0-9_]+-\d+)$/;

// jira:{PROJECTKEY} — e.g., jira:PROJ. The key goes into JQL, so it must be
// a plain project key.
const PROJECT_RE = /^[A-Z][A-Z0-9_]+$/;

// A restricted audience is part of the SDK identity so it survives queued
// deliveries, serialized threads and separate workers.
function visibilitySuffix(visibility: JiraComment["visibility"]): string {
	if (visibility == null) return "";
	const { type, value, identifier } = visibility;
	const hasValue = typeof value === "string" && value.trim().length > 0;
	const hasIdentifier = typeof identifier === "string" && identifier.trim().length > 0;
	if ((type !== "role" && type !== "group") ||
		(!hasValue && !hasIdentifier) ||
		(value !== undefined && typeof value !== "string") ||
		(identifier !== undefined && typeof identifier !== "string")) {
		throw new ValidationError(PREFIX, "Invalid Jira comment visibility");
	}
	return ":" + Buffer.from(JSON.stringify({ type, value, identifier })).toString("base64url");
}

/** Encode an issue ID with its optional comment audience. */
export function encodeThreadId(data: JiraThreadId): string {
	return `${PREFIX}:${data.issueKey}${visibilitySuffix(data.visibility)}`;
}

function decodeId(id: string, keyPattern: RegExp): JiraThreadId {
	const [prefix, issueKey, suffix, ...extra] = id.split(":");
	if (prefix === PREFIX && issueKey && keyPattern.test(issueKey) && !extra.length) {
		if (suffix === undefined) return { issueKey };
		try {
			const visibility = JSON.parse(Buffer.from(suffix, "base64url").toString("utf8"));
			if (visibility && visibilitySuffix(visibility) === ":" + suffix) return { issueKey, visibility };
		} catch {
			// Reject a malformed audience before a caller can post to Jira.
		}
	}
	throw new ValidationError(PREFIX, keyPattern === THREAD_RE ? "Invalid Jira thread ID" : "Invalid Jira channel ID");
}

/** Decode a Jira thread, including its audience when restricted. */
export function decodeThreadId(threadId: string): JiraThreadId {
	return decodeId(threadId, THREAD_RE);
}

/**
 * Derive the channel ID (project) from a thread ID.
 */
export function channelIdFromThreadId(threadId: string): string {
	const { issueKey, visibility } = decodeThreadId(threadId);
	const projectKey = issueKey.split("-").slice(0, -1).join("-");
	return encodeThreadId({ issueKey: projectKey, visibility });
}

/** Decode a project channel and its optional audience. */
export function decodeChannelId(channelId: string) {
	const { issueKey, visibility } = decodeId(channelId, PROJECT_RE);
	return { projectKey: issueKey, visibility };
}

/**
 * Extract the project key from a channel ID.
 */
export function projectKeyFromChannelId(channelId: string): string {
	return decodeChannelId(channelId).projectKey;
}
