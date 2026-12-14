# Jira Adapter for Vercel Chat SDK

## Specification Document

**Package:** `chat-adapter-jira`
**Status:** Pre-implementation
**Last Updated:** 2026-04-10

---

## 1. Overview

This adapter integrates Jira Cloud with the [Vercel Chat SDK](https://chat-sdk.dev) (`chat` npm package). It maps Jira issues to Chat SDK threads and issue comments to messages, using **Jira webhooks** for inbound comment events and the **Jira REST API v3** for outbound operations.

The adapter handles bidirectional conversion between Jira's **Atlassian Document Format (ADF)** and the Chat SDK's mdast AST, enabling rich text round-tripping between the two systems.

### Goals

- Receive inbound issue comments via Jira webhooks and surface them as normalized Chat SDK `Message` objects
- Post, edit, and delete issue comments via the Jira REST API v3
- Convert between ADF and mdast for rich text support
- Fetch comment history from issues with pagination
- List issues in a project (via JQL)
- Fetch issue and project metadata
- Support API token authentication (email + token)
- Prevent self-reply loops

### Non-Goals

- Jira Data Center / Server support (different auth, wiki markup instead of ADF — can be added later)
- Issue creation, transitions, or field updates (out of scope for a comment adapter)
- Reactions / emoji on comments (Jira has reactions in the UI but no public REST API — only undocumented internal endpoints; can be added if Atlassian ships a public API, tracked at [JRACLOUD-78153](https://jira.atlassian.com/browse/JRACLOUD-78153))
- Typing indicators, streaming, ephemeral messages, modals
- Connect app or Forge app authentication (API token is sufficient for v1)
- Service Desk / JSM-specific features

---

## 2. Architecture

### Layer Diagram

```
                   Inbound                          Outbound
                     |                                 |
    [Jira Cloud Webhooks]                   [Chat SDK Handler]
    (comment_created,                               |
     comment_updated)                               |
                     |                               v
                     v                  +---------------------------+
    +----------------------------------+|     JiraAdapter           |
    |        WebhookHandler            ||  - postMessage()          |
    |  - HMAC-SHA256 verification      ||  - editMessage()          |
    |  - event routing                 ||  - deleteMessage()        |
    |  - payload parsing               ||  - fetchMessages()        |
    +----------------------------------+|  - listThreads()          |
                     |                  +---------------------------+
                     v                              |
    +----------------------------------+            |
    |        MessageParser             |            v
    |  - ADF -> text/mdast             |  +---------------------------+
    |  - self-echo detection           |  |    JiraApiClient          |
    +----------------------------------+  |  - auth (email + token)   |
                     |                    |  - comments CRUD          |
                     +--------------------+  - issues / search        |
                                          |  - projects               |
                                          +---------------------------+
                                                    |
                                          +---------------------------+
                                          |    ADF Converter          |
                                          |  - mdast -> ADF (outbound)|
                                          |  - ADF -> mdast (inbound) |
                                          |  - ADF -> plain text      |
                                          +---------------------------+
```

### Four Layers

1. **Adapter Layer** — Implements `Adapter<JiraThreadId, JiraRawMessage>` from Chat SDK. Entry point for all SDK interactions.

2. **API Client Layer** — Wrapper around Jira Cloud REST API v3 using basic auth (email + API token). Handles comments, issues, search, and projects.

3. **Webhook Ingestion Layer** — Verifies HMAC-SHA256 signature (`X-Hub-Signature`), routes by `webhookEvent` field, parses comment payloads, and dispatches to the adapter.

4. **ADF Converter Layer** — Bidirectional conversion between Atlassian Document Format and mdast AST. Uses `md-to-adf` for outbound and a custom tree walk for inbound.

---

## 3. Chat SDK Adapter Interface Contract

Implements `Adapter<JiraThreadId, JiraRawMessage>`:

```typescript
// TThreadId = JiraThreadId (decoded thread identifier)
// TRawMessage = JiraRawMessage (raw Jira comment with issue context)
```

### Functional Methods

```typescript
// Lifecycle
initialize(chat: ChatInstance): Promise<void>

// Thread ID
encodeThreadId(platformData: JiraThreadId): string
decodeThreadId(threadId: string): JiraThreadId
channelIdFromThreadId(threadId: string): string

// Webhook
handleWebhook(request: Request, options?: WebhookOptions): Promise<Response>

// Message parsing
parseMessage(raw: JiraRawMessage): Message<JiraRawMessage>

// Messaging
postMessage(threadId: string, message: AdapterPostableMessage): Promise<RawMessage<JiraRawMessage>>
editMessage(threadId: string, messageId: string, message: AdapterPostableMessage): Promise<RawMessage<JiraRawMessage>>
deleteMessage(threadId: string, messageId: string): Promise<void>

// History
fetchMessages(threadId: string, options?: FetchOptions): Promise<FetchResult<JiraRawMessage>>
fetchThread(threadId: string): Promise<ThreadInfo>
listThreads(channelId: string, options?: ListThreadsOptions): Promise<ListThreadsResult<JiraRawMessage>>

// Channel
fetchChannelInfo(channelId: string): Promise<ChannelInfo>

// Formatting
renderFormatted(content: FormattedContent): string
```

### Methods That Throw NotImplementedError

```typescript
addReaction()      // Jira reactions exist in UI but have no public API
removeReaction()   // Jira reactions exist in UI but have no public API
startTyping()      // No Jira equivalent
openDM()           // Issues are created by users, not the bot
stream()           // No streaming support
openModal()        // No Jira equivalent
postEphemeral()    // No Jira equivalent
scheduleMessage()  // No Jira equivalent
```

### Readonly Properties

```typescript
readonly name = "jira"
readonly userName: string       // Bot's display name
readonly botUserId?: string     // Bot's Atlassian account ID (resolved on init)
readonly persistMessageHistory = false  // Jira is the source of truth
```

---

## 4. Jira Cloud REST API Surface

All API calls target Jira Cloud REST API v3.

### Authentication

**API Token (Basic Auth):**
```
Authorization: Basic <base64(email:api_token)>
```

Generate API tokens at https://id.atlassian.com/manage/api-tokens.

### API Base URL

```
https://{site}.atlassian.net/rest/api/3
```

The site domain is configurable via `site` config or `JIRA_SITE` env var.

### Comments API

| Operation | Method | Endpoint |
|---|---|---|
| List comments | `GET` | `/issue/{issueKey}/comment` |
| Get comment | `GET` | `/issue/{issueKey}/comment/{id}` |
| Add comment | `POST` | `/issue/{issueKey}/comment` |
| Update comment | `PUT` | `/issue/{issueKey}/comment/{id}` |
| Delete comment | `DELETE` | `/issue/{issueKey}/comment/{id}` |

**List parameters:** `startAt` (0-based, default 0), `maxResults` (default 50, max 5000), `orderBy` (`-created` or `+created`)

**Comment body format:** ADF document object in v3:
```json
{
  "body": {
    "version": 1,
    "type": "doc",
    "content": [
      {
        "type": "paragraph",
        "content": [{ "type": "text", "text": "Hello world" }]
      }
    ]
  }
}
```

### Comment Response Object

```json
{
  "id": "10100",
  "self": "https://site.atlassian.net/rest/api/3/issue/PROJ-42/comment/10100",
  "author": {
    "accountId": "557058:abcdef01-...",
    "displayName": "Jane Smith",
    "active": true,
    "avatarUrls": { ... }
  },
  "body": { /* ADF document */ },
  "updateAuthor": { "accountId": "...", "displayName": "..." },
  "created": "2024-01-15T10:30:00.000+0000",
  "updated": "2024-01-15T10:30:00.000+0000"
}
```

### Issues API

```
GET  /issue/{issueIdOrKey}                         # Get issue
GET  /issue/{issueIdOrKey}?fields=summary,status   # Get issue (specific fields)
```

### Search API (JQL)

```
POST /search
Body: {
  "jql": "project = PROJ ORDER BY created DESC",
  "startAt": 0,
  "maxResults": 50,
  "fields": ["summary", "status", "assignee", "issuetype", "created", "updated"]
}
```

### Projects API

```
GET  /project/{projectIdOrKey}                     # Get project
```

### Current User

```
GET  /myself                                        # Get authenticated user
```

---

## 5. Webhook Handling

### Configuration

Jira Cloud webhooks are configured in **Jira Administration → System → Webhooks** or via the REST API. When creating a webhook:
- **URL:** The adapter's webhook endpoint
- **Secret:** A shared secret for HMAC verification
- **Events:** `comment_created`, `comment_updated`
- **JQL filter (optional):** Restrict to specific projects (e.g., `project = PROJ`)

### Verification

Jira Cloud uses **HMAC-SHA256** signature verification (same approach as GitHub):

```typescript
const signature = request.headers.get("x-hub-signature");
// Format: sha256=<hex_digest>
// Compute HMAC-SHA256 of request body with shared secret
// Timing-safe comparison
```

### Headers from Jira

| Header | Description |
|---|---|
| `X-Hub-Signature` | HMAC-SHA256 signature (`sha256=<hex>`) |
| `X-Atlassian-Webhook-Identifier` | Unique delivery ID |
| `X-Atlassian-Webhook-Retry` | Retry count (if retried) |

### Webhook Payload (`comment_created`)

```json
{
  "timestamp": 1680000000000,
  "webhookEvent": "comment_created",
  "user": {
    "accountId": "557058:...",
    "displayName": "Jane Smith",
    "emailAddress": "jane@example.com",
    "avatarUrls": { ... }
  },
  "issue": {
    "id": "10001",
    "key": "PROJ-42",
    "fields": {
      "summary": "Issue title",
      "status": { "name": "In Progress" },
      "project": { "key": "PROJ", "name": "My Project" },
      "issuetype": { "name": "Task" }
    }
  },
  "comment": {
    "id": "10100",
    "author": { "accountId": "557058:...", "displayName": "Jane Smith" },
    "body": { /* ADF document */ },
    "created": "2024-01-15T10:30:00.000+0000",
    "updated": "2024-01-15T10:30:00.000+0000"
  }
}
```

### Supported Events

| Event | `webhookEvent` | Action |
|---|---|---|
| Comment created | `comment_created` | Parse and process as new message |
| Comment updated | `comment_updated` | Acknowledged, not processed as new message |
| Comment deleted | `comment_deleted` | Acknowledged, not processed |

### Self-Echo Detection

Skip processing when `comment.author.accountId` matches the bot's account ID.

---

## 6. Thread ID Design

### Decoded Type

```typescript
interface JiraThreadId {
  /** Issue key (e.g., "PROJ-42") */
  issueKey: string;
}
```

### Encoding

Simple and human-readable:

```
jira:{issueKey}
```

### Examples

```
jira:PROJ-42
jira:ENG-1001
jira:SUPPORT-789
```

### Channel ID

The channel represents a project:

```
jira:{projectKey}
```

Derived from the issue key by splitting on the last hyphen:

```typescript
channelIdFromThreadId(threadId: string): string {
  const { issueKey } = decodeThreadId(threadId);
  const projectKey = issueKey.split("-").slice(0, -1).join("-");
  return `jira:${projectKey}`;
}
```

### Why Issue Key (not numeric ID)

- Human-readable (`PROJ-42` vs `10001`)
- Stable within a Jira instance
- Matches how users reference issues everywhere
- Accepted by all Jira REST API endpoints

---

## 7. ADF Conversion

This is the most complex part of the adapter. Jira Cloud v3 uses ADF exclusively for comment bodies.

### Inbound: ADF → mdast

Convert ADF document nodes to mdast nodes:

| ADF Node | mdast Node |
|---|---|
| `paragraph` | `paragraph` |
| `heading` (level) | `heading` (depth) |
| `bulletList` / `orderedList` | `list` |
| `listItem` | `listItem` |
| `blockquote` | `blockquote` |
| `codeBlock` (language) | `code` (lang) |
| `rule` | `thematicBreak` |
| `text` | `text` |
| `text` + `strong` mark | `strong` > `text` |
| `text` + `em` mark | `emphasis` > `text` |
| `text` + `code` mark | `inlineCode` |
| `text` + `link` mark | `link` > `text` |
| `text` + `strike` mark | `delete` > `text` |
| `hardBreak` | `break` |
| `mention` | `text` (render as `@displayName`) |
| `emoji` | `text` (render as `:shortName:`) |
| `inlineCard` | `link` (url) |
| `table` / `tableRow` / `tableCell` | `table` / `tableRow` / `tableCell` |
| `mediaSingle` / `media` | Skipped (attachments handled separately) |
| `panel` | `blockquote` (with prefix text for panel type) |

### Outbound: mdast → ADF

Convert mdast nodes to ADF nodes:

| mdast Node | ADF Node |
|---|---|
| `paragraph` | `paragraph` |
| `heading` (depth) | `heading` (level) |
| `list` (ordered/unordered) | `orderedList` / `bulletList` |
| `listItem` | `listItem` |
| `blockquote` | `blockquote` |
| `code` (lang) | `codeBlock` (language) |
| `thematicBreak` | `rule` |
| `text` | `text` |
| `strong` > `text` | `text` + `strong` mark |
| `emphasis` > `text` | `text` + `em` mark |
| `inlineCode` | `text` + `code` mark |
| `link` > `text` | `text` + `link` mark |
| `delete` > `text` | `text` + `strike` mark |
| `break` | `hardBreak` |
| `image` | `mediaSingle` > `media` (or skip) |
| `table` | `table` > `tableRow` > `tableCell` |

### Plain Text Extraction

For `message.text`, walk the ADF tree and concatenate all `text` node values with appropriate whitespace.

### Package Strategy

- **Outbound (markdown → ADF):** Use `md-to-adf` package (lightweight, converts markdown string to ADF document)
- **Inbound (ADF → text/mdast):** Custom tree walker (ADF structure is simple enough; avoids heavy dependencies)
- **Validation (optional):** `@atlaskit/adf-utils` for ADF traversal utilities if needed

---

## 8. Configuration

```typescript
interface JiraAdapterConfig {
  /**
   * Jira Cloud site domain (e.g., "mycompany" for mycompany.atlassian.net).
   * Falls back to JIRA_SITE env var.
   */
  site?: string;

  /**
   * Email address associated with the API token.
   * Falls back to JIRA_EMAIL env var.
   */
  email?: string;

  /**
   * Jira API token.
   * Falls back to JIRA_API_TOKEN env var.
   */
  apiToken?: string;

  /**
   * Webhook secret for HMAC-SHA256 verification.
   * Falls back to JIRA_WEBHOOK_SECRET env var.
   */
  webhookSecret?: string;

  /**
   * Bot display name. Falls back to JIRA_BOT_NAME or BOT_USERNAME env var.
   * Auto-detected via API if not set.
   */
  botName?: string;

  /**
   * Bot Atlassian account ID for self-echo detection.
   * Falls back to JIRA_BOT_ACCOUNT_ID env var.
   * Auto-detected via GET /myself if not set.
   */
  botAccountId?: string;

  /** Logger instance. */
  logger?: Logger;
}
```

### Environment Variables

| Variable | Required | Description |
|---|---|---|
| `JIRA_SITE` | Yes | Site domain (e.g., `mycompany` for mycompany.atlassian.net) |
| `JIRA_EMAIL` | Yes | Email for API token auth |
| `JIRA_API_TOKEN` | Yes | API token from id.atlassian.com |
| `JIRA_WEBHOOK_SECRET` | Yes | Webhook HMAC secret |
| `JIRA_BOT_NAME` | No | Bot display name (auto-detected if omitted) |
| `JIRA_BOT_ACCOUNT_ID` | No | Bot account ID (auto-detected if omitted) |

---

## 9. Inbound Path

### Step 1: Webhook Receipt

1. Jira sends `POST {webhookUrl}` with JSON payload
2. Adapter verifies `X-Hub-Signature` header (HMAC-SHA256 with timing-safe comparison)
3. Routes by `webhookEvent` field
4. Returns `200 OK` immediately (processing via `waitUntil`)

### Step 2: Comment Processing

For `comment_created` events:

1. Check `comment.author.accountId` — skip if matches bot account ID (self-echo)
2. Extract ADF body from `comment.body`
3. Convert ADF to plain text (for `message.text`)
4. Convert ADF to mdast (for `message.formatted`)
5. Build Chat SDK `Message` with issue context
6. Call `chat.processMessage(adapter, threadId, message, options)`

### Step 3: Message Parsing

```typescript
{
  id: comment.id,
  threadId: "jira:{issueKey}",
  text: adfToPlainText(comment.body),
  formatted: adfToMdast(comment.body),
  raw: { comment, issue, user },
  author: {
    userId: comment.author.accountId,
    userName: comment.author.displayName,
    fullName: comment.author.displayName,
    isBot: false,
    isMe: comment.author.accountId === botAccountId,
  },
  metadata: {
    dateSent: new Date(comment.created),
    edited: comment.created !== comment.updated,
    editedAt: comment.created !== comment.updated ? new Date(comment.updated) : undefined,
  },
  attachments: [],
}
```

---

## 10. Outbound Path

### Post Message (`postMessage`)

1. Decode thread ID to get issue key
2. Render the `AdapterPostableMessage` to ADF:
   - String → wrap in ADF paragraph
   - Markdown → convert via `md-to-adf`
   - AST → convert mdast to ADF via custom converter
   - Card → render as markdown, then convert to ADF
3. POST to `/issue/{issueKey}/comment` with ADF body

### Edit Message (`editMessage`)

1. Render new content to ADF
2. PUT to `/issue/{issueKey}/comment/{commentId}`

### Delete Message (`deleteMessage`)

DELETE `/issue/{issueKey}/comment/{commentId}`

---

## 11. Fetch Operations

### Fetch Messages (`fetchMessages`)

```
GET /issue/{issueKey}/comment?startAt={offset}&maxResults={limit}&orderBy=+created
```

Map each comment to a Chat SDK `Message` via ADF → text/mdast conversion.

**Cursor:** Use `startAt` offset as cursor (string representation of the 0-based index).

### Fetch Thread (`fetchThread`)

```
GET /issue/{issueKey}?fields=summary,status,project,issuetype,assignee,reporter,priority,created,updated
```

Returns:
```typescript
{
  id: threadId,
  channelId: "jira:{projectKey}",
  metadata: {
    issueKey,
    summary: issue.fields.summary,
    status: issue.fields.status.name,
    issueType: issue.fields.issuetype.name,
    assignee: issue.fields.assignee?.displayName,
    reporter: issue.fields.reporter?.displayName,
    priority: issue.fields.priority?.name,
    projectKey: issue.fields.project.key,
    projectName: issue.fields.project.name,
  },
}
```

### List Threads (`listThreads`)

Search for issues in a project via JQL:

```
POST /search
Body: {
  "jql": "project = {projectKey} ORDER BY updated DESC",
  "startAt": offset,
  "maxResults": limit,
  "fields": ["summary", "status", "issuetype", "created", "updated"]
}
```

### Fetch Channel Info (`fetchChannelInfo`)

```
GET /project/{projectKey}
```

Returns project name, description, lead, issue types.

---

## 12. Deduplication and Loop Prevention

### Self-Echo Detection

Compare `comment.author.accountId` against the bot's account ID (resolved on `initialize()` via `GET /myself`).

### Deduplication

1. **Chat SDK built-in dedup:** `setIfNotExists` on `dedupe:jira:{commentId}`
2. **Webhook delivery ID:** `X-Atlassian-Webhook-Identifier` header can be used as secondary dedup signal

### Comment Update Events

`comment_updated` events are acknowledged but not processed as new messages. The adapter only creates messages for `comment_created`.

---

## 13. File Structure

```
chat-adapter-jira/
├── src/
│   ├── index.ts                    # Factory function + re-exports
│   ├── adapter.ts                  # JiraAdapter class
│   ├── types.ts                    # All type definitions
│   ├── thread-id.ts                # Thread ID encode/decode
│   ├── adf-converter.ts            # ADF <-> mdast bidirectional conversion
│   ├── format-converter.ts         # Chat SDK format converter (uses adf-converter)
│   ├── cards.ts                    # Card -> ADF rendering
│   ├── webhook-handler.ts          # HMAC verification + event routing
│   ├── message-parser.ts           # Jira comment -> Chat SDK Message
│   ├── jira-client.ts              # Jira REST API v3 wrapper
│   └── errors.ts                   # Error mapping
├── tests/
│   ├── adapter.test.ts
│   ├── thread-id.test.ts
│   ├── adf-converter.test.ts
│   ├── format-converter.test.ts
│   ├── cards.test.ts
│   ├── webhook-handler.test.ts
│   ├── message-parser.test.ts
│   ├── integration.test.ts
│   └── fixtures/
│       ├── comment-created.json
│       ├── comment-updated.json
│       ├── adf-simple.json
│       ├── adf-rich.json
│       └── adf-complex.json
├── package.json
├── tsconfig.json
├── tsup.config.ts
├── vitest.config.ts
├── .gitignore
├── .env.example
├── LICENSE
├── README.md
└── SPEC.md
```

---

## 14. Package Configuration

### Dependencies

| Dependency | Why |
|---|---|
| `md-to-adf` | Convert markdown to ADF for outbound comments |
| **NOT** `@atlaskit/editor-*` | Too heavy; the Atlaskit editor packages pull in ProseMirror and React |
| **NOT** `jira.js` or `jira-client` | Too heavy; direct `fetch()` with basic auth is simpler |

### Peer Dependencies

```json
{
  "@chat-adapter/shared": "^4.15.0",
  "chat": "^4.15.0"
}
```

---

## 15. Testing Strategy

### Unit Tests

- Thread ID encode/decode (issue key, channel derivation)
- ADF → mdast conversion (paragraphs, headings, lists, code blocks, marks, mentions, tables)
- mdast → ADF conversion (reverse of above)
- ADF → plain text extraction
- Webhook HMAC verification (valid, invalid, missing)
- Webhook event routing (`comment_created`, `comment_updated`, unknown)
- Comment parsing (ADF body → Chat SDK Message)
- Self-echo detection
- Card → ADF rendering
- Error mapping (401, 403, 404, 429)

### Integration Tests

Requires a Jira Cloud instance with:
- A test project
- An API token with comment permissions
- A webhook configured (for inbound testing; optional for outbound-only)

Test scenarios:
1. Authenticate and resolve bot user
2. Create a comment on an issue
3. Edit the comment
4. Fetch comment history
5. Delete the comment
6. Fetch issue metadata
7. Search issues via JQL
8. Fetch project info

---

## 16. Known Risks and Mitigations

### Risk 1: ADF Conversion Fidelity

**Risk:** ADF is a superset of markdown. Some ADF features (panels, mentions, media, status badges, date nodes) have no direct mdast equivalent.

**Mitigation:**
- Map panels to blockquotes, mentions to `@text`, dates to formatted strings
- Preserve the original ADF in `raw` for handlers that need full fidelity
- Log warnings for unmapped node types
- The `md-to-adf` library handles common markdown features well for outbound

### Risk 2: Webhook Secret Configuration

**Risk:** Jira Cloud system webhooks require admin access to configure. Teams without admin access can't set up the webhook.

**Mitigation:**
- Document the webhook setup clearly for Jira admins
- The adapter works without webhooks (outbound-only mode: post/edit/delete comments, fetch history)
- JQL filtering on the webhook limits noise

### Risk 3: Rate Limiting

**Risk:** Jira Cloud has rate limits that return 429 responses.

**Mitigation:**
- Respect `Retry-After` headers
- Implement exponential backoff in the API client
- Use `fields` parameter to minimize response sizes
- Use reasonable `maxResults` for pagination

### Risk 4: API Token Permissions

**Risk:** API tokens inherit the user's full permissions. A compromised token could access unrelated projects.

**Mitigation:**
- Document using a dedicated service account with minimal project access
- JQL filter on webhooks limits which issues trigger events

---

## 17. Reference Implementations

### GitHub Adapter (`@chat-adapter/github`)
- **Repo:** https://github.com/vercel/chat (monorepo `packages/adapter-github/`)
- **Patterns adopted:** Thread ID with issue key, webhook HMAC verification, comment CRUD, self-echo detection, card-to-platform rendering, `listThreads` with pagination

### GitLab Adapter (`chat-adapter-gitlab`)
- **Patterns adopted:** API client module, webhook handler module, message parser, emoji mapping, format converter, integration test suite

---

## 18. Design Decisions

1. **Issue key in thread IDs (not numeric ID):** Human-readable, matches how users reference issues, accepted by all API endpoints.

2. **API token auth only (no OAuth/Connect):** Simplest integration path. OAuth 2.0 (3LO) requires a callback server and token refresh logic. Can be added later if needed.

3. **Custom ADF tree walker for inbound (not a library):** ADF's structure is a simple tree — walking it to extract text or build mdast is straightforward. Avoids pulling in heavy Atlaskit dependencies.

4. **`md-to-adf` for outbound:** Well-maintained, lightweight, purpose-built. Avoids reimplementing markdown-to-ADF conversion.

5. **No `openDM`:** Issues are created by humans. The bot only comments on existing issues (same pattern as the GitHub adapter).

6. **No reactions via API:** Jira Cloud has comment reactions in the UI, but only exposes them through undocumented internal endpoints (`/rest/internal/2/reactions/...`) that use cookie-based auth. Until Atlassian ships a public API ([JRACLOUD-78153](https://jira.atlassian.com/browse/JRACLOUD-78153)), `addReaction`/`removeReaction` throw `NotImplementedError`.

7. **`comment_created` only for messages:** `comment_updated` and `comment_deleted` events are acknowledged but don't generate new messages. Edited status is reflected in `metadata.edited` when fetching history.
