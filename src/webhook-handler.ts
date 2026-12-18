import { createHmac, timingSafeEqual } from "node:crypto";
import type { JiraCommentWebhookPayload } from "./types.js";

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/** Why a webhook was ignored. */
export type WebhookIgnoredReason =
	| "missing-secret"
	| "missing-signature"
	| "bad-signature"
	| "body-too-large"
	| "invalid-json"
	| "unsupported-event";

/** What {@link handleJiraWebhook} made of a request. */
export interface WebhookResult {
	/** The comment event, or "ignored" when the request was refused or isn't a comment event. */
	type: "comment_created" | "comment_updated" | "comment_deleted" | "ignored";
	/** The HTTP response to send back to Jira. */
	response: Response;
	/** The parsed body, for comment events. */
	payload?: JiraCommentWebhookPayload;
	/** Set when `type` is "ignored". */
	reason?: WebhookIgnoredReason;
	/** The `webhookEvent` value, when the body could be read. */
	event?: string;
}

/**
 * Checks a Jira Cloud webhook request and reads its event.
 *
 * Verifies the `X-Hub-Signature` HMAC-SHA256 signature against
 * `webhookSecret`, then routes by `webhookEvent`. A request without a valid
 * signature gets a 401. The adapter calls this from `handleWebhook()`.
 */
export async function handleJiraWebhook(
	request: Request,
	webhookSecret: string,
): Promise<WebhookResult> {
	if (!webhookSecret?.trim()) {
		return {
			type: "ignored",
			reason: "missing-secret",
			response: new Response(null, { status: 401 }),
		};
	}

	const signature = request.headers.get("x-hub-signature");
	if (!signature) {
		return {
			type: "ignored",
			reason: "missing-signature",
			response: new Response(null, { status: 401 }),
		};
	}
	if (!/^sha256=[0-9a-f]{64}$/i.test(signature)) {
		return badSignature();
	}

	const contentLength = request.headers.get("content-length");
	if (contentLength && /^\d+$/.test(contentLength) &&
		Number(contentLength) > MAX_WEBHOOK_BODY_BYTES) {
		return bodyTooLarge();
	}

	const reader = request.body?.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	if (reader) {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > MAX_WEBHOOK_BODY_BYTES) {
					await reader.cancel().catch(() => {
						// A failing source must still receive the size-limit response.
					});
					return bodyTooLarge();
				}
				if (value.byteLength) chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
	}
	const bytes = Buffer.concat(chunks, size);
	const expected = createHmac("sha256", webhookSecret).update(bytes).digest();
	const received = Buffer.from(signature.slice(7).toLowerCase(), "hex");
	if (!timingSafeEqual(expected, received)) return badSignature();

	// Decode only after verifying the exact bytes Jira signed.
	let payload: JiraCommentWebhookPayload;
	try {
		const bodyText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		payload = JSON.parse(bodyText) as JiraCommentWebhookPayload;
	} catch {
		payload = undefined as unknown as JiraCommentWebhookPayload;
	}
	if (!payload || typeof payload !== "object") {
		return {
			type: "ignored",
			reason: "invalid-json",
			response: new Response(null, { status: 400 }),
		};
	}

	// Step 3: Route by event type
	const event = payload.webhookEvent;

	switch (event) {
		case "comment_created":
			return {
				type: "comment_created",
				event,
				response: new Response(null, { status: 200 }),
				payload,
			};

		case "comment_updated":
			return {
				type: "comment_updated",
				event,
				response: new Response(null, { status: 200 }),
				payload,
			};

		case "comment_deleted":
			return {
				type: "comment_deleted",
				event,
				response: new Response(null, { status: 200 }),
				payload,
			};

		default:
			return {
				type: "ignored",
				reason: "unsupported-event",
				event: typeof event === "string" ? event : undefined,
				response: new Response(null, { status: 200 }),
			};
	}
}

function badSignature(): WebhookResult {
	return { type: "ignored", reason: "bad-signature", response: new Response(null, { status: 401 }) };
}

function bodyTooLarge(): WebhookResult {
	return { type: "ignored", reason: "body-too-large", response: new Response(null, { status: 413 }) };
}
