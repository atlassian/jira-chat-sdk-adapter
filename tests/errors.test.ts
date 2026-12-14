import {
	AdapterError,
	AdapterRateLimitError,
	AuthenticationError,
	NetworkError,
	PermissionError,
	ResourceNotFoundError,
} from "@chat-adapter/shared";
import { describe, expect, it } from "vitest";
import {
	BotIdentityError,
	CLASSIC_SCOPES,
	MissingScopeError,
	SCOPES_DOCS_URL,
	handleJiraError,
	jiraErrorDetails,
} from "../src/errors.js";

function thrown(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	throw new Error("expected a throw");
}

describe("handleJiraError", () => {
	it("maps a 401 to AuthenticationError", () => {
		const error = thrown(() => handleJiraError({ statusCode: 401, message: "Client must be authenticated" }, "GET /myself"));
		expect(error).toBeInstanceOf(AuthenticationError);
		expect(error).not.toBeInstanceOf(MissingScopeError);
		expect((error as Error).message).toContain("Client must be authenticated");
	});

	it("maps a 401 'scope does not match' to MissingScopeError", () => {
		const error = thrown(() =>
			handleJiraError({ statusCode: 401, message: "Unauthorized; scope does not match" }, "POST /issue/KAN-1/comment"),
		) as MissingScopeError;

		expect(error).toBeInstanceOf(MissingScopeError);
		expect(error.operation).toBe("POST /issue/KAN-1/comment");
		expect(error.message).toContain("POST /issue/KAN-1/comment");
		expect(error.message).toContain("Unauthorized; scope does not match");
		expect(error.message).toContain("classic scope write:jira-work");
		expect(error.message).toContain("write:comment:jira");
		expect(error.requiredScopes?.classic).toEqual(["write:jira-work"]);
		expect(error.requiredScopes?.granular).toContain("write:comment:jira");
		for (const scope of CLASSIC_SCOPES) expect(error.message).toContain(scope);
	});

	it("links to the docs for an endpoint the adapter doesn't know", () => {
		const error = thrown(() =>
			handleJiraError({ statusCode: 401, message: "scope does not match" }, "GET /dashboard"),
		) as MissingScopeError;

		expect(error.message).toContain(SCOPES_DOCS_URL);
		expect(error.requiredScopes).toBeUndefined();
	});

	it("keeps MissingScopeError catchable as an AuthenticationError", () => {
		const error = thrown(() => handleJiraError({ statusCode: 401, message: "scope does not match" }, "GET /x"));
		expect(error).toBeInstanceOf(AuthenticationError);
		expect(error).toBeInstanceOf(AdapterError);
	});

	it.each([
		[403, PermissionError],
		[404, ResourceNotFoundError],
		[429, AdapterRateLimitError],
		[500, NetworkError],
	])("maps a %i to %o", (statusCode, type) => {
		expect(thrown(() => handleJiraError({ statusCode, message: "x" }, "GET /x"))).toBeInstanceOf(type);
	});

	it("passes Retry-After on a 429", () => {
		const error = thrown(() => handleJiraError({ statusCode: 429, retryAfter: 30 }, "GET /x")) as AdapterRateLimitError;
		expect(error.retryAfter).toBe(30);
	});

	it("wraps anything else in a NetworkError", () => {
		expect(thrown(() => handleJiraError("boom", "GET /x"))).toBeInstanceOf(NetworkError);
	});
});

describe("BotIdentityError", () => {
	it("keeps the original error as its cause", () => {
		const cause = new Error("401");
		const error = new BotIdentityError("could not identify", { cause });

		expect(error).toBeInstanceOf(AdapterError);
		expect(error.cause).toBe(cause);
		expect(error.code).toBe("BOT_IDENTITY");
		expect(error.adapter).toBe("jira");
		expect(error.name).toBe("BotIdentityError");
	});
});

describe("handleJiraError messages", () => {
	const message = (statusCode: number, jiraMessage: string | undefined, operation: string) =>
		(thrown(() => handleJiraError({ statusCode, message: jiraMessage }, operation)) as Error).message;

	it("keeps Jira's text and the call on a 404, with the permission hint", () => {
		const text = message(
			404,
			"Issue does not exist or you do not have permission to see it.",
			"POST /issue/KAN-2/comment",
		);
		expect(text).toContain("issue 'KAN-2' not found");
		expect(text).toContain("(POST /issue/KAN-2/comment)");
		expect(text).toContain('Jira: "Issue does not exist or you do not have permission to see it."');
		expect(text).toContain("Browse projects");
	});

	it.each([
		["GET /issue/KAN-1/comment/10020", "comment", "10020"],
		["PUT /issue/KAN-1/comment/10020", "comment", "10020"],
		["POST /issue/KAN-1/comment", "issue", "KAN-1"],
		["GET /issue/KAN-1", "issue", "KAN-1"],
		["GET /project/KAN", "project", "KAN"],
		["GET /search/jql", "resource", undefined],
	])("names what wasn't found for %s", (operation, type, id) => {
		const error = thrown(() => handleJiraError({ statusCode: 404 }, operation)) as ResourceNotFoundError;
		expect(error.resourceType).toBe(type);
		expect(error.resourceId).toBe(id);
	});

	it("adds a permission hint on a 403", () => {
		expect(message(403, "You do not have permission", "POST /issue/KAN-1/comment")).toMatch(
			/Permission denied.*\(POST \/issue\/KAN-1\/comment\)\. Jira: "You do not have permission"\. Check the bot account's permissions/,
		);
	});

	it("adds a credentials hint on a 401", () => {
		expect(message(401, "Client must be authenticated", "GET /myself")).toContain(
			"Check the email and API token",
		);
	});

	it.each([["PUT", "Edit own comments"], ["DELETE", "Delete own comments"]])(
		"names the project permission for a denied %s on the bot's comment", (method, permission) => {
			expect(message(403, "Forbidden", `${method} /issue/KAN-1/comment/24`)).toContain(permission);
		},
	);

	it("keeps Jira's text on other errors", () => {
		expect(message(500, "Internal server error", "GET /myself")).toContain(
			'Jira API error (HTTP 500) (GET /myself). Jira: "Internal server error".',
		);
	});

	it("leaves out the Jira part when Jira sent no text", () => {
		expect(message(404, undefined, "GET /issue/KAN-1")).not.toContain("Jira:");
		expect(message(404, "  ", "GET /issue/KAN-1")).not.toContain("Jira:");
	});

	it("doesn't repeat the call or Jira's text in a MissingScopeError", () => {
		const text = message(401, "Unauthorized; scope does not match", "GET /myself");
		expect(text.split("GET /myself")).toHaveLength(2);
		expect(text.split("scope does not match")).toHaveLength(2);
	});

	it("attaches the details as error.jira", () => {
		const error = thrown(() =>
			handleJiraError({ statusCode: 404, message: "Not here" }, "GET /issue/KAN-1"),
		);
		expect(jiraErrorDetails(error)).toEqual({
			operation: "GET /issue/KAN-1",
			statusCode: 404,
			jiraMessage: "Not here",
		});
	});

	it("attaches the details to a MissingScopeError too", () => {
		const error = thrown(() => handleJiraError({ statusCode: 401, message: "scope does not match" }, "GET /myself"));
		expect(jiraErrorDetails(error)?.statusCode).toBe(401);
	});

	it("returns no details for other errors", () => {
		expect(jiraErrorDetails(new Error("x"))).toBeUndefined();
		expect(jiraErrorDetails(undefined)).toBeUndefined();
	});
});
