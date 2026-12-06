import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

// Run only against an explicitly named, disposable installed MySQL database.
// The payment provider and its order/status endpoints exist only on loopback.
const enabled =
  process.env.RENEWAL_TEST_DB &&
  process.env.RENEWAL_TEST_DB === process.env.DB_NAME;
test(
  "durable Claude renewal orders use an idempotent, verified provider receipt",
  { skip: !enabled, timeout: 45000 },
  async (t) => {
    const s = await import("./store.js");
    const { saveProviderSettings, getProviderSettings } = await import(
      "./renewal-provider.js"
    );
    const { sweepRenewalOrders } = await import("./renewal-orders.js");
    const { defaultMapping } = await import("./renewal-json.js");
    const db = s.pool;
    t.after(() => db.end());
    const [[admin]] = await db.query(
      "SELECT id,role FROM users WHERE role='admin'",
    );
    const [[count]] = await db.query("SELECT COUNT(*) AS total FROM machines");
    assert.equal(count.total, 0, "Requires a fresh disposable database");
    const orders = new Map(),
      posts = [],
      lookups = [];
    let state = "succeeded";
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const b of req) chunks.push(b);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const create = req.url === "/create";
      if (create) {
        posts.push(body);
        assert.equal(req.headers["idempotency-key"], body.idempotencyKey);
        orders.set(body.idempotencyKey, body);
      } else {
        assert.equal(req.url, "/lookup");
        lookups.push(body);
        assert.deepEqual(
          Object.keys(body).sort(),
          body.providerOrderRef
            ? ["idempotencyKey", "providerOrderRef"]
            : ["idempotencyKey"],
        );
      }
      if (state === "timeout") return; // The real adapter times out and aborts this socket.
      await new Promise((r) => setTimeout(r, 80));
      const orig = orders.get(body.idempotencyKey);
      if (!orig) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ...orig,
          status: state,
          providerOrderRef: "r-" + body.idempotencyKey,
          expiresOn: orig.targetExpiresOn,
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
    const base = "http://127.0.0.1:" + server.address().port;
    const st = await s.bootstrap(admin);
    const typeId = st.accountTypes.find((x) => x.systemKey === "claude").id;
    const m = await s.saveMachine(admin, null, {
      machineId: "test-machine",
      uuId: "test-u",
      uuPassword: "synthetic",
      accounts: [
        {
          typeId,
          name: "test Claude",
          subscriptionRef: "sub-fixture",
          productCode: "fixture-plan",
          renewalAmount: "20",
          renewalCurrency: "USD",
          expiresOn: "2026-01-31",
        },
      ],
    });
    const id = m.accounts[0].id;
    const account = async () =>
      (await s.bootstrap(admin)).accounts.find((x) => x.id === id);
    let providerVersion = 1;
    const request = async () =>
      s.requestRenewal(admin, m.id, id, {
        version: (await account()).version,
        providerVersion,
        confirmed: true,
      });
    const rejects = (p, code) => assert.rejects(p, (e) => e.status === code);
    await rejects(request(), 409);
    assert.equal(posts.length, 0);
    const config = await getProviderSettings(admin);
    const conf = await saveProviderSettings(admin, {
      version: config.version,
      enabled: true,
      name: "isolated synthetic",
      createUrl: base + "/create",
      queryUrl: base + "/lookup",
      mapping: { ...defaultMapping, auth: "none" },
    });
    await rejects(request(), 409);
    providerVersion = conf.version;
    const [u] = await db.execute(
      "INSERT INTO users(username,displayName,passwordHash) VALUES(?,?,'unusable-test-only')",
      ["test-" + randomUUID(), "测试"],
    );
    const other = { id: u.insertId, role: "operator" };
    await rejects(
      s.requestRenewal(other, m.id, id, { version: 1, confirmed: true }),
      404,
    );
    await rejects(s.requestRenewal(admin, m.id, id, { version: 1 }), 400);

    // Two independent Node processes race for the same account period.
    const worker =
      "import * as s from " +
      JSON.stringify(new URL("./store.js", import.meta.url).href) +
      "; try{await s.requestRenewal(" +
      JSON.stringify(admin) +
      "," +
      m.id +
      "," +
      id +
      ",{version:1,providerVersion:" +
      providerVersion +
      ",confirmed:true})}catch(e){if(e.status!==409)throw e}finally{await s.pool.end()}";
    const jobs = [1, 2].map(() =>
      spawn(process.execPath, ["--input-type=module", "-e", worker], {
        env: process.env,
        stdio: "inherit",
      }),
    );
    const exits = await Promise.all(jobs.map((proc) => once(proc, "exit")));
    assert(exits.every(([code]) => code === 0));
    assert.equal(posts.length, 1);
    assert.equal((await account()).expiresOn, "2026-02-28");
    const first = (await account()).latestRenewalOrder;
    assert.equal(first.amount, "20.00");
    assert.equal(first.currency, "USD");
    assert.equal(first.status, "succeeded");

    state = "pending";
    const pending = (await request()).order;
    assert.equal(pending.status, "pending");
    await sweepRenewalOrders("2026-03-01");
    await request();
    assert.equal(posts.length, 2);
    await rejects(
      s.checkRenewal(other, m.id, id, { orderId: pending.id }),
      404,
    );
    await rejects(
      s.deleteAccount(admin, m.id, id, { version: (await account()).version }),
      409,
    );
    await rejects(
      s.renewAccount(admin, m.id, id, {
        version: (await account()).version,
        confirmedPaid: true,
        receiptRef: "private-test",
      }),
      409,
    );
    // Pause the current channel. An existing order still queries its original configuration.
    const disabled = await saveProviderSettings(admin, {
      version: conf.version,
      enabled: false,
    });
    state = "succeeded";
    const checked = await s.checkRenewal(admin, m.id, id, {
      orderId: pending.id,
    });
    assert.equal(checked.order.status, "succeeded");
    assert.equal(lookups.length, 1);
    assert.equal(posts.length, 2);
    assert.equal((await account()).expiresOn, "2026-03-31");
    providerVersion = (
      await saveProviderSettings(admin, {
        version: disabled.version,
        enabled: true,
      })
    ).version;
    state = "failed";
    const failed = await request();
    assert.equal(failed.order.status, "failed");
    await request();
    assert.equal(posts.length, 3);
    const version = (await account()).version;
    await rejects(
      s.renewAccount(admin, m.id, id, { version, confirmedPaid: true }),
      400,
    );
    await s.renewAccount(admin, m.id, id, {
      version,
      confirmedPaid: true,
      receiptRef: "never-log-this-receipt",
    });
    assert.equal((await account()).expiresOn, "2026-04-30");
    const currentVersion = (await account()).version;
    await rejects(
      s.renewAccount(admin, m.id, id, {
        version: currentVersion,
        confirmedPaid: true,
        receiptRef: "  never-log-this-receipt  ",
      }),
      409,
    );
    assert.equal((await account()).expiresOn, "2026-04-30");
    assert.equal((await account()).version, currentVersion);
    const [[receiptCount]] = await db.execute(
      "SELECT COUNT(*) AS total FROM manual_renewal_receipts WHERE accountId=?",
      [id],
    );
    assert.equal(receiptCount.total, 1);
    const [[receipt]] = await db.query(
      "SELECT receiptSecret FROM manual_renewal_receipts",
    );
    assert.equal(
      s.openSecret(receipt.receiptSecret, "renewal-receipt"),
      "never-log-this-receipt",
    );
    assert(
      !JSON.stringify(
        (await s.readAudit(admin, { scope: "all" })).items,
      ).includes("never-log-this-receipt"),
    );

    state = "timeout";
    const timeout = (await request()).order;
    assert.equal(timeout.status, "unknown");
    const sent = posts.length;
    await sweepRenewalOrders("2026-05-01");
    await request();
    assert.equal(posts.length, sent);
    assert.equal((await account()).expiresOn, "2026-04-30");
    state = "succeeded";
    await s.checkRenewal(admin, m.id, id, { orderId: timeout.id });
    assert.equal((await account()).expiresOn, "2026-05-31");
    await rejects(
      s.saveAccount(admin, m.id, id, {
        version: (await account()).version,
        autoRenew: true,
        confirmAutoRenew: true,
        providerVersion: 1,
      }),
      409,
    );
    await s.saveAccount(admin, m.id, id, {
      version: (await account()).version,
      autoRenew: true,
      confirmAutoRenew: true,
      providerVersion,
    });
    await sweepRenewalOrders("2026-05-31");
    assert.equal(posts.length, sent);
    await Promise.all([
      sweepRenewalOrders("2026-06-01"),
      sweepRenewalOrders("2026-06-01"),
    ]);
    assert.equal(posts.length, sent + 1);
    assert.equal((await account()).expiresOn, "2026-06-30");
    await sweepRenewalOrders("2026-12-01");
    assert.equal(posts.length, sent + 1);

    // A process died after the network claim. Restart must never send another create.
    const [[last]] = await db.query(
      "SELECT * FROM renewal_orders ORDER BY id DESC LIMIT 1",
    );
    await db.execute(
      "INSERT INTO renewal_orders(idempotencyKey,accountId,machineId,source,providerRevision,subscriptionRef,productCode,amount,currency,previousExpiresOn,targetExpiresOn,billingCycle,status,submittedAt,updatedAt) VALUES(UUID(),?,?,'scheduler',?,?,'fixture-plan',20,'USD','2026-06-30','2026-07-31','monthly','processing',UTC_TIMESTAMP()-INTERVAL 30 MINUTE,UTC_TIMESTAMP()-INTERVAL 30 MINUTE)",
      [id, m.id, last.providerRevision, last.subscriptionRef],
    );
    await sweepRenewalOrders("2026-07-01");
    assert.equal((await account()).latestRenewalOrder.status, "unknown");
    assert.equal(posts.length, sent + 1);
  },
);
