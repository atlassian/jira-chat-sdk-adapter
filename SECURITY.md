# Security Policy

Thanks for helping keep Atlassian's open source projects and the people who use them safe.

## Reporting a vulnerability

**Please don't open a public GitHub issue for a security problem.** Public issues are visible to everyone and can put users
at risk before a fix is ready.

For other bugs, open a public issue as usual.

## How to report

We use **GitHub Private Vulnerability Reporting** to allow security researchers to disclose vulnerabilities directly to
repository maintainers:

 1. Navigate to the **Security** tab of this repository.
 2. Click on **Advisories** under "**Reporting**".
 3. Click **Report a vulnerability** to submit your report privately.

A good report usually includes:

- What you found, and why you think it's a security issue
- Steps to reproduce, or a proof of concept
- The affected component (for example, a specific file in the repository, a module, or a connected endpoint)
- The impact you think it could have

## Scopes

### What We Consider a Vulnerability 

We consider a security vulnerability to be a flaw that could allow an attacker to compromise the confidentiality, integrity,
or availability of this project or its users. We welcome reports on the following issues affecting this repository:

### In-Scope

- Flaws in source code (for example, RCE, SQLi, XSS, Auth Bypass, Privilege Escalation).
- Exposed API keys, tokens, or credentials committed directly to this repository.
- Critical security flaws in core dependencies accompanied by a practical proof-of-concept (PoC) showing real-world impact
  in this project context.
- Insecure defaults or flawed setup guidelines provided in this project.
- Vulnerabilities in CI/CD workflows, GitHub Actions, build scripts, or repository release processes.

### Out-of-Scope

In line with Atlassian security requirements, the following types of findings are out of scope for this repository:

- Reports of vulnerable sub-dependencies without demonstrating how the vulnerability can be triggered through this specific
  repository.
- Raw reports from automated scanners or Static Application Security Testing (SAST) tools or generic CVE filings without a
  manual proof-of-concept demonstrating a real-world exploit.
- Stack traces, local error logs, or verbose output generated during local execution/development.
- Vulnerabilities in hosted Atlassian products or infrastructure. Please submit those to the
  [Atlassian Bug Bounty Program](https://bugcrowd.com/atlassian).

## Preferred Languages

We prefer all communications to be in English.

## Coordinated disclosure

Please give us a fair chance to investigate and ship a fix before you share details publicly. We're grateful to the researchers
who report responsibly and work with us on timing.

## Supported Versions

We fix security problems in the latest release of the current major version, 1.x.

## How the Adapter Handles Jira Data

The adapter is a library that runs in your app. Your app connects to the Jira Cloud site you configure.

- **Webhooks.** Jira sends comment events to your webhook route. The adapter checks the format of `X-Hub-Signature` before reading the body, rejects bodies over 1 MiB with HTTP 413, and verifies HMAC-SHA256 over the original bytes. A missing secret or a missing, malformed or incorrect signature gets HTTP 401. For accepted events, pass `waitUntil` on serverless platforms so processing can continue after the response.
- **Site binding.** Configure one adapter, one webhook route, one set of bot credentials, one unique random webhook secret of at least 32 bytes, and one Chat SDK state namespace per Jira site. The adapter's state keys have no site prefix.
- **The second read.** The adapter reads each comment again from Jira as the bot. It drops the comment when that read fails, when it's a Jira Service Management internal note, or when its audience has changed. If the comment changed after the event, it uses the event's own signed copy, and only for a restricted comment.
- **When your handlers run.** Only for comment events. An edit counts only when it adds a Jira @mention of the bot. A new comment goes to `onSubscribedMessage` in a thread your bot subscribed to, to `onNewMention` when it mentions the bot (through Jira's mention or by name), and to `onNewMessage` when it matches your pattern. The adapter doesn't poll or run on a schedule, and it ignores the bot's own comments.
- **Identity and permissions.** Every call uses the bot account's email and API token, through `api.atlassian.com` unless you set `apiBaseUrl`. At startup, and whenever the credentials change, the adapter checks the account and refuses one with *Administer Jira* or *Administer projects*. It doesn't notice rights added later to the same account, so restart it when you change them.
- **Replies.** A reply sent through the thread your handler received keeps a restricted comment's group or project role. Use that thread to preserve the audience. `<@accountId>` in a text, markdown or card reply becomes a real @mention, which notifies that person. The adapter edits and deletes only comments authored by the bot account. See the [safe reply examples](README.md#usage).
- **Storage.** The adapter stores no comment text. It keeps display names and recently posted comment IDs in memory, and records handled mentions for 30 days in the Chat SDK state you configure. Your Chat SDK state and logs, Jira's copy of each reply, and whatever your bot, model and tools keep are up to you.
- **Logs.** Without `createJiraChatLogger()`, the Chat SDK's debug logs include comment text and user IDs.
- **Network.** By default, the adapter calls Jira's REST API through `api.atlassian.com`. When you set only `site`, it also calls your site's public `/_edge/tenant_info` once at startup. It has no telemetry and no runtime dependencies, and it doesn't call any AI model.

## Prompt Injection

If your bot passes comments to an AI agent, anyone who can comment on an issue the webhook covers can give that agent instructions. On service projects, that includes portal customers. Issue fields, earlier comments, display names, documents and tool results reach the agent too. Neither the agent nor the adapter can reliably tell instructions from data, so assume the agent will do what any of them says.

Through the adapter, an injected agent can:

- read anything the bot account can browse, and post it where the commenter can see it, even from projects they can't open;
- @mention anyone and post links;
- edit or delete the bot's replies.

Through its own tools, it can do whatever they allow. Checking who wrote a comment only decides who starts a run. It can't vouch for what the agent reads during the run, so enforce the rest in your code.

- **Bind each run** to the site, the comment's author or editor (`message.author`), the issue, and the thread your handler received.
- **Authorise each read, write and disclosure** for that person and that thread. Don't post anything into a thread whose audience can't see where it came from.
- **Give the bot account only the projects the webhook covers,** with only *Edit own comments* and *Delete own comments* for those operations. See [The Bot Account](README.md#the-bot-account).
- **Give the agent as few tools as possible,** and cap the calls and time a run gets. Keep credentials and general shell, file and HTTP tools out of its reach. Ask a person to approve the actual target and content of anything that changes data, sends messages elsewhere or runs code.
- **Reply only on the thread your handler received.**
- **Decide who may use the bot in every handler:** `onNewMention`, `onSubscribedMessage` and `onNewMessage`. For an edit, `message.author` is the editor. Skip customers (their `accountType` is `customer`) and unknown account types unless you mean to serve them, or limit the webhook's JQL.
- **Subscribe only when you need to.** In a subscribed thread, every comment reaches your bot.
- **Don't echo comment text in a reply.** Send text you didn't write as `{ raw: text }`. Treat links in the agent's output as untrusted too. See the [safe reply examples](README.md#usage).
- **Limit the cost.** Every comment that reaches your agent costs a model call. Rate-limit per person and per issue.

## Running the Adapter Safely

Anyone who can comment on an issue can send text to your bot, and often to an AI agent behind it. Treat every comment as untrusted input:

- **Use a service account** with a scoped API token and an expiry date. Grant *Browse projects* and *Add comments* in the projects it serves. Add *Edit own comments* for edits or incremental streaming, and *Delete own comments* if the bot deletes replies. The adapter refuses accounts with Jira or project admin permissions. [Bot account setup](README.md#the-bot-account)
- **Filter the shared Chat logger.** Set `logger: createJiraChatLogger()` on `new Chat()`. The SDK's unfiltered debug logs can contain comment text, author names and account IDs. [Logging configuration](README.md#troubleshooting)
- **Use the minimum scopes.** The README lists them per feature.
- **Keep credentials away from the agent's tools.** A shell or file tool that can read the bot's environment can print `JIRA_API_TOKEN` and `JIRA_WEBHOOK_SECRET` into a reply. Run tools in a sandbox without them, or pass credentials as functions that read from a secret manager.
- **Set a long, random webhook secret,** and limit the webhook to the projects the bot serves with JQL.
- **Check what an agent can do on someone's behalf.** `message.author` is whoever wrote the comment, or whoever made the edit. Decide what each person may ask the bot to do.
