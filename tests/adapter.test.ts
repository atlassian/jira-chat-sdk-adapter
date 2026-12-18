import { createHmac } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthenticationError, ValidationError } from "@chat-adapter/shared";
import { JiraAdapter, createJiraAdapter } from "../src/adapter.js";
import { BotAccountError, BotIdentityError, MissingScopeError } from "../src/errors.js";
import { SAFE_PERMISSIONS, isPermissionsCheck, permissionsReply, serviceAccount } from "./helpers/fake-jira.js";
import commentCreatedFixture from "./fixtures/comment-created.json";
import v2ByBot from "./fixtures/v2/comment-created-by-bot.json";
import v2Formatted from "./fixtures/v2/comment-created-formatted.json";
import v2MentionBot from "./fixtures/v2/comment-created-mention-bot.json";
import v2Plain from "./fixtures/v2/comment-created-plain.json";
import v2Updated from "./fixtures/v2/comment-updated-mention-added.json";

const SECRET = "test-secret";

function sign(body: string, secret = SECRET): string {
	return `sha256=${createHmac("sha256", secret).update(body, "utf-8").digest("hex")}`;
}

describe("JiraAdapter", () => {
	describe("constructor", () => {
		it("creates adapter with config", () => {
			const adapter = new JiraAdapter({
				site: "mysite",
				email: "bot@example.com",
				apiToken: "token",
				botName: "TestBot",
			});
			expect(adapter.name).toBe("jira");
			expect(adapter.userName).toBe("TestBot");
			expect(adapter.persistMessageHistory).toBe(false);
		});

		it("uses a placeholder name until initialize() reads the real one", () => {
			vi.stubEnv("JIRA_BOT_NAME", "");
			vi.stubEnv("BOT_USERNAME", "");

			const adapter = new JiraAdapter({});
			expect(adapter.userName).toBe("jira-bot");

			vi.unstubAllEnvs();
		});

		it("treats an empty JIRA_BOT_ACCOUNT_ID as not set", () => {
			vi.stubEnv("JIRA_BOT_ACCOUNT_ID", "");
			expect(new JiraAdapter({}).botUserId).toBeUndefined();
			vi.unstubAllEnvs();
		});

		describe("streaming", () => {
			afterEach(() => {
				vi.unstubAllEnvs();
			});

			it("is off by default, so the adapter posts streamed replies itself", () => {
				vi.stubEnv("JIRA_STREAMING", "");
				expect(new JiraAdapter({}).stream).toBeTypeOf("function");
			});

			it("leaves streaming to the Chat SDK when the config turns it on", () => {
				vi.stubEnv("JIRA_STREAMING", "");
				expect(new JiraAdapter({ streaming: true }).stream).toBeUndefined();
			});

			it.each(["true", "TRUE", "1", " true "])("turns on with JIRA_STREAMING=%j", (value) => {
				vi.stubEnv("JIRA_STREAMING", value);
				expect(new JiraAdapter({}).stream).toBeUndefined();
			});

			it.each(["false", "0", "no", "yes"])("stays off with JIRA_STREAMING=%j", (value) => {
				vi.stubEnv("JIRA_STREAMING", value);
				expect(new JiraAdapter({}).stream).toBeTypeOf("function");
			});

			it("lets the config win over JIRA_STREAMING", () => {
				vi.stubEnv("JIRA_STREAMING", "true");
				expect(new JiraAdapter({ streaming: false }).stream).toBeTypeOf("function");
			});
		});
	});

	describe("createJiraAdapter", () => {
		it("returns an adapter instance", () => {
			const adapter = createJiraAdapter({ site: "s", email: "e", apiToken: "t" });
			expect(adapter).toBeInstanceOf(JiraAdapter);
		});
	});

	describe("thread ID delegation", () => {
		const adapter = new JiraAdapter({ site: "s", email: "e", apiToken: "t" });

		it("encodes and decodes", () => {
			const data = { issueKey: "PROJ-42" };
			const encoded = adapter.encodeThreadId(data);
			expect(adapter.decodeThreadId(encoded)).toEqual(data);
		});

		it("derives channel ID", () => {
			expect(adapter.channelIdFromThreadId("jira:PROJ-42")).toBe("jira:PROJ");
		});
	});

	describe("renderFormatted", () => {
		it("converts mdast to markdown", () => {
			const adapter = new JiraAdapter({ site: "s", email: "e", apiToken: "t" });
			const content = {
				type: "root" as const,
				children: [
					{
						type: "paragraph" as const,
						children: [{ type: "text" as const, value: "Hello" }],
					},
				],
			};
			expect(adapter.renderFormatted(content)).toBe("Hello");
		});
	});

	describe("not-implemented methods", () => {
		const adapter = new JiraAdapter({ site: "s", email: "e", apiToken: "t" });

		it("addReaction throws", () => {
			expect(() => adapter.addReaction("t", "m", "thumbsup")).toThrow("not supported");
		});

		it("removeReaction throws", () => {
			expect(() => adapter.removeReaction("t", "m", "thumbsup")).toThrow("not supported");
		});

		it("startTyping does nothing, so a bot that calls it before answering still works", async () => {
			const fetchMock = vi.fn<typeof fetch>();
			vi.stubGlobal("fetch", fetchMock);
			try {
				await expect(adapter.startTyping("jira:KAN-1", "thinking")).resolves.toBeUndefined();
				expect(fetchMock).not.toHaveBeenCalled();
			} finally {
				vi.unstubAllGlobals();
			}
		});
	});

	describe("handleWebhook", () => {
		it("accepts valid comment_created webhook", async () => {
			const adapter = new JiraAdapter({
				site: "s",
				email: "e",
				apiToken: "t",
				webhookSecret: SECRET,
			});

			const body = JSON.stringify(commentCreatedFixture);
			const req = new Request("https://example.com/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Hub-Signature": sign(body),
				},
				body,
			});

			const response = await adapter.handleWebhook(req);
			expect(response.status).toBe(200);
		});

		it("rejects invalid signature", async () => {
			const adapter = new JiraAdapter({
				site: "s",
				email: "e",
				apiToken: "t",
				webhookSecret: SECRET,
			});

			const body = JSON.stringify(commentCreatedFixture);
			const req = new Request("https://example.com/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Hub-Signature": "sha256=wrong",
				},
				body,
			});

			const response = await adapter.handleWebhook(req);
			expect(response.status).toBe(401);
		});

		it("skips self-echo", async () => {
			const adapter = new JiraAdapter({
				site: "s",
				email: "e",
				apiToken: "t",
				webhookSecret: SECRET,
				botAccountId: "557058:user-001", // same as fixture user
			});

			const body = JSON.stringify(commentCreatedFixture);
			const req = new Request("https://example.com/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Hub-Signature": sign(body),
				},
				body,
			});

			const response = await adapter.handleWebhook(req);
			expect(response.status).toBe(200);
			// Should have returned without processing
		});
	});

	describe("initialize", () => {
		const CLOUD_ID = "11111111-2222-4333-8444-555555555555";
		const ENV_VARS = [
			"JIRA_SITE",
			"JIRA_CLOUD_ID",
			"JIRA_API_BASE_URL",
			"JIRA_EMAIL",
			"JIRA_API_TOKEN",
			"JIRA_BOT_ACCOUNT_ID",
			"JIRA_BOT_NAME",
			"BOT_USERNAME",
		];

		/**
		 * Fakes tenant_info, /myself (a service account) and the permissions
		 * check, and records the URLs called. The permissions check is left out
		 * of the record; its own tests are under "startup security checks".
		 */
		function mockJira() {
			const fetchMock = vi.fn<typeof fetch>(async (input) => {
				const url = String(input);
				if (url.endsWith("/_edge/tenant_info")) {
					return Response.json({ cloudId: CLOUD_ID });
				}
				if (url.endsWith("/rest/api/3/myself")) {
					return Response.json(serviceAccount());
				}
				return permissionsReply(url) ?? new Response("not found", { status: 404 });
			});
			vi.stubGlobal("fetch", fetchMock);
			return () =>
				fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => !isPermissionsCheck(url));
		}

		beforeEach(() => {
			for (const name of ENV_VARS) vi.stubEnv(name, "");
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
		});

		it("throws a ValidationError naming every missing setting", async () => {
			const adapter = new JiraAdapter({});
			const error = await adapter.initialize({ processMessage: vi.fn() }).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(ValidationError);
			expect((error as Error).message).toContain("Missing required credentials");
			for (const name of ["JIRA_SITE", "JIRA_CLOUD_ID", "JIRA_API_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"]) {
				expect((error as Error).message).toContain(name);
			}
		});

		it("names only what's missing", async () => {
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e" });
			const error = await adapter.initialize({ processMessage: vi.fn() }).catch((e: unknown) => e);

			expect((error as Error).message).toContain("apiToken (JIRA_API_TOKEN)");
			expect((error as Error).message).not.toContain("JIRA_EMAIL");
			expect((error as Error).message).not.toContain("JIRA_SITE");
		});

		it("accepts credentials as resolver functions", async () => {
			const fetchMock = vi.fn<typeof fetch>(
				async (input) => permissionsReply(String(input)) ?? Response.json(serviceAccount()),
			);
			vi.stubGlobal("fetch", fetchMock);
			const apiToken = vi.fn(async () => "from-vault");
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: () => "bot@example.com", apiToken });

			await adapter.initialize({ processMessage: vi.fn() });

			expect(apiToken).toHaveBeenCalled();
			const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
			expect(headers.Authorization).toBe(
				`Basic ${Buffer.from("bot@example.com:from-vault").toString("base64")}`,
			);
		});

		it("stops at startup when a resolver fails", async () => {
			vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json({})));
			const adapter = new JiraAdapter({
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: () => {
					throw new Error("vault sealed");
				},
			});

			const error = await adapter.initialize({ processMessage: vi.fn() }).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(BotIdentityError);
			expect((error as Error).message).toContain("apiToken");
			expect(inspect(error, { depth: null })).not.toContain("vault sealed");
		});

		it("reads JIRA_API_TOKEN on every request, not once", async () => {
			const fetchMock = vi.fn<typeof fetch>(
				async (input) => permissionsReply(String(input)) ?? Response.json(serviceAccount()),
			);
			vi.stubGlobal("fetch", fetchMock);
			vi.stubEnv("JIRA_EMAIL", "e");
			vi.stubEnv("JIRA_API_TOKEN", "first");
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID });
			await adapter.initialize({ processMessage: vi.fn() });

			vi.stubEnv("JIRA_API_TOKEN", "rotated");
			await adapter.fetchThread("jira:KAN-1").catch(() => {});

			const auth = (i: number) => (fetchMock.mock.calls.at(i)?.[1]?.headers as Record<string, string>).Authorization;
			expect(auth(0)).toBe(`Basic ${Buffer.from("e:first").toString("base64")}`);
			expect(auth(-1)).toBe(`Basic ${Buffer.from("e:rotated").toString("base64")}`);
		});

		it("pins both checks and the write to one credential snapshot across rotation", async () => {
			let token = "first";
			const apiToken = vi.fn(() => token);
			const calls: Array<[string, string | null]> = [];
			vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
				const path = new URL(String(input)).pathname.split("/rest/api/3/")[1]!;
				calls.push([path, new Headers(init?.headers).get("authorization")]);
				if (path === "myself") {
					token = token === "first" ? "second" : "third";
					return Response.json(serviceAccount());
				}
				return permissionsReply(String(input)) ?? Response.json({ id: "100" });
			}));
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken });
			await adapter.initialize({ processMessage: vi.fn() });
			await Promise.all([
				adapter.postMessage("jira:KAN-1", "one"),
				adapter.postMessage("jira:KAN-1", "two"),
			]);

			const auth = (value: string) => `Basic ${Buffer.from(`e:${value}`).toString("base64")}`;
			expect(calls).toEqual([
				["myself", auth("first")], ["mypermissions", auth("first")],
				["myself", auth("second")], ["mypermissions", auth("second")],
				["issue/KAN-1/comment", auth("second")], ["issue/KAN-1/comment", auth("second")],
			]);
			expect(apiToken).toHaveBeenCalledTimes(3);
		});

		it("refuses a different token owner and retries a failed permission check before writing", async () => {
			let email = "first@example.com";
			let owner = "bot-1";
			let admin = false;
			const writes = vi.fn();
			vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
				const url = String(input);
				if (url.endsWith("/myself")) return Response.json(serviceAccount({ accountId: owner }));
				if (isPermissionsCheck(url)) {
					return Response.json({ permissions: {
						...SAFE_PERMISSIONS.permissions, ADMINISTER: { havePermission: admin },
					} });
				}
				writes(init?.method);
				return Response.json({ id: "100" });
			}));
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: () => email, apiToken: "token" });
			await adapter.initialize({ processMessage: vi.fn() });

			email = "rotated@example.com";
			owner = "bot-2";
			await expect(adapter.postMessage("jira:KAN-1", "reply")).rejects.toBeInstanceOf(BotIdentityError);
			expect(adapter.botUserId).toBe("bot-1");
			owner = "bot-1";
			admin = true;
			await expect(adapter.postMessage("jira:KAN-1", "reply")).rejects.toBeInstanceOf(BotAccountError);
			expect(writes).not.toHaveBeenCalled();

			admin = false;
			await expect(adapter.postMessage("jira:KAN-1", "reply")).resolves.toMatchObject({ id: "100" });
			expect(writes.mock.calls).toEqual([["POST"]]);
		});

		it("pins one account when two initializations overlap", async () => {
			let releaseChecks!: () => void;
			const bothCheckingPermissions = new Promise<void>((resolve) => { releaseChecks = resolve; });
			let checks = 0;
			vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
				if (isPermissionsCheck(String(input))) {
					if (++checks === 2) releaseChecks();
					await bothCheckingPermissions;
					return Response.json(SAFE_PERMISSIONS);
				}
				const auth = new Headers(init?.headers).get("authorization");
				const first = auth === `Basic ${Buffer.from("e:first").toString("base64")}`;
				return Response.json(serviceAccount({ accountId: first ? "bot-1" : "bot-2" }));
			}));
			const apiToken = vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second");
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken });
			const chat = { processMessage: vi.fn() };
			const results = await Promise.allSettled([adapter.initialize(chat), adapter.initialize(chat)]);

			expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
			expect(results.find((result) => result.status === "rejected")).toMatchObject({
				reason: expect.any(BotIdentityError),
			});
		});

		it("looks up the cloud ID and calls Jira through the gateway", async () => {
			const urls = mockJira();
			const adapter = new JiraAdapter({ site: "mycompany", email: "e", apiToken: "t" });

			await adapter.initialize({ processMessage: vi.fn() });

			expect(urls()).toEqual([
				"https://mycompany.atlassian.net/_edge/tenant_info",
				`https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`,
			]);
			expect(adapter.botUserId).toBe("bot-1");
		});

		it("reads JIRA_CLOUD_ID and skips the lookup", async () => {
			const urls = mockJira();
			vi.stubEnv("JIRA_CLOUD_ID", CLOUD_ID);
			vi.stubEnv("JIRA_EMAIL", "e");
			vi.stubEnv("JIRA_API_TOKEN", "t");
			const adapter = new JiraAdapter({});

			await adapter.initialize({ processMessage: vi.fn() });

			expect(urls()).toEqual([
				`https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`,
			]);
		});

		it("accepts a gateway URL in JIRA_SITE", async () => {
			const urls = mockJira();
			vi.stubEnv("JIRA_SITE", `https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
			vi.stubEnv("JIRA_EMAIL", "e");
			vi.stubEnv("JIRA_API_TOKEN", "t");
			const adapter = new JiraAdapter({});

			await adapter.initialize({ processMessage: vi.fn() });

			expect(urls()).toEqual([
				`https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`,
			]);
		});

		it("uses JIRA_API_BASE_URL as given", async () => {
			const urls = mockJira();
			vi.stubEnv("JIRA_API_BASE_URL", "https://mycompany.atlassian.net");
			vi.stubEnv("JIRA_EMAIL", "e");
			vi.stubEnv("JIRA_API_TOKEN", "t");
			const adapter = new JiraAdapter({});

			await adapter.initialize({ processMessage: vi.fn() });

			expect(urls()).toEqual(["https://mycompany.atlassian.net/rest/api/3/myself"]);
		});

		it("prefers config over environment variables", async () => {
			const urls = mockJira();
			vi.stubEnv("JIRA_SITE", "envsite");
			const adapter = new JiraAdapter({
				site: "configsite",
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: "t",
			});

			await adapter.initialize({ processMessage: vi.fn() });

			expect(urls()).toEqual([
				`https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`,
			]);
		});

		it("takes the bot's name from /myself", async () => {
			mockJira();
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t" });

			await adapter.initialize({ processMessage: vi.fn() });

			expect(adapter.userName).toBe("Bot");
		});

		it("keeps a configured botName, but still reads the account ID", async () => {
			const urls = mockJira();
			const adapter = new JiraAdapter({
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: "t",
				botName: "assistant",
			});

			await adapter.initialize({ processMessage: vi.fn() });

			expect(adapter.userName).toBe("assistant");
			expect(adapter.botUserId).toBe("bot-1");
			expect(urls().some((u) => u.endsWith("/myself"))).toBe(true);
		});

		it("accepts a configured account ID that matches /myself", async () => {
			mockJira();
			const adapter = new JiraAdapter({
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: "t",
				botAccountId: "bot-1",
			});

			await adapter.initialize({ processMessage: vi.fn() });

			expect(adapter.botUserId).toBe("bot-1");
			expect(adapter.userName).toBe("Bot");
		});

		it("always checks /myself, even when the name and account ID are configured", async () => {
			const urls = mockJira();
			const adapter = new JiraAdapter({
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: "t",
				botAccountId: "bot-1",
				botName: "assistant",
			});

			await adapter.initialize({ processMessage: vi.fn() });

			expect(urls()).toEqual([`https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`]);
			expect(adapter.userName).toBe("assistant");
		});

		describe("when the bot's identity can't be confirmed", () => {
			/** Makes /myself answer with the given response. */
			function myselfReturns(response: () => Response | Promise<Response>) {
				vi.stubGlobal(
					"fetch",
					vi.fn<typeof fetch>(async () => response()),
				);
			}

			const adapterFor = (config: Partial<ConstructorParameters<typeof JiraAdapter>[0]> = {}) =>
				new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t", ...config });

			async function startupError(adapter: JiraAdapter): Promise<BotIdentityError> {
				const error = await adapter.initialize({ processMessage: vi.fn() }).catch((e: unknown) => e);
				expect(error).toBeInstanceOf(BotIdentityError);
				return error as BotIdentityError;
			}

			it("stops when the configured account ID doesn't match the token's account", async () => {
				mockJira();
				const error = await startupError(adapterFor({ botAccountId: "557058:placeholder" }));

				expect(error.message).not.toContain("557058:placeholder");
				expect(error.message).not.toContain("bot-1");
				expect(error.message).toContain("JIRA_BOT_ACCOUNT_ID");
			});

			it("stops when the credentials are rejected", async () => {
				myselfReturns(() => Response.json({ message: "Client must be authenticated" }, { status: 401 }));
				const error = await startupError(adapterFor());

				expect(error.message).toContain("GET /myself");
				expect(error.message).toContain("can't detect mentions or ignore its own comments");
				expect(error.cause).toBeInstanceOf(AuthenticationError);
				expect(error.cause).not.toBeInstanceOf(MissingScopeError);
			});

			it("names the missing scope when the token lacks it", async () => {
				myselfReturns(() =>
					Response.json({ code: 401, message: "Unauthorized; scope does not match" }, { status: 401 }),
				);
				const error = await startupError(adapterFor());

				expect(error.cause).toBeInstanceOf(MissingScopeError);
				expect(error.message).toContain("doesn't have the scope GET /myself needs");
				expect(error.message).toContain("read:jira-user");
			});

			it("stops when Jira can't be reached", async () => {
				myselfReturns(() => {
					throw new TypeError("fetch failed");
				});
				const error = await startupError(adapterFor());

				expect(error.message).toContain("fetch failed");
			});

			it("stops when /myself returns no account ID", async () => {
				myselfReturns(() => Response.json({ displayName: "Someone" }));
				const error = await startupError(adapterFor());

				expect(error.message).toContain("no account ID");
			});

			it("leaves the adapter uninitialised", async () => {
				myselfReturns(() => Response.json({}, { status: 401 }));
				const adapter = adapterFor();
				await startupError(adapter);

				await expect(adapter.postMessage("jira:KAN-1", "hi")).rejects.toThrow("not initialized");
				expect(adapter.botUserId).toBeUndefined();
			});
		});

		it("fails with a clear error when the site is invalid", async () => {
			mockJira();
			const adapter = new JiraAdapter({ site: "my company", email: "e", apiToken: "t" });

			await expect(adapter.initialize({ processMessage: vi.fn() })).rejects.toThrow(
				"site must be a subdomain",
			);
		});
	});

	describe("startup security checks", () => {
		const CLOUD_ID = "11111111-2222-4333-8444-555555555555";
		const GATEWAY = `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3`;

		function fakeLogger() {
			const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
			logger.child.mockReturnValue(logger);
			return logger;
		}

		/** Fakes /myself and /mypermissions with the given answers, and records the URLs called. */
		function fakeJira(myself: Record<string, unknown>, permissions: () => Response = () => Response.json(SAFE_PERMISSIONS)) {
			const fetchMock = vi.fn<typeof fetch>(async (input) => {
				const url = String(input);
				if (url.endsWith("/rest/api/3/myself")) return Response.json(myself);
				if (isPermissionsCheck(url)) return permissions();
				return new Response("{}", { status: 404 });
			});
			vi.stubGlobal("fetch", fetchMock);
			return () => fetchMock.mock.calls.map(([input]) => String(input));
		}

		const withPermissions = (overrides: Record<string, boolean>) => () =>
			Response.json({
				permissions: Object.fromEntries(
					Object.entries(SAFE_PERMISSIONS.permissions).map(([key, value]) => [
						key,
						{ ...value, havePermission: overrides[key] ?? value.havePermission },
					]),
				),
			});

		async function start(config: Partial<ConstructorParameters<typeof JiraAdapter>[0]> = {}) {
			const logger = fakeLogger();
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t", logger: logger as never, ...config });
			const error = await adapter.initialize({ processMessage: vi.fn() }).then(
				() => undefined,
				(e: unknown) => e as Error,
			);
			return { adapter, logger, error };
		}

		afterEach(() => {
			vi.unstubAllGlobals();
		});

		it("starts as a service account with least privilege", async () => {
			const urls = fakeJira(serviceAccount());
			const { adapter, logger, error } = await start();

			expect(error).toBeUndefined();
			expect(adapter.botUserId).toBe("bot-1");
			expect(urls()).toEqual([
				`${GATEWAY}/myself`,
				`${GATEWAY}/mypermissions?permissions=ADMINISTER,ADMINISTER_PROJECTS,BROWSE_PROJECTS,ADD_COMMENTS,EDIT_ALL_COMMENTS,DELETE_ALL_COMMENTS`,
			]);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it("reminds about token scopes and expiry, which it can't check", async () => {
			fakeJira(serviceAccount());
			const { logger } = await start();

			expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("scoped API token with an expiry date"));
		});

		it.each([
			[false, false, true],
			[false, true, false],
			[true, false, false],
		])("checks own=%s and all=%s for incremental streaming", async (own, all, buffered) => {
			const urls = fakeJira(serviceAccount(), withPermissions({ EDIT_OWN_COMMENTS: own, EDIT_ALL_COMMENTS: all }));
			const { adapter, logger, error } = await start({ streaming: true });
			expect(error).toBeUndefined();
			expect(urls().find(isPermissionsCheck)).toContain("EDIT_OWN_COMMENTS");
			expect(typeof adapter.stream === "function").toBe(buffered);
			expect(logger.warn.mock.calls.some(([message]) => message.includes("Grant Edit own comments"))).toBe(buffered);
		});

		it.each([
			[true, false, 1], [false, true, 1], [true, true, 1], [false, false, 0],
		])("warns about broad comment permissions (edit=%s, delete=%s)", async (edit, remove, warnings) => {
			fakeJira(serviceAccount(), withPermissions({ EDIT_ALL_COMMENTS: edit, DELETE_ALL_COMMENTS: remove }));
			const { logger, error } = await start();
			expect(error).toBeUndefined();
			expect(logger.warn.mock.calls.filter(([message]) => message.includes("a leaked token can still use those rights"))).toHaveLength(warnings);
		});

		describe("account type", () => {
			const notServiceAccount = (logger: { warn: ReturnType<typeof vi.fn> }) =>
				logger.warn.mock.calls.map(([message]) => String(message)).find((m) => m.includes("not a service account"));

			it("runs as a regular account, but warns and recommends a service account", async () => {
				const urls = fakeJira(serviceAccount({ accountType: "atlassian", displayName: "Private Bot Name" }));
				const { adapter, logger, error } = await start();

				expect(error).toBeUndefined();
				expect(adapter.botUserId).toBe("bot-1");
				const warning = notServiceAccount(logger);
				const startupLogs = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls]);
				expect(startupLogs).not.toContain("Private Bot Name");
				expect(startupLogs).not.toContain("bot-1");
				expect(warning).toContain("comments written by this account are ignored");
				expect(warning).toContain("prompt-injected comment");
				expect(warning).toContain("Admin Hub");
				expect(warning).toContain("support.atlassian.com/user-management/docs/understand-service-accounts");
				expect(logger.warn).toHaveBeenCalledTimes(1);
				expect(urls().some(isPermissionsCheck)).toBe(true);
			});

			it("still refuses a regular account with admin rights", async () => {
				fakeJira(serviceAccount({ accountType: "atlassian" }), withPermissions({ ADMINISTER_PROJECTS: true }));
				const { adapter, error } = await start();

				expect(error).toBeInstanceOf(BotAccountError);
				expect(error?.message).toContain("Administer projects");
				expect(adapter.botUserId).toBeUndefined();
			});

			it("warns about an account of unknown type", async () => {
				fakeJira({ accountId: "bot-1", displayName: "Bot" });
				const { error, logger } = await start();

				expect(error).toBeUndefined();
				expect(notServiceAccount(logger)).toBeDefined();
			});

			it("doesn't warn about a service account", async () => {
				fakeJira(serviceAccount());
				const { logger } = await start();

				expect(notServiceAccount(logger)).toBeUndefined();
			});

			it("recognises a service-account email when accountType is missing", async () => {
				fakeJira({ accountId: "bot-1", displayName: "Bot", emailAddress: "jirabot-a1b2@serviceaccount.atlassian.com" });
				const { error, logger } = await start();

				expect(error).toBeUndefined();
				expect(notServiceAccount(logger)).toBeUndefined();
			});

			it("doesn't take a look-alike email for a service account", async () => {
				fakeJira({ accountId: "bot-1", emailAddress: "bot@serviceaccount.atlassian.com.evil.example" });
				const { error, logger } = await start();

				expect(error).toBeUndefined();
				expect(notServiceAccount(logger)).toContain("not a service account");
			});
		});

		describe("least privilege", () => {
			it.each([
				["ADMINISTER", "the Administer Jira global permission"],
				["ADMINISTER_PROJECTS", "Administer projects on at least one project"],
			])("refuses an account with %s", async (key, label) => {
				fakeJira(serviceAccount(), withPermissions({ [key]: true }));
				const { adapter, error } = await start();

				expect(error).toBeInstanceOf(BotAccountError);
				expect(error?.message).toContain(label);
				expect(error?.message).toContain("prompt-injected comment");
				expect(adapter.botUserId).toBeUndefined();
			});

			it("names both admin permissions when it has both", async () => {
				fakeJira(serviceAccount(), withPermissions({ ADMINISTER: true, ADMINISTER_PROJECTS: true }));
				const { error } = await start();

				expect(error?.message).toContain("Administer Jira global permission and Administer projects");
			});

			it("refuses when Jira doesn't report the admin permissions", async () => {
				fakeJira(serviceAccount(), () => Response.json({ permissions: {} }));
				const { error } = await start();

				expect(error).toBeInstanceOf(BotAccountError);
				expect(error?.message).toContain("didn't report ADMINISTER or ADMINISTER_PROJECTS");
			});

			it("refuses when the permissions check fails, keeping the cause", async () => {
				fakeJira(serviceAccount(), () => Response.json({ message: "Internal error" }, { status: 500 }));
				const { error } = await start();

				expect(error).toBeInstanceOf(BotAccountError);
				expect(error?.message).toContain("Could not check the bot account's permissions");
				expect((error as BotAccountError).cause).toBeInstanceOf(Error);
			});

			it("explains a missing scope for the permissions check", async () => {
				fakeJira(serviceAccount(), () =>
					Response.json({ message: "Unauthorized; scope does not match" }, { status: 401 }),
				);
				const { error } = await start();

				expect(error).toBeInstanceOf(BotAccountError);
				expect((error as BotAccountError).cause).toBeInstanceOf(MissingScopeError);
				expect(error?.message).toContain("GET /mypermissions");
			});

			it.each([
				["BROWSE_PROJECTS", "Browse projects"],
				["ADD_COMMENTS", "Add comments"],
			])("starts, but warns, without %s", async (key, label) => {
				fakeJira(serviceAccount(), withPermissions({ [key]: false }));
				const { error, logger } = await start();

				expect(error).toBeUndefined();
				expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`doesn't have ${label} in any project`));
			});
		});

		it("warns when it doesn't call Jira through the API gateway", async () => {
			fakeJira(serviceAccount());
			const { error, logger } = await start({ cloudId: undefined, apiBaseUrl: "https://proxy.example.com/jira" });

			expect(error).toBeUndefined();
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not the Atlassian API gateway"));
		});
	});

	describe("string comment bodies from admin webhooks", () => {
		const CLOUD_ID = "11111111-2222-4333-8444-555555555555";
		const BOT_ID = "000000:account-2";
		const COMMENT_URL = `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/issue/KAN-10/comment/`;

		/** The ADF body Jira's v3 API returns for the mention fixture. */
		const mentionAdf = {
			version: 1,
			type: "doc",
			content: [
				{
					type: "paragraph",
					content: [
						{ type: "mention", attrs: { id: BOT_ID, text: "@jirachatbot" } },
						{ type: "text", text: " hello" },
					],
				},
			],
		};

		type CommentReply = (commentId: string) => Response | Promise<Response>;

		/** Fakes /myself and GET comment, and records the URLs called. */
		function mockJira(commentReply: CommentReply) {
			const fetchMock = vi.fn<typeof fetch>(async (input) => {
				const url = String(input);
				if (url.endsWith("/rest/api/3/myself")) {
					return Response.json(serviceAccount({ accountId: BOT_ID, displayName: "jirachatbot" }));
				}
				const permissions = permissionsReply(url);
				if (permissions) return permissions;
				if (url.startsWith(COMMENT_URL)) {
					return commentReply(url.slice(COMMENT_URL.length));
				}
				return new Response("not found", { status: 404 });
			});
			vi.stubGlobal("fetch", fetchMock);
			return () => fetchMock.mock.calls.map(([input]) => String(input));
		}

		/** Sends a signed webhook and returns the message passed to the Chat SDK. */
		async function deliver(fixture: unknown) {
			const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
			const adapter = new JiraAdapter({
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: "t",
				webhookSecret: SECRET,
				logger: logger as never,
			});
			const processMessage = vi.fn();
			await adapter.initialize({ processMessage } as never);

			const body = JSON.stringify(fixture);
			const pending: Promise<unknown>[] = [];
			const response = await adapter.handleWebhook(
				new Request("https://example.com/webhook", {
					method: "POST",
					headers: { "Content-Type": "application/json", "X-Hub-Signature": sign(body) },
					body,
				}),
				{ waitUntil: (p: Promise<unknown>) => pending.push(p) },
			);
			await Promise.all(pending);
			const message = processMessage.mock.calls[0]?.[2];
			return { response, message, processMessage, logger };
		}

		afterEach(() => {
			vi.unstubAllGlobals();
		});

		it("fetches the comment as ADF and uses it", async () => {
			const urls = mockJira(() => Response.json({ ...v2MentionBot.comment, body: mentionAdf }));

			const { response, message } = await deliver(v2MentionBot);

			expect(response.status).toBe(200);
			expect(urls()).toContain(`${COMMENT_URL}10207`);
			expect(message.text).toBe("@jirachatbot hello");
			expect(message.raw.comment.body).toEqual(mentionAdf);
			expect(message.raw.comment.id).toBe("10207");
		});

		it("keeps the webhook editor's text when the re-fetch returns a later revision", async () => {
			mockJira(() => Response.json({
				...v2Updated.comment, updated: "2026-12-02T03:00:00Z", body: mentionAdf,
				updateAuthor: { accountId: "later-editor", displayName: "Later Editor" },
			}));
			const { message } = await deliver({ ...v2Updated, comment: { ...v2Updated.comment, visibility: { type: "role", value: "Dev" } } });
			expect(message.text).toBe("cmt @000000:account-2");
			expect(message.author.userId).toBe(v2Updated.comment.updateAuthor.accountId);
			expect(message.raw.comment.body).toBe(v2Updated.comment.body);
		});

		it.each([401, 403, 404])("drops the comment when its re-fetch returns HTTP %i", async (status) => {
			mockJira(() => new Response(null, { status }));

			const { response, processMessage, logger } = await deliver(v2MentionBot);

			expect(response.status).toBe(200);
			expect(processMessage).not.toHaveBeenCalled();
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Ignored comment"), {
				issueKey: v2MentionBot.issue.key,
				commentId: v2MentionBot.comment.id,
				status,
			});
		});

		it("skips an unscoped webhook when Jira cannot confirm visibility", async () => {
			mockJira(() => new Response("{}", { status: 503 }));

			const { processMessage, logger } = await deliver(v2MentionBot);
			expect(processMessage).not.toHaveBeenCalled();
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining("visibility could not be confirmed"),
				{ issueKey: v2MentionBot.issue.key, commentId: v2MentionBot.comment.id, status: 503 },
			);
		});

		it("falls back to the wiki markup when the fetch returns no ADF", async () => {
			mockJira(() => Response.json({ ...v2Formatted.comment }));

			const { message, logger } = await deliver(v2Formatted);

			expect(message.formatted.children.map((n: { type: string }) => n.type)).toEqual([
				"paragraph",
				"list",
				"paragraph",
			]);
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("has no ADF body"), expect.anything());
		});

		it("skips a restricted ADF mention when Jira cannot confirm its audience", async () => {
			mockJira(() => new Response(null, { status: 503 }));
			const comment = { ...v2MentionBot.comment, body: mentionAdf, visibility: { type: "group", value: "QA" } };

			const { processMessage } = await deliver({ ...v2MentionBot, comment });
			expect(processMessage).not.toHaveBeenCalled();
		});

		it("doesn't fetch the bot's own comments", async () => {
			const urls = mockJira(() => {
				throw new Error("should not fetch");
			});

			const { response, processMessage } = await deliver(v2ByBot);

			expect(response.status).toBe(200);
			expect(processMessage).not.toHaveBeenCalled();
			expect(urls().some((u) => u.startsWith(COMMENT_URL))).toBe(false);
		});
	});

	describe("logging", () => {
		const CLOUD_ID = "11111111-2222-4333-8444-555555555555";

		function fakeLogger() {
			const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
			logger.child.mockReturnValue(logger);
			return logger;
		}

		function stubMyself(accountId = "bot-1") {
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>(
					async (input) => permissionsReply(String(input)) ?? Response.json(serviceAccount({ accountId })),
				),
			);
		}

		function request(payload: unknown, signature: string | null = sign(JSON.stringify(payload))) {
			const body = typeof payload === "string" ? payload : JSON.stringify(payload);
			return new Request("https://example.com/webhook", {
				method: "POST",
				headers: signature ? { "X-Hub-Signature": signature } : {},
				body,
			});
		}

		async function started(config: Partial<ConstructorParameters<typeof JiraAdapter>[0]> = {}) {
			stubMyself();
			const logger = fakeLogger();
			const adapter = new JiraAdapter({
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: "t",
				webhookSecret: SECRET,
				logger: logger as never,
				...config,
			});
			const processMessage = vi.fn();
			await adapter.initialize({ processMessage });
			for (const fn of Object.values(logger)) fn.mockClear();
			return { adapter, logger, processMessage };
		}

		afterEach(() => {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		});

		it("uses the Chat SDK's logger when the config has none", async () => {
			stubMyself();
			const chatLogger = fakeLogger();
			const getLogger = vi.fn(() => chatLogger);
			const adapter = new JiraAdapter({ cloudId: CLOUD_ID, email: "e", apiToken: "t" });

			await adapter.initialize({ processMessage: vi.fn(), getLogger });

			expect(getLogger).toHaveBeenCalledWith("jira");
			expect(chatLogger.info).toHaveBeenCalledWith(expect.stringContaining("Resolved bot user"));
		});

		it("prefers the config's logger over the Chat SDK's", async () => {
			stubMyself();
			const configLogger = fakeLogger();
			const getLogger = vi.fn(() => fakeLogger());
			const adapter = new JiraAdapter({
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: "t",
				logger: configLogger as never,
			});

			await adapter.initialize({ processMessage: vi.fn(), getLogger });

			expect(getLogger).not.toHaveBeenCalled();
			expect(configLogger.info).toHaveBeenCalledWith(expect.stringContaining("Resolved bot user"));
		});

		it.each([() => SECRET, async () => SECRET])("verifies a webhook secret resolver once per request", async (resolve) => {
			const resolver = vi.fn(resolve);
			const { adapter } = await started({ webhookSecret: resolver });
			expect((await adapter.handleWebhook(request({ webhookEvent: "comment_deleted" }))).status).toBe(200);
			expect(resolver).toHaveBeenCalledTimes(1);
		});

		it("treats an empty resolved webhook secret as missing", async () => {
			const { adapter, logger } = await started({ webhookSecret: () => "" });
			expect((await adapter.handleWebhook(request({ webhookEvent: "comment_deleted" }))).status).toBe(401);
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no webhook secret"));
		});

		it("returns 500 and logs only the safe message when a secret resolver fails", async () => {
			const { adapter, logger } = await started({ webhookSecret: () => { throw new Error("provider details"); } });
			expect((await adapter.handleWebhook(request({ webhookEvent: "comment_deleted" }))).status).toBe(500);
			expect(logger.error.mock.calls).toEqual([["Could not get webhookSecret: its resolver function failed."]]);
		});

		it("reads the environment's webhook secret on each request", async () => {
			const { adapter } = await started({ webhookSecret: undefined });
			const event = { webhookEvent: "comment_deleted" };
			vi.stubEnv("JIRA_WEBHOOK_SECRET", SECRET);
			expect((await adapter.handleWebhook(request(event))).status).toBe(200);
			vi.stubEnv("JIRA_WEBHOOK_SECRET", "rotated");
			expect((await adapter.handleWebhook(request(event, sign(JSON.stringify(event), "rotated")))).status).toBe(200);
		});

		it("warns about a bad signature", async () => {
			const { adapter, logger } = await started();
			const response = await adapter.handleWebhook(request(commentCreatedFixture, "sha256=" + "z".repeat(64)));

			expect(response.status).toBe(401);
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("signature doesn't match"));
		});

		it("warns about a missing signature", async () => {
			const { adapter, logger } = await started();
			await adapter.handleWebhook(request(commentCreatedFixture, null));

			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no X-Hub-Signature header"));
		});

		it("rejects the webhook and warns once when no secret is configured", async () => {
			vi.stubEnv("JIRA_WEBHOOK_SECRET", "");
			const { adapter, logger, processMessage } = await started({ webhookSecret: undefined });
			const waitUntil = vi.fn();
			const response = await adapter.handleWebhook(request(commentCreatedFixture), { waitUntil });

			expect(response.status).toBe(401);
			expect(waitUntil).not.toHaveBeenCalled();
			expect(processMessage).not.toHaveBeenCalled();
			expect(logger.warn).toHaveBeenCalledTimes(1);
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no webhook secret is configured"));
		});

		it("warns about invalid JSON", async () => {
			const { adapter, logger } = await started();
			const response = await adapter.handleWebhook(request("not json", sign("not json")));

			expect(response.status).toBe(400);
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not a JSON object"));
		});

		it("warns about a comment payload without the fields it needs, and answers 200", async () => {
			const { adapter, logger } = await started();
			const response = await adapter.handleWebhook(request({ webhookEvent: "comment_created", comment: {} }));

			expect(response.status).toBe(200);
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no comment ID, author or issue key"));
		});

		it("logs the bot's own comment at debug, without personal details", async () => {
			const { adapter, logger } = await started();
			const ownComment = {
				...commentCreatedFixture,
				comment: { ...commentCreatedFixture.comment, author: { ...commentCreatedFixture.comment.author, accountId: "bot-1" } },
			};
			await adapter.handleWebhook(request(ownComment));

			expect(logger.debug).toHaveBeenCalledWith("Ignored the bot's own comment", {
				issueKey: "PROJ-42",
				commentId: "10100",
			});
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it("logs deletes at debug", async () => {
			const { adapter, logger } = await started();
			await adapter.handleWebhook(request({ ...commentCreatedFixture, webhookEvent: "comment_deleted" }));

			expect(logger.debug).toHaveBeenCalledWith(
				expect.stringContaining("Ignored comment_deleted webhook: deleted comments aren't processed"),
				expect.anything(),
			);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it("logs edits at debug when processEdits is off", async () => {
			const { adapter, logger } = await started({ processEdits: false });
			await adapter.handleWebhook(request({ ...commentCreatedFixture, webhookEvent: "comment_updated" }));

			expect(logger.debug).toHaveBeenCalledWith(
				expect.stringContaining("Ignored comment_updated webhook: processEdits is off"),
				expect.anything(),
			);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it("logs an unsupported event at debug without echoing webhook input", async () => {
			const { adapter, logger } = await started();
			await adapter.handleWebhook(request({ webhookEvent: "jira:issue_updated" }));

			expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("Ignored unsupported webhook"));
		});

		it("warns when a comment arrives before initialize()", async () => {
			const logger = fakeLogger();
			const adapter = new JiraAdapter({ webhookSecret: SECRET, logger: logger as never });
			const pending: Promise<unknown>[] = [];

			await adapter.handleWebhook(request(commentCreatedFixture), {
				waitUntil: (p: Promise<unknown>) => pending.push(p),
			});
			await Promise.all(pending);

			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining("before initialize() finished"),
				expect.anything(),
			);
		});
	});

	describe("edited comments", () => {
		const CLOUD_ID = "11111111-2222-4333-8444-555555555555";
		const BOT_ID = "000000:account-2";
		const API = `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3`;

		/** An edit webhook for a comment, with a new body and edit time. */
		const edit = <T extends { comment: object }>(fixture: T, body: string, updated: string) => ({
			...fixture,
			webhookEvent: "comment_updated",
			comment: { ...fixture.comment, body, updated },
		});
		const ADD_MENTION = edit(v2Plain, `cmt [~accountid:${BOT_ID}] please look`, "2026-12-01T14:54:23.401+1100");

		/** One adapter, kept across deliveries, with a fake Jira serving the same comment revision. */
		async function setup(config: Partial<ConstructorParameters<typeof JiraAdapter>[0]> = {}) {
			let currentComment: unknown;
			const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
				const url = String(input);
				if (url.endsWith("/rest/api/3/myself")) {
					return Response.json(serviceAccount({ accountId: BOT_ID, displayName: "jirachatbot" }));
				}
				const permissions = permissionsReply(url);
				if (permissions) return permissions;
				if (init?.method === "POST" || init?.method === "PUT" || init?.method === "DELETE") {
					return Response.json({ id: "10206", author: {}, body: { version: 1, type: "doc", content: [] }, created: "", updated: "" });
				}
				return Response.json(currentComment);
			});
			vi.stubGlobal("fetch", fetchMock);
			const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
			const adapter = new JiraAdapter({
				cloudId: CLOUD_ID,
				email: "e",
				apiToken: "t",
				webhookSecret: SECRET,
				logger: logger as never,
				...config,
			});
			const processMessage = vi.fn();
			await adapter.initialize({ processMessage } as never);
			const urls = () => fetchMock.mock.calls.map(([input, init]) => `${init?.method ?? "GET"} ${String(input)}`);

			async function deliver(payload: unknown) {
				currentComment = (payload as { comment: unknown }).comment;
				const body = JSON.stringify(payload);
				const pending: Promise<unknown>[] = [];
				const response = await adapter.handleWebhook(
					new Request("https://example.com/webhook", {
						method: "POST",
						headers: { "Content-Type": "application/json", "X-Hub-Signature": sign(body) },
						body,
					}),
					{ waitUntil: (p: Promise<unknown>) => pending.push(p) },
				);
				await Promise.all(pending);
				return response;
			}
			const dispatched = () => processMessage.mock.calls.map((call) => call[2]);
			return { adapter, deliver, dispatched, logger, urls };
		}

		afterEach(() => {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		});

		it("drops creates and edits when the credential resolver fails after startup", async () => {
			let available = true;
			const { deliver, dispatched, logger, urls } = await setup({
				apiToken: () => {
					if (!available) throw new Error("secret provider unavailable");
					return "t";
				},
			});
			const startupCalls = urls();
			available = false;
			for (const fixture of [commentCreatedFixture, ADD_MENTION]) {
				expect((await deliver(fixture)).status).toBe(200);
				expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("credentials"), {
					issueKey: fixture.issue.key,
					commentId: fixture.comment.id,
				});
			}
			expect(dispatched()).toHaveLength(0);
			expect(urls()).toEqual(startupCalls);

			available = true;
			await deliver(ADD_MENTION);
			expect(dispatched()).toHaveLength(1);
		});

		it("drops a wiki comment when the environment token is cleared after startup", async () => {
			vi.stubEnv("JIRA_API_TOKEN", "t");
			const { deliver, dispatched, urls } = await setup({ apiToken: undefined });
			const startupCalls = urls();
			vi.stubEnv("JIRA_API_TOKEN", "");

			expect((await deliver(v2MentionBot)).status).toBe(200);
			expect(dispatched()).toHaveLength(0);
			expect(urls()).toEqual(startupCalls);
		});

		it("handles an edit that adds a mention of the bot, with its own message ID", async () => {
			const { deliver, dispatched } = await setup();

			const response = await deliver(ADD_MENTION);

			expect(response.status).toBe(200);
			expect(dispatched()).toHaveLength(1);
			const [message] = dispatched();
			expect(message.isMention).toBe(true);
			expect(message.id).toBe(`10206:edit:${Date.parse("2026-12-01T14:54:23.401+1100")}`);
			expect(message.raw.comment.id).toBe("10206");
			expect(message.metadata.edited).toBe(true);
			expect(message.text).toContain("please look");
		});

		it("handles the real recorded edit", async () => {
			const { deliver, dispatched } = await setup();

			await deliver(v2Updated);

			expect(dispatched()).toHaveLength(1);
			expect(dispatched()[0]?.isMention).toBe(true);
		});

		it("requires an identifiable editor and accepts the webhook actor when updateAuthor is absent", async () => {
			const { deliver, dispatched, urls } = await setup();
			const edit = { ...v2Updated, comment: { ...v2Updated.comment, updateAuthor: undefined } };
			const before = urls();
			expect((await deliver(edit)).status).toBe(200);
			expect(dispatched()).toHaveLength(0);
			expect(urls()).toEqual(before);

			const editor = { accountId: "editor-3", displayName: "Editor Three", accountType: "app" };
			await deliver({ ...edit, user: editor });
			expect(dispatched()).toHaveLength(1);
			expect(dispatched()[0]?.author).toMatchObject({ userId: editor.accountId, isBot: true });
		});

		it("handles a mention added by editing only once, even if edited again", async () => {
			const { deliver, dispatched, logger } = await setup();

			await deliver(ADD_MENTION);
			await deliver(edit(v2Plain, `cmt [~accountid:${BOT_ID}] please look now`, "2026-12-01T14:55:00.000+1100"));

			expect(dispatched()).toHaveLength(1);
			expect(logger.debug).toHaveBeenCalledWith(
				"Ignored an edit: the bot already handled a mention in this comment",
				expect.anything(),
			);
		});

		it("doesn't trigger again when a comment that mentioned the bot is edited", async () => {
			const { deliver, dispatched } = await setup();

			await deliver(v2MentionBot);
			await deliver(edit(v2MentionBot, `[~accountid:${BOT_ID}] hello, typo fixed`, "2026-12-01T14:53:00.000+1100"));

			expect(dispatched()).toHaveLength(1);
			expect(dispatched()[0]?.id).toBe("10207");
		});

		it("answers once when the edit webhook arrives before the comment's own", async () => {
			const { deliver, dispatched, logger } = await setup();

			await deliver(edit(v2MentionBot, `[~accountid:${BOT_ID}] hello, edited`, "2026-12-01T14:52:40.000+1100"));
			await deliver(v2MentionBot);

			expect(dispatched()).toHaveLength(1);
			expect(dispatched()[0]?.id).toMatch(/^10207:edit:/);
			expect(logger.debug).toHaveBeenCalledWith(
				"Ignored a comment: the bot already handled its mention through an edit",
				expect.anything(),
			);
		});

		it("answers once when both webhooks arrive at the same time", async () => {
			const { deliver, dispatched } = await setup();

			await Promise.all([
				deliver(v2MentionBot),
				deliver(edit(v2MentionBot, `[~accountid:${BOT_ID}] hello, edited`, "2026-12-01T14:52:40.000+1100")),
			]);

			expect(dispatched()).toHaveLength(1);
		});

		it("ignores an edit that doesn't mention the bot", async () => {
			const { deliver, dispatched, logger } = await setup();

			await deliver(edit(v2Plain, "just fixing a typo", "2026-12-01T14:54:00.000+1100"));

			expect(dispatched()).toHaveLength(0);
			expect(logger.debug).toHaveBeenCalledWith("Ignored an edit that doesn't mention the bot", expect.anything());
		});

		it("ignores edits by the bot itself, without calling Jira", async () => {
			const { deliver, dispatched, urls } = await setup();
			const before = urls().length;

			await deliver({ ...v2ByBot, webhookEvent: "comment_updated" });
			await deliver({
				...ADD_MENTION,
				comment: { ...ADD_MENTION.comment, updateAuthor: { ...ADD_MENTION.comment.author, accountId: BOT_ID } },
			});

			expect(dispatched()).toHaveLength(0);
			expect(urls().length).toBe(before);
		});

		it("ignores edits when processEdits is off, without calling Jira", async () => {
			const { deliver, dispatched, urls } = await setup({ processEdits: false });
			const before = urls().length;

			await deliver(ADD_MENTION);

			expect(dispatched()).toHaveLength(0);
			expect(urls().length).toBe(before);
		});

		it("ignores deleted comments", async () => {
			const { deliver, dispatched } = await setup();

			await deliver({ ...v2MentionBot, webhookEvent: "comment_deleted" });

			expect(dispatched()).toHaveLength(0);
		});

		it.each([
			["an empty string", ""],
			["whitespace", "  \n "],
			["empty markdown", { markdown: "\n\n" }],
		])("sends a placeholder instead of %s, which Jira would reject", async (_label, content) => {
			const { adapter, logger } = await setup();
			const sent: unknown[] = [];
			const realFetch = globalThis.fetch;
			vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				if (init?.method === "POST" || init?.method === "PUT") {
					sent.push(JSON.parse(String(init.body)).body);
					return Response.json({ id: "1", author: {}, body: {}, created: "", updated: "" });
				}
				return realFetch(input, init);
			});

			await adapter.postMessage("jira:KAN-10", content as never);
			await adapter.editMessage("jira:KAN-10", "1", content as never);

			const placeholder = { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "..." }] }] };
			expect(sent).toEqual([placeholder, placeholder]);
			expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("Jira can't store an empty comment"));
		});

		it("preserves mention syntax in a raw reply", async () => {
			const { adapter } = await setup();
			const sent = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) =>
				Response.json({ id: "1" }));
			vi.stubGlobal("fetch", sent);

			await adapter.postMessage("jira:KAN-10", { raw: "<@123>" });

			const body = JSON.parse(String(sent.mock.calls[0]?.[1]?.body)).body;
			expect(body.content).toEqual([{ type: "paragraph", content: [{ type: "text", text: "<@123>" }] }]);
		});

		it("sends real content unchanged", async () => {
			const { adapter } = await setup();
			const sent: unknown[] = [];
			vi.stubGlobal("fetch", async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				sent.push(JSON.parse(String(init?.body)).body);
				return Response.json({ id: "1", author: {}, body: {}, created: "", updated: "" });
			});

			await adapter.postMessage("jira:KAN-10", "hello");

			expect(JSON.stringify(sent[0])).toContain('"text":"hello"');
			expect(JSON.stringify(sent[0])).not.toContain('"..."');
		});

		it("edits streamed updates and deletes a newly posted comment without an ownership GET", async () => {
			const { adapter, urls } = await setup({ streaming: true });
			const before = urls().length;
			const threadId = "jira:KAN-10";
			const { id } = await adapter.postMessage(threadId, "...");
			for (const update of ["first", "first and second", "complete"]) {
				await adapter.editMessage(threadId, id, update);
			}
			await adapter.deleteMessage(threadId, id);

			const path = `${API}/issue/KAN-10/comment`;
			expect(urls().slice(before)).toEqual([
				`POST ${path}`, `PUT ${path}/${id}`, `PUT ${path}/${id}`,
				`PUT ${path}/${id}`, `DELETE ${path}/${id}`,
			]);
		});

		it("rejects edits and deletions of someone else's comment", async () => {
			const { adapter, deliver, urls } = await setup();
			await deliver(v2MentionBot);
			const before = urls().length;
			const id = v2MentionBot.comment.id;
			await expect(adapter.editMessage("jira:KAN-10", id, "updated")).rejects.toThrow("bot's own comments");
			await expect(adapter.deleteMessage("jira:KAN-10", id)).rejects.toThrow("bot's own comments");
			const get = `GET ${API}/issue/KAN-10/comment/${id}`;
			expect(urls().slice(before)).toEqual([get, get]);
		});

		it("checks ownership after restart and resolves the real comment ID for edits", async () => {
			const { adapter, deliver, urls } = await setup();
			await deliver(v2ByBot);
			const before = urls().length;
			const id = v2ByBot.comment.id;
			await adapter.editMessage("jira:KAN-10", `${id}:edit:1764561263401`, "updated");
			const path = `${API}/issue/KAN-10/comment/${id}`;
			expect(urls().slice(before)).toEqual([`GET ${path}`, `PUT ${path}`]);
		});
	});

	describe("operations without initialization", () => {
		const adapter = new JiraAdapter({ site: "s", email: "e", apiToken: "t" });

		it("postMessage throws", async () => {
			await expect(adapter.postMessage("jira:PROJ-1", "hi")).rejects.toThrow("not initialized");
		});

		it("editMessage throws", async () => {
			await expect(adapter.editMessage("jira:PROJ-1", "1", "hi")).rejects.toThrow("not initialized");
		});

		it("deleteMessage throws", async () => {
			await expect(adapter.deleteMessage("jira:PROJ-1", "1")).rejects.toThrow("not initialized");
		});

		it("fetchMessages throws", async () => {
			await expect(adapter.fetchMessages("jira:PROJ-1")).rejects.toThrow("not initialized");
		});

		it("fetchThread throws", async () => {
			await expect(adapter.fetchThread("jira:PROJ-1")).rejects.toThrow("not initialized");
		});
	});
});
