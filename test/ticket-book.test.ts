import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TicketBook, type OpenTicket } from "../src/ticket-book.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ticket-book-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Ids of a ticket list, for shape-agnostic assertions. */
function ids(tickets: OpenTicket[]): string[] {
  return tickets.map((t) => t.id);
}


test("record + takeAll round-trip in memory", async () => {
  await withTempDir(async (dir) => {
    const book = new TicketBook(join(dir, "tickets.json"));
    await book.record("session-a", "t1");
    await book.record("session-a", "t2");
    await book.record("session-b", "t3");

    assert.deepEqual(ids(await book.peek("session-a")), ["t1", "t2"]);
    assert.equal(await book.openCount(), 3);

    const taken = await book.takeAll("session-a");
    assert.deepEqual(ids(taken), ["t1", "t2"]);
    assert.deepEqual(await book.peek("session-a"), []);
    assert.deepEqual(ids(await book.peek("session-b")), ["t3"]);
    assert.equal(await book.openCount(), 1);
  });
});

test("duplicate ticket ids are recorded once", async () => {
  await withTempDir(async (dir) => {
    const book = new TicketBook(join(dir, "tickets.json"));
    await book.record("s", "t1");
    await book.record("s", "t1");
    assert.deepEqual(ids(await book.peek("s")), ["t1"]);
  });
});

test("takeAll on an empty key returns [] without writing", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "tickets.json");
    const book = new TicketBook(filePath);
    assert.deepEqual(await book.takeAll("nobody"), []);
    const entries = await readdir(dir);
    assert.deepEqual(entries, []); // no file created for a no-op
  });
});

test("tickets persist across instances (gateway restart survival)", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "tickets.json");
    const first = new TicketBook(filePath);
    await first.record("session-a", "t1");
    await first.record("session-b", "t2");

    const second = new TicketBook(filePath);
    assert.deepEqual(ids(await second.peek("session-a")), ["t1"]);
    const taken = await second.takeAll("session-b");
    assert.deepEqual(ids(taken), ["t2"]);

    const third = new TicketBook(filePath);
    assert.deepEqual(await third.peek("session-b"), []);
    assert.deepEqual(ids(await third.peek("session-a")), ["t1"]);
  });
});

test("persistence is atomic: no tmp files left, valid JSON on disk", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "nested", "deeper", "tickets.json");
    const book = new TicketBook(filePath);
    await Promise.all([
      book.record("s1", "a"),
      book.record("s1", "b"),
      book.record("s2", "c"),
      book.record("s3", "d"),
    ]);
    const files = await readdir(join(dir, "nested", "deeper"));
    assert.deepEqual(files, ["tickets.json"]); // no .tmp-* leftovers
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(parsed.version, 2);
    assert.deepEqual(parsed.sessions.s1.map((t: OpenTicket) => t.id), ["a", "b"]);
    assert.deepEqual(parsed.sessions.s2.map((t: OpenTicket) => t.id), ["c"]);
    assert.deepEqual(parsed.sessions.s3.map((t: OpenTicket) => t.id), ["d"]);
  });
});

test("corrupt file starts empty instead of crashing", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "tickets.json");
    await writeFile(filePath, "{not json", "utf8");
    const book = new TicketBook(filePath);
    assert.deepEqual(ids(await book.peek("s")), []);
    await book.record("s", "t1");
    assert.deepEqual(ids(await book.peek("s")), ["t1"]);
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    assert.deepEqual(parsed.sessions.s.map((t: OpenTicket) => t.id), ["t1"]);
  });
});

test("malformed session values are dropped on load", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "tickets.json");
    await writeFile(
      filePath,
      JSON.stringify({ version: 1, sessions: { good: ["t1"], bad: "nope", weird: [1, "t2"] } }),
      "utf8",
    );
    const book = new TicketBook(filePath);
    // v1 entries (bare ids) migrate with a fresh timestamp.
    assert.deepEqual(ids(await book.peek("good")), ["t1"]);
    assert.deepEqual(ids(await book.peek("bad")), []);
    assert.deepEqual(ids(await book.peek("weird")), ["t2"]);
  });
});

test("lastTickAt round-trips through persistence", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "tickets.json");
    const book = new TicketBook(filePath);
    assert.equal(await book.lastTickAt(), undefined);
    await book.setLastTickAt(1_700_000_000_000);
    const reopened = new TicketBook(filePath);
    assert.equal(await reopened.lastTickAt(), 1_700_000_000_000);
  });
});

test("tickets carry their recording time", async () => {
  await withTempDir(async (dir) => {
    const book = new TicketBook(join(dir, "tickets.json"));
    const before = Date.now();
    await book.record("s", "t1");
    const [ticket] = await book.takeAll("s");
    assert.equal(ticket.id, "t1");
    assert.ok(ticket.at >= before && ticket.at <= Date.now());
  });
});
