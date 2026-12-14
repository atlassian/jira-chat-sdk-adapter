import { createHmac, timingSafeEqual } from "node:crypto";
import type { JiraCommentWebhookPayload } from "./types.js";

/** Why a webhook was ignored. */
export type WebhookIgnoredReason =
	| "missing-secret"
	| "missing-signature"
	| "bad-signature"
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

	const bodyText = await request.text();

	// Step 1: Verify HMAC signature
	const signature = request.headers.get("x-hub-signature");
	if (!signature) {
		return {
			type: "ignored",
			reason: "missing-signature",
			response: new Response(null, { status: 401 }),
		};
	}
	if (!verifySignature(bodyText, signature, webhookSecret)) {
		return {
			type: "ignored",
			reason: "bad-signature",
			response: new Response(null, { status: 401 }),
		};
	}

	// Step 2: Parse body
	let payload: JiraCommentWebhookPayload;
	try {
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

/**
 * Verify the HMAC-SHA256 signature from Jira.
 * Signature format: "sha256=<hex_digest>"
 */
function verifySignature(
	body: string,
	signature: string | null,
	secret: string,
): boolean {
	if (!signature) return false;

	const parts = signature.split("=");
	if (parts.length !== 2 || parts[0] !== "sha256") return false;

	const expected = createHmac("sha256", secret)
		.update(body, "utf-8")
		.digest("hex");

	const received = parts[1] as string;

	if (expected.length !== received.length) return false;

	return timingSafeEqual(
		Buffer.from(expected, "hex"),
		Buffer.from(received, "hex"),
	);
}
