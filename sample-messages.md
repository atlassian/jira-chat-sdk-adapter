# Sample Messages

Real webhook payloads from a Jira Cloud site, and what the Chat SDK receives for each. They were recorded with `pnpm capture:webhook` and anonymised: account IDs, names, the site and the project are placeholders. The full payloads are in [`tests/fixtures/v2`](tests/fixtures/v2), and `tests/replay.test.ts` replays them on every test run.

The payloads below are shortened: each `issue` also carries its `fields` (status, priority, assignee and so on), and each user has `self`, `avatarUrls`, `active` and `timeZone`.

## What Jira Sends

Jira's admin webhooks (**Settings → System → Webhooks**) send:

- **The body as wiki markup,** not ADF, on both `comment_created` and `comment_updated`, with `self` links to `/rest/api/2/`. The adapter fetches the comment again through REST API v3 to get its ADF body. If that fails, it converts the wiki markup itself.
- **Mentions as `[~accountid:<id>]`** inside the body.
- **`accountType: "app"`** for a service account, and `"atlassian"` for a person.
- **No previous body on an edit.** `comment_updated` keeps the comment's `id` and changes `updated`.
- **`eventType: "primaryAction"`** on `comment_created` only.

The SDK messages below come from the replay test, which has no Jira to fetch from, so they show the wiki-markup fallback: a mention reads as `@<accountId>`. Against a real site, the adapter reads the ADF body, and the same mention reads as `@User 2`.

## A Comment That Mentions the Bot

The bot is `000000:account-2`.

```json
{
  "timestamp": 1796097156756,
  "webhookEvent": "comment_created",
  "eventType": "primaryAction",
  "comment": {
    "self": "https://example.atlassian.net/rest/api/2/issue/10052/comment/10207",
    "id": "10207",
    "author": {
      "accountId": "000000:account-1",
      "displayName": "User 1",
      "accountType": "atlassian"
    },
    "body": "[~accountid:000000:account-2] hello",
    "updateAuthor": {
      "accountId": "000000:account-1",
      "displayName": "User 1",
      "accountType": "atlassian"
    },
    "created": "2026-12-01T14:52:36.756+1100",
    "updated": "2026-12-01T14:52:36.756+1100"
  },
  "issue": {
    "id": "10052",
    "self": "https://example.atlassian.net/rest/api/2/issue/10052",
    "key": "KAN-10",
    "fields": {
      "summary": "Random countries",
      "project": {
        "id": "10001",
        "key": "KAN",
        "name": "Test Project"
      },
      "…": "…"
    }
  }
}
```

The adapter calls `onNewMention` with:

```json
{
  "id": "10207",
  "threadId": "jira:KAN-10",
  "text": "@000000:account-2 hello",
  "isMention": true,
  "author": {
    "userId": "000000:account-1",
    "userName": "User 1",
    "fullName": "User 1",
    "isBot": false,
    "isMe": false
  }
}
```

## A Comment Edited to Add a Mention

```json
{
  "timestamp": 1796097263401,
  "webhookEvent": "comment_updated",
  "comment": {
    "self": "https://example.atlassian.net/rest/api/2/issue/10052/comment/10206",
    "id": "10206",
    "author": {
      "accountId": "000000:account-1",
      "displayName": "User 1",
      "accountType": "atlassian"
    },
    "body": "cmt [~accountid:000000:account-2] ",
    "updateAuthor": {
      "accountId": "000000:account-1",
      "displayName": "User 1",
      "accountType": "atlassian"
    },
    "created": "2026-12-01T14:52:12.122+1100",
    "updated": "2026-12-01T14:54:23.401+1100"
  },
  "issue": {
    "id": "10052",
    "self": "https://example.atlassian.net/rest/api/2/issue/10052",
    "key": "KAN-10",
    "fields": {
      "summary": "Random countries",
      "project": {
        "id": "10001",
        "key": "KAN",
        "name": "Test Project"
      },
      "…": "…"
    }
  }
}
```

The adapter calls `onNewMention` once, with an edit message ID, so the Chat SDK doesn't drop it as a repeat of comment `10206`:

```json
{
  "id": "10206:edit:1796097263401",
  "threadId": "jira:KAN-10",
  "text": "cmt @000000:account-2",
  "isMention": true,
  "author": {
    "userId": "000000:account-1",
    "userName": "User 1",
    "fullName": "User 1",
    "isBot": false,
    "isMe": false
  }
}
```

`author` is whoever made the edit (`updateAuthor`), which can differ from `comment.author`.

## A Formatted Comment

A list, inline code and a smart link, as Jira's webhook sends them in wiki markup:

```json
{
  "timestamp": 1796097235399,
  "webhookEvent": "comment_created",
  "eventType": "primaryAction",
  "comment": {
    "self": "https://example.atlassian.net/rest/api/2/issue/10052/comment/10209",
    "id": "10209",
    "author": {
      "accountId": "000000:account-1",
      "displayName": "User 1",
      "accountType": "atlassian"
    },
    "body": "bold\n\n* b1\n* b2\n\n{{my code}} \n[https://example.atlassian.net/browse/KAN-10|https://example.atlassian.net/browse/KAN-10|smart-link]  ",
    "updateAuthor": {
      "accountId": "000000:account-1",
      "displayName": "User 1",
      "accountType": "atlassian"
    },
    "created": "2026-12-01T14:53:55.399+1100",
    "updated": "2026-12-01T14:53:55.399+1100"
  },
  "issue": {
    "id": "10052",
    "self": "https://example.atlassian.net/rest/api/2/issue/10052",
    "key": "KAN-10",
    "fields": {
      "summary": "Random countries",
      "project": {
        "id": "10001",
        "key": "KAN",
        "name": "Test Project"
      },
      "…": "…"
    }
  }
}
```

It doesn't mention the bot, so it reaches `onSubscribedMessage` in a thread the bot follows, or an `onNewMessage` handler whose pattern matches. The text and markdown are:

```json
{
  "id": "10209",
  "text": "bold\n\n- b1\n- b2\n\nmy code\nhttps://example.atlassian.net/browse/KAN-10",
  "markdown": "bold\n\n* b1\n* b2\n\n`my code`\\\n<https://example.atlassian.net/browse/KAN-10>",
  "isMention": false
}
```

## A Comment by the Bot

```json
{
  "timestamp": 1796097315791,
  "webhookEvent": "comment_created",
  "eventType": "primaryAction",
  "comment": {
    "self": "https://example.atlassian.net/rest/api/2/issue/10052/comment/10210",
    "id": "10210",
    "author": {
      "accountId": "000000:account-2",
      "displayName": "User 2",
      "accountType": "app"
    },
    "body": "reply from the bot",
    "updateAuthor": {
      "accountId": "000000:account-2",
      "displayName": "User 2",
      "accountType": "app"
    },
    "created": "2026-12-01T14:55:15.791+1100",
    "updated": "2026-12-01T14:55:15.791+1100"
  },
  "issue": {
    "id": "10052",
    "self": "https://example.atlassian.net/rest/api/2/issue/10052",
    "key": "KAN-10",
    "fields": {
      "summary": "Random countries",
      "project": {
        "id": "10001",
        "key": "KAN",
        "name": "Test Project"
      },
      "…": "…"
    }
  }
}
```

The adapter ignores it, because the author is the bot's own account. No handler runs.
