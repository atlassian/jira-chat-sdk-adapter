import { AuthenticationError, ValidationError } from "@chat-adapter/shared";

const ADAPTER_NAME = "jira";

/**
 * A credential: a fixed string, or a function that returns it.
 *
 * The adapter calls a function once per operation (a post, an edit, a
 * webhook) and uses the result for every request in it. The result isn't
 * cached between operations, so a rotated token is picked up without a
 * restart. A `JiraClient` used on its own calls it for every request. It can
 * read from a secret manager, for example:
 *
 * ```ts
 * apiToken: async () => (await secrets.get("jira-bot-token")).value
 * ```
 */
export type CredentialResolver = string | (() => string | Promise<string>);

/** Resolvers that read an environment variable, mapped to its name, for error messages. */
const envResolvers = new WeakMap<() => string | Promise<string>, string>();

/**
 * Picks a credential from config, falling back to an environment variable.
 *
 * The environment variable is read each time the credential is resolved, not
 * once at startup.
 * Returns undefined when neither is set. An empty string counts as not set.
 */
export function credentialFromConfig(
	value: CredentialResolver | undefined,
	envName: string,
): CredentialResolver | undefined {
	if (typeof value === "function") return value;
	if (typeof value === "string" && value !== "") return value;
	if (process.env[envName]) {
		const fromEnv = () => process.env[envName] ?? "";
		envResolvers.set(fromEnv, envName);
		return fromEnv;
	}
	return undefined;
}

/**
 * Gets a credential's current value.
 *
 * @param name The config name, for error messages, e.g. "apiToken".
 * @throws AuthenticationError if the resolver function throws.
 * @throws ValidationError if the value is empty or not a string.
 */
export async function resolveCredential(
	credential: CredentialResolver,
	name: string,
): Promise<string> {
	let value: unknown;
	if (typeof credential === "function") {
		try {
			value = await credential();
		} catch {
			// Loggers may print the entire cause chain, including provider credentials.
			throw new AuthenticationError(ADAPTER_NAME, `Could not get ${name}: its resolver function failed.`);
		}
	} else {
		value = credential;
	}

	if (typeof value !== "string") {
		throw new ValidationError(ADAPTER_NAME, `The ${name} credential must be a non-empty string.`);
	}
	if (value.trim() === "") {
		const envName = typeof credential === "function" ? envResolvers.get(credential) : undefined;
		const source = envName
			? `${envName} is empty or no longer set`
			: `its ${typeof credential === "function" ? "resolver function returned" : "value is"} an empty string`;
		throw new ValidationError(ADAPTER_NAME, `${name} is empty: ${source}.`);
	}
	return value;
}
