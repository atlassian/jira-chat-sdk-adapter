# Changelog

All notable changes to this package are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- A reply with a linked image (`[![badge](image)](url)`) is no longer rejected for having two link marks. The outer link is kept.

## [1.0.0] - 2026-12-18

The first release as Atlassian's adapter, published as `@atlassian/jira-chat-sdk-adapter`. It's based on the community [`chat-adapter-jira`](https://github.com/KyleKincer/chat-adapter-jira) by Kyle Kincer (MIT), and changes most of its behaviour.

### Breaking

- The package is `@atlassian/jira-chat-sdk-adapter`, not `chat-adapter-jira`. Change your imports.
- Node.js 20 or later is required (was 18).
- `chat` and `@chat-adapter/shared` must be 4.17 or later (was 4.15).
- `JiraClient` takes an options object: `new JiraClient({ baseUrl, email, apiToken })`.
- Calls go through the Atlassian API gateway by default, with the site's cloud ID looked up at startup. Set `apiBaseUrl` to call a site URL directly.
- `initialize()` refuses to start when the bot account can't be identified, doesn't match `botAccountId`, or has *Administer Jira* or *Administer projects*.
- The bot's name defaults to the bot account's display name, not `"Bot"`.
- Streamed replies are posted as one comment, unless `streaming` is on.
- `thread.messages` returns the most recent comments first, as the Chat SDK expects. `fetchMessages()` without a `direction` now starts from the newest comment.

### Added

- Comment bodies from admin webhooks, which are wiki markup: the adapter fetches the ADF body, and converts the wiki markup itself if that fails.
- Mention detection by the bot's account ID, with `isMention` set from it.
- Outbound mentions: `thread.mentionUser(id)`, `<@accountId>` and `<@accountId|Name>` become Jira mentions.
- Edited comments: a mention added by editing is answered once, and attributed to the editor (`processEdits`).
- `email` and `apiToken` accept functions, so a token can rotate without a restart. The startup checks run again when the credentials change.
- `webhookSecret` accepts a function too, synchronous or asynchronous, and it's read for each webhook.
- A warning at startup for a bot account that isn't a service account, and for missing *Browse projects* or *Add comments*.
- `MissingScopeError`, `BotIdentityError` and `BotAccountError`. Errors keep Jira's own message and add a hint.
- The token scopes for every endpoint (`ENDPOINT_SCOPES` and related exports), and `pnpm check:scopes`.
- The `streaming` option (`JIRA_STREAMING`).
- Cards are rendered from the Chat SDK's own card elements.
- Smart links, statuses and dates read as text in `message.text`.
- `examples/basic`, a bot on Hono.
- Documentation on how the adapter handles Jira data, its prompt injection controls, site binding, and how to filter webhook actors by account type.

### Fixed

- Empty comment text and missed mentions with real Jira admin webhooks.
- Replies that Jira refused as invalid ADF, such as bold code, empty code blocks, and headings or tables inside quotes and lists.
- Empty posts and edits while streaming.
- `listThreads()` never returning a second page.
- `startTyping()` throwing, which broke bots that call it before every answer.
- `JiraFormatConverter` now extends the Chat SDK's `BaseFormatConverter`, and renders nested lists.

### Security

- Comment IDs must be numeric and issue keys can't be `.` or `..`, so a crafted message ID can't reach a different endpoint, such as deleting an issue.
- Project keys are checked before they go into JQL.
- Webhooks without a valid HMAC signature are refused, and comments are dropped when the bot's credentials can't be verified.
- Malformed webhook signatures are refused before the body is read, bodies over 1 MiB are refused, and signatures are checked against the original bytes.
- Edits and deletions are limited to the bot's own comments, and the adapter warns at startup when the bot's comment permissions go further.
- The README's example reply keeps commenter text literal, and `examples/basic` doesn't repeat it, so a comment can't make the bot create Jira mentions.
- Errors from credential functions don't include their message, which could contain secrets.
- `createJiraChatLogger()` filters the Chat SDK's structured log arguments, including comment text, author details and handler errors. Adapter startup diagnostics omit bot names and account IDs.
- Incremental streaming checks the bot's Jira edit permissions at startup and falls back to one completed comment when Jira confirms no edit permission or omits it. Edit and delete permission errors identify the relevant project grant.

[Unreleased]: https://github.com/atlassian/jira-chat-sdk-adapter/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/atlassian/jira-chat-sdk-adapter/releases/tag/v1.0.0
