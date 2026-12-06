import { audit } from "./access.js";
import { patchRow } from "./domain-common.js";
import { pool, today, transaction } from "./domain-db.js";
import {
  advanceBillingDate,
  overdueBillingPeriods,
} from "./billing-calendar.js";

async function advanceOverdueAccount(ref, asOf) {
  return transaction(async (db) => {
    // Match the lock order of account edits, transfers and deletion. A second
    // service instance must re-check the expiry after acquiring these locks.
    const [[machine]] = await db.execute(
      "SELECT ownerId FROM machines WHERE id=? FOR UPDATE",
      [ref.machineId],
    );
    if (!machine) return false;
    const [[account]] = await db.execute(
      "SELECT a.id,a.expiresOn,a.billingCycle,a.billingAnchorOn FROM machine_accounts a " +
        "JOIN account_types t ON t.id=a.typeId WHERE a.id=? AND a.machineId=? AND a.active=1 AND a.autoRenew=1 " +
        "AND t.systemKey='claude' AND a.expiresOn<? FOR UPDATE",
      [ref.id, ref.machineId, asOf],
    );
    if (!account) return false;
    const cycle = account.billingCycle || "monthly";
    const anchor = account.billingAnchorOn || account.expiresOn;
    const periods = overdueBillingPeriods(
      account.expiresOn,
      cycle,
      anchor,
      asOf,
    );
    const end = advanceBillingDate(account.expiresOn, cycle, anchor, periods);
    if (!end) throw new RangeError("账期超出可保存的日期范围");
    await patchRow(db, "machine_accounts", account.id, {
      expiresOn: end,
      billingCycle: cycle,
      billingAnchorOn: anchor,
    });
    await audit(db, null, {
      machineId: ref.machineId,
      ownerId: machine.ownerId,
      objectType: "account",
      objectId: account.id,
      source: "scheduler",
      action: "account.autoRenewed",
      changes: {
        expiresOn: [account.expiresOn, end],
        billingCycle: cycle,
        periods,
      },
    });
    return true;
  });
}

export async function sweepAutoRenewals(asOf = today()) {
  let cursor = 0,
    advanced = 0,
    failed = 0;
  for (;;) {
    const [rows] = await pool.execute(
      "SELECT a.id,a.machineId FROM machine_accounts a JOIN account_types t ON t.id=a.typeId " +
        "WHERE a.id>? AND a.active=1 AND a.autoRenew=1 AND a.expiresOn<? AND t.systemKey='claude' " +
        "ORDER BY a.id LIMIT 100",
      [cursor, asOf],
    );
    for (const ref of rows) {
      try {
        if (await advanceOverdueAccount(ref, asOf)) advanced++;
      } catch (error) {
        failed++;
        console.error("账号账期顺延等待重试", ref.id, error.code || error.name);
      }
      cursor = ref.id;
    }
    if (rows.length < 100) return { advanced, failed };
  }
}

export function startBillingScheduler() {
  let pending;
  function run() {
    if (pending) return;
    pending = sweepAutoRenewals()
      .catch((error) => {
        console.error("账期检查等待重试", error.code || error.name);
      })
      .finally(() => {
        pending = null;
      });
  }
  run();
  const timer = setInterval(run, 60000);
  timer.unref();
  return async function stop() {
    clearInterval(timer);
    await pending;
  };
}
