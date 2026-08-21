#!/usr/bin/env node
/**
 * lane-mac-mcp — read-only iMessage MCP server + CLI for macOS.
 *
 * Everything lives in this single file so it can be audited end-to-end.
 * READ-ONLY BY CONSTRUCTION: v1 contains no send code at all.
 *
 * All data access shells out to Apple's own sqlite3 binary with
 * `-json -readonly` against ~/Library/Messages/chat.db. Contact names come
 * from read-only queries against the AddressBook databases. No network, no
 * open ports — stdio JSON-RPC only (spawned by Claude Desktop), or one-shot
 * CLI runs (`chats`, `read`, `search`, `doctor`).
 *
 * Requires Full Disk Access for the host process (Terminal for CLI use,
 * Claude Desktop for MCP use). Run `node server.ts doctor` to check.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const execFileP = promisify(execFile);

// ---------------- configuration (env overrides exist for testing) ----------------
const HOME = homedir();
const CHAT_DB = process.env.CHAT_DB_PATH ?? path.join(HOME, "Library/Messages/chat.db");
const SQLITE = process.env.SQLITE_BIN ?? "/usr/bin/sqlite3";
const AB_DIR =
  process.env.ADDRESSBOOK_DIR ?? path.join(HOME, "Library/Application Support/AddressBook");
const DEEP_SCAN_CAP = 2000; // max attributedBody rows decoded per deep search
const VERSION = "0.1.0";

// ---------------- sqlite access (read-only, JSON output) ----------------
async function sq(db: string, sql: string): Promise<any[]> {
  const { stdout } = await execFileP(SQLITE, ["-json", "-readonly", db, sql], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = stdout.trim();
  return out ? JSON.parse(out) : [];
}

/** Escape a string into a SQL single-quoted literal ('' doubling). */
const lit = (s: string) => `'${String(s).replace(/'/g, "''")}'`;
/** Build a `LIKE '%…%' ESCAPE '\'` expression fragment for a user query. */
const likeExpr = (s: string) => `${lit("%" + s.replace(/([\\%_])/g, "\\$1") + "%")} ESCAPE '\\'`;
/** Validate a value as a bounded non-negative integer. */
function int(n: unknown, name: string, lo: number, hi: number): number {
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`invalid ${name}: ${n} (expected ${lo}..${hi})`);
  return v;
}

// ---------------- Apple timestamps ----------------
// message.date is nanoseconds since 2001-01-01 on modern macOS; very old rows
// stored seconds. Normalize both to nanoseconds inside SQL via ND.
const APPLE_EPOCH_S = 978307200; // 2001-01-01T00:00:00Z in unix seconds
const ND = "(CASE WHEN m.date > 100000000000 THEN m.date ELSE m.date * 1000000000 END)";
const nsToIso = (ns: number) => new Date(ns / 1e6 + APPLE_EPOCH_S * 1000).toISOString();
const msToNs = (ms: number) => Math.round((ms / 1000 - APPLE_EPOCH_S) * 1e9);
function parseDate(s: string, name: string): number {
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`invalid ${name}: "${s}" (use ISO 8601, e.g. 2026-08-01)`);
  return t;
}

// ---------------- tapbacks ----------------
const NOT_TAPBACK = "COALESCE(m.associated_message_type, 0) < 2000";
const TAPBACK_NAMES: Record<number, string> = {
  2000: "loved", 2001: "liked", 2002: "disliked", 2003: "laughed", 2004: "emphasized", 2005: "questioned",
};
const tapbackLabel = (amt: number) =>
  amt >= 3000 ? `removed ${TAPBACK_NAMES[amt - 1000] ?? "reaction"}` : TAPBACK_NAMES[amt] ?? `reaction (${amt})`;

// ---------------- attributedBody (typedstream) text extraction ----------------
/**
 * Message text often lives in the `attributedBody` typedstream blob rather than
 * `message.text`. Known heuristic: find "NSString", skip to the 0x2b ('+') type
 * marker (usually preceded by 01 94 84 01), then read the length byte —
 * 0x81 = uint16LE follows, 0x82 = uint32LE follows — then UTF-8 bytes.
 */
function decodeAttributedBody(hexStr: string | null | undefined): string | null {
  if (!hexStr) return null;
  try {
    const buf = Buffer.from(hexStr, "hex");
    const anchor = buf.indexOf(Buffer.from("NSString", "ascii"));
    if (anchor < 0) return null;
    let p = anchor + 8;
    const plus = buf.subarray(p, p + 12).indexOf(0x2b);
    if (plus < 0) return null;
    p += plus + 1;
    let len = buf[p]; p += 1;
    if (len === 0x81) { len = buf.readUInt16LE(p); p += 2; }
    else if (len === 0x82) { len = buf.readUInt32LE(p); p += 4; }
    const text = buf.subarray(p, p + len).toString("utf8");
    return text.length ? text : null;
  } catch {
    return null;
  }
}

/** Strip attachment placeholders (U+FFFC object replacement chars) and trim. */
const stripAttachmentChars = (s: string) => s.replace(/￼/g, "").trim();

/** Best-effort text of a message row (expects `text` and hex `ab` fields). */
function msgText(r: { text?: string | null; ab?: string | null }): string {
  if (typeof r.text === "string") {
    const t = stripAttachmentChars(r.text);
    if (t.length) return t; // keeps the caption when a message is attachment + caption
  }
  const decoded = decodeAttributedBody(r.ab);
  if (decoded) {
    const t = stripAttachmentChars(decoded);
    if (t.length) return t;
  }
  return "[attachment or unsupported content]";
}

// ---------------- contacts (AddressBook, read-only, degrade gracefully) ----------------
function contactDbPaths(): string[] {
  const found: string[] = [];
  const root = path.join(AB_DIR, "AddressBook-v22.abcddb");
  if (existsSync(root)) found.push(root);
  const sources = path.join(AB_DIR, "Sources");
  try {
    for (const entry of readdirSync(sources)) {
      const p = path.join(sources, entry, "AddressBook-v22.abcddb");
      if (existsSync(p)) found.push(p);
    }
  } catch { /* no Sources dir — fine */ }
  return found;
}

const normPhone = (s: string) => {
  const d = String(s).replace(/\D/g, "");
  return d.length >= 7 ? d.slice(-10) : d;
};

let contactsCache: Promise<Map<string, string>> | null = null;
function contacts(): Promise<Map<string, string>> {
  return (contactsCache ??= loadContacts());
}
async function loadContacts(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const db of contactDbPaths()) {
    try {
      const rows = await sq(
        db,
        `SELECT r.ZFIRSTNAME AS f, r.ZLASTNAME AS l, r.ZORGANIZATION AS o, p.ZFULLNUMBER AS v, 'p' AS k
           FROM ZABCDRECORD r JOIN ZABCDPHONENUMBER p ON p.ZOWNER = r.Z_PK
         UNION ALL
         SELECT r.ZFIRSTNAME, r.ZLASTNAME, r.ZORGANIZATION, e.ZADDRESS, 'e'
           FROM ZABCDRECORD r JOIN ZABCDEMAILADDRESS e ON e.ZOWNER = r.Z_PK`,
      );
      for (const r of rows) {
        const name = [r.f, r.l].filter(Boolean).join(" ").trim() || r.o;
        if (!name || !r.v) continue;
        const key = r.k === "e" ? String(r.v).toLowerCase() : normPhone(r.v);
        if (key && !map.has(key)) map.set(key, name);
      }
    } catch { /* unreadable AddressBook — degrade to raw handles */ }
  }
  return map;
}
async function resolveHandle(handle: string | null | undefined): Promise<string | null> {
  if (!handle) return null;
  const m = await contacts();
  return (handle.includes("@") ? m.get(handle.toLowerCase()) : m.get(normPhone(handle))) ?? handle;
}

// ---------------- chat index (shared by list/read/search) ----------------
interface ChatInfo {
  id: number;
  identifier: string;
  name: string;
  isGroup: boolean;
  participants: { handle: string; name: string }[];
  lastMessage: { date: string; from: string; text: string } | null;
  awaitingReply: boolean;
}

async function chatIndex(fetchN: number): Promise<ChatInfo[]> {
  const chats = await sq(
    CHAT_DB,
    `SELECT * FROM (
       SELECT c.ROWID AS id, c.chat_identifier AS ident, c.display_name AS dname, c.style AS style,
              (SELECT MAX(${ND}) FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID
                WHERE j.chat_id = c.ROWID AND ${NOT_TAPBACK}) AS last_ns
       FROM chat c
     ) WHERE last_ns IS NOT NULL ORDER BY last_ns DESC LIMIT ${int(fetchN, "limit", 1, 100000)}`,
  );
  if (!chats.length) return [];
  const ids = chats.map((c: any) => Number(c.id)).join(",");
  const parts = await sq(
    CHAT_DB,
    `SELECT chj.chat_id AS cid, h.id AS handle
       FROM chat_handle_join chj JOIN handle h ON h.ROWID = chj.handle_id
      WHERE chj.chat_id IN (${ids})`,
  );
  const lasts = await sq(
    CHAT_DB,
    `SELECT * FROM (
       SELECT j.chat_id AS cid, m.is_from_me AS fm, m.text AS text, hex(m.attributedBody) AS ab, ${ND} AS ns,
              ROW_NUMBER() OVER (PARTITION BY j.chat_id ORDER BY ${ND} DESC, m.ROWID DESC) AS rn
         FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID
        WHERE j.chat_id IN (${ids}) AND ${NOT_TAPBACK}
     ) WHERE rn = 1`,
  );
  const partsBy = new Map<number, string[]>();
  for (const p of parts) {
    if (!partsBy.has(p.cid)) partsBy.set(p.cid, []);
    partsBy.get(p.cid)!.push(p.handle);
  }
  const lastBy = new Map<number, any>(lasts.map((l: any) => [l.cid, l]));

  const out: ChatInfo[] = [];
  for (const c of chats) {
    const handles = partsBy.get(c.id) ?? [];
    const participants = [];
    for (const h of handles) participants.push({ handle: h, name: (await resolveHandle(h))! });
    const isGroup = c.style === 43;
    const name =
      (c.dname && String(c.dname).trim()) ||
      (participants.length
        ? participants.map((p) => p.name).join(", ")
        : String(c.ident ?? `chat ${c.id}`));
    const last = lastBy.get(c.id);
    let lastMessage: ChatInfo["lastMessage"] = null;
    if (last) {
      const from = last.fm ? "me" : (await resolveHandle(participants.length === 1 ? participants[0].handle : null)) ?? "them";
      lastMessage = { date: nsToIso(last.ns), from, text: msgText(last).slice(0, 120) };
    }
    out.push({
      id: c.id,
      identifier: String(c.ident ?? ""),
      name,
      isGroup,
      participants,
      lastMessage,
      awaitingReply: !!last && !last.fm,
    });
  }
  return out;
}

// ---------------- tool: list_chats ----------------
async function listChats(o: { limit?: number; search?: string; awaiting_reply_only?: boolean }) {
  const limit = int(o.limit ?? 20, "limit", 1, 500);
  const filtered = !!(o.search || o.awaiting_reply_only);
  let chats = await chatIndex(filtered ? 400 : limit);
  if (o.search) {
    const q = o.search.toLowerCase();
    const qd = q.replace(/\D/g, "");
    chats = chats.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.identifier.toLowerCase().includes(q) ||
        c.participants.some((p) => p.name.toLowerCase().includes(q) || p.handle.toLowerCase().includes(q)) ||
        (qd.length >= 7 && c.participants.some((p) => normPhone(p.handle).includes(qd.slice(-10)))),
    );
  }
  if (o.awaiting_reply_only) chats = chats.filter((c) => c.awaitingReply);
  return { chats: chats.slice(0, limit) };
}

// ---------------- tool: read_chat ----------------
async function resolveChat(spec: string): Promise<{ chat?: ChatInfo; candidates?: any[]; error?: string }> {
  const all = await chatIndex(1000);
  const s = String(spec).trim();
  if (/^\d+$/.test(s)) {
    const byId = all.find((c) => c.id === Number(s));
    if (byId) return { chat: byId };
  }
  const exact = all.filter((c) => c.identifier.toLowerCase() === s.toLowerCase());
  if (exact.length === 1) return { chat: exact[0] };
  const q = s.toLowerCase();
  const qd = q.replace(/\D/g, "");
  const hits = all.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      c.identifier.toLowerCase().includes(q) ||
      c.participants.some((p) => p.name.toLowerCase().includes(q)) ||
      (qd.length >= 7 && c.participants.some((p) => normPhone(p.handle) === qd.slice(-10))),
  );
  if (hits.length === 1) return { chat: hits[0] };
  if (hits.length === 0) return { error: `no chat matched "${spec}" — try list_chats to browse` };
  return {
    candidates: hits.slice(0, 10).map((c) => ({
      id: c.id,
      name: c.name,
      identifier: c.identifier,
      participants: c.participants.map((p) => p.name),
      lastMessageDate: c.lastMessage?.date ?? null,
    })),
  };
}

async function readChat(o: {
  chat: string | number;
  limit?: number;
  startDate?: string;
  endDate?: string;
  includeReactions?: boolean;
}) {
  const limit = int(o.limit ?? 50, "limit", 1, 1000);
  const res = await resolveChat(String(o.chat));
  if (res.error) return { error: res.error };
  if (res.candidates) return { ambiguous: true, candidates: res.candidates, hint: "call read_chat again with the id" };
  const chat = res.chat!;
  let where = `j.chat_id = ${chat.id}`;
  if (o.startDate) where += ` AND ${ND} >= ${msToNs(parseDate(o.startDate, "startDate"))}`;
  if (o.endDate) where += ` AND ${ND} <= ${msToNs(parseDate(o.endDate, "endDate"))}`;
  if (!o.includeReactions) where += ` AND ${NOT_TAPBACK}`;
  const rows = await sq(
    CHAT_DB,
    `SELECT m.ROWID AS id, ${ND} AS ns, m.is_from_me AS fm, m.text AS text, hex(m.attributedBody) AS ab,
            COALESCE(m.associated_message_type, 0) AS amt, h.id AS handle
       FROM message m
       JOIN chat_message_join j ON j.message_id = m.ROWID
       LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE ${where}
      ORDER BY ns DESC LIMIT ${limit}`,
  );
  rows.reverse(); // chronological
  const messages = [];
  for (const r of rows) {
    const from = r.fm ? "me" : (await resolveHandle(r.handle)) ?? "unknown";
    const m: any = { date: nsToIso(r.ns), from, text: msgText(r) };
    if (r.amt >= 2000) m.reaction = tapbackLabel(r.amt);
    messages.push(m);
  }
  return {
    chat: { id: chat.id, name: chat.name, identifier: chat.identifier, participants: chat.participants },
    messages,
  };
}

// ---------------- tool: search_messages ----------------
async function searchMessages(o: {
  query: string;
  startDate?: string;
  endDate?: string;
  from?: string;
  deep?: boolean;
  limit?: number;
}) {
  if (!o.query || !String(o.query).trim()) throw new Error("query is required");
  const limit = int(o.limit ?? 50, "limit", 1, 500);
  const startMs = o.startDate ? parseDate(o.startDate, "startDate") : Date.now() - 30 * 86400_000;
  const endMs = o.endDate ? parseDate(o.endDate, "endDate") : null;

  let fromFilter = "";
  let fromNote: string | undefined;
  if (o.from) {
    if (o.from.toLowerCase() === "me") fromFilter = " AND m.is_from_me = 1";
    else {
      const q = o.from.toLowerCase();
      const qd = q.replace(/\D/g, "");
      const handles = await sq(CHAT_DB, "SELECT h.ROWID AS rid, h.id AS hid FROM handle h");
      const matched: number[] = [];
      for (const h of handles) {
        const nm = ((await resolveHandle(h.hid)) ?? "").toLowerCase();
        if (
          nm.includes(q) ||
          String(h.hid).toLowerCase().includes(q) ||
          (qd.length >= 7 && normPhone(h.hid) === qd.slice(-10))
        )
          matched.push(h.rid);
      }
      if (!matched.length) return { results: [], note: `no sender matched from="${o.from}"` };
      fromFilter = ` AND m.is_from_me = 0 AND m.handle_id IN (${matched.join(",")})`;
      fromNote = `matched ${matched.length} handle(s) for "${o.from}"`;
    }
  }

  const range = ` AND ${ND} >= ${msToNs(startMs)}` + (endMs ? ` AND ${ND} <= ${msToNs(endMs)}` : "");
  const sel = `SELECT m.ROWID AS id, j.chat_id AS cid, ${ND} AS ns, m.is_from_me AS fm, h.id AS handle,
                      m.text AS text, hex(m.attributedBody) AS ab`;
  const base = `FROM message m
                JOIN chat_message_join j ON j.message_id = m.ROWID
                LEFT JOIN handle h ON h.ROWID = m.handle_id
               WHERE ${NOT_TAPBACK}${range}${fromFilter}`;

  const rows = await sq(CHAT_DB, `${sel} ${base} AND m.text LIKE ${likeExpr(o.query)} ORDER BY ns DESC LIMIT ${limit}`);
  for (const r of rows) r.via = "text";

  let deepNote: string | undefined;
  if (o.deep) {
    const cand = await sq(
      CHAT_DB,
      `${sel} ${base} AND (m.text IS NULL OR m.text = '') AND m.attributedBody IS NOT NULL
       ORDER BY ns DESC LIMIT ${DEEP_SCAN_CAP}`,
    );
    if (cand.length === DEEP_SCAN_CAP)
      deepNote = `deep scan hit its cap of ${DEEP_SCAN_CAP} rows — narrow the date range for full coverage`;
    const q = o.query.toLowerCase();
    for (const r of cand) {
      const t = decodeAttributedBody(r.ab);
      if (t && t.toLowerCase().includes(q)) { r.via = "deep"; rows.push(r); }
    }
  }

  const seen = new Set<number>();
  const merged = rows
    .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
    .sort((a, b) => b.ns - a.ns)
    .slice(0, limit);

  const chatNames = new Map((await chatIndex(1000)).map((c) => [c.id, c.name]));
  const results = [];
  for (const r of merged) {
    results.push({
      date: nsToIso(r.ns),
      chat: chatNames.get(r.cid) ?? `chat ${r.cid}`,
      chatId: r.cid,
      from: r.fm ? "me" : (await resolveHandle(r.handle)) ?? "unknown",
      text: msgText(r),
      matchedVia: r.via,
    });
  }
  const out: any = { results };
  if (fromNote) out.fromNote = fromNote;
  if (deepNote) out.deepNote = deepNote;
  if (!o.startDate) out.note = "searched the last 30 days by default — pass startDate/endDate to search older history";
  return out;
}

// ---------------- doctor ----------------
async function doctor(): Promise<boolean> {
  let ok = true;
  const report = (status: "PASS" | "WARN" | "FAIL", msg: string) => {
    if (status === "FAIL") ok = false;
    console.log(`${status}  ${msg}`);
  };

  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj > 22 || (maj === 22 && min >= 18)) report("PASS", `node ${process.versions.node} (>= 22.18, native type-stripping)`);
  else report("FAIL", `node ${process.versions.node} — need >= 22.18 to run TypeScript directly`);

  try {
    const { stdout } = await execFileP(SQLITE, ["--version"]);
    report("PASS", `sqlite3 at ${SQLITE} (${stdout.trim().split(" ")[0]})`);
  } catch {
    report("FAIL", `sqlite3 not runnable at ${SQLITE} — set SQLITE_BIN or install Xcode command line tools`);
  }

  if (!existsSync(CHAT_DB)) {
    report("FAIL", `chat.db not found at ${CHAT_DB} — is this macOS with Messages set up? (or set CHAT_DB_PATH)`);
  } else {
    try {
      const [r] = await sq(CHAT_DB, "SELECT (SELECT COUNT(*) FROM message) AS m, (SELECT COUNT(*) FROM chat) AS c");
      report("PASS", `chat.db readable — ${r.m} messages across ${r.c} chats (counts only, no content read)`);
    } catch {
      report(
        "FAIL",
        `chat.db exists but is not readable. Grant Full Disk Access to the process running this server: ` +
          `System Settings → Privacy & Security → Full Disk Access → enable Terminal (for CLI) or Claude (for MCP), then restart it.`,
      );
    }
  }

  const dbs = contactDbPaths();
  if (!dbs.length) report("WARN", `no AddressBook databases under ${AB_DIR} — chats will show raw numbers/emails`);
  else {
    let readable = 0, records = 0;
    for (const db of dbs) {
      try {
        const [r] = await sq(db, "SELECT COUNT(*) AS n FROM ZABCDRECORD");
        readable++; records += r.n;
      } catch { /* skip unreadable source */ }
    }
    if (readable) report("PASS", `contacts: ${readable}/${dbs.length} AddressBook database(s) readable, ${records} records`);
    else report("WARN", `found ${dbs.length} AddressBook database(s) but none readable — names will degrade to raw handles`);
  }
  return ok;
}

// ---------------- MCP server ----------------
const toolResult = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });
const wrap = (fn: (a: any) => Promise<unknown>) => async (args: any) => {
  try {
    return toolResult(await fn(args));
  } catch (e: any) {
    return { content: [{ type: "text" as const, text: `Error: ${e?.message ?? e}` }], isError: true };
  }
};

async function runMcp() {
  const server = new McpServer({ name: "lane-mac-mcp", version: VERSION });
  server.registerTool(
    "list_chats",
    {
      title: "List iMessage chats",
      description:
        "List recent iMessage conversations with resolved contact names, participants, a preview of the " +
        "last message, and an awaitingReply flag (last message is incoming and not a tapback). Read-only.",
      inputSchema: {
        limit: z.number().int().min(1).max(500).default(20).describe("max chats to return"),
        search: z.string().optional().describe("filter by chat name, participant name, phone, or email"),
        awaiting_reply_only: z.boolean().default(false).describe("only chats whose last message is incoming"),
      },
    },
    wrap(listChats),
  );
  server.registerTool(
    "read_chat",
    {
      title: "Read an iMessage chat",
      description:
        "Read messages from one conversation, oldest to newest within the returned window. `chat` accepts a " +
        "chat id (from list_chats), a chat_identifier (phone/email/group id), or a fuzzy contact/group name; " +
        "ambiguous names return candidates instead. Tapback reactions are excluded unless includeReactions. Read-only.",
      inputSchema: {
        chat: z.union([z.string(), z.number()]).describe("chat id, chat_identifier, or fuzzy contact/group name"),
        limit: z.number().int().min(1).max(1000).default(50).describe("max messages (most recent N in range)"),
        startDate: z.string().optional().describe("ISO 8601 lower bound, e.g. 2026-07-01"),
        endDate: z.string().optional().describe("ISO 8601 upper bound"),
        includeReactions: z.boolean().default(false).describe("include tapback reactions"),
      },
    },
    wrap(readChat),
  );
  server.registerTool(
    "search_messages",
    {
      title: "Search iMessage history",
      description:
        "Search message text across all chats (SQL LIKE, case-insensitive). Defaults to the last 30 days; pass " +
        "startDate/endDate to reach older history. `deep: true` additionally decodes rich-text-only messages " +
        "(attributedBody) in range — slower, bounded. `from` filters by sender ('me', a contact name, phone, or email). Read-only.",
      inputSchema: {
        query: z.string().min(1).describe("text to search for"),
        startDate: z.string().optional().describe("ISO 8601; default = 30 days ago"),
        endDate: z.string().optional().describe("ISO 8601; default = now"),
        from: z.string().optional().describe("'me', or a contact name / phone / email"),
        deep: z.boolean().default(false).describe("also decode attributedBody-only messages in range"),
        limit: z.number().int().min(1).max(500).default(50).describe("max results"),
      },
    },
    wrap(searchMessages),
  );
  await server.connect(new StdioServerTransport());
}

// ---------------- CLI ----------------
const USAGE = `lane-mac-mcp v${VERSION} — read-only iMessage access (MCP server + CLI)

Usage:
  node server.ts                     start the MCP server on stdio (Claude Desktop does this)
  node server.ts chats  [--limit N] [--search TEXT] [--awaiting-reply-only]
  node server.ts read   <chat> [--limit N] [--start-date ISO] [--end-date ISO] [--include-reactions]
  node server.ts search <query> [--start-date ISO] [--end-date ISO] [--from WHO] [--deep] [--limit N]
  node server.ts doctor              health check: node, sqlite3, chat.db access, contacts

Env overrides (for testing): CHAT_DB_PATH, SQLITE_BIN, ADDRESSBOOK_DIR`;

const BOOL_FLAGS = new Set(["awaitingReplyOnly", "includeReactions", "deep"]);
function parseArgs(argv: string[]): { flags: Record<string, any>; positional: string[] } {
  const flags: Record<string, any> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      let key = a.slice(2);
      let val: any;
      const eq = key.indexOf("=");
      if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
      key = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (val === undefined) {
        if (BOOL_FLAGS.has(key)) {
          val = argv[i + 1] === "true" || argv[i + 1] === "false" ? argv[++i] === "true" : true;
        } else {
          val = argv[++i];
          if (val === undefined) throw new Error(`flag --${a.slice(2)} needs a value`);
        }
      } else if (BOOL_FLAGS.has(key)) val = val !== "false";
      flags[key] = val;
    } else positional.push(a);
  }
  return { flags, positional };
}

async function runCli(cmd: string, argv: string[]) {
  const { flags, positional } = parseArgs(argv);
  let result: unknown;
  if (cmd === "chats") {
    result = await listChats({
      limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
      search: flags.search,
      awaiting_reply_only: !!flags.awaitingReplyOnly,
    });
  } else if (cmd === "read") {
    const chat = flags.chat ?? positional[0];
    if (!chat) throw new Error("read: pass a chat (id, identifier, or name), e.g. `read \"Mom\"`");
    result = await readChat({
      chat,
      limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
      startDate: flags.startDate,
      endDate: flags.endDate,
      includeReactions: !!flags.includeReactions,
    });
  } else if (cmd === "search") {
    const query = flags.query ?? positional[0];
    if (!query) throw new Error("search: pass a query, e.g. `search \"dinner\"`");
    result = await searchMessages({
      query,
      startDate: flags.startDate,
      endDate: flags.endDate,
      from: flags.from,
      deep: !!flags.deep,
      limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
    });
  } else {
    console.error(USAGE);
    process.exit(2);
  }
  console.log(JSON.stringify(result, null, 2));
}

// ---------------- entry point ----------------
const cmd = process.argv[2];
try {
  if (!cmd) {
    await runMcp();
  } else if (cmd === "doctor") {
    process.exit((await doctor()) ? 0 : 1);
  } else if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE);
  } else {
    await runCli(cmd, process.argv.slice(3));
  }
} catch (e: any) {
  console.error(`error: ${e?.message ?? e}`);
  process.exit(1);
}
