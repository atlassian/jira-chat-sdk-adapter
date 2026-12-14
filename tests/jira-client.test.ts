import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterRateLimitError, ResourceNotFoundError, ValidationError } from "@chat-adapter/shared";
import { MissingScopeError, jiraErrorDetails } from "../src/errors.js";
import { JiraClient, jiraErrorText, parseRetryAfter } from "../src/jira-client.js";

const CLOUD_ID = "11111111-2222-4333-8444-555555555555";
const GATEWAY = `https://api.atlassian.com/ex/jira/${CLOUD_ID}`;

function mockFetch() {
	const fetchMock = vi.fn<typeof fetch>(
		async () =>
			new Response(JSON.stringify({ accountId: "bot", displayName: "Bot" }), {
				status: 200,
			}),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

describe("JiraClient", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("calls REST API v3 under the base URL", async () => {
		const fetchMock = mockFetch();
		const client = new JiraClient({ baseUrl: GATEWAY, email: "e", apiToken: "t" });

		await client.getCurrentUser();

		expect(fetchMock.mock.calls[0][0]).toBe(`${GATEWAY}/rest/api/3/myself`);
	});

	it("normalises the base URL", async () => {
		const fetchMock = mockFetch();
		const client = new JiraClient({
			baseUrl: `${GATEWAY}/rest/api/3/`,
			email: "e",
			apiToken: "t",
		});

		expect(client.baseUrl).toBe(GATEWAY);
		await client.getCurrentUser();
		expect(fetchMock.mock.calls[0][0]).toBe(`${GATEWAY}/rest/api/3/myself`);
	});

	it("can call a site URL directly", async () => {
		const fetchMock = mockFetch();
		const client = new JiraClient({
			baseUrl: "https://mycompany.atlassian.net",
			email: "e",
			apiToken: "t",
		});

		await client.getCurrentUser();

		expect(fetchMock.mock.calls[0][0]).toBe(
			"https://mycompany.atlassian.net/rest/api/3/myself",
		);
	});

	it("sends basic auth with the email and token", async () => {
		const fetchMock = mockFetch();
		const client = new JiraClient({
			baseUrl: GATEWAY,
			email: "bot@example.com",
			apiToken: "secret",
		});

		await client.getCurrentUser();

		const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe(
			`Basic ${Buffer.from("bot@example.com:secret").toString("base64")}`,
		);
	});

	it("asks for permissions by key, optionally for one project", async () => {
		const fetchMock = mockFetch();
		const client = new JiraClient({ baseUrl: GATEWAY, email: "e", apiToken: "t" });

		await client.getMyPermissions(["ADMINISTER", "BROWSE_PROJECTS"]);
		await client.getMyPermissions(["ADD_COMMENTS"], { projectKey: "KAN" });

		expect(fetchMock.mock.calls[0]?.[0]).toBe(`${GATEWAY}/rest/api/3/mypermissions?permissions=ADMINISTER,BROWSE_PROJECTS`);
		expect(fetchMock.mock.calls[1]?.[0]).toBe(
			`${GATEWAY}/rest/api/3/mypermissions?permissions=ADD_COMMENTS&projectKey=KAN`,
		);
	});

	describe("credential resolvers", () => {
		const authOf = (fetchMock: ReturnType<typeof mockFetch>, call: number) =>
			(fetchMock.mock.calls[call]?.[1]?.headers as Record<string, string>).Authorization;
		const basic = (email: string, token: string) =>
			`Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;

		it("calls the resolvers on every request, so a rotated token is used", async () => {
			const fetchMock = mockFetch();
			const apiToken = vi.fn().mockResolvedValueOnce("old-token").mockResolvedValueOnce("new-token");
			const client = new JiraClient({ baseUrl: GATEWAY, email: () => "bot@example.com", apiToken });

			await client.getCurrentUser();
			await client.getCurrentUser();

			expect(apiToken).toHaveBeenCalledTimes(2);
			expect(authOf(fetchMock, 0)).toBe(basic("bot@example.com", "old-token"));
			expect(authOf(fetchMock, 1)).toBe(basic("bot@example.com", "new-token"));
		});

		it("doesn't call Jira when a resolver fails", async () => {
			const fetchMock = mockFetch();
			const client = new JiraClient({
				baseUrl: GATEWAY,
				email: "e",
				apiToken: async () => {
					throw new Error("vault sealed");
				},
			});

			await expect(client.getCurrentUser()).rejects.toThrow("Could not get apiToken");
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("doesn't call Jira when a resolver returns nothing", async () => {
			const fetchMock = mockFetch();
			const client = new JiraClient({ baseUrl: GATEWAY, email: "e", apiToken: () => "" });

			await expect(client.getCurrentUser()).rejects.toThrow("apiToken is empty");
			expect(fetchMock).not.toHaveBeenCalled();
		});
	});

	it("reports a gateway scope failure as MissingScopeError naming the call", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>(async () =>
				Response.json({ code: 401, message: "Unauthorized; scope does not match" }, { status: 401 }),
			),
		);
		const client = new JiraClient({ baseUrl: GATEWAY, email: "e", apiToken: "t" });

		const error = await client.addComment("KAN-1", { version: 1, type: "doc", content: [] }).catch((e) => e);

		expect(error).toBeInstanceOf(MissingScopeError);
		expect(error.operation).toBe("POST /issue/KAN-1/comment");
	});

	it("rejects an invalid base URL", () => {
		expect(
			() => new JiraClient({ baseUrl: "mycompany", email: "e", apiToken: "t" }),
		).toThrow("not a valid URL");
	});
});

describe("JiraClient paths", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const client = () => new JiraClient({ baseUrl: GATEWAY, email: "e", apiToken: "t" });

	it.each([
		["deleteComment", (c: JiraClient, id: string) => c.deleteComment("KAN-1", id)],
		["updateComment", (c: JiraClient, id: string) => c.updateComment("KAN-1", id, { version: 1, type: "doc", content: [] })],
		["getComment", (c: JiraClient, id: string) => c.getComment("KAN-1", id)],
	])("%s refuses a comment ID that isn't numeric, without calling Jira", async (_, call) => {
		const fetchMock = mockFetch();
		for (const id of ["x/../..", "..", "10001/..", "10001?x=1", "", "10001 "]) {
			await expect(call(client(), id)).rejects.toBeInstanceOf(ValidationError);
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("keeps a numeric comment ID in the comment's path", async () => {
		const fetchMock = mockFetch();
		await client().deleteComment("KAN-1", "10001");

		expect(String(fetchMock.mock.calls[0][0])).toBe(`${GATEWAY}/rest/api/3/issue/KAN-1/comment/10001`);
	});

	it.each([".", "..", ""])("refuses %j as an issue or project key", async (key) => {
		const fetchMock = mockFetch();
		await expect(client().getIssue(key)).rejects.toBeInstanceOf(ValidationError);
		await expect(client().listComments(key)).rejects.toBeInstanceOf(ValidationError);
		await expect(client().addComment(key, { version: 1, type: "doc", content: [] })).rejects.toBeInstanceOf(ValidationError);
		await expect(client().getProject(key)).rejects.toBeInstanceOf(ValidationError);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("encodes a key with a slash, so it stays one segment", async () => {
		const fetchMock = mockFetch();
		await client().getProject("A/../B");

		expect(String(fetchMock.mock.calls[0][0])).toBe(`${GATEWAY}/rest/api/3/project/A%2F..%2FB`);
	});

	it("pages JQL search with nextPageToken, not startAt", async () => {
		const fetchMock = mockFetch();
		await client().search('project = "KAN"', { maxResults: 5 });
		await client().search('project = "KAN"', { maxResults: 5, nextPageToken: "tok/en=1" });

		const [first, second] = fetchMock.mock.calls.map(([input]) => new URL(String(input)));
		expect(first.pathname).toBe(`/ex/jira/${CLOUD_ID}/rest/api/3/search/jql`);
		expect(first.searchParams.get("jql")).toBe('project = "KAN"');
		expect(first.searchParams.has("startAt")).toBe(false);
		expect(first.searchParams.has("nextPageToken")).toBe(false);
		expect(second.searchParams.get("nextPageToken")).toBe("tok/en=1");
		expect(second.searchParams.get("maxResults")).toBe("5");
	});
});

describe("jiraErrorText", () => {
	it.each([
		[{ message: "Unauthorized; scope does not match" }, "Unauthorized; scope does not match"],
		[{ errorMessages: ["Issue does not exist or you do not have permission to see it."] }, "Issue does not exist or you do not have permission to see it."],
		[{ errorMessages: [], errors: { comment: "Comment body can not be empty!" } }, "comment: Comment body can not be empty!"],
		[{ errorMessages: ["A", "B"], errors: { f: "C" } }, "A; B; f: C"],
		[{ errorMessage: "Site temporarily unavailable" }, "Site temporarily unavailable"],
	])("reads %j", (body, expected) => {
		expect(jiraErrorText(body)).toBe(expected);
	});

	it.each([null, undefined, "text", {}, { errorMessages: [], errors: {} }, { message: "  " }])(
		"returns undefined for %j",
		(body) => {
			expect(jiraErrorText(body)).toBeUndefined();
		},
	);
});

describe("parseRetryAfter", () => {
	const now = Date.parse("2026-12-01T00:00:00Z");

	it.each([
		["30", 30],
		["1.5", 2],
		["0", 0],
		["Tue, 01 Dec 2026 00:00:45 GMT", 45],
		["Mon, 30 Nov 2026 23:59:00 GMT", 0],
	])("reads %j as %i seconds", (header, seconds) => {
		expect(parseRetryAfter(header, now)).toBe(seconds);
	});

	it.each([null, "", "soon"])("returns undefined for %j", (header) => {
		expect(parseRetryAfter(header, now)).toBeUndefined();
	});
});

describe("JiraClient errors", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("keeps Jira's message on a 404, and leaves the query out of the call", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>(async () =>
				Response.json(
					{ errorMessages: ["Issue does not exist or you do not have permission to see it."] },
					{ status: 404 },
				),
			),
		);
		const client = new JiraClient({ baseUrl: GATEWAY, email: "e", apiToken: "t" });

		const error = await client.getIssue("KAN-2").catch((e) => e);

		expect(error).toBeInstanceOf(ResourceNotFoundError);
		expect(error.message).toContain("do not have permission to see it");
		expect(jiraErrorDetails(error)?.operation).toBe("GET /issue/KAN-2");
	});

	it("passes Retry-After on a 429", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>(async () => new Response("{}", { status: 429, headers: { "Retry-After": "12" } })),
		);
		const client = new JiraClient({ baseUrl: GATEWAY, email: "e", apiToken: "t" });

		const error = await client.getCurrentUser().catch((e) => e);

		expect(error).toBeInstanceOf(AdapterRateLimitError);
		expect(error.retryAfter).toBe(12);
	});

	it("uses the HTTP status text when Jira sends no body", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>(async () => new Response("", { status: 503, statusText: "Service Unavailable" })),
		);
		const client = new JiraClient({ baseUrl: GATEWAY, email: "e", apiToken: "t" });

		const error = await client.getCurrentUser().catch((e) => e);

		expect(error.message).toContain('Jira: "Service Unavailable"');
	});
});
