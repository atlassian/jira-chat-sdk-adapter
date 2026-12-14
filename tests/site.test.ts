import { NetworkError, ValidationError } from "@chat-adapter/shared";
import { describe, expect, it, vi } from "vitest";
import {
	cloudIdFromGatewayUrl,
	gatewayBaseUrl,
	lookupCloudId,
	normaliseApiBaseUrl,
	parseSite,
	resolveApiBaseUrl,
	validateCloudId,
} from "../src/site.js";

const CLOUD_ID = "11111111-2222-4333-8444-555555555555";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

/** A fetch mock that must never be called. */
function noFetch() {
	return vi.fn<typeof fetch>(async () => {
		throw new Error("fetch should not be called");
	});
}

describe("parseSite", () => {
	it.each([
		["mycompany", "https://mycompany.atlassian.net/"],
		["my-company", "https://my-company.atlassian.net/"],
		["  mycompany  ", "https://mycompany.atlassian.net/"],
		["mycompany.atlassian.net", "https://mycompany.atlassian.net/"],
		["https://mycompany.atlassian.net", "https://mycompany.atlassian.net/"],
		["https://mycompany.atlassian.net/", "https://mycompany.atlassian.net/"],
		["https://mycompany.atlassian.net///", "https://mycompany.atlassian.net///"],
		["jira.mycompany.com", "https://jira.mycompany.com/"],
		["https://jira.mycompany.com", "https://jira.mycompany.com/"],
		["http://localhost:8080", "http://localhost:8080/"],
		["http://127.0.0.1:8080", "http://127.0.0.1:8080/"],
	])("accepts %j", (input, href) => {
		expect(parseSite(input).href).toBe(href);
	});

	it("keeps only the origin's host for a URL copied from the browser", () => {
		const url = parseSite(
			"https://mycompany.atlassian.net/jira/software/projects/KAN/boards/2?filter=",
		);
		expect(url.origin).toBe("https://mycompany.atlassian.net");
	});

	it("keeps the path of a gateway URL", () => {
		const url = parseSite(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
		expect(url.pathname).toBe(`/ex/jira/${CLOUD_ID}`);
	});

	it.each([
		["", "empty"],
		["   ", "empty"],
		["my company", "subdomain"],
		["-mycompany", "subdomain"],
		["mycompany-", "subdomain"],
		["http://mycompany.atlassian.net", "https"],
		["ftp://mycompany.atlassian.net", "https"],
		["https://", "not a valid URL"],
	])("rejects %j", (input, message) => {
		expect(() => parseSite(input)).toThrow(ValidationError);
		expect(() => parseSite(input)).toThrow(message);
	});
});

describe("validateCloudId", () => {
	it("accepts a UUID and lowercases it", () => {
		expect(validateCloudId(CLOUD_ID.toUpperCase())).toBe(CLOUD_ID);
	});

	it("trims spaces", () => {
		expect(validateCloudId(`  ${CLOUD_ID} `)).toBe(CLOUD_ID);
	});

	it.each(["", "not-a-uuid", `${CLOUD_ID}x`, "11111111222243338444555555555555"])(
		"rejects %j",
		(input) => {
			expect(() => validateCloudId(input)).toThrow(ValidationError);
		},
	);
});

describe("cloudIdFromGatewayUrl", () => {
	it("reads the cloud ID from a production gateway URL", () => {
		const url = new URL(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
		expect(cloudIdFromGatewayUrl(url)).toBe(CLOUD_ID);
	});

	it("reads the cloud ID from a gateway URL with a trailing slash", () => {
		const url = new URL(`https://api.atlassian.com/ex/jira/${CLOUD_ID}/`);
		expect(cloudIdFromGatewayUrl(url)).toBe(CLOUD_ID);
	});

	it("returns undefined for a site URL", () => {
		expect(
			cloudIdFromGatewayUrl(new URL("https://mycompany.atlassian.net")),
		).toBeUndefined();
	});

	it("returns undefined for a gateway URL for another product", () => {
		const url = new URL(`https://api.atlassian.com/ex/confluence/${CLOUD_ID}`);
		expect(cloudIdFromGatewayUrl(url)).toBeUndefined();
	});

	it("returns undefined for a look-alike host", () => {
		const url = new URL(`https://api.atlassian.com.evil.example/ex/jira/${CLOUD_ID}`);
		expect(cloudIdFromGatewayUrl(url)).toBeUndefined();
	});

	it("rejects a gateway URL with an invalid cloud ID", () => {
		const url = new URL("https://api.atlassian.com/ex/jira/not-a-uuid");
		expect(() => cloudIdFromGatewayUrl(url)).toThrow(ValidationError);
	});
});

describe("gatewayBaseUrl", () => {
	it("builds a production gateway URL by default", () => {
		expect(gatewayBaseUrl(CLOUD_ID)).toBe(
			`https://api.atlassian.com/ex/jira/${CLOUD_ID}`,
		);
	});

	it("uses the given gateway", () => {
		expect(gatewayBaseUrl(CLOUD_ID, "https://gateway.example.com")).toBe(
			`https://gateway.example.com/ex/jira/${CLOUD_ID}`,
		);
	});
});

describe("normaliseApiBaseUrl", () => {
	it.each([
		["https://mycompany.atlassian.net", "https://mycompany.atlassian.net"],
		["https://mycompany.atlassian.net/", "https://mycompany.atlassian.net"],
		["https://mycompany.atlassian.net/rest/api/3", "https://mycompany.atlassian.net"],
		["https://mycompany.atlassian.net/rest/api/3/", "https://mycompany.atlassian.net"],
		["https://proxy.example.com/jira//", "https://proxy.example.com/jira"],
		["https://proxy.example.com/jira/rest/api/3", "https://proxy.example.com/jira"],
		[` https://api.atlassian.com/ex/jira/${CLOUD_ID} `, `https://api.atlassian.com/ex/jira/${CLOUD_ID}`],
		["http://localhost:8080/", "http://localhost:8080"],
	])("turns %j into %j", (input, expected) => {
		expect(normaliseApiBaseUrl(input)).toBe(expected);
	});

	it.each([
		["mycompany.atlassian.net", "not a valid URL"],
		["http://mycompany.atlassian.net", "https"],
		["https://mycompany.atlassian.net?x=1", "query or hash"],
		["https://mycompany.atlassian.net#top", "query or hash"],
	])("rejects %j", (input, message) => {
		expect(() => normaliseApiBaseUrl(input)).toThrow(ValidationError);
		expect(() => normaliseApiBaseUrl(input)).toThrow(message);
	});
});

describe("lookupCloudId", () => {
	const site = new URL("https://mycompany.atlassian.net/jira/software");

	it("reads the cloud ID from the site's tenant_info endpoint", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse({ cloudId: CLOUD_ID }));

		await expect(lookupCloudId(site, fetchFn)).resolves.toBe(CLOUD_ID);
		expect(fetchFn).toHaveBeenCalledOnce();
		expect(fetchFn.mock.calls[0][0]).toBe(
			"https://mycompany.atlassian.net/_edge/tenant_info",
		);
	});

	it("sends no credentials", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse({ cloudId: CLOUD_ID }));
		await lookupCloudId(site, fetchFn);
		const headers = fetchFn.mock.calls[0][1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBeUndefined();
	});

	it("explains how to fix an HTTP error", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse({}, 404));
		const result = lookupCloudId(site, fetchFn);
		await expect(result).rejects.toThrow(ValidationError);
		await expect(lookupCloudId(site, fetchFn)).rejects.toThrow(
			/HTTP 404.*JIRA_CLOUD_ID/,
		);
	});

	it("rejects a response without a cloud ID", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse({ other: "x" }));
		await expect(lookupCloudId(site, fetchFn)).rejects.toThrow("did not return a cloud ID");
	});

	it("rejects a response that is not JSON", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => new Response("<html>"));
		await expect(lookupCloudId(site, fetchFn)).rejects.toThrow("did not return a cloud ID");
	});

	it("rejects an invalid cloud ID", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse({ cloudId: "nope" }));
		await expect(lookupCloudId(site, fetchFn)).rejects.toThrow("cloudId must be a UUID");
	});

	it("wraps network failures in a NetworkError", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => {
			throw new TypeError("fetch failed");
		});
		await expect(lookupCloudId(site, fetchFn)).rejects.toThrow(NetworkError);
	});
});

describe("resolveApiBaseUrl", () => {
	it("uses apiBaseUrl as given, ahead of everything else", async () => {
		const fetchFn = noFetch();
		await expect(
			resolveApiBaseUrl(
				{
					apiBaseUrl: "https://mycompany.atlassian.net/",
					site: "othersite",
					cloudId: CLOUD_ID,
				},
				fetchFn,
			),
		).resolves.toBe("https://mycompany.atlassian.net");
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("uses a gateway URL in site without a lookup", async () => {
		const fetchFn = noFetch();
		await expect(
			resolveApiBaseUrl(
				{ site: `https://api.atlassian.com/ex/jira/${CLOUD_ID}/` },
				fetchFn,
			),
		).resolves.toBe(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("uses cloudId without a lookup", async () => {
		const fetchFn = noFetch();
		await expect(
			resolveApiBaseUrl({ site: "mycompany", cloudId: CLOUD_ID }, fetchFn),
		).resolves.toBe(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("uses the production gateway for cloudId with any site", async () => {
		await expect(
			resolveApiBaseUrl({ site: "jira.mycompany.com", cloudId: CLOUD_ID }, noFetch()),
		).resolves.toBe(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
	});

	it("uses the production gateway for cloudId without a site", async () => {
		await expect(resolveApiBaseUrl({ cloudId: CLOUD_ID }, noFetch())).resolves.toBe(
			`https://api.atlassian.com/ex/jira/${CLOUD_ID}`,
		);
	});

	it("looks up the cloud ID for a production site", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse({ cloudId: CLOUD_ID }));
		await expect(resolveApiBaseUrl({ site: "mycompany" }, fetchFn)).resolves.toBe(
			`https://api.atlassian.com/ex/jira/${CLOUD_ID}`,
		);
		expect(fetchFn.mock.calls[0][0]).toBe(
			"https://mycompany.atlassian.net/_edge/tenant_info",
		);
	});

	it("looks up the cloud ID for a site on its own domain", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse({ cloudId: CLOUD_ID }));
		await expect(
			resolveApiBaseUrl({ site: "https://jira.mycompany.com/" }, fetchFn),
		).resolves.toBe(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
		expect(fetchFn.mock.calls[0][0]).toBe(
			"https://jira.mycompany.com/_edge/tenant_info",
		);
	});

	it("ignores blank values", async () => {
		await expect(
			resolveApiBaseUrl({ apiBaseUrl: "  ", site: "  ", cloudId: CLOUD_ID }, noFetch()),
		).resolves.toBe(`https://api.atlassian.com/ex/jira/${CLOUD_ID}`);
	});

	it("names every option when nothing is configured", async () => {
		const result = resolveApiBaseUrl({}, noFetch());
		await expect(result).rejects.toThrow(ValidationError);
		await expect(resolveApiBaseUrl({}, noFetch())).rejects.toThrow(
			/JIRA_SITE.*JIRA_CLOUD_ID.*JIRA_API_BASE_URL/,
		);
	});

	it("rejects an invalid cloudId", async () => {
		await expect(
			resolveApiBaseUrl({ site: "mycompany", cloudId: "nope" }, noFetch()),
		).rejects.toThrow("cloudId must be a UUID");
	});
});
