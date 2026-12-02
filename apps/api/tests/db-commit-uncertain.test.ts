/**
 * "The server rolled it back" and "the server may have committed it" are not the same answer.
 *
 * A transaction helper that reports both the same way hands the client a rollback it can count,
 * retry, and eventually escalate — while PostgreSQL may already have applied the sale. These tests
 * pin the three failure points of `Db.tx` (BEGIN, the body, COMMIT) and the verdict the push route
 * derives from them, without needing a database: the pool is replaced by a scripted client.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CommitUncertainError, Db, isCommitUncertain } from "../src/db/db.service";
import { SyncService } from "../src/sync/sync.service";

type Script = { begin?: Error; commit?: Error; rollback?: Error };

/** A pool client that records every statement and fails only where the scenario says so. */
function scripted(script: Script = {}) {
  const calls: string[] = [];
  const client = {
    calls,
    async query(sql: string) {
      calls.push(sql);
      if (sql === "BEGIN" && script.begin) throw script.begin;
      if (sql === "COMMIT" && script.commit) throw script.commit;
      if (sql === "ROLLBACK" && script.rollback) throw script.rollback;
      return { rows: [], rowCount: 1 };
    },
    release(destroy?: boolean) { calls.push(destroy ? "release:destroy" : "release"); },
  };
  const db = new Db();
  (db as any).pool = { connect: async () => client };
  return { db, calls };
}

const lostAck = () => Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" });

test("a failed COMMIT is an unknown outcome, never a rollback", async () => {
  const failure = lostAck();
  const { db, calls } = scripted({ commit: failure });
  let ran = false;

  await assert.rejects(
    db.tx(async () => { ran = true; return "row"; }),
    (e: unknown) => {
      assert.ok(e instanceof CommitUncertainError, "the caller must be able to recognise the uncertainty");
      assert.ok(isCommitUncertain(e));
      assert.equal((e as CommitUncertainError).original, failure, "the transport error is preserved for the log");
      return true;
    },
  );
  assert.ok(ran, "the body did run: the write may be durable on the server");
  assert.ok(!calls.includes("ROLLBACK"), "nothing may claim a rollback that nobody knows happened");
  assert.ok(calls.includes("release:destroy"), "a connection that died during COMMIT is not returned to the pool");
});

test("a business rejection inside the transaction stays a rejection, and is rolled back", async () => {
  const rejection = new Error("payment_exceeds_balance:0");
  const { db, calls } = scripted();

  await assert.rejects(
    db.tx(async () => { throw rejection; }),
    (e: unknown) => e === rejection,
    "the caller's error is the truth, so the verdict can still be built from it",
  );
  assert.ok(calls.includes("ROLLBACK"));
  assert.equal(isCommitUncertain(rejection), false);
  assert.ok(calls.includes("release"));
});

test("a ROLLBACK that also fails cannot replace the original rejection", async () => {
  const rejection = new Error("unknown_product");
  const { db } = scripted({ rollback: lostAck() });

  await assert.rejects(
    db.tx(async () => { throw rejection; }),
    (e: unknown) => e === rejection,
    "the connection error must not turn a business refusal into an unclassified failure",
  );
});

test("a failure to BEGIN has no outcome to be unsure about", async () => {
  const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const { db, calls } = scripted({ begin: refused });

  await assert.rejects(
    db.tx(async () => "unreachable"),
    (e: any) => !isCommitUncertain(e) && e.code === "ECONNREFUSED",
  );
  assert.ok(!calls.includes("ROLLBACK"), "there is no transaction to undo");
});

test("a committed transaction returns its value and releases the connection", async () => {
  const { db, calls } = scripted();
  assert.equal(await db.tx(async () => 42), 42);
  assert.deepEqual(calls, ["BEGIN", "COMMIT", "release"]);
});

test("the push answers a lost acknowledgement with commit_uncertain and stops before later work", async () => {
  const tx = async () => { throw new CommitUncertainError(lostAck()); };
  const db = { query: async () => [], tx } as any;
  const svc = new SyncService(db);
  const user = { id: randomUUID(), role: "owner" as const, shopId: randomUUID() };
  const expense = (opId: string) => ({
    opId, deviceId: "device-1", createdAt: new Date().toISOString(), type: "expense.create",
    payload: { expenseId: randomUUID(), category: "rent", amount: 1_000, paid: true, incurredAt: new Date().toISOString() },
  });
  const first = expense(randomUUID());
  const second = expense(randomUUID());

  const results = await svc.push(user, "device-1", [first, second]);

  assert.deepEqual(results, [{ opId: first.opId, status: "conflict", message: "commit_uncertain" }],
    "one answer for the unknown operation, and no answer for anything behind it");
});

test("a rollback keeps the verdict the client uses to retry and escalate", async () => {
  const db = { query: async () => [], tx: async () => { throw Object.assign(new Error("boom"), { code: "XX000" }); } } as any;
  const svc = new SyncService(db);
  const user = { id: randomUUID(), role: "owner" as const, shopId: randomUUID() };
  const opId = randomUUID();
  const results = await svc.push(user, "device-1", [{
    opId, deviceId: "device-1", createdAt: new Date().toISOString(), type: "expense.create",
    payload: { expenseId: randomUUID(), category: "rent", amount: 1_000, paid: true, incurredAt: new Date().toISOString() },
  }]);
  assert.deepEqual(results, [{ opId, status: "conflict", message: "server_error" }]);
});
