/**
 * Contract tests: replays every recorded Jira webhook through a real `Chat`
 * and compares what the bot receives with a saved snapshot. If Jira's
 * payloads, the adapter's parsing or the Chat SDK's handling drift, the
 * snapshot changes and the test fails.
 *
 * - Committed fixtures (`tests/fixtures/v2`, anonymised) are snapshotted.
 * - Fixtures recorded with `pnpm capture:webhook` (`tests/fixtures/real`,
 *   git-ignored) are replayed too, when present, and only checked to be
 *   handled without errors, because they aren't anonymised.
 *
 * Update the snapshot on purpose with `pnpm test -u`, and review the diff.
 */
import { createHmac } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, type Message, stringifyMarkdown } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJiraAdapter } from "../src/adapter.js";
import { permissionsReply } from "./helpers/fake-jira.js";

const SECRET = "test-secret";
const CLOUD_ID = "11111111-2222-4333-8444-555555555555";
/** The bot's account in the committed fixtures. */
const BOT_ID = "000000:account-2";

const fixturesIn = (dir: URL) =>
	existsSync(dir)
		? readdirSync(dir)
				.filter((f) => f.endsWith(".json"))
				.sort()
				.map((f) => [f, JSON.parse(readFileSync(new URL(f, dir), "utf8"))] as const)
		: [];

const COMMITTED = [
	...fixturesIn(new URL("./fixtures/v2/", import.meta.url)),
	["comment-created.json (ADF body)", JSON.parse(readFileSync(new URL("./fixtures/comment-created.json", import.meta.url), "utf8"))] as const,
];
const RECORDED = fixturesIn(new URL("./fixtures/real/", import.meta.url));

/** Delivers one signed webhook to a fresh bot and returns what its handlers saw. */
async function replay(payload: unknown, botId = BOT_ID) {
	const fetchMock = vi.fn<typeof fetch>(async (input) => {
		const url = String(input);
		if (url.endsWith("/rest/api/3/myself")) return Response.json({ accountId: botId, displayName: "jirachatbot", accountType: "app" });
		const permissions = permissionsReply(url);
		if (permissions) return permissions;
		// Return the recorded revision and visibility, including wiki bodies.
		return Response.json((payload as { comment: unknown }).comment);
	});
	vi.stubGlobal("fetch", fetchMock);

	const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
	logger.child.mockReturnValue(logger);
	const jira = createJiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t", webhookSecret: SECRET, logger: logger as never });
	const bot = new Chat({ userName: "jirachatbot", adapters: { jira }, state: createMemoryState(), logger: "silent" });
	const seen: Array<{ handler: string; message: Message }> = [];
	bot.onNewMention(async (_thread, message) => {
		seen.push({ handler: "onNewMention", message });
	});
	bot.onNewMessage(/[\s\S]*/, async (_thread, message) => {
		seen.push({ handler: "onNewMessage", message });
	});
	await bot.initialize();

	const body = JSON.stringify(payload);
	const pending: Promise<unknown>[] = [];
	const response = await bot.webhooks.jira(
		new Request("https://example.com/api/webhooks/jira", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Hub-Signature": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}` },
			body,
		}),
		{ waitUntil: (p: Promise<unknown>) => pending.push(p) },
	);
	for (let i = 0; i < pending.length; i++) await pending[i];
	await bot.shutdown?.();

	return { status: response.status, seen, logger };
}

/** The parts of a message a bot relies on, without volatile fields. */
const summary = ({ handler, message }: { handler: string; message: Message }) => ({
	handler,
	id: message.id,
	threadId: message.threadId,
	text: message.text,
	markdown: stringifyMarkdown(message.formatted).trim(),
	isMention: message.isMention,
	author: message.author,
	edited: message.metadata.edited,
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("replaying committed webhooks", () => {
	it.each(COMMITTED)("%s", async (_, payload) => {
		const { status, seen } = await replay(payload);

		expect(status).toBe(200);
		expect({ webhookEvent: payload.webhookEvent, dispatched: seen.map(summary) }).toMatchSnapshot();
	});
});

describe.skipIf(RECORDED.length === 0)("replaying recorded webhooks (tests/fixtures/real)", () => {
	it.each(RECORDED.length > 0 ? RECORDED : [["none", {}] as const])("%s is handled without errors", async (_, payload) => {
		const { status, logger } = await replay(payload, "unknown-bot");

		expect(status).toBe(200);
		expect(logger.error).not.toHaveBeenCalled();
	});
});
