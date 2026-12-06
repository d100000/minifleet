import {
  date,
  amount,
  invalid,
  openSecret,
  recordId,
  seal,
  text,
  transaction,
} from "./domain-db.js";
import {
  auditEvent,
  checkVersion,
  conflict,
  machineRow,
  missing,
  patchRow,
  requireObject,
} from "./domain-common.js";
import { usableItem } from "./domain-dictionaries.js";
import { advanceBillingDate } from "./billing-calendar.js";
import { assertNoUnsettledOrder } from "./renewal-orders.js";
import { loadRenewalProvider } from "./renewal-provider.js";

const secrets = {
  login: ["loginSecret", "account-login", "登录标识", 256],
  password: ["passwordSecret", "account-password", "账号密码", 1024],
  info: ["infoSecret", "account-info", "账号补充信息", 4000],
};

async function accountRow(db, machine, id) {
  const [[row]] = await db.execute(
    "SELECT * FROM machine_accounts WHERE machineId=? AND id=? FOR UPDATE",
    [machine.id, recordId(id)],
  );
  if (!row) missing();
  return row;
}

export async function mutateAccount(db, actor, machine, id, input) {
  requireObject(input);
  const row = id == null ? null : await accountRow(db, machine, id);
  if (row) checkVersion(row, input.version);
  const typeId = recordId(input.typeId ?? row?.typeId);
  const type =
    typeId !== row?.typeId
      ? await usableItem(db, "accountTypes", typeId, machine.ownerId)
      : (
          await db.execute("SELECT systemKey FROM account_types WHERE id=?", [
            typeId,
          ])
        )[0][0];
  const name = text(input.name ?? row?.name, "账号显示名称", 160, {
    required: true,
  });
  const expiresOn = date(
    Object.hasOwn(input, "expiresOn") ? input.expiresOn : row?.expiresOn,
    "账号到期日期",
  );
  if (input.active !== undefined && typeof input.active !== "boolean")
    invalid("账号启用状态无效");
  const active = input.active ?? !!(row?.active ?? 1);
  const proposedLogin =
    input.login == null
      ? ""
      : text(input.login, "登录标识", 256, { secret: true });
  if (
    input.confirmDuplicate !== true &&
    (!row || name !== row.name || typeId !== row.typeId || proposedLogin)
  ) {
    const [others] = await db.execute(
      "SELECT typeId,name,loginSecret FROM machine_accounts WHERE machineId=? AND id<>?",
      [machine.id, row?.id ?? 0],
    );
    const duplicate = others.some(
      (other) =>
        (other.typeId === typeId &&
          other.name.toLowerCase() === name.toLowerCase()) ||
        (proposedLogin &&
          other.loginSecret &&
          openSecret(other.loginSecret, "account-login") === proposedLogin),
    );
    if (duplicate)
      conflict("该设备已有相同登录标识或同类型同名账号，请核对后确认另存");
  }
  const isClaude = type.systemKey === "claude";
  const sameSubscription = isClaude && typeId === row?.typeId;
  const oldCycle = sameSubscription ? (row.billingCycle ?? "monthly") : null;
  if (!isClaude && (input.billingCycle != null || input.autoRenew === true))
    invalid("订阅周期和自动续期仅适用于 Claude 账号");
  if (input.autoRenew !== undefined && typeof input.autoRenew !== "boolean")
    invalid("自动续期设置无效");
  const billingCycle = isClaude
    ? (input.billingCycle ?? oldCycle ?? "monthly")
    : null;
  if (isClaude && !["monthly", "yearly"].includes(billingCycle))
    invalid("请选择月付或年付");
  const subscriptionRef = isClaude
    ? Object.hasOwn(input, "subscriptionRef")
      ? text(input.subscriptionRef, "渠道订阅编号", 191) || null
      : sameSubscription
        ? row.subscriptionRef
        : null
    : null;
  if (!isClaude && input.subscriptionRef) invalid("仅 Claude 账号支持绑定订阅");
  const productCode = isClaude
    ? Object.hasOwn(input, "productCode")
      ? text(input.productCode, "渠道商品编号", 160) || null
      : sameSubscription
        ? row.productCode
        : null
    : null;
  const rawAmount = isClaude
    ? Object.hasOwn(input, "renewalAmount")
      ? amount(input.renewalAmount)
      : sameSubscription
        ? row.renewalAmount
        : null
    : null;
  const renewalAmount = rawAmount == null ? null : Number(rawAmount).toFixed(2);
  if (renewalAmount !== null && Number(renewalAmount) <= 0)
    invalid("续费金额必须大于零");
  const renewalCurrency = isClaude
    ? Object.hasOwn(input, "renewalCurrency")
      ? text(input.renewalCurrency, "续费币种", 3).toUpperCase() || null
      : sameSubscription
        ? row.renewalCurrency
        : null
    : null;
  if (renewalCurrency !== null && !/^[A-Z]{3}$/.test(renewalCurrency))
    invalid("续费币种需要三位英文字母");
  const configured = !!(
    subscriptionRef &&
    productCode &&
    renewalAmount &&
    renewalCurrency
  );
  if (input.autoRenew === true && (!active || !expiresOn || !configured))
    invalid("请先启用账号，填写有效期、渠道订阅编号、商品编号、金额与币种");
  const autoRenew = !!(
    isClaude &&
    active &&
    expiresOn &&
    configured &&
    (input.autoRenew ?? (sameSubscription && row.autoRenew))
  );
  let autoRenewRevision = autoRenew ? (row?.autoRenewRevision ?? null) : null;
  const termsChanged =
    !row?.autoRenew ||
    subscriptionRef !== row.subscriptionRef ||
    billingCycle !== row.billingCycle ||
    productCode !== row.productCode ||
    renewalAmount !== row.renewalAmount ||
    renewalCurrency !== row.renewalCurrency;
  if (autoRenew && (termsChanged || input.confirmAutoRenew === true)) {
    const config = await loadRenewalProvider(db);
    if (!config) conflict("请先配置可用续费渠道");
    if (input.confirmAutoRenew !== true)
      invalid("请确认授权该订阅按当前渠道与周期自动续费");
    if (input.providerVersion !== config.revision)
      conflict("续费渠道已更新，请刷新后重新确认授权");
    autoRenewRevision = config.revision;
  }
  const billingAnchorOn =
    isClaude && expiresOn
      ? sameSubscription &&
        expiresOn === row.expiresOn &&
        billingCycle === oldCycle
        ? row.billingAnchorOn || expiresOn
        : expiresOn
      : null;
  const data = {
    name,
    typeId,
    expiresOn,
    active,
    billingCycle,
    autoRenew,
    billingAnchorOn,
    subscriptionRef,
    autoRenewRevision,
    productCode,
    renewalAmount,
    renewalCurrency,
  };
  const changes = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === "billingAnchorOn") continue;
    const old = !row
      ? null
      : k === "active" || k === "autoRenew"
        ? !!row[k]
        : row[k];
    if (!row && k === "autoRenew" && !v) continue;
    if (old !== v) changes[k] = [old, v];
  }
  const clear = input.clearFields ?? [];
  if (!Array.isArray(clear) || clear.some((k) => !Object.hasOwn(secrets, k)))
    invalid("清除字段无效");
  for (const [key, [column, aad, label, limit]] of Object.entries(secrets)) {
    if (clear.includes(key)) {
      if (input[key]) invalid("清除与替换凭据不能同时提交");
      if (row?.[column]) {
        data[column] = null;
        changes[key] = "已清除";
      }
    } else if (Object.hasOwn(input, key) && input[key] !== "") {
      const value = text(input[key], label, limit, { secret: true });
      if (value) {
        data[column] = seal(value, aad);
        changes[key] = row?.[column] ? "已替换" : "已设置";
      }
    }
  }
  let accountId = row?.id;
  if (row && !Object.keys(changes).length)
    return { id: row.id, version: row.version };
  if (row) {
    if (
      [
        "typeId",
        "subscriptionRef",
        "expiresOn",
        "billingCycle",
        "active",
        "productCode",
        "renewalAmount",
        "renewalCurrency",
      ].some((k) => Object.hasOwn(changes, k))
    ) {
      await assertNoUnsettledOrder(db, row.id);
    }
    await patchRow(db, "machine_accounts", row.id, data);
  } else {
    const keys = Object.keys(data);
    const [res] = await db.execute(
      "INSERT INTO machine_accounts (machineId," +
        keys.join(",") +
        ") VALUES (" +
        Array(keys.length + 1)
          .fill("?")
          .join(",") +
        ")",
      [machine.id, ...Object.values(data)],
    );
    accountId = res.insertId;
  }
  await auditEvent(
    db,
    actor,
    machine,
    row ? "account.updated" : "account.created",
    changes,
    "account",
    accountId,
  );
  return { id: accountId, version: (row?.version ?? 0) + 1 };
}

export function saveAccount(actor, machineId, id, input) {
  return transaction(async (db) =>
    mutateAccount(db, actor, await machineRow(db, actor, machineId), id, input),
  );
}

export async function renewAccount(actor, machineId, id, input) {
  if (input.confirmedPaid !== true)
    invalid("请明确确认已在渠道完成付款后再补登记");
  const receiptRef = text(input.receiptRef, "付款凭据编号", 191, {
    required: true,
  });
  return transaction(async (db) => {
    const machine = await machineRow(db, actor, machineId);
    const account = await accountRow(db, machine, id);
    checkVersion(account, input.version);
    await assertNoUnsettledOrder(db, account.id);
    const [[type]] = await db.execute(
      "SELECT systemKey FROM account_types WHERE id=?",
      [account.typeId],
    );
    if (type.systemKey !== "claude")
      invalid("仅 Claude 账号可按订阅周期登记续期");
    if (!account.active || !account.expiresOn)
      conflict("请先启用账号并填写到期日");
    const billingCycle = account.billingCycle || "monthly";
    const anchor = account.billingAnchorOn || account.expiresOn;
    const end = advanceBillingDate(account.expiresOn, billingCycle, anchor);
    if (!end) invalid("续期后日期超出可保存范围");
    const [[paid]] = await db.execute(
      "SELECT id FROM renewal_orders WHERE accountId=? AND previousExpiresOn=? AND status='succeeded'",
      [id, account.expiresOn],
    );
    if (paid) conflict("该期已有确认成功的渠道订单");
    const [receipts] = await db.execute(
      "SELECT receiptSecret FROM manual_renewal_receipts WHERE accountId=? FOR UPDATE",
      [account.id],
    );
    if (
      receipts.some(
        ({ receiptSecret }) =>
          openSecret(receiptSecret, "renewal-receipt").trim() === receiptRef,
      )
    )
      conflict("这张付款凭据已用于该账号的续期登记");
    await db.execute(
      "INSERT INTO manual_renewal_receipts(machineId,accountId,actorId,previousExpiresOn,expiresOn,receiptSecret) VALUES (?,?,?,?,?,?)",
      [
        machine.id,
        account.id,
        actor.id,
        account.expiresOn,
        end,
        seal(receiptRef, "renewal-receipt"),
      ],
    );
    await patchRow(db, "machine_accounts", id, {
      expiresOn: end,
      billingCycle,
      billingAnchorOn: anchor,
    });
    await auditEvent(
      db,
      actor,
      machine,
      "account.renewed",
      {
        expiresOn: [account.expiresOn, end],
        billingCycle,
        periods: 1,
        receiptRef: "已记录",
      },
      "account",
      account.id,
    );
    return {
      id: account.id,
      version: account.version + 1,
      expiresOn: end,
      nextRenewalOn: advanceBillingDate(end, billingCycle, anchor),
    };
  });
}

export function deleteAccount(actor, machineId, id, input = {}) {
  return transaction(async (db) => {
    const machine = await machineRow(db, actor, machineId);
    const account = await accountRow(db, machine, id);
    checkVersion(account, input.version);
    await assertNoUnsettledOrder(db, account.id);

    // Re-running the legacy migration must not recover a deleted credential.
    if (account.legacyKey === "macos") {
      await db.execute(
        "UPDATE machines SET macLoginAccount=NULL,macLoginSecret=NULL WHERE id=?",
        [machine.id],
      );
    } else if (account.legacyKey === "claude") {
      await db.execute(
        "UPDATE machines SET claudeAccount=NULL,claudeSecret=NULL,claudeExpiresOn=NULL WHERE id=?",
        [machine.id],
      );
    }
    await db.execute(
      "DELETE FROM machine_accounts WHERE machineId=? AND id=?",
      [machine.id, account.id],
    );
    await auditEvent(
      db,
      actor,
      machine,
      "account.deleted",
      { name: [account.name, null], typeId: [account.typeId, null] },
      "account",
      account.id,
    );
    return { id: account.id, machineId: machine.id };
  });
}

export async function accountCredential(actor, machineId, id, input) {
  return transaction(async (db) => {
    const m = await machineRow(db, actor, machineId);
    const row = await accountRow(db, m, id);
    const { field, action = "view" } = input;
    if (!Object.hasOwn(secrets, field) || !["view", "copy"].includes(action))
      invalid("凭据操作无效");
    const [column, aad] = secrets[field];
    await auditEvent(
      db,
      actor,
      m,
      "credential." + action,
      { field },
      "account",
      row.id,
    );
    return { value: openSecret(row[column], aad) };
  });
}
