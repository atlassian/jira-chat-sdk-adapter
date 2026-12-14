import { describe, expect, it } from "vitest";
import {
	channelIdFromThreadId,
	decodeThreadId,
	encodeThreadId,
	projectKeyFromChannelId,
} from "../src/thread-id.js";

describe("thread-id", () => {
	it("encodes with jira prefix", () => {
		expect(encodeThreadId({ issueKey: "PROJ-42" })).toBe("jira:PROJ-42");
	});

	it("roundtrips encode/decode", () => {
		const data = { issueKey: "PROJ-42" };
		expect(decodeThreadId(encodeThreadId(data))).toEqual(data);
	});

	it("roundtrips visibility with punctuation and rejects malformed audience suffixes", () => {
		const data = { issueKey: "PROJ-42", visibility: { type: "group", value: "Ops: US / EU" } };
		const threadId = encodeThreadId(data);
		expect(decodeThreadId(threadId)).toEqual(data);
		expect(channelIdFromThreadId(threadId)).not.toBe("jira:PROJ");
		expect(projectKeyFromChannelId(channelIdFromThreadId(threadId))).toBe("PROJ");
		for (const suffix of ["", "broken", "bnVsbA", "e30"]) {
			expect(() => decodeThreadId("jira:PROJ-42:" + suffix)).toThrow();
		}
	});

	it("handles multi-character project keys", () => {
		const data = { issueKey: "MYPROJECT-1001" };
		expect(decodeThreadId(encodeThreadId(data))).toEqual(data);
	});

	it("handles project keys with underscores", () => {
		const data = { issueKey: "MY_PROJ-1" };
		expect(decodeThreadId(encodeThreadId(data))).toEqual(data);
	});

	it("throws on missing prefix", () => {
		expect(() => decodeThreadId("github:PROJ-42")).toThrow(
			"Invalid Jira thread ID",
		);
	});

	it("throws on invalid issue key format", () => {
		expect(() => decodeThreadId("jira:invalid")).toThrow(
			"Invalid Jira thread ID",
		);
	});

	it("throws on lowercase project key", () => {
		expect(() => decodeThreadId("jira:proj-42")).toThrow(
			"Invalid Jira thread ID",
		);
	});

	describe("channelIdFromThreadId", () => {
		it("extracts project key", () => {
			expect(channelIdFromThreadId("jira:PROJ-42")).toBe("jira:PROJ");
		});

		it("same channel for different issues in same project", () => {
			expect(channelIdFromThreadId("jira:ENG-1")).toBe(
				channelIdFromThreadId("jira:ENG-999"),
			);
		});

		it("different channel for different projects", () => {
			expect(channelIdFromThreadId("jira:ENG-1")).not.toBe(
				channelIdFromThreadId("jira:OPS-1"),
			);
		});
	});

	describe("projectKeyFromChannelId", () => {
		it("extracts project key", () => {
			expect(projectKeyFromChannelId("jira:PROJ")).toBe("PROJ");
		});

		it("throws on invalid prefix", () => {
			expect(() => projectKeyFromChannelId("gitlab:PROJ")).toThrow(
				"Invalid Jira channel ID",
			);
		});

		it.each([
			["an empty key", "jira:"],
			["a lowercase key", "jira:proj"],
			["an issue key", "jira:PROJ-1"],
			["JQL", 'jira:PROJ" OR project = "SECRET'],
			["a space", "jira:PROJ X"],
		])("refuses %s, because the key goes into JQL", (_, channelId) => {
			expect(() => projectKeyFromChannelId(channelId)).toThrow("Invalid Jira channel ID");
		});
	});
});
