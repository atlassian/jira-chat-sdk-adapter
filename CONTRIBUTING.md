# Contributing to the Jira Chat SDK Adapter

Thank you for considering a contribution to the Jira Chat SDK Adapter! Pull requests, issues and comments are welcome. For pull requests, please:

* Add tests for new features and bug fixes
* Follow the existing style
* Separate unrelated changes into multiple pull requests

See the existing issues for things to start contributing.

For bigger changes, please make sure you start a discussion first by creating an issue and explaining the intended change.

Atlassian requires contributors to sign a Contributor License Agreement, known as a CLA. This serves as a record stating that the contributor is entitled to contribute the code/documentation/translation to the project and is willing to have it used in distributions and derivative works (or is willing to transfer ownership).

Prior to accepting your contributions we ask that you please follow the appropriate link below to digitally sign the CLA. The Corporate CLA is for those who are contributing as a member of an organization and the individual CLA is for those contributing as an individual.

* [CLA for corporate contributors](https://opensource.atlassian.com/corporate)
* [CLA for individuals](https://opensource.atlassian.com/individual)

To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/). Start each message with a type and an optional scope, for example:

- `fix(parser): read plain-string comment bodies from admin webhooks`
- `feat(client): call Jira through the API gateway`
- `test(fixtures): add anonymised real webhook payloads`
- `docs(readme): update the example for Chat SDK 4.x`

Common types are `feat`, `fix`, `test`, `docs`, `refactor` and `chore`.

## Checks Before Pushing

```bash
pnpm install && pnpm typecheck && pnpm build && pnpm test:coverage
```

- `pnpm typecheck` checks the source and the tests.
- `pnpm test:coverage` fails if coverage drops below the thresholds in `vitest.config.ts`.
- `tests/replay.test.ts` compares what the bot receives for every recorded webhook with a snapshot. If a change alters that on purpose, update the snapshot with `pnpm test -u` and review its diff.
- `tests/adf-schema.test.ts` checks replies against Atlassian's ADF schema. Add a case there when you change how replies are rendered.

CI runs these on Node 20, 22 and 24, and against the oldest and newest supported Chat SDK.

If your npm registry is a private mirror, add or update dependencies with `--registry=https://registry.npmjs.org/`, for example `pnpm add -D some-package --registry=https://registry.npmjs.org/`. Otherwise pnpm writes the mirror's URLs into `pnpm-lock.yaml`, and contributors outside your network can't install. CI fails if it finds them.

## Live Tests

`pnpm test:integration` runs the adapter against a real Jira Cloud site. It posts, edits and deletes comments on one test issue, so use a test site. Put these in `.env.test`:

```
JIRA_SITE=your-test-site.atlassian.net
JIRA_EMAIL=the bot account's email
JIRA_API_TOKEN=the bot account's API token
JIRA_TEST_PROJECT=a test project key
JIRA_TEST_ISSUE_KEY=an issue in that project
```

`pnpm check:scopes` checks that token against every endpoint the adapter calls. CI doesn't run either of them, because they need credentials.

## Real Webhook Fixtures

Real Jira admin webhooks send REST v2 payloads, where comment bodies are wiki-markup strings. Tests should use recorded payloads, not hand-written ones.

To record them:

1. Put `JIRA_WEBHOOK_SECRET` in `.env`, with the same value as the secret on the Jira webhook.
2. Start the recorder:
   ```bash
   pnpm capture:webhook
   ```
3. Start a tunnel to the same port (default `3000`), and point the Jira admin webhook at the tunnel URL. Tick **Comment created**, **Comment updated** and **Comment deleted**.
4. Create the comments you need on a test issue (see the list below).
5. Stop the recorder with `Ctrl+C`. It prints the account placeholders it used.
6. **Review every file** in `tests/fixtures/real/` before you copy it into `tests/fixtures/v2/`. The recorder replaces account IDs, names, emails, avatars and the site hostname, but it can't anonymise free text you typed into a comment. `tests/fixtures/real/` is git-ignored.

The recorder only saves deliveries with a valid signature. Files are named `<event>-<string|adf|nobody>-<n>.json`.

If the recorder learns to hide another field, clean the files you've already recorded again. Existing placeholders stay as they are:

```bash
node scripts/capture-webhook.mjs --rescrub tests/fixtures/real/*.json
```

### Payloads To Record

| # | Action in Jira | Shows |
| --- | --- | --- |
| 1 | Plain comment, no mention | v2 string body |
| 2 | Comment that @mentions the bot | `[~accountid:…]` in a string body |
| 3 | Comment that @mentions someone else | A mention that isn't the bot |
| 4 | Comment with bold, a list, a link and a code block | Wiki markup |
| 5 | Edit comment 1 to add an @mention of the bot | `comment_updated` |
| 6 | Delete a comment | `comment_deleted` |
| 7 | A reply posted by the bot | Self-echo |

## Releasing

Maintainers release from GitHub. Versions follow [Semantic Versioning](https://semver.org/): a breaking change, including a new Chat SDK major version in the peer range, is a new major version.

1. In a PR, set `version` in `package.json` and move the CHANGELOG's Unreleased entries under the new version, with the release date.
2. Once it's merged, create a GitHub release from `main`, with a tag of `v` and the version, for example `v1.2.0`. Paste the version's CHANGELOG entries as the notes. For a pre-release version, such as `1.2.0-rc.1`, select **Pre-release**.
3. Publish it: in **Actions**, open **Release**, click **Run workflow**, keep **main** as the branch, and enter the tag. The workflow checks that the tag is on `main` and matches `package.json`, runs the checks, and publishes to Atlassian's Artifactory, which forwards the package to npmjs.com. A pre-release version gets the `next` dist-tag instead of `latest`.

   The run has to start from `main`, because Artifactory only gives write tokens to runs on `main`. That's why publishing the GitHub release doesn't publish the package.
4. Check that the version appears on [npmjs.com](https://www.npmjs.com/package/@atlassian/jira-chat-sdk-adapter). Forwarding can take a few minutes.
