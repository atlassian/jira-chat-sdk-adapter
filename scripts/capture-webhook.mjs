#!/usr/bin/env node
// Records real Jira admin webhooks as anonymised test fixtures.
//
// Usage:
//   node --env-file=.env scripts/capture-webhook.mjs [outDir]
//
// Point a Jira admin webhook (through a tunnel) at http://localhost:$PORT/,
// using the same secret as JIRA_WEBHOOK_SECRET. Each delivery with a valid
// signature is anonymised and written to outDir (default: tests/fixtures/real).
//
// Anonymisation replaces account IDs, emails, display names, avatars and the
// site hostname with stable placeholders, including inside comment bodies,
// for example [~accountid:...] mentions. The mapping is printed at startup and
// shutdown so you can tell which placeholder is the bot. Review every file
// before committing it.
//
// To re-run the anonymiser on files you already recorded (for example after
// this script learns to hide another field), use:
//   node scripts/capture-webhook.mjs --rescrub tests/fixtures/real/*.json
// Existing placeholders are kept as they are.

import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const rescrub = process.argv[2] === "--rescrub";
const secret = process.env.JIRA_WEBHOOK_SECRET;
if (!rescrub && !secret) {
	console.error("JIRA_WEBHOOK_SECRET is not set. Run with --env-file=.env.");
	process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
const outDir = resolve((!rescrub && process.argv[2]) || "tests/fixtures/real");

// Values that are already placeholders, so re-running is safe.
const PLACEHOLDER_ID = /^000000:account-\d+$/;
const PLACEHOLDER_NAME = /^User (\d+|x)$/;
// API gateway addresses contain the site's cloudId.
const GATEWAY = /https:\/\/api(\.[a-z]+)?\.atlassian\.com\/ex\/jira\/[0-9a-f-]{36}/g;

const accounts = new Map(); // real accountId -> placeholder index
const names = new Map(); // real display name -> placeholder index
const hosts = new Set();
let counter = 0;

function verify(raw, header) {
	if (!header?.startsWith("sha256=")) return false;
	const expected = createHmac("sha256", secret).update(raw).digest("hex");
	const given = header.slice("sha256=".length);
	return (
		expected.length === given.length &&
		timingSafeEqual(Buffer.from(expected), Buffer.from(given))
	);
}

function addAccount(id) {
	if (PLACEHOLDER_ID.test(id) || accounts.has(id)) return;
	accounts.set(id, accounts.size + 1);
}

function collect(node) {
	if (typeof node === "string") {
		// Mentions in v2 wiki-markup bodies: [~accountid:<id>]
		for (const m of node.matchAll(/\[~accountid:([^\]]+)\]/g)) addAccount(m[1]);
		return;
	}
	if (Array.isArray(node)) return node.forEach(collect);
	if (!node || typeof node !== "object") return;
	// Mentions in ADF bodies: { type: "mention", attrs: { id, text } }
	if (node.type === "mention" && typeof node.attrs?.id === "string") {
		addAccount(node.attrs.id);
		if (typeof node.attrs.text === "string") node.attrs.text = "@mention";
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === "accountId" && typeof value === "string") addAccount(value);
		if (
			key === "displayName" &&
			typeof value === "string" &&
			!PLACEHOLDER_NAME.test(value) &&
			!names.has(value)
		) {
			names.set(value, names.size + 1);
		}
		if (key === "self" && typeof value === "string") {
			try {
				hosts.add(new URL(value).host);
			} catch {}
		}
		collect(value);
	}
}

function escape(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function anonymise(payload) {
	collect(payload);
	let text = JSON.stringify(payload);
	// Longest first, so one value that contains another is replaced whole.
	const byLength = (a, b) => b[0].length - a[0].length;
	for (const [id, n] of [...accounts].sort(byLength)) {
		const placeholder = `000000:account-${n}`;
		text = text.replace(new RegExp(escape(id), "g"), placeholder);
		// Also the URL-encoded form used in links, e.g. user?accountId=712020%3A…
		text = text.replace(
			new RegExp(escape(encodeURIComponent(id)), "g"),
			encodeURIComponent(placeholder),
		);
	}
	text = text.replace(GATEWAY, "https://example.atlassian.net");
	for (const host of hosts) {
		if (host === "example.atlassian.net") continue;
		text = text.replace(new RegExp(escape(host), "g"), "example.atlassian.net");
	}
	const data = JSON.parse(text);
	scrub(data);
	// The project name is free text chosen by the site owner.
	const project = data?.issue?.fields?.project;
	if (project && typeof project.name === "string") project.name = "Test Project";
	return data;
}

function scrub(node) {
	if (Array.isArray(node)) return node.forEach(scrub);
	if (!node || typeof node !== "object") return;
	// Work out this object's placeholder number before renaming anything.
	const n = typeof node.displayName === "string" ? names.get(node.displayName) : undefined;
	if (n !== undefined) node.displayName = `User ${n}`;
	if (typeof node.emailAddress === "string") {
		node.emailAddress = `user${n ?? "x"}@example.com`;
	}
	if ("avatarUrls" in node) node.avatarUrls = {};
	if (typeof node.timeZone === "string") node.timeZone = "Etc/UTC";
	// A user's link must match its (already replaced) accountId.
	if (typeof node.accountId === "string" && typeof node.self === "string") {
		node.self = node.self.replace(
			/accountId=[^&"]+/,
			`accountId=${encodeURIComponent(node.accountId)}`,
		);
	}
	for (const value of Object.values(node)) scrub(value);
}

function bodyKind(payload) {
	const body = payload?.comment?.body;
	if (typeof body === "string") return "string";
	if (body && typeof body === "object") return "adf";
	return "nobody";
}

if (rescrub) {
	const files = process.argv.slice(3);
	if (files.length === 0) {
		console.error("Usage: node scripts/capture-webhook.mjs --rescrub <file.json>...");
		process.exit(1);
	}
	for (const file of files) {
		const data = anonymise(JSON.parse(readFileSync(file, "utf8")));
		writeFileSync(file, `${JSON.stringify(data, null, "\t")}\n`);
		console.log(`[rescrubbed] ${file}`);
	}
	process.exit(0);
}

mkdirSync(outDir, { recursive: true });

const server = createServer((req, res) => {
	if (req.method !== "POST") {
		res.writeHead(200).end("capture-webhook is running\n");
		return;
	}
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", () => {
		const raw = Buffer.concat(chunks).toString("utf8");
		if (!verify(raw, req.headers["x-hub-signature"])) {
			console.log("[reject] bad or missing signature");
			res.writeHead(401).end();
			return;
		}
		let payload;
		try {
			payload = JSON.parse(raw);
		} catch {
			console.log("[reject] body is not JSON");
			res.writeHead(400).end();
			return;
		}
		counter += 1;
		const event = payload.webhookEvent ?? "unknown";
		const file = join(
			outDir,
			`${event}-${bodyKind(payload)}-${String(counter).padStart(2, "0")}.json`,
		);
		writeFileSync(file, `${JSON.stringify(anonymise(payload), null, "\t")}\n`);
		console.log(`[saved] ${file}`);
		res.writeHead(200).end();
	});
});

function printMapping() {
	console.log("\nAccount placeholders (real IDs are not saved):");
	for (const [, n] of accounts) console.log(`  000000:account-${n}`);
	console.log("Tip: the bot is whichever placeholder posted the bot's replies.");
}

process.on("SIGINT", () => {
	printMapping();
	process.exit(0);
});

server.listen(port, () => {
	console.log(`Capturing signed webhooks on http://localhost:${port}/`);
	console.log(`Saving anonymised fixtures to ${outDir}`);
});
