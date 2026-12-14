#!/usr/bin/env node
// Checks an API token's scopes against every Jira endpoint the adapter calls.
//
// Usage (builds first, reads .env.test):
//   pnpm check:scopes
//
// Needs JIRA_SITE (or JIRA_CLOUD_ID or JIRA_API_BASE_URL), JIRA_EMAIL,
// JIRA_API_TOKEN, JIRA_TEST_PROJECT and JIRA_TEST_ISSUE_KEY. It posts one
// comment on the test issue, edits it, then deletes it.
//
// Each endpoint is reported as OK, MISSING SCOPE (with the scopes it needs)
// or another error. It exits with code 1 if a required endpoint fails.

import {
	FEATURE_LABELS,
	JiraClient,
	MissingScopeError,
	REQUIRED_GRANULAR_SCOPES,
	resolveApiBaseUrl,
	scopesForOperation,
} from "../dist/index.js";

const env = process.env;
const missing = [
	...(env.JIRA_SITE || env.JIRA_CLOUD_ID || env.JIRA_API_BASE_URL ? [] : ["JIRA_SITE"]),
	...["JIRA_EMAIL", "JIRA_API_TOKEN", "JIRA_TEST_PROJECT", "JIRA_TEST_ISSUE_KEY"].filter((n) => !env[n]),
];
if (missing.length > 0) {
	console.error(`Missing in .env.test: ${missing.join(", ")}`);
	process.exit(2);
}

const issue = env.JIRA_TEST_ISSUE_KEY;
const project = env.JIRA_TEST_PROJECT;
const baseUrl = await resolveApiBaseUrl({
	site: env.JIRA_SITE,
	cloudId: env.JIRA_CLOUD_ID,
	apiBaseUrl: env.JIRA_API_BASE_URL,
});
const client = new JiraClient({ baseUrl, email: env.JIRA_EMAIL, apiToken: env.JIRA_API_TOKEN });
const doc = (text) => ({ version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

console.log(`Checking token scopes against ${baseUrl}, on ${issue}\n`);

const results = [];
async function check(operation, call) {
	const endpoint = scopesForOperation(operation);
	try {
		const value = await call();
		results.push({ operation, endpoint, status: "OK" });
		return value;
	} catch (error) {
		const status = error instanceof MissingScopeError ? "MISSING SCOPE" : "ERROR";
		results.push({ operation, endpoint, status, error });
		return undefined;
	}
}

await check("GET /myself", () => client.getCurrentUser());
const projectPermissions = await check("GET /mypermissions", () =>
	client.getMyPermissions(["EDIT_OWN_COMMENTS", "EDIT_ALL_COMMENTS", "DELETE_OWN_COMMENTS", "DELETE_ALL_COMMENTS"], { projectKey: project }),
);
if (projectPermissions) {
	const granted = (key) => projectPermissions.permissions?.[key]?.havePermission === true;
	if (!granted("EDIT_OWN_COMMENTS") && !granted("EDIT_ALL_COMMENTS")) {
		console.warn(`Edit permission unconfirmed in ${project}. Grant Edit own comments for edits and incremental streaming.`);
	}
	if (!granted("DELETE_OWN_COMMENTS") && !granted("DELETE_ALL_COMMENTS")) {
		console.warn(`Delete permission unconfirmed in ${project}. Grant Delete own comments to delete the bot's replies.`);
	}
}
const created = await check(`POST /issue/${issue}/comment`, () =>
	client.addComment(issue, doc(`[scope check] ${new Date().toISOString()}`)),
);
const id = created?.id;
if (id) {
	await check(`GET /issue/${issue}/comment/${id}`, () => client.getComment(issue, id));
	await check(`PUT /issue/${issue}/comment/${id}`, () => client.updateComment(issue, id, doc("[scope check] edited")));
}
await check(`GET /issue/${issue}/comment`, () => client.listComments(issue, { maxResults: 1 }));
await check(`GET /issue/${issue}`, () => client.getIssue(issue));
await check("GET /search/jql", () => client.search(`project = "${project}"`, { maxResults: 1 }));
await check(`GET /project/${project}`, () => client.getProject(project));
if (id) {
	await check(`DELETE /issue/${issue}/comment/${id}`, () => client.deleteComment(issue, id));
}

for (const feature of Object.keys(FEATURE_LABELS)) {
	const rows = results.filter((r) => r.endpoint?.feature === feature);
	if (rows.length === 0) continue;
	console.log(`${FEATURE_LABELS[feature]}${feature === "required" ? " (required)" : " (optional)"}`);
	for (const r of rows) {
		console.log(`  ${r.status.padEnd(13)} ${r.endpoint.endpoint.padEnd(34)} ${r.endpoint.usedFor}`);
		if (r.status === "MISSING SCOPE") console.log(`                needs: ${r.endpoint.granular.join(", ")}`);
		if (r.status === "ERROR") console.log(`                ${r.error?.message ?? r.error}`);
	}
	console.log("");
}

if (!id) {
	console.log("Couldn't create a comment, so the comment read, edit and delete checks didn't run.\n");
}
if (id && !results.some((r) => r.operation.startsWith("DELETE") && r.status === "OK")) {
	console.log(`The test comment ${id} on ${issue} couldn't be deleted. Delete it by hand.\n`);
}

const requiredFailed = results.filter((r) => r.endpoint?.feature === "required" && r.status !== "OK");
if (requiredFailed.length > 0 || !id) {
	console.log(`FAIL: the token can't do what the adapter needs. Minimum granular scopes:\n  ${REQUIRED_GRANULAR_SCOPES.join("\n  ")}`);
	process.exit(1);
}
console.log("PASS: the token covers everything the adapter needs.");
