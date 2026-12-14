# Basic Jira Bot

A minimal bot built with the Chat SDK and the Jira adapter, on [Hono](https://hono.dev). When someone @mentions the bot in a Jira comment, it replies and mentions them back. Mention it with the word "stream" to see a streamed reply, posted as one comment when it's complete.

## Run It

1. Build the adapter, from the repository root:

   ```bash
   pnpm install && pnpm build
   ```

2. Install the example:

   ```bash
   cd examples/basic && pnpm install
   ```

3. Create `examples/basic/.env`:

   ```
   JIRA_SITE=your-site.atlassian.net
   JIRA_EMAIL=the bot account's email
   JIRA_API_TOKEN=the bot account's scoped API token
   JIRA_WEBHOOK_SECRET=a long random string
   ```

   See the adapter's README for the bot account and token scopes. Optionally set `PORT` (default 3000). To see incremental edits, grant *Edit own comments* in the test project and set `JIRA_STREAMING=true`.

4. Start it:

   ```bash
   pnpm dev
   ```

   It checks the credentials and the bot account first, and stops with an error if something is wrong.

5. Expose it to Jira with a tunnel, for example:

   ```bash
   cloudflared tunnel --url http://localhost:3000
   ```

6. In Jira, go to **Settings → System → Webhooks** and create a webhook:
   - **URL:** the tunnel's URL followed by `/api/webhooks/jira`
   - **Secret:** the value of `JIRA_WEBHOOK_SECRET`
   - **Events:** Comment created, and Comment updated
   - **JQL:** limit it to a test project, for example `project = KAN`

7. On an issue in that project, comment `@<bot name> hello`. The bot replies and mentions you. Comment `@<bot name> stream` for a streamed reply: one comment after about 3 seconds, or, with `JIRA_STREAMING=true`, a comment that's edited as it's written. Refresh the issue to see the edits.

## What to Check

- The reply mentions you, and you get a notification.
- Editing an older comment to add a mention of the bot triggers it once. Editing it again doesn't.
- The bot doesn't answer its own comments, including its streaming edits with `JIRA_STREAMING=true`.
