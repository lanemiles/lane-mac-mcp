/**
 * Black-box tests: run the CLI (and the MCP server over stdio) as child
 * processes against a synthetic chat.db + AddressBook fixture. No real data.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import path from "node:path";
import { buildFixtures, LONG_TEXT, type FixtureEnv } from "./fixture.ts";

const execFileP = promisify(execFile);
const ROOT = path.join(import.meta.dirname, "..");
const SERVER = path.join(ROOT, "server.ts");
const FIXDIR = path.join(import.meta.dirname, ".fixtures");

let env: NodeJS.ProcessEnv;

before(() => {
  const fix: FixtureEnv = buildFixtures(FIXDIR);
  env = { ...process.env, ...fix };
});

async function cli(...args: string[]): Promise<any> {
  const { stdout } = await execFileP("node", [SERVER, ...args], { env });
  return JSON.parse(stdout);
}

// ---------------- chats ----------------

test("chats: resolves names, previews, ordering, awaitingReply", async () => {
  const { chats } = await cli("chats");
  assert.equal(chats.length, 3);
  // sorted by recency of last non-tapback message: Alex (5h) > Martha (1d) > Ski Trip (3d)
  assert.deepEqual(chats.map((c: any) => c.name), ["Alex Chen", "Martha Miles", "Ski Trip"]);

  const [alex, martha, ski] = chats;
  // email-resolved contact via Sources/<id>/ AddressBook, case-insensitive
  assert.equal(alex.awaitingReply, true, "unreplied incoming thread must be awaitingReply");
  // preview of an attributedBody-only message (0x81 uint16 length path), truncated to 120 chars
  assert.ok(LONG_TEXT.startsWith(alex.lastMessage.text) || alex.lastMessage.text.startsWith("The quarterly report"));

  // tapback (ROWID 5) must NOT be the preview; last real message is from me
  assert.equal(martha.lastMessage.text, "Wouldn't miss it");
  assert.equal(martha.lastMessage.from, "me");
  assert.equal(martha.awaitingReply, false);
  // phone-resolved contact from "+1 (555) 123-4567" matching handle +15551234567
  assert.equal(martha.name, "Martha Miles");

  assert.equal(ski.name, "Ski Trip");
  assert.equal(ski.isGroup, true);
  assert.equal(ski.participants.length, 3);
  // unknown handle degrades to the raw number
  assert.ok(ski.participants.some((p: any) => p.name === "+15559876543"));
});

test("chats: --search filters by group name and by participant name", async () => {
  const bySki = await cli("chats", "--search", "ski");
  assert.deepEqual(bySki.chats.map((c: any) => c.name), ["Ski Trip"]);

  const byMartha = await cli("chats", "--search", "martha");
  const names = byMartha.chats.map((c: any) => c.name).sort();
  assert.deepEqual(names, ["Martha Miles", "Ski Trip"]); // she is in both
});

test("chats: --awaiting-reply-only", async () => {
  const { chats } = await cli("chats", "--awaiting-reply-only");
  assert.deepEqual(chats.map((c: any) => c.name), ["Alex Chen"]);
});

// ---------------- read ----------------

test("read: by identifier — chronological, decodes attributedBody, hides tapbacks", async () => {
  const out = await cli("read", "+15551234567");
  assert.equal(out.chat.name, "Martha Miles");
  const texts = out.messages.map((m: any) => m.text);
  assert.deepEqual(texts, [
    "Happy new year from the distant past!", // seconds-era timestamp sorts oldest
    "Are you coming to dinner on Sunday?",
    "Yes! I'll bring dessert.",
    "Don't forget pizza night on Friday 🍕", // decoded from attributedBody
    "Wouldn't miss it",
  ]);
  // seconds-era row converted correctly
  assert.ok(out.messages[0].date.startsWith("2013-01-01"));
  assert.equal(out.messages[1].from, "Martha Miles");
  assert.equal(out.messages[2].from, "me");
});

test("read: --include-reactions includes the tapback with a label", async () => {
  const out = await cli("read", "1", "--include-reactions");
  const last = out.messages.at(-1);
  assert.equal(last.reaction, "loved");
});

test("read: fuzzy name works when unique", async () => {
  const unique = await cli("read", "ski");
  assert.equal(unique.chat.name, "Ski Trip");
  assert.equal(unique.messages.length, 5);
});

test("read: attachment-only message (U+FFFC text) shows placeholder, not ￼", async () => {
  const out = await cli("read", "ski");
  const placeholders = out.messages.filter((m: any) => m.text === "[attachment or unsupported content]");
  assert.equal(placeholders.length, 1);
  assert.ok(!out.messages.some((m: any) => m.text.includes("￼")));
});

test("read: ambiguous name returns candidates", async () => {
  const out = await cli("read", "martha"); // 1:1 chat + Ski Trip group both match
  assert.equal(out.ambiguous, true);
  assert.equal(out.candidates.length, 2);
  const ids = out.candidates.map((c: any) => c.id).sort();
  assert.deepEqual(ids, [1, 2]);
});

test("read: date range filters", async () => {
  const out = await cli("read", "1", "--start-date", "2012-01-01", "--end-date", "2014-01-01");
  assert.equal(out.messages.length, 1);
  assert.match(out.messages[0].text, /Happy new year/);
});

test("read: no match yields an error message", async () => {
  const out = await cli("read", "zzzz-nobody");
  assert.match(out.error, /no chat matched/);
});

// ---------------- search ----------------

test("search: LIKE over recent messages, chat + sender resolved", async () => {
  const out = await cli("search", "dinner");
  assert.equal(out.results.length, 1);
  const r = out.results[0];
  assert.equal(r.chat, "Martha Miles");
  assert.equal(r.from, "Martha Miles");
  assert.equal(r.matchedVia, "text");
  assert.ok(out.note.includes("30 days"), "default window note present");
});

test("search: default 30-day window excludes old rows; explicit dates reach them", async () => {
  const recent = await cli("search", "Happy new year");
  assert.equal(recent.results.length, 0);
  const old = await cli("search", "Happy new year", "--start-date", "2012-01-01", "--end-date", "2014-01-01");
  assert.equal(old.results.length, 1);
  assert.equal(old.results[0].from, "me");
});

test("search: deep decodes attributedBody-only messages", async () => {
  const shallow = await cli("search", "pizza night");
  assert.equal(shallow.results.length, 0, "not in message.text, so plain search misses it");
  const deep = await cli("search", "pizza night", "--deep");
  assert.equal(deep.results.length, 1);
  assert.equal(deep.results[0].matchedVia, "deep");
  assert.match(deep.results[0].text, /pizza night on Friday/);

  const long = await cli("search", "shenanigans", "--deep");
  assert.equal(long.results.length, 1, "long (uint16-length) attributedBody decodes too");
});

test("search: --from filters by contact name and by 'me'", async () => {
  const fromMartha = await cli("search", "dinner", "--from", "martha");
  assert.equal(fromMartha.results.length, 1);
  const fromMe = await cli("search", "dinner", "--from", "me");
  assert.equal(fromMe.results.length, 0);
  const nobody = await cli("search", "dinner", "--from", "unknown-person-xyz");
  assert.equal(nobody.results.length, 0);
  assert.match(nobody.note, /no sender matched/);
});

test("search: tapbacks are excluded", async () => {
  const out = await cli("search", "Loved");
  assert.equal(out.results.length, 0);
});

test("search: SQL injection attempts are inert", async () => {
  const out = await cli("search", "'; DROP TABLE message; --");
  assert.deepEqual(out.results, []);
  const still = await cli("chats");
  assert.equal(still.chats.length, 3, "database intact and readable");
});

// ---------------- doctor ----------------

test("doctor: passes against the fixture environment", async () => {
  const { stdout } = await execFileP("node", [SERVER, "doctor"], { env });
  assert.match(stdout, /PASS\s+node/);
  assert.match(stdout, /PASS\s+sqlite3/);
  assert.match(stdout, /PASS\s+chat\.db readable — 13 messages across 3 chats/);
  assert.match(stdout, /PASS\s+contacts: 2\/2/);
});

test("doctor: fails cleanly when chat.db is unreadable", async () => {
  const badEnv = { ...env, CHAT_DB_PATH: "/nonexistent/chat.db" };
  const res = await execFileP("node", [SERVER, "doctor"], { env: badEnv }).catch((e) => e);
  assert.equal(res.code, 1);
  assert.match(res.stdout, /FAIL\s+chat\.db not found/);
});

// ---------------- MCP over stdio ----------------

test("mcp: initialize, tools/list, tools/call over stdio", async () => {
  const child: ChildProcess = spawn("node", [SERVER], { env, stdio: ["pipe", "pipe", "inherit"] });
  try {
    const pending = new Map<number, (v: any) => void>();
    createInterface({ input: child.stdout! }).on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) pending.get(msg.id)!(msg);
      } catch { /* ignore non-JSON lines */ }
    });
    const request = (id: number, method: string, params?: any): Promise<any> =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timeout waiting for response ${id} (${method})`)), 15000);
        pending.set(id, (v) => { clearTimeout(t); resolve(v); });
        child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const init = await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-harness", version: "0.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "lane-mac-mcp");
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const list = await request(2, "tools/list", {});
    assert.deepEqual(
      list.result.tools.map((t: any) => t.name).sort(),
      ["list_chats", "read_chat", "search_messages"],
    );

    const call = await request(3, "tools/call", { name: "list_chats", arguments: { limit: 5 } });
    const payload = JSON.parse(call.result.content[0].text);
    assert.equal(payload.chats.length, 3);
    assert.equal(payload.chats[0].name, "Alex Chen");

    const read = await request(4, "tools/call", { name: "read_chat", arguments: { chat: 1, limit: 10 } });
    const readPayload = JSON.parse(read.result.content[0].text);
    assert.equal(readPayload.chat.name, "Martha Miles");
    assert.ok(readPayload.messages.length >= 5);
  } finally {
    child.kill();
  }
});
