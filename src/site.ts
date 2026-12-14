import { NetworkError, ValidationError } from "@chat-adapter/shared";

const ADAPTER_NAME = "jira";

/** Path appended to every base URL to reach Jira's REST API v3. */
export const REST_API_PATH = "/rest/api/3";

/** Atlassian API gateway for production Jira Cloud sites. */
export const PRODUCTION_GATEWAY = "https://api.atlassian.com";

const CLOUD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const GATEWAY_HOST = /^api(?:\.[a-z0-9-]+)?\.atlassian\.com$/i;
const GATEWAY_PATH = /^\/ex\/jira\/([^/]+)\/?$/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Where the adapter sends API calls. Resolve it with {@link resolveApiBaseUrl}.
 */
export interface ApiLocationOptions {
	/**
	 * The Jira site, in any of these forms:
	 * - a subdomain: `mycompany` (for `mycompany.atlassian.net`)
	 * - a hostname: `mycompany.atlassian.net`
	 * - a URL: `https://mycompany.atlassian.net`, including a URL copied from
	 *   the browser (only the origin is used)
	 * - an API gateway URL: `https://api.atlassian.com/ex/jira/<cloudId>`
	 */
	site?: string;

	/**
	 * The site's cloud ID. When set, the adapter skips looking it up.
	 */
	cloudId?: string;

	/**
	 * Overrides the API address completely, for example to call a site URL
	 * directly or to use a proxy. `/rest/api/3` is added to it.
	 */
	apiBaseUrl?: string;
}

type FetchFn = typeof fetch;

function invalid(message: string): never {
	throw new ValidationError(ADAPTER_NAME, message);
}

function checkProtocol(url: URL, what: string): void {
	if (url.protocol === "https:") return;
	if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) return;
	invalid(`${what} must use https: got "${url.href}".`);
}

function parseUrl(value: string, what: string): URL {
	try {
		return new URL(value);
	} catch {
		return invalid(`${what} is not a valid URL: "${value}".`);
	}
}

function trimTrailingSlashes(value: string): string {
	return value.replace(/\/+$/, "");
}

/**
 * Turns any accepted form of `site` into a URL.
 *
 * Subdomains become `https://<subdomain>.atlassian.net`. A hostname gets
 * `https://`. A full URL is kept, so a gateway URL keeps its path.
 *
 * @throws ValidationError if `site` is empty or not a valid site.
 */
export function parseSite(site: string): URL {
	const value = site.trim();
	if (!value) invalid("site is empty.");

	let url: URL;
	if (HAS_SCHEME.test(value)) {
		url = parseUrl(value, "site");
	} else if (SUBDOMAIN.test(value)) {
		url = parseUrl(`https://${value}.atlassian.net`, "site");
	} else if (value.includes(".") && !/\s/.test(value)) {
		url = parseUrl(`https://${value}`, "site");
	} else {
		return invalid(
			`site must be a subdomain (mycompany), a hostname (mycompany.atlassian.net) or a URL: got "${site}".`,
		);
	}

	checkProtocol(url, "site");
	return url;
}

/**
 * Returns the cloud ID if `url` is an Atlassian API gateway URL for Jira,
 * such as `https://api.atlassian.com/ex/jira/<cloudId>`.
 *
 * @throws ValidationError if it is a gateway URL with an invalid cloud ID.
 */
export function cloudIdFromGatewayUrl(url: URL): string | undefined {
	if (!GATEWAY_HOST.test(url.hostname)) return undefined;
	const match = url.pathname.match(GATEWAY_PATH);
	if (!match) return undefined;
	return validateCloudId(match[1]);
}

/**
 * @throws ValidationError if `cloudId` is not a UUID.
 */
export function validateCloudId(cloudId: string): string {
	const value = cloudId.trim();
	if (!CLOUD_ID.test(value)) {
		invalid(`cloudId must be a UUID: got "${cloudId}".`);
	}
	return value.toLowerCase();
}

/**
 * The gateway base URL for a cloud ID: `<gateway>/ex/jira/<cloudId>`.
 */
export function gatewayBaseUrl(
	cloudId: string,
	gateway: string = PRODUCTION_GATEWAY,
): string {
	return `${gateway}/ex/jira/${validateCloudId(cloudId)}`;
}

/**
 * Cleans up an explicit `apiBaseUrl`: removes trailing slashes, and a
 * trailing `/rest/api/3` if it was included.
 *
 * @throws ValidationError if it is not an https URL, or has a query or hash.
 */
export function normaliseApiBaseUrl(apiBaseUrl: string): string {
	const url = parseUrl(apiBaseUrl.trim(), "apiBaseUrl");
	checkProtocol(url, "apiBaseUrl");
	if (url.search || url.hash) {
		invalid(`apiBaseUrl must not have a query or hash: got "${apiBaseUrl}".`);
	}
	const path = trimTrailingSlashes(url.pathname).replace(/\/rest\/api\/3$/i, "");
	return `${url.origin}${trimTrailingSlashes(path)}`;
}

/**
 * Looks up a site's cloud ID from its public `/_edge/tenant_info` endpoint.
 * The endpoint needs no credentials.
 *
 * @throws NetworkError if the request fails.
 * @throws ValidationError if the site doesn't return a cloud ID.
 */
export async function lookupCloudId(
	siteUrl: URL,
	fetchFn: FetchFn = fetch,
): Promise<string> {
	const endpoint = `${siteUrl.origin}/_edge/tenant_info`;
	const hint = "Check the site, or set cloudId (JIRA_CLOUD_ID).";

	let response: Response;
	try {
		response = await fetchFn(endpoint, {
			headers: { Accept: "application/json" },
		});
	} catch (error) {
		throw new NetworkError(
			ADAPTER_NAME,
			`Could not reach ${endpoint} to look up the cloud ID. ${hint}`,
			error instanceof Error ? error : undefined,
		);
	}

	if (!response.ok) {
		invalid(
			`Looking up the cloud ID at ${endpoint} failed with HTTP ${response.status}. ${hint}`,
		);
	}

	const body = (await response.json().catch(() => null)) as {
		cloudId?: unknown;
	} | null;
	if (typeof body?.cloudId !== "string") {
		invalid(`${endpoint} did not return a cloud ID. ${hint}`);
	}
	return validateCloudId(body.cloudId);
}

/**
 * Works out the base URL for API calls, without `/rest/api/3`.
 *
 * In order of precedence:
 * 1. `apiBaseUrl`, used as given.
 * 2. `site` as an API gateway URL, used as given.
 * 3. `cloudId`, through the gateway.
 * 4. `site`: looks up its cloud ID, then uses the gateway.
 *
 * Calls go through the API gateway by default, because scoped API tokens
 * only work there. Classic API tokens work there too.
 *
 * @throws ValidationError if nothing usable is configured.
 */
export async function resolveApiBaseUrl(
	options: ApiLocationOptions,
	fetchFn: FetchFn = fetch,
): Promise<string> {
	if (options.apiBaseUrl?.trim()) {
		return normaliseApiBaseUrl(options.apiBaseUrl);
	}

	const siteUrl = options.site?.trim() ? parseSite(options.site) : undefined;

	if (siteUrl) {
		const cloudIdInSite = cloudIdFromGatewayUrl(siteUrl);
		if (cloudIdInSite) {
			return gatewayBaseUrl(cloudIdInSite, siteUrl.origin);
		}
	}

	if (options.cloudId?.trim()) {
		return gatewayBaseUrl(options.cloudId);
	}

	if (!siteUrl) {
		return invalid(
			"Set site (JIRA_SITE), cloudId (JIRA_CLOUD_ID) or apiBaseUrl (JIRA_API_BASE_URL).",
		);
	}

	return gatewayBaseUrl(await lookupCloudId(siteUrl, fetchFn));
}
