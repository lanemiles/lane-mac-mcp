/**
 * Synthetic fixture generator: builds a fake chat.db and AddressBook tree so
 * the server can be tested black-box without ever touching real data.
 *
 * Fixture contents (by design):
 *  - a 1:1 chat with a contact resolved by phone (root AddressBook db)
 *  - a group chat with a display name and a handle with no contact match
 *  - a 1:1 chat with a contact resolved by email (Sources/<id>/ AddressBook db),
 *    whose last message is incoming (unreplied → awaitingReply)
 *  - an attributedBody-only message (short, 1-byte length)
 *  - an attributedBody-only message (long, 0x81 uint16LE length)
 *  - a tapback (associated_message_type 2000)
 *  - one old row with a seconds-based (not ns) timestamp
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";

const SQLITE = process.env.SQLITE_BIN ?? "/usr/bin/sqlite3";
const APPLE_EPOCH_S = 978307200;

export const nsAt = (ms: number) => Math.round((ms / 1000 - APPLE_EPOCH_S) * 1e9);
export const secAt = (ms: number) => Math.round(ms / 1000 - APPLE_EPOCH_S);

/** Build a minimal typedstream-shaped blob our decoder heuristic understands. */
export function attributedBodyHex(text: string): string {
  const utf8 = Buffer.from(text, "utf8");
  let len: Buffer;
  if (utf8.length < 128) len = Buffer.from([utf8.length]);
  else if (utf8.length < 65536) {
    len = Buffer.alloc(3);
    len[0] = 0x81;
    len.writeUInt16LE(utf8.length, 1);
  } else {
    len = Buffer.alloc(5);
    len[0] = 0x82;
    len.writeUInt32LE(utf8.length, 1);
  }
  return Buffer.concat([
    Buffer.from("040b73747265616d747970656481e803840140848484", "hex"), // "streamtyped" preamble
    Buffer.from("NSString", "ascii"),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]),
    len,
    utf8,
    Buffer.from([0x86]),
  ]).toString("hex");
}

export const LONG_TEXT =
  "The quarterly report shenanigans continue: " + "numbers go up, numbers go down, ".repeat(6) + "and nobody knows why. See you at standup.";

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

export interface FixtureEnv {
  CHAT_DB_PATH: string;
  ADDRESSBOOK_DIR: string;
  SQLITE_BIN: string;
}

export function buildFixtures(dir: string): FixtureEnv {
  rmSync(dir, { recursive: true, force: true });
  const abDir = path.join(dir, "AddressBook");
  const abSourceDir = path.join(abDir, "Sources", "1A2B3C");
  mkdirSync(abSourceDir, { recursive: true });

  const now = Date.now();
  const chatDb = path.join(dir, "chat.db");

  const rows: string[] = [
    `CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);`,
    `CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT, style INTEGER);`,
    `CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER,
       is_from_me INTEGER DEFAULT 0, date INTEGER, associated_message_type INTEGER DEFAULT 0, associated_message_guid TEXT);`,
    `CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);`,
    `CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);`,

    `INSERT INTO handle VALUES (1, '+15551234567', 'iMessage'), (2, 'alex@example.com', 'iMessage'), (3, '+15559876543', 'SMS');`,

    `INSERT INTO chat VALUES
       (1, 'g1', '+15551234567', NULL, 45),
       (2, 'g2', 'chat133700001', 'Ski Trip', 43),
       (3, 'g3', 'alex@example.com', NULL, 45);`,

    `INSERT INTO chat_handle_join VALUES (1,1), (2,1), (2,2), (2,3), (3,2);`,
  ];

  const msg = (
    id: number,
    chat: number,
    o: { text?: string; ab?: string; handle?: number; fromMe?: boolean; date: number; amt?: number },
  ) => {
    rows.push(
      `INSERT INTO message (ROWID, guid, text, attributedBody, handle_id, is_from_me, date, associated_message_type)
       VALUES (${id}, 'm${id}', ${o.text !== undefined ? q(o.text) : "NULL"}, ${o.ab ? `X'${o.ab}'` : "NULL"},
               ${o.handle ?? "NULL"}, ${o.fromMe ? 1 : 0}, ${o.date}, ${o.amt ?? 0});`,
      `INSERT INTO chat_message_join VALUES (${chat}, ${id});`,
    );
  };

  // chat 1 — Martha (phone contact)
  msg(1, 1, { text: "Are you coming to dinner on Sunday?", handle: 1, date: nsAt(now - 2 * 86400_000) });
  msg(2, 1, { text: "Yes! I'll bring dessert.", fromMe: true, date: nsAt(now - 2 * 86400_000 + 300_000) });
  msg(3, 1, { ab: attributedBodyHex("Don't forget pizza night on Friday 🍕"), handle: 1, date: nsAt(now - 86400_000) });
  msg(4, 1, { text: "Wouldn't miss it", fromMe: true, date: nsAt(now - 86400_000 + 60_000) });
  msg(5, 1, { text: "Loved “Wouldn't miss it”", handle: 1, date: nsAt(now - 3600_000), amt: 2000 }); // tapback
  msg(6, 1, { text: "Happy new year from the distant past!", fromMe: true, date: secAt(Date.UTC(2013, 0, 1)) }); // seconds-era row

  // chat 2 — Ski Trip group
  msg(7, 2, { text: "Who's in for the ski trip?", handle: 2, date: nsAt(now - 3 * 86400_000) });
  msg(8, 2, { text: "Count me in", fromMe: true, date: nsAt(now - 3 * 86400_000 + 600_000) });
  msg(9, 2, { text: "🎿", handle: 3, date: nsAt(now - 3 * 86400_000 + 1200_000) });
  msg(13, 2, { text: "￼", handle: 3, date: nsAt(now - 3 * 86400_000 + 1500_000) }); // attachment-only (U+FFFC)
  msg(10, 2, { text: "Booked the cabin", fromMe: true, date: nsAt(now - 3 * 86400_000 + 1800_000) });

  // chat 3 — Alex (email contact), unreplied incoming thread
  msg(11, 3, { text: "Did you see my email?", handle: 2, date: nsAt(now - 6 * 3600_000) });
  msg(12, 3, { ab: attributedBodyHex(LONG_TEXT), handle: 2, date: nsAt(now - 5 * 3600_000) }); // 0x81 length path

  execFileSync(SQLITE, [chatDb], { input: rows.join("\n") });

  const abSchema = `
    CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT);
    CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
    CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);`;

  execFileSync(SQLITE, [path.join(abDir, "AddressBook-v22.abcddb")], {
    input:
      abSchema +
      `INSERT INTO ZABCDRECORD VALUES (1, 'Martha', 'Miles', NULL);
       INSERT INTO ZABCDPHONENUMBER VALUES (1, 1, '+1 (555) 123-4567');`,
  });
  execFileSync(SQLITE, [path.join(abSourceDir, "AddressBook-v22.abcddb")], {
    input:
      abSchema +
      `INSERT INTO ZABCDRECORD VALUES (1, 'Alex', 'Chen', NULL);
       INSERT INTO ZABCDEMAILADDRESS VALUES (1, 1, 'Alex@Example.com');`,
  });

  return { CHAT_DB_PATH: chatDb, ADDRESSBOOK_DIR: abDir, SQLITE_BIN: SQLITE };
}
