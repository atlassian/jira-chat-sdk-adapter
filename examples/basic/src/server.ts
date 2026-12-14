/**
 * A minimal Jira bot: it answers @mentions, mentions the asker back, and
 * streams a reply when asked to.
 *
 * Run it with `pnpm dev` (see README.md). It reads its settings from .env.
 */
import { serve } from "@hono/node-server";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat } from "chat";
import { createJiraAdapter, createJiraChatLogger, decodeThreadId } from "@atlassian/jira-chat-sdk-adapter";
import { Hono } from "hono";

const bot = new Chat({
	userName: process.env.JIRA_BOT_NAME ?? "jira-bot",
	logger: createJiraChatLogger(),
	// Reads JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN and JIRA_WEBHOOK_SECRET.
	adapters: { jira: createJiraAdapter() },
	// Memory state is fine for trying it out. Use a persistent state adapter
	// (for example Redis) in production, so the bot remembers handled
	// mentions across restarts.
	state: createMemoryState(),
});

bot.onNewMention(async (thread, message) => {
	const asker = thread.mentionUser(message.author.userId);

	if (/\bstream\b/i.test(message.text)) {
		// Any async iterable of text works. By default the adapter posts the
		// whole answer as one comment; with JIRA_STREAMING=true the Chat SDK
		// posts a comment and edits it as text arrives.
		await thread.post(countdown(asker));
		return;
	}

	await thread.post({
		markdown: `Hi ${asker}, I got your comment on **${decodeThreadId(message.threadId).issueKey}**:\n\n> ${message.text.replace(/\n/g, "\n> ")}`,
	});
});

async function* countdown(asker: string) {
	yield `Streaming a reply for ${asker}:\n\n`;
	for (const n of [3, 2, 1]) {
		await new Promise((resolve) => setTimeout(resolve, 1000));
		yield `- ${n}\n`;
	}
	yield "\n**Done.**";
}

const app = new Hono();

app.get("/", (c) => c.text("The Jira bot is running."));

app.post("/api/webhooks/jira", (c) =>
	bot.webhooks.jira(c.req.raw, {
		// On a long-running server, background work just runs. Log failures.
		waitUntil: (task) => {
			task.catch(() => console.error("Webhook task failed"));
		},
	}),
);

const port = Number(process.env.PORT ?? 3000);

// Checks the credentials and the bot account before taking webhooks, so a
// misconfiguration shows up at startup.
await bot.initialize();

serve({ fetch: app.fetch, port }, ({ port }) => {
	console.log(`Listening on http://localhost:${port}. Jira webhook URL: <your tunnel>/api/webhooks/jira`);
});
