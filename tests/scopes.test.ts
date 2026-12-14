import { describe, expect, it } from "vitest";
import {
	ALL_GRANULAR_SCOPES,
	CLASSIC_SCOPES,
	ENDPOINT_SCOPES,
	REQUIRED_GRANULAR_SCOPES,
	granularScopesFor,
	scopesForOperation,
} from "../src/scopes.js";

describe("scopes", () => {
	it("needs only the three classic scopes that worked on the dev site", () => {
		expect(CLASSIC_SCOPES).toEqual(["read:jira-user", "read:jira-work", "write:jira-work"]);
	});

	it("lists the minimum granular scopes to receive comments, reply and stream", () => {
		expect(REQUIRED_GRANULAR_SCOPES).toEqual([
			"read:application-role:jira",
			"read:avatar:jira",
			"read:comment.property:jira",
			"read:comment:jira",
			"read:group:jira",
			"read:permission:jira",
			"read:project-role:jira",
			"read:project:jira",
			"read:user:jira",
			"write:comment:jira",
		]);
	});

	it("needs nothing extra for thread history", () => {
		expect(granularScopesFor(["history"])).toEqual(REQUIRED_GRANULAR_SCOPES);
	});

	it("adds the delete scopes for deleting replies", () => {
		expect(granularScopesFor(["delete"])).toEqual(
			[...REQUIRED_GRANULAR_SCOPES, "delete:comment.property:jira", "delete:comment:jira"].sort(),
		);
	});

	it("includes every required scope in the full set", () => {
		for (const scope of REQUIRED_GRANULAR_SCOPES) expect(ALL_GRANULAR_SCOPES).toContain(scope);
		expect(ALL_GRANULAR_SCOPES.length).toBe(27);
	});

	it("doesn't need any delete or write scope other than for comments", () => {
		expect(REQUIRED_GRANULAR_SCOPES.filter((s) => /^(write|delete):/.test(s))).toEqual(["write:comment:jira"]);
	});

	it.each([
		["GET /myself", "GET /myself"],
		["GET /mypermissions", "GET /mypermissions"],
		["POST /issue/KAN-1/comment", "POST /issue/{key}/comment"],
		["GET /issue/KAN-1/comment", "GET /issue/{key}/comment"],
		["GET /issue/KAN-1/comment/10020", "GET /issue/{key}/comment/{id}"],
		["PUT /issue/KAN-1/comment/10020", "PUT /issue/{key}/comment/{id}"],
		["DELETE /issue/KAN-1/comment/10020", "DELETE /issue/{key}/comment/{id}"],
		["GET /issue/KAN-1", "GET /issue/{key}"],
		["GET /search/jql", "GET /search/jql"],
		["GET /search/jql?jql=project%3DKAN", "GET /search/jql"],
		["GET /project/KAN", "GET /project/{key}"],
	])("matches the operation %s", (operation, endpoint) => {
		expect(scopesForOperation(operation)?.endpoint).toBe(endpoint);
	});

	it.each(["GET /dashboard", "POST /issue/KAN-1", "GET /issue/KAN-1/comment/1/extra"])(
		"doesn't match %s",
		(operation) => {
			expect(scopesForOperation(operation)).toBeUndefined();
		},
	);

	it("covers every method the client calls", async () => {
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(new URL("../src/jira-client.ts", import.meta.url), "utf8");
		// Paths can be a literal or a helper such as commentPath(), so count the calls.
		const calls = [...source.matchAll(/this\.request(?:<[^>]*>)?\(\s*"(GET|POST|PUT|DELETE)",/g)];
		expect(calls.length).toBe(ENDPOINT_SCOPES.length);
	});
});
