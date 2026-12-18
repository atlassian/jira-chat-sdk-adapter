# Jira Chat SDK Adapter

[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE) [![npm version](https://img.shields.io/npm/v/@atlassian/jira-chat-sdk-adapter.svg?style=flat-square)](https://www.npmjs.com/package/@atlassian/jira-chat-sdk-adapter) [![CI](https://img.shields.io/github/actions/workflow/status/atlassian/jira-chat-sdk-adapter/ci.yml?branch=main&style=flat-square)](https://github.com/atlassian/jira-chat-sdk-adapter/actions/workflows/ci.yml) [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](CONTRIBUTING.md)

The Jira Cloud adapter for the [Chat SDK](https://chat-sdk.dev). Each Jira issue is a thread and its comments are the messages, so a bot can answer @mentions in issue comments. The adapter converts between Jira's Atlassian Document Format (ADF) and the Chat SDK's markdown.

## Installation

```bash
pnpm add @atlassian/jira-chat-sdk-adapter chat @chat-adapter/shared
```

It needs Node.js 20 or later and `chat` and `@chat-adapter/shared` 4.17 or later, and is ESM only.

## Usage

```ts
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat } from "chat";
import { createJiraAdapter, createJiraChatLogger } from "@atlassian/jira-chat-sdk-adapter";

const bot = new Chat({
  userName: "jira-bot",
  logger: createJiraChatLogger(),
  // Reads JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN and JIRA_WEBHOOK_SECRET.
  adapters: { jira: createJiraAdapter() },
  // Use a persistent state adapter, such as Redis, in production.
  state: createMemoryState(),
});

bot.onNewMention(async (thread, message) => {
  // Send later comments in this thread to onSubscribedMessage.
  await thread.subscribe();
  await thread.post(`Thanks ${thread.mentionUser(message.author.userId)}, I'm on it.`);
});

bot.onSubscribedMessage(async (thread, message) => {
  // Keep commenter text literal so it cannot create Jira mentions.
  await thread.post({ raw: `You said: ${message.text}` });
});

// Your HTTP route for Jira's webhook, e.g. POST /api/webhooks/jira
export async function POST(request: Request) {
  return bot.webhooks.jira(request);
}
```

Reply only through the `thread` your handler received. Building a thread ID yourself drops the audience of a [restricted comment](#restricted-comments).

The bot's name comes from the bot account's Jira display name, so the `userName` above is only a placeholder. On a serverless platform, pass `waitUntil` so the reply is written after Jira gets its response: `bot.webhooks.jira(request, { waitUntil })`.

[`examples/basic`](examples/basic) is a complete bot on [Hono](https://hono.dev), with the steps to run it against your site.

To limit which Jira accounts can trigger the bot, check the actor in each handler. For edits, `message.author` identifies the editor. Jira Service Management customers have account type `customer`, and `message.author.isBot` is `"unknown"` when Jira omits the type. This example allows only `atlassian` accounts.

```ts
import type { Message } from "chat";
import type { JiraRawMessage } from "@atlassian/jira-chat-sdk-adapter";

function isAllowedActor(message: Message): boolean {
  const raw = message.raw as JiraRawMessage | undefined;
  const actor = raw?.webhookEvent === "comment_updated"
    ? (raw.comment.updateAuthor?.accountId ? raw.comment.updateAuthor : raw.user)
    : raw?.comment.author;
  return actor?.accountType === "atlassian";
}

bot.onNewMention(async (thread, message) => {
  if (!isAllowedActor(message)) return;
  await thread.post("Thanks for the mention.");
});
```

Use the same check at the start of your `onSubscribedMessage` and `onNewMessage` callbacks.

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `JIRA_SITE` | Yes, unless `JIRA_CLOUD_ID` or `JIRA_API_BASE_URL` is set | The Jira site: a subdomain (`mycompany`), a hostname (`mycompany.atlassian.net`), a URL, or an API gateway URL (`https://api.atlassian.com/ex/jira/<cloudId>`) |
| `JIRA_CLOUD_ID` | No | The site's cloud ID. Skips the lookup at startup. |
| `JIRA_API_BASE_URL` | No | Overrides the API address, for example to call a site URL directly. `/rest/api/3` is added. |
| `JIRA_EMAIL` | Yes | The email of the bot account |
| `JIRA_API_TOKEN` | Yes | The bot account's API token. See [API Token Scopes](#api-token-scopes). |
| `JIRA_WEBHOOK_SECRET` | Yes | The secret on the Jira webhook |
| `JIRA_BOT_NAME` | No | The bot's name. `BOT_USERNAME` works too. By default, the bot account's display name. |
| `JIRA_BOT_ACCOUNT_ID` | No | The bot's account ID. By default, read from the API token's account. |
| `JIRA_STREAMING` | No | `true` or `1` shows streamed replies as they're written. Off by default: see [Streaming Replies](#streaming-replies). |

## Configuration

Every option can be passed to `createJiraAdapter()`, and each falls back to its environment variable.

| Option | Default | Description |
|---|---|---|
| `site` | `JIRA_SITE` | The Jira site, in any of the forms above |
| `cloudId` | `JIRA_CLOUD_ID`, or looked up from `site` | The site's cloud ID |
| `apiBaseUrl` | `JIRA_API_BASE_URL`, or the API gateway | The API address, without `/rest/api/3` |
| `email` | `JIRA_EMAIL` | A string, or a function that returns one |
| `apiToken` | `JIRA_API_TOKEN` | A string, or a function that returns one |
| `webhookSecret` | `JIRA_WEBHOOK_SECRET` | The webhook's HMAC secret, as a string or a sync or async resolver. The adapter reads it once per request. |
| `botName` | `JIRA_BOT_NAME`, then the account's display name | The name the Chat SDK matches as `@name` in text |
| `botAccountId` | `JIRA_BOT_ACCOUNT_ID`, then the token's account | If set, it must match the token's account |
| `processEdits` | `true` | Answer a mention added by editing a comment. See [Edited and Deleted Comments](#edited-and-deleted-comments). |
| `streaming` | `false`, or `JIRA_STREAMING` | Show streamed replies as they're written |
| `logger` | The Chat SDK's logger | Destination for adapter diagnostics. Configure the root `Chat` logger as shown in Usage to filter SDK logs too. |

### Credentials as Functions

`email` and `apiToken` can be functions, so a token can come from a secret manager and rotate without a restart:

```ts
createJiraAdapter({
  apiToken: async () => (await secrets.get("jira-bot-token")).value,
});
```

The adapter calls them once per operation (a post, an edit, a webhook) and uses that pair for every request in it. When the pair changes, it runs the [startup checks](#startup-checks) again before using it. If a function throws, the error says only which credential failed, because a secret manager's error can contain secrets.

## Platform Setup

### The Bot Account

Comments from anyone who can comment on an issue reach the bot, and often an AI agent behind it. A prompt-injected comment can act with everything the bot's account can do, so choose the account carefully.

**Use an Atlassian service account if you can.** An organisation admin creates it in Admin Hub (**Directory → Service accounts**) and gives it a scoped API token. Replies come from a bot, and the token can't act as a person. See [Understand service accounts](https://support.atlassian.com/user-management/docs/understand-service-accounts/).

If you can't get one, a regular account works too, and the adapter logs a warning at startup. Keep in mind:

- Replies appear to come from that account.
- The adapter ignores comments written by the bot's account. If you use your own account, you can't talk to the bot.
- A leaked token acts as that person, with all of their access. Prefer an account only the bot uses, and give it a scoped API token.

The adapter refuses to start if the account has *Administer Jira* or *Administer projects*. Grant these project permissions in **each project the bot serves**. The API token also needs the scopes listed below.

| Feature | Minimum project permissions |
|---|---|
| Receive visible comments and post replies, including default buffered streams | *Browse projects* and *Add comments* |
| Edit the bot's own replies or use incremental streaming | Also grant *Edit own comments* |
| Delete the bot's own replies | Also grant *Delete own comments* |

Jira enforces issue security and comment visibility in addition to these project permissions. [Jira comment API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)

### API Token Scopes

Use a scoped API token. Choose the scopes when you create the token: they can't be changed afterwards.

**Granular scopes (recommended).** The minimum set, to receive comments, reply and stream replies, is:

```
read:application-role:jira
read:avatar:jira
read:comment.property:jira
read:comment:jira
read:group:jira
read:permission:jira
read:project-role:jira
read:project:jira
read:user:jira
write:comment:jira
```

Add these only for the features you use:

| Feature | Extra scopes |
|---|---|
| Thread history (`thread.messages`) | None |
| Delete the bot's replies (`message.delete()`) | `delete:comment:jira`, `delete:comment.property:jira` |
| Thread information (`adapter.fetchThread()`) | `read:issue:jira`, `read:issue-meta:jira`, `read:issue-security-level:jira`, `read:issue.changelog:jira`, `read:issue.vote:jira`, `read:status:jira`, `read:field-configuration:jira` |
| List threads (`channel.threads()`) | `read:issue-details:jira`, `read:issue-meta:jira`, `read:field-configuration:jira`, `read:audit-log:jira` |
| Channel information (`channel.fetchMetadata()`) | `read:issue-type:jira`, `read:issue-type-hierarchy:jira`, `read:project-category:jira`, `read:project-version:jira`, `read:project.component:jira`, `read:project.property:jira` |

**Classic scopes.** `read:jira-user`, `read:jira-work` and `write:jira-work` cover everything, but allow more than the bot needs.

These lists come from Jira's REST API spec, per endpoint (`ENDPOINT_SCOPES` in the package). To check a token against every endpoint the adapter calls, put it in `.env.test` with `JIRA_TEST_PROJECT` and `JIRA_TEST_ISSUE_KEY`, then run `pnpm check:scopes`. It checks edit and delete permissions in that project and posts, edits and deletes one comment on the test issue.

If a token is missing a scope, the adapter throws `MissingScopeError`, which names the call and the scopes it needs.

### How the Adapter Reaches Jira

The adapter calls Jira through the Atlassian API gateway, `https://api.atlassian.com/ex/jira/<cloudId>`. Scoped API tokens only work there, and classic tokens work there too. At startup it looks up the site's cloud ID from `https://<site>/_edge/tenant_info`. That endpoint is public and needs no credentials.

To skip the lookup, set `JIRA_CLOUD_ID`. To call a different address, set `JIRA_API_BASE_URL`.

### Jira Webhook

A Jira admin creates the webhook. In Jira, go to **Settings → System → Webhooks** and add one:

- **URL:** your webhook route, for example `https://your-app.com/api/webhooks/jira`
- **Secret:** the value of `JIRA_WEBHOOK_SECRET`. The adapter refuses requests without a valid signature.
- **Events:** **Comment created**, and **Comment updated** for mentions added by editing
- **JQL:** optional, for example `project = PROJ` to limit it to some projects

## Features

### Issue Comments

A comment on an issue reaches the Chat SDK as a message in the issue's thread. A comment that @mentions the bot goes to `onNewMention`, and other comments in a subscribed thread go to `onSubscribedMessage`.

```ts
bot.onNewMention(async (thread, message) => {
  // thread.id is "jira:PROJ-42"
  // message.text is the comment as plain text
  // message.formatted is the comment as a markdown AST
  // message.raw has Jira's comment and issue
  await thread.post("Thanks for the update!");
});
```

The adapter detects mentions by the bot's account ID, not its name. Smart links read as their URL, so an issue key that Jira turned into a link reads as `https://mycompany.atlassian.net/browse/PROJ-15`.

The adapter reads each incoming comment with the bot’s Jira credentials before dispatch. It skips the event if the read fails, if the webhook and Jira identify different restricted audiences, or if the webhook omits visibility and Jira returns a different revision. For admin webhooks, it uses the ADF body from the matching revision when available. Otherwise it converts the webhook’s wiki markup, where mentions read as `@<accountId>`.

### Edited and Deleted Comments

When someone edits a comment to add a mention of the bot, the adapter handles it like a new mention (`onNewMention`, or `onSubscribedMessage` in a thread the bot follows). It does this once per comment: editing a comment the bot already answered doesn't trigger it again, and neither do other edits. The adapter remembers answered comments in the Chat SDK state for 30 days, so use a persistent state adapter if it restarts often.

An edit has its own message ID, `<commentId>:edit:<time>`, because the Chat SDK drops a repeated message ID for a few minutes. `message.raw.comment.id` is always the Jira comment ID, and editing or deleting accepts either form.

For an edit-triggered mention, `message.author` identifies the editor. The original writer is available as `message.raw.comment.author`. The adapter uses Jira's `updateAuthor` or, when absent, the webhook's triggering user. It skips edits when Jira supplies neither identity.

Edits by the bot itself, including the ones the Chat SDK makes while streaming a reply with `streaming: true`, are ignored. So are deleted comments. Set `processEdits: false` to ignore all edits.

### Replies

`thread.post()` adds a comment, and the returned message can be edited or deleted:

```ts
const reply = await thread.post("Looking into it…");
await reply.edit({ markdown: "**Status:** fixed in `v2.1.0` :rocket:" });
await reply.delete();
```

Plain text, markdown (`{ markdown }`), a markdown AST (`{ ast }`) and cards are converted to ADF. `{ raw }` posts the text as it is.

Jira can't show everything markdown can, so the adapter adjusts what Jira would refuse: bold or italic code stays plain code, and a heading, rule, table or nested quote inside a quote or list item is turned into paragraphs.

### Cards

Chat SDK cards (`Card()`, or `<Card>` in JSX) become formatted comments. Jira comments have no buttons, so:

| Card element | In the comment |
|---|---|
| Title, subtitle | A bold line, an italic line |
| `CardText` | Markdown. `style: "bold"` or `"muted"` gives bold or italic plain text |
| `Fields` | One "**Label:** value" line each |
| `CardLink`, `LinkButton`, `Image` | Links. Images aren't uploaded, so the alt text links to them |
| `Table` | A Jira table |
| `Section`, `Divider` | Their contents, a rule |
| `Button`, `Select`, `RadioSelect` | Left out, because a comment can't send an action back |

### Mentioning People

Use the Chat SDK's `thread.mentionUser()` with a Jira account ID. The adapter turns it into a real Jira @mention, which notifies the person:

```ts
bot.onNewMention(async (thread, message) => {
  await thread.post(`Thanks ${thread.mentionUser(message.author.userId)}, I'm on it.`);
});
```

`thread.mentionUser(id)` returns `<@id>`. You can also write `<@accountId>` yourself, or `<@accountId|Display Name>` to set the name shown. Without a name, the adapter uses the display name from comments it has seen. Mentions work in plain text and markdown replies, but not inside code. `{ raw: "..." }` replies keep `<@...>` as literal text.

### Streaming Replies

Pass any async iterable of text to `thread.post()`:

```ts
bot.onNewMention(async (thread) => {
  await thread.post(agent.streamText(/* ... */));
});
```

**By default, the adapter waits for the whole answer and posts it as one comment.** Jira has no streaming API, and its issue view doesn't show a comment's edits until the page is refreshed, so people would see a half-written answer. Only text is kept: Slack-style task and plan updates are left out.

**To show the answer as it's written, set `streaming: true`** (or `JIRA_STREAMING=true`). The Chat SDK then posts a comment and edits it as text arrives:

- The SDK first posts a placeholder (`fallbackStreamingPlaceholderText`, default `"..."`). It then edits the comment every `streamingUpdateIntervalMs` (default 500ms), waiting for each edit to finish first. Each Jira edit takes roughly 0.6s, so expect an update about every second.
- Jira can't store an empty comment, so the adapter sends `"..."` when a post or edit would be empty. With `fallbackStreamingPlaceholderText: null`, the SDK posts the first chunk as it is, and model output often starts with a newline.
- The token needs `write:comment:jira` or classic `write:jira-work`. The account needs *Edit own comments* in the target project. If startup cannot confirm edit permission anywhere, the adapter warns and posts the whole reply once. When permissions vary across projects, Jira enforces the grant in the project receiving the reply.
- Each edit sends Jira a `comment_updated` webhook, and the adapter ignores these, because the bot made them.
- Jira shows the reply as edited, and people see the edits only after refreshing the issue.

### Restricted comments

A reply sent with `thread.post()` inherits the triggering comment’s Jira group or project role, including the first placeholder of an incremental stream. An issue has a separate SDK thread for each audience. Keep the thread ID supplied to your handler when saving work for later. Rebuilding it from the issue key selects the unrestricted thread.

Thread history and subscriptions use the same audience boundary. An unrestricted thread reads unrestricted comments, and a restricted thread reads comments for its own audience. Jira Service Management internal notes use a different permission model and are skipped when marked internal.

### Comment History

`thread.messages` yields the issue's comments newest first, and `thread.allMessages` oldest first. Both fetch pages as you read them:

```ts
for await (const message of thread.messages) {
  console.log(message.author.fullName, message.text);
}
```

### Issues and Projects

A project is a channel, with the ID `jira:PROJ`. `channel.threads()` lists its issues, most recently updated first, and `channel.fetchMetadata()` returns the project:

```ts
const channel = bot.channel("jira:PROJ");
for await (const issue of channel.threads()) {
  console.log(issue.id); // "jira:PROJ-42"
}
const project = await channel.fetchMetadata();
// { name, metadata: { key, description, lead, issueTypes } }
```

For an issue's details, call the adapter:

```ts
const info = await bot.getAdapter("jira").fetchThread("jira:PROJ-42");
// info.metadata: { issueKey, summary, status, issueType, assignee, reporter, priority, projectKey, projectName }
```

### Thread IDs

| Kind | Format | Example |
|---|---|---|
| Thread (an issue) | `jira:{issueKey}` | `jira:PROJ-42` |
| Channel (a project) | `jira:{projectKey}` | `jira:PROJ` |

### Unsupported Operations

These methods throw `NotImplementedError`:

- `addReaction()` and `removeReaction()`: Jira has reactions in its UI, but no public API for them

`startTyping()` does nothing, because Jira has no typing indicator. It doesn't throw, so bots that call it before every answer keep working.

The adapter doesn't implement these optional methods, so the Chat SDK treats them as unsupported: `openDM()` (issues are created by people, not the bot), `openModal()`, `postEphemeral()` and `scheduleMessage()`.

## Startup Checks

`initialize()` checks the bot account before the adapter takes any webhook. The Chat SDK calls it on the first webhook, or you can call `bot.initialize()` at startup to find problems straight away. It runs the checks again whenever the credentials change.

| Check | If it fails |
|---|---|
| The credentials work, through `GET /myself` | Refuses to start with `BotIdentityError`: wrong credentials, a missing scope or a network error |
| The account matches `botAccountId`, when set | Refuses to start with `BotIdentityError` |
| The account has no *Administer Jira* or *Administer projects*, through `GET /mypermissions` | Refuses to start with `BotAccountError`. It also refuses when Jira doesn't report those permissions. |
| The account has *Browse projects* and *Add comments* | Logs a warning |
| Incremental streaming is enabled and Jira reports *Edit own comments* or *Edit all comments* in at least one project | Logs a warning and buffers streamed replies |
| The account is a service account | Logs a warning, and runs. See [The Bot Account](#the-bot-account). |
| Calls go through the API gateway | Logs a warning, because scoped tokens only work through it |

It also logs a reminder to check the token's scopes and expiry, which the API can't report.

## Known Limits

- **Webhook body size.** The adapter accepts at most 1 MiB per request. Larger bodies get HTTP 413.
- **A typed `@name` counts as a mention.** The Chat SDK also matches the bot's name in the text, so `@jira-bot` typed as plain text, without picking the bot from Jira's list, still triggers `onNewMention`. The adapter can't prevent that.
- **Long answers.** A reply over Jira's comment size limit (32,767 characters by default) fails.
- **Admin webhooks only.** Jira Automation's "Send web request" and Forge triggers can't sign requests the way the adapter checks, so it refuses them. We haven't tested whether they send ADF bodies.
- **Names in a fallback.** When the adapter can't fetch a comment as ADF, mentions read as `@<accountId>`.
- **A Jira admin sets up the webhook.** Even with a regular account, someone with admin rights has to create it.
- **No reactions, attachments or images.** Images in replies are links.

## Troubleshooting

| What you see | What to check |
|---|---|
| `BotIdentityError` at startup | The email and API token, and that the token hasn't expired. A scoped token must be used through the API gateway, which is the default. |
| `BotAccountError` at startup | Remove *Administer Jira* and *Administer projects* from the bot account, or use a different account. |
| `MissingScopeError` | The token lacks a scope for that call. The error lists the scopes it needs. Scopes can't be added to a token, so create a new one. |
| A 404 `NotFoundError` | The issue may not exist, or the bot account can't browse its project. Give it *Browse projects*. |
| A streamed reply stays at its placeholder or an edit gets HTTP 403 | Check *Edit own comments* in the affected project and the token's edit scope. Use `streaming: false` to post completed replies. |
| "Rejected webhook (HTTP 401)" in the logs | The secret on the Jira webhook and `JIRA_WEBHOOK_SECRET` must be the same, and the webhook must have a secret. |
| The bot doesn't answer, and nothing is logged | The webhook's URL, events and JQL. Jira shows each delivery and its result on the webhook's page. |
| The bot doesn't answer your comments | If the bot uses your own account, it ignores your comments. See [The Bot Account](#the-bot-account). |
| "could not verify the bot's Jira credentials" | The credentials changed and the new pair failed a startup check. The adapter drops comments until they work. |
| "Could not record a handled mention in the Chat SDK state" | The state adapter has no `setIfNotExists`. Use Chat SDK 4.17 or later. |

For routing diagnostics, set the **root** logger in `new Chat()` to `createJiraChatLogger(new ConsoleLogger("debug"))`. Import `ConsoleLogger` from `chat`. The wrapper keeps event messages and severity and drops additional arguments, including structured context and error objects, at every level. Child loggers use the same filter.

The SDK's unfiltered debug logger includes incoming comment text, author names and account IDs. Setting only the adapter's `logger` option leaves those SDK logs under the host application's control. Keep sensitive values out of application-written log messages too.

## Tests

```bash
pnpm install
pnpm test
```

`pnpm test:coverage` adds a coverage report, and `pnpm typecheck` checks the source and the tests. `pnpm test:integration` runs against a real Jira Cloud site: see [CONTRIBUTING.md](CONTRIBUTING.md#live-tests).

## Contributions

Contributions to the Jira Chat SDK Adapter are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for details. To report a security problem, follow [SECURITY.md](SECURITY.md).

This adapter is maintained by Atlassian. It's based on [`chat-adapter-jira`](https://github.com/KyleKincer/chat-adapter-jira) by Kyle Kincer, MIT licensed.

## License

Copyright (c) 2026 Atlassian US, Inc.
MIT licensed, see [LICENSE](LICENSE) file.

<br/>

[![With ❤️ from Atlassian](https://raw.githubusercontent.com/atlassian-internal/oss-assets/master/banner-cheers.png)](https://www.atlassian.com)
