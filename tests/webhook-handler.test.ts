import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handleJiraWebhook } from "../src/webhook-handler.js";
import commentCreatedFixture from "./fixtures/comment-created.json";

const SECRET = "test-webhook-secret";

function sign(body: string, secret: string): string {
	const hmac = createHmac("sha256", secret).update(body, "utf-8").digest("hex");
	return `sha256=${hmac}`;
}

function makeRequest(payload: unknown, secret = SECRET): Request {
	const body = JSON.stringify(payload);
	return new Request("https://example.com/webhook", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Hub-Signature": sign(body, secret),
		},
		body,
	});
}

describe("handleJiraWebhook", () => {
	it("accepts valid HMAC signature for comment_created", async () => {
		const req = makeRequest(commentCreatedFixture);
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.type).toBe("comment_created");
		expect(result.response.status).toBe(200);
		expect(result.payload).toBeDefined();
		expect(result.payload!.comment.id).toBe("10100");
	});

	it("rejects invalid HMAC signature", async () => {
		const body = JSON.stringify(commentCreatedFixture);
		const req = new Request("https://example.com/webhook", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Hub-Signature": "sha256=invalid",
			},
			body,
		});
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.type).toBe("ignored");
		expect(result.response.status).toBe(401);
	});

	it("rejects missing signature", async () => {
		const body = JSON.stringify(commentCreatedFixture);
		const req = new Request("https://example.com/webhook", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
		});
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.type).toBe("ignored");
		expect(result.response.status).toBe(401);
	});

	it("routes comment_updated events", async () => {
		const payload = { ...commentCreatedFixture, webhookEvent: "comment_updated" };
		const req = makeRequest(payload);
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.type).toBe("comment_updated");
		expect(result.response.status).toBe(200);
	});

	it("routes comment_deleted events", async () => {
		const payload = { ...commentCreatedFixture, webhookEvent: "comment_deleted" };
		const req = makeRequest(payload);
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.type).toBe("comment_deleted");
		expect(result.response.status).toBe(200);
	});

	it("ignores unknown events", async () => {
		const payload = { ...commentCreatedFixture, webhookEvent: "issue_created" };
		const req = makeRequest(payload);
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.type).toBe("ignored");
		expect(result.response.status).toBe(200);
	});

	it("returns 400 for invalid JSON", async () => {
		const body = "not json";
		const sig = sign(body, SECRET);
		const req = new Request("https://example.com/webhook", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Hub-Signature": sig,
			},
			body,
		});
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.type).toBe("ignored");
		expect(result.response.status).toBe(400);
	});
});

describe("handleJiraWebhook reasons", () => {
	const rawRequest = (body: string, signature?: string) =>
		new Request("https://example.com/webhook", {
			method: "POST",
			headers: signature ? { "X-Hub-Signature": signature } : {},
			body,
		});

	it.each(["", "   "])("rejects a blank secret before reading the body", async (secret) => {
		const req = makeRequest(commentCreatedFixture);
		const result = await handleJiraWebhook(req, secret);
		expect(result).toMatchObject({ type: "ignored", reason: "missing-secret" });
		expect(result.response.status).toBe(401);
		expect(req.bodyUsed).toBe(false);
	});

	it("reports a missing signature", async () => {
		const result = await handleJiraWebhook(rawRequest("{}"), SECRET);
		expect(result).toMatchObject({ type: "ignored", reason: "missing-signature" });
		expect(result.response.status).toBe(401);
	});

	it("reports a bad signature", async () => {
		const result = await handleJiraWebhook(makeRequest(commentCreatedFixture, "wrong-secret"), SECRET);
		expect(result).toMatchObject({ type: "ignored", reason: "bad-signature" });
		expect(result.response.status).toBe(401);
	});

	it.each(["not json", "null", "42", '"text"'])("reports %j as invalid JSON", async (body) => {
		const result = await handleJiraWebhook(rawRequest(body, sign(body, SECRET)), SECRET);
		expect(result).toMatchObject({ type: "ignored", reason: "invalid-json" });
		expect(result.response.status).toBe(400);
	});

	it("reports an unsupported event with its name", async () => {
		const result = await handleJiraWebhook(makeRequest({ webhookEvent: "jira:issue_updated" }), SECRET);
		expect(result).toMatchObject({
			type: "ignored",
			reason: "unsupported-event",
			event: "jira:issue_updated",
		});
		expect(result.response.status).toBe(200);
	});

	it("includes the event name on comment events", async () => {
		const result = await handleJiraWebhook(makeRequest(commentCreatedFixture), SECRET);
		expect(result.event).toBe("comment_created");
		expect(result.reason).toBeUndefined();
	});
});

describe("webhook body and signature validation", () => {
	const limit = 1024 * 1024;

	function request(body: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
		const digest = createHmac("sha256", SECRET).update(body).digest("hex");
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(body.subarray(0, limit));
				controller.enqueue(body.subarray(limit));
				controller.close();
			},
		});
		const init: RequestInit = {
			method: "POST", body: stream, duplex: "half",
			headers: { "x-hub-signature": `sha256=${digest}`, ...headers },
		};
		return new Request("https://example.com/webhook", init);
	}

	it.each([
		"sha256=" + "z".repeat(64), "sha256=" + "a".repeat(63),
		"sha256=" + "a".repeat(65), "sha256=", "sha1=" + "a".repeat(64),
		"sha256=" + "a".repeat(64) + "=x",
	])("rejects malformed signature %s before reading", async (signature) => {
		const req = request(new Uint8Array(), { "x-hub-signature": signature });
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.reason).toBe("bad-signature");
		expect(result.response.status).toBe(401);
		expect(req.bodyUsed).toBe(false);
	});

	it.each([String(limit + 1), undefined, "1"])("rejects oversized body with length %s", async (length) => {
		const req = request(new Uint8Array(limit + 1), length ? { "content-length": length } : {});
		const result = await handleJiraWebhook(req, SECRET);
		expect(result.reason).toBe("body-too-large");
		expect(result.response.status).toBe(413);
		expect(req.bodyUsed).toBe(length !== String(limit + 1));
	});

	it("accepts exactly 1 MiB", async () => {
		const json = JSON.stringify(commentCreatedFixture);
		const bytes = new Uint8Array(limit).fill(0x20);
		bytes.set(new TextEncoder().encode(json));
		expect((await handleJiraWebhook(request(bytes), SECRET)).type).toBe("comment_created");
	});

	it.each(["", "\uFEFF"])("accepts Unicode with optional BOM %j and uppercase hex", async (bom) => {
		const comment = { ...commentCreatedFixture.comment, body: "café 🦘 漢字" };
		const bytes = new TextEncoder().encode(bom + JSON.stringify({ ...commentCreatedFixture, comment }));
		const signature = createHmac("sha256", SECRET).update(bytes).digest("hex").toUpperCase();
		const result = await handleJiraWebhook(request(bytes, { "x-hub-signature": `sha256=${signature}` }), SECRET);
		expect(result.payload?.comment.body).toBe(comment.body);
	});

	it("rejects correctly signed invalid UTF-8", async () => {
		const result = await handleJiraWebhook(request(new Uint8Array([0xff])), SECRET);
		expect(result.reason).toBe("invalid-json");
		expect(result.response.status).toBe(400);
	});
});
