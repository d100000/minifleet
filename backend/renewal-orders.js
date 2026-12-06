import { createHmac } from "node:crypto";
import { audit, requireAdmin } from "./access.js";
import {
  checkVersion,
  conflict,
  machineRow,
  missing,
  patchRow,
} from "./domain-common.js";
import {
  date,
  invalid,
  pool,
  recordId,
  text,
  today,
  transaction,
} from "./domain-db.js";
import { advanceBillingDate } from "./billing-calendar.js";
import {
  loadRenewalProvider,
  dispatchRenewal,
  queryRenewal,
} from "./renewal-provider.js";

const openStates = "('pending','processing','unknown')";
const orderColumns =
  "id,idempotencyKey,machineId,accountId,actorId,source,previousExpiresOn,targetExpiresOn,billingCycle,productCode,amount,currency,status,providerOrderRef,detailCode,createdAt,updatedAt";

function publicOrder(row) {
  return Object.fromEntries(
    orderColumns
      .split(",")
      .map((key) => [
        key,
        key === "createdAt" || key === "updatedAt"
          ? row[key].replace(" ", "T") + "Z"
          : row[key],
      ]),
  );
}

// A restored pre-charge backup must send the same channel key for this
// subscription and period, even when the original local order is absent.
function idempotencyKey(account) {
  const hex = createHmac("sha256", process.env.ENCRYPTION_KEY)
    .update(
      JSON.stringify([
        "minifleet-renewal-v1",
        account.subscriptionRef,
        account.expiresOn,
      ]),
    )
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "8" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

export async function assertNoUnsettledOrder(db, accountId) {
  const [[row]] = await db.execute(
    "SELECT id FROM renewal_orders WHERE accountId=? AND status IN " +
      openStates +
      " LIMIT 1 FOR UPDATE",
    [accountId],
  );
  if (row) conflict("该账号有续费订单待处理或待核对，请先处理订单 " + row.id);
}

async function lockedAccount(db, machineId, accountId) {
  const [[row]] = await db.execute(
    "SELECT a.*,t.systemKey FROM machine_accounts a JOIN account_types t ON t.id=a.typeId WHERE a.machineId=? AND a.id=? FOR UPDATE",
    [machineId, accountId],
  );
  if (!row) missing();
  return row;
}

async function lockOrder(db, id) {
  const [[ref]] = await db.execute(
    "SELECT machineId,accountId FROM renewal_orders WHERE id=?",
    [id],
  );
  if (!ref) missing();
  const [[machine]] = await db.execute(
    "SELECT id,ownerId FROM machines WHERE id=? FOR UPDATE",
    [ref.machineId],
  );
  const account = await lockedAccount(db, ref.machineId, ref.accountId);
  const [[order]] = await db.execute(
    "SELECT * FROM renewal_orders WHERE id=? FOR UPDATE",
    [id],
  );
  return { machine, account, order };
}

async function note(db, actor, machine, order, status, detailCode = "") {
  await audit(db, actor, {
    machineId: machine.id,
    ownerId: machine.ownerId,
    objectType: "renewalOrder",
    objectId: order.id,
    source: actor ? "panel" : "scheduler",
    action: "renewal." + status,
    changes: {
      accountId: order.accountId,
      status,
      ...(detailCode && { detailCode }),
    },
  });
}

async function enqueue(actor, machineId, accountId, input, asOf) {
  return transaction(async (db) => {
    const automatic = !actor;
    const machine = actor
      ? await machineRow(db, actor, machineId)
      : (
          await db.execute(
            "SELECT id,ownerId FROM machines WHERE id=? FOR UPDATE",
            [machineId],
          )
        )[0][0];
    if (!machine) return null;
    const account = await lockedAccount(db, machine.id, recordId(accountId));
    if (
      automatic &&
      (!account.autoRenew ||
        !account.active ||
        !account.expiresOn ||
        account.expiresOn >= asOf)
    )
      return null;
    if (account.systemKey !== "claude" || !account.active || !account.expiresOn)
      conflict("请使用有到期日的启用 Claude 账号");
    if (!automatic) checkVersion(account, input.version);
    const [[recorded]] = await db.execute(
      "SELECT id FROM manual_renewal_receipts WHERE accountId=? AND previousExpiresOn=?",
      [account.id, account.expiresOn],
    );
    if (recorded) {
      if (automatic) return null;
      conflict("该期已人工记录付款");
    }
    const [[existing]] = await db.execute(
      "SELECT * FROM renewal_orders WHERE accountId=? AND previousExpiresOn=? FOR UPDATE",
      [account.id, account.expiresOn],
    );
    if (existing) return existing;
    await assertNoUnsettledOrder(db, account.id);
    const cycle = account.billingCycle || "monthly";
    const target = advanceBillingDate(
      account.expiresOn,
      cycle,
      account.billingAnchorOn,
    );
    if (!target) invalid("下一期到期日超出支持范围");
    // A service interruption never pre-authorizes collecting several missed payments.
    if (automatic && target < asOf) return null;
    const config = await loadRenewalProvider(db);
    if (
      !config ||
      !account.subscriptionRef ||
      !account.productCode ||
      !account.renewalAmount ||
      !account.renewalCurrency ||
      (automatic && config.revision !== account.autoRenewRevision)
    ) {
      if (automatic) return null;
      conflict("请先配置可用续费渠道、绑定订阅，并填写商品、金额和币种");
    }
    if (!automatic && input.providerVersion !== config.revision)
      conflict("续费渠道已更新，请刷新后重新确认渠道与金额");
    const [r] = await db.execute(
      "INSERT INTO renewal_orders (idempotencyKey,accountId,machineId,actorId,source,providerRevision,subscriptionRef,previousExpiresOn,targetExpiresOn,billingCycle,productCode,amount,currency) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        idempotencyKey(account),
        account.id,
        machine.id,
        actor?.id ?? null,
        automatic ? "scheduler" : "manual",
        config.revision,
        account.subscriptionRef,
        account.expiresOn,
        target,
        cycle,
        account.productCode,
        account.renewalAmount,
        account.renewalCurrency,
      ],
    );
    const [[order]] = await db.execute(
      "SELECT * FROM renewal_orders WHERE id=?",
      [r.insertId],
    );
    await note(db, actor, machine, order, "pending");
    return order;
  });
}

async function claimOrder(id, actor) {
  return transaction(async (db) => {
    const { machine, account, order } = await lockOrder(db, id);
    if (order.status !== "pending" || order.submittedAt) return { order };
    const config = await loadRenewalProvider(db);
    const [[requester]] =
      order.source === "manual"
        ? await db.execute(
            "SELECT enabled,role FROM users WHERE id=? FOR SHARE",
            [order.actorId],
          )
        : [[]];
    const authorized =
      order.source === "scheduler" ||
      (requester?.enabled &&
        (requester.role === "admin" || order.actorId === machine.ownerId));
    const valid =
      authorized &&
      !!config &&
      config.revision === order.providerRevision &&
      account.active &&
      account.systemKey === "claude" &&
      account.productCode === order.productCode &&
      account.renewalAmount === order.amount &&
      account.renewalCurrency === order.currency &&
      account.expiresOn === order.previousExpiresOn &&
      account.subscriptionRef === order.subscriptionRef &&
      (account.billingCycle || "monthly") === order.billingCycle &&
      (order.source !== "scheduler" ||
        (account.autoRenew &&
          account.autoRenewRevision === order.providerRevision));
    const status = valid ? "processing" : "failed",
      detailCode = valid ? "" : "configuration_changed";
    await db.execute(
      "UPDATE renewal_orders SET status=?,detailCode=?,submittedAt=IF(?,UTC_TIMESTAMP(3),NULL) WHERE id=?",
      [status, detailCode, Boolean(valid), id],
    );
    await note(db, actor, machine, order, status, detailCode);
    const [[updated]] = await db.execute(
      "SELECT * FROM renewal_orders WHERE id=?",
      [id],
    );
    return valid ? { order: updated, config } : { order: updated };
  });
}

function payload(order) {
  return {
    idempotencyKey: order.idempotencyKey,
    subscriptionRef: order.subscriptionRef,
    productCode: order.productCode,
    amount: order.amount,
    currency: order.currency,
    billingCycle: order.billingCycle,
    previousExpiresOn: order.previousExpiresOn,
    targetExpiresOn: order.targetExpiresOn,
    providerOrderRef: order.providerOrderRef,
  };
}

function normalizedResult(reply, order) {
  const ref =
    typeof reply?.providerOrderRef === "string" &&
    reply.providerOrderRef.trim() &&
    reply.providerOrderRef.length <= 191
      ? reply.providerOrderRef
      : null;
  if (reply?.status === "failed")
    return { status: "failed", detailCode: "provider_declined", ref };
  if (reply?.status === "pending")
    return { status: "pending", detailCode: "awaiting_channel", ref };
  if (reply?.status !== "succeeded")
    return { status: "unknown", detailCode: "confirmation_required", ref };
  if (reply.expiresOn != null && reply.expiresOn !== order.targetExpiresOn)
    return { status: "unknown", detailCode: "expiry_mismatch", ref };
  return { status: "succeeded", detailCode: "", ref };
}

async function settle(db, ctx, actor, result) {
  const { machine, account, order } = ctx;
  let { status, detailCode, ref } = result;
  if (status === "succeeded") {
    if (
      account.expiresOn !== order.previousExpiresOn ||
      account.subscriptionRef !== order.subscriptionRef ||
      account.systemKey !== "claude"
    ) {
      status = "unknown";
      detailCode = "account_changed";
    } else {
      await patchRow(db, "machine_accounts", account.id, {
        expiresOn: order.targetExpiresOn,
        billingAnchorOn: account.billingAnchorOn || order.previousExpiresOn,
      });
    }
  }
  await db.execute(
    "UPDATE renewal_orders SET status=?,detailCode=?,providerOrderRef=COALESCE(?,providerOrderRef) WHERE id=?",
    [status, detailCode, ref ?? null, order.id],
  );
  await note(db, actor, machine, order, status, detailCode);
  if (status === "succeeded") {
    await audit(db, actor, {
      machineId: machine.id,
      ownerId: machine.ownerId,
      objectType: "account",
      objectId: account.id,
      source: actor ? "panel" : "scheduler",
      action: "account.channelRenewed",
      changes: {
        orderId: order.id,
        expiresOn: [order.previousExpiresOn, order.targetExpiresOn],
        billingCycle: order.billingCycle,
      },
    });
  }
  const [[updated]] = await db.execute(
    "SELECT * FROM renewal_orders WHERE id=?",
    [order.id],
  );
  return updated;
}

async function executeOrder(id, actor) {
  const { order, config } = await claimOrder(id, actor);
  if (!config) return order;
  let result;
  try {
    const reply = await dispatchRenewal(config, payload(order));
    result = normalizedResult(reply, order);
  } catch {
    result = { status: "unknown", detailCode: "transport_uncertain" };
  }
  // Failure after sending but before committing leaves 'processing'. Recovery only
  // marks it unknown; it never resends the request.
  return transaction(async (db) => {
    const ctx = await lockOrder(db, id);
    if (ctx.order.status !== "processing") return ctx.order;
    return settle(db, ctx, actor, result);
  });
}

export async function requestRenewal(actor, machineId, id, input) {
  if (input.confirmed !== true) invalid("请明确确认发起实际续费");
  const order = await enqueue(actor, machineId, id, input, today());
  const updated =
    order.status === "pending" ? await executeOrder(order.id, actor) : order;
  return { order: publicOrder(updated) };
}

export async function reconcileRenewal(actor, machineId, id, input) {
  requireAdmin(actor);
  if (
    input.confirmed !== true ||
    !["succeeded", "failed"].includes(input.status)
  )
    invalid("请先通过渠道核实订单结果");
  const ref = text(input.providerOrderRef, "渠道核对凭据编号", 191, {
    required: true,
  });
  return transaction(async (db) => {
    const ctx = await lockOrder(db, recordId(input.orderId));
    if (ctx.account.id !== id || ctx.machine.id !== machineId) missing();
    if (ctx.order.status !== "unknown") conflict("只有待核对订单可以人工核对");
    if (
      input.status === "succeeded" &&
      date(input.expiresOn, "渠道确认到期日", true) !==
        ctx.order.targetExpiresOn
    )
      invalid("核对日期与本订单目标到期日不一致");
    const updated = await settle(db, ctx, actor, {
      status: input.status,
      detailCode: "receipt_verified",
      ref,
    });
    return { order: publicOrder(updated) };
  });
}

async function checkOrder(id, actor, machineId, accountId) {
  const { order, config } = await transaction(async (db) => {
    if (actor) {
      await machineRow(db, actor, machineId);
      const [[allowed]] = await db.execute(
        "SELECT id FROM renewal_orders WHERE id=? AND accountId=? AND machineId=?",
        [id, accountId, machineId],
      );
      if (!allowed) missing();
    }
    const [[order]] = await db.execute(
      "SELECT * FROM renewal_orders WHERE id=? FOR UPDATE",
      [id],
    );
    if (!order) missing();
    if (!order.submittedAt || !["unknown", "pending"].includes(order.status))
      return { order };
    const config = await loadRenewalProvider(db, order.providerRevision);
    if (!config || config.revision !== order.providerRevision) {
      if (actor) conflict("原订单渠道配置不可用，请根据该渠道回执核对");
      return { order };
    }
    await db.execute(
      "UPDATE renewal_orders SET checkedAt=UTC_TIMESTAMP(3) WHERE id=?",
      [id],
    );
    return { order, config };
  });
  if (!config) return order;
  let result;
  try {
    result = normalizedResult(
      await queryRenewal(config, payload(order)),
      order,
    );
  } catch {
    result = { status: "unknown", detailCode: "query_uncertain" };
  }
  return transaction(async (db) => {
    const ctx = await lockOrder(db, id);
    if (actor && actor.role !== "admin" && actor.id !== ctx.machine.ownerId)
      missing();
    if (!["unknown", "pending"].includes(ctx.order.status)) return ctx.order;
    if (
      ctx.order.status === result.status &&
      ctx.order.providerOrderRef ===
        (result.ref ?? ctx.order.providerOrderRef) &&
      ctx.order.detailCode === result.detailCode
    )
      return ctx.order;
    return settle(db, ctx, actor, result);
  });
}
export async function checkRenewal(actor, machineId, id, input) {
  const order = await checkOrder(recordId(input.orderId), actor, machineId, id);
  return { order: publicOrder(order) };
}

export async function loadRenewalOrders(db, owner) {
  const [rows] = await db.execute(
    "SELECT " +
      orderColumns
        .split(",")
        .map((x) => "o." + x)
        .join(",") +
      " FROM renewal_orders o JOIN machines m ON m.id=o.machineId" +
      (owner === null ? "" : " WHERE m.ownerId=?") +
      " ORDER BY o.id DESC",
    owner === null ? [] : [owner],
  );
  return rows.map(publicOrder);
}

export async function sweepRenewalOrders(asOf = today()) {
  // A claim is durable before performing any network call. A stale claim needs
  // reconciliation regardless of whether the earlier process reached the provider.
  const [stale] = await pool.execute(
    "SELECT id FROM renewal_orders WHERE status='processing' AND updatedAt<UTC_TIMESTAMP(3)-INTERVAL 10 MINUTE",
  );
  for (const { id } of stale) {
    await transaction(async (db) => {
      const ctx = await lockOrder(db, id);
      if (ctx.order.status === "processing")
        await settle(db, ctx, null, {
          status: "unknown",
          detailCode: "interrupted",
        });
    });
  }
  const [pending] = await pool.execute(
    "SELECT id FROM renewal_orders WHERE status='pending' AND submittedAt IS NULL ORDER BY id",
  );
  for (const { id } of pending) await executeOrder(id, null);
  const [awaiting] = await pool.execute(
    "SELECT id FROM renewal_orders WHERE status='pending' AND submittedAt IS NOT NULL AND COALESCE(checkedAt,submittedAt)<UTC_TIMESTAMP(3)-INTERVAL 5 MINUTE",
  );
  for (const { id } of awaiting) await checkOrder(id, null);
  const [due] = await pool.execute(
    "SELECT a.id,a.machineId FROM machine_accounts a JOIN account_types t ON t.id=a.typeId WHERE a.active=1 AND a.autoRenew=1 AND a.expiresOn<? AND t.systemKey='claude' AND NOT EXISTS (SELECT 1 FROM renewal_orders o WHERE o.accountId=a.id AND (o.previousExpiresOn=a.expiresOn OR o.status IN " +
      openStates +
      ")) ORDER BY a.id",
    [asOf],
  );
  for (const ref of due) {
    try {
      const order = await enqueue(null, ref.machineId, ref.id, {}, asOf);
      if (order?.status === "pending") await executeOrder(order.id, null);
    } catch (error) {
      // A removed account or a contention error on one subscription must not
      // prevent other customers' scheduled orders from being processed.
      if (error.status !== 404)
        console.error("账号续费等待核对", ref.id, error.code || error.name);
    }
  }
}
