import { AuthenticationError, ValidationError } from "@chat-adapter/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { credentialFromConfig, resolveCredential } from "../src/credentials.js";

describe("credentialFromConfig", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("uses a configured string", () => {
		expect(credentialFromConfig("token", "JIRA_API_TOKEN")).toBe("token");
	});

	it("uses a configured function as is", () => {
		const resolver = () => "token";
		expect(credentialFromConfig(resolver, "JIRA_API_TOKEN")).toBe(resolver);
	});

	it("falls back to the environment variable, read on every call", async () => {
		vi.stubEnv("JIRA_API_TOKEN", "first");
		const credential = credentialFromConfig(undefined, "JIRA_API_TOKEN");
		expect(typeof credential).toBe("function");
		await expect(resolveCredential(credential!, "apiToken")).resolves.toBe("first");

		vi.stubEnv("JIRA_API_TOKEN", "rotated");
		await expect(resolveCredential(credential!, "apiToken")).resolves.toBe("rotated");
	});

	it("names the environment variable when it's unset after startup", async () => {
		vi.stubEnv("JIRA_API_TOKEN", "set-at-startup");
		const credential = credentialFromConfig(undefined, "JIRA_API_TOKEN");
		vi.stubEnv("JIRA_API_TOKEN", "");

		const error = await resolveCredential(credential!, "apiToken").catch((e) => e);

		expect(error.message).toBe("apiToken is empty: JIRA_API_TOKEN is empty or no longer set.");
		expect(error.message).not.toContain("resolver function");
	});

	it("still describes a configured function as a resolver", async () => {
		await expect(resolveCredential(() => "", "apiToken")).rejects.toThrow(
			"apiToken is empty: its resolver function returned an empty string.",
		);
	});

	it("treats an empty config string as not set", () => {
		vi.stubEnv("JIRA_API_TOKEN", "from-env");
		expect(typeof credentialFromConfig("", "JIRA_API_TOKEN")).toBe("function");
	});

	it("returns undefined when nothing is set", () => {
		vi.stubEnv("JIRA_API_TOKEN", "");
		expect(credentialFromConfig(undefined, "JIRA_API_TOKEN")).toBeUndefined();
	});
});

describe("resolveCredential", () => {
	it("returns a string as is", async () => {
		await expect(resolveCredential("token", "apiToken")).resolves.toBe("token");
	});

	it("calls a sync function", async () => {
		await expect(resolveCredential(() => "token", "apiToken")).resolves.toBe("token");
	});

	it("awaits an async function", async () => {
		await expect(resolveCredential(async () => "token", "apiToken")).resolves.toBe("token");
	});

	it("calls the function every time, without caching", async () => {
		const resolver = vi.fn().mockReturnValueOnce("one").mockReturnValueOnce("two");
		await expect(resolveCredential(resolver, "apiToken")).resolves.toBe("one");
		await expect(resolveCredential(resolver, "apiToken")).resolves.toBe("two");
		expect(resolver).toHaveBeenCalledTimes(2);
	});

	it("reports a provider failure without exposing its diagnostics", async () => {
		const cause = new Error("synthetic-provider-secret");
		const error = await resolveCredential(async () => {
			throw cause;
		}, "apiToken").catch((e) => e);

		expect(error).toBeInstanceOf(AuthenticationError);
		expect(error.message).toContain("Could not get apiToken");
		expect(error.message).not.toContain(cause.message);
		expect(error.cause).toBeUndefined();
	});

	it.each([
		["an empty string", ""],
		["whitespace", "   "],
	])("rejects %s", async (_label, value) => {
		await expect(resolveCredential(value, "apiToken")).rejects.toThrow(ValidationError);
		await expect(resolveCredential(() => value, "apiToken")).rejects.toThrow("apiToken is empty");
	});

	it.each([undefined, null, 42, Buffer.from("synthetic-buffer-secret")])("reports the expected type for an invalid result", async (value) => {
		await expect(
			resolveCredential(() => value as unknown as string, "email"),
		).rejects.toMatchObject({
			name: "ValidationError",
			message: "The email credential must be a non-empty string.",
		});
	});
});
