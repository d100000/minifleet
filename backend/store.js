import { randomInt } from "node:crypto";
import { audit, requireAdmin } from "./access.js";
import {
  date,
  invalid,
  openSecret,
  recordId,
  RequestError,
  seal,
  text,
  today,
  transaction,
} from "./domain-db.js";
import {
  auditEvent,
  checkVersion,
  conflict,
  machineRow,
  patchRow,
  requireObject,
  scopeOf,
  validOwner,
} from "./domain-common.js";
import { defaultCategory, usableItem } from "./domain-dictionaries.js";
import { mutateAccount } from "./domain-accounts.js";
import { advanceBillingDate } from "./billing-calendar.js";
import { loadRenewalOrders } from "./renewal-orders.js";
export {
  requestRenewal,
  reconcileRenewal,
  checkRenewal,
} from "./renewal-orders.js";
import { auditRows } from "./domain-audit.js";
export { pool, RequestError, recordId, seal, openSecret } from "./domain-db.js";
export { readAudit } from "./domain-audit.js";
export { saveDictionary, deleteDictionary } from "./domain-dictionaries.js";
export {
  saveAccount,
  renewAccount,
  deleteAccount,
  accountCredential,
} from "./domain-accounts.js";
export {
  createLease,
  changeLeaseEndDate,
  renewLease,
  returnLease,
  deliverLease,
} from "./domain-leases.js";
export { transferMachine } from "./domain-transfer.js";
const codeAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function newMachineCode() {
  let code;
  do {
    code = Array.from(
      { length: 20 },
      () => codeAlphabet[randomInt(codeAlphabet.length)],
    ).join("");
  } while (!/[A-Z]/.test(code) || !/[0-9]/.test(code));
  return code;
}

async function insertMachine(db, data) {
  const columns = ["uniqueCode", ...Object.keys(data)];
  const query = `INSERT INTO machines (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const uniqueCode = newMachineCode();
    try {
      const [result] = await db.execute(query, [
        uniqueCode,
        ...Object.values(data),
      ]);
      return { id: result.insertId, uniqueCode };
    } catch (error) {
      const codeCollision =
        error.code === "ER_DUP_ENTRY" &&
        /for key '(?:[^']+\.)?uq_machines_unique_code'$/.test(error.sqlMessage);
      if (!codeCollision) throw error;
    }
  }
  throw new RequestError(503, "暂时无法分配设备唯一码，请重试");
}

const fields = {
  machineId: ["机器 ID", 100],
  uuId: ["UU 远程 ID", 128],
  name: ["设备名称", 160],
  model: ["机型", 160],
  chip: ["芯片", 128],
  memory: ["内存", 80],
  storage: ["存储", 80],
  serial: ["序列号", 128],
  os: ["系统版本", 128],
  notes: ["设备备注", 4000],
};
function machineData(input, creating) {
  for (const key of [
    "uniqueCode",
    "creatorId",
    "maintenance",
    "macAccount",
    "macPassword",
    "claudeName",
    "claudeInfo",
    "claudeExpiresOn",
  ]) {
    if (Object.hasOwn(input, key)) invalid("此字段请通过相应业务入口修改");
  }
  if (!creating) {
    for (const field of ["uuId", "uuPassword"]) {
      if (
        Object.hasOwn(input, field) &&
        (input[field] == null ||
          (typeof input[field] === "string" && !input[field].trim()))
      ) {
        const error = new RequestError(400, "主 UU 凭据为必填项，无法清除");
        error.auditEntry = {
          action: "credential.clearDenied",
          changes: { field },
        };
        throw error;
      }
    }
  }
  const data = {};
  for (const [k, [label, limit]] of Object.entries(fields)) {
    if (creating || Object.hasOwn(input, k))
      data[k] = text(input[k], label, limit, {
        required: k === "machineId" || k === "uuId",
      });
  }
  for (const [k, label] of Object.entries({
    deliveredAt: "设备交付日期",
    activatedAt: "激活日期",
    macExpiresOn: "设备到期日期",
  })) {
    if (creating || Object.hasOwn(input, k)) data[k] = date(input[k], label);
  }
  if (creating || Object.hasOwn(input, "uuPassword")) {
    data.uuSecret = seal(
      text(input.uuPassword, "UU 远程密码", 1024, {
        required: true,
        secret: true,
      }),
      "uu",
    );
  }
  return data;
}

function machineChanges(previous, data) {
  const changes = {};
  for (const [field, value] of Object.entries(data)) {
    if (value === (previous?.[field] ?? null) || (!previous && value === ""))
      continue;
    if (field === "uuSecret" || field === "uuId")
      changes[field === "uuSecret" ? "uuPassword" : field] = previous
        ? "已替换"
        : "已设置";
    else if (field === "notes") changes[field] = "已变更";
    else changes[field] = [previous?.[field] ?? null, value];
  }
  return changes;
}

async function verifiedDraft(db, actor, id, draftId) {
  if (
    typeof draftId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      draftId,
    )
  )
    invalid("AI 草稿引用无效");
  const [[entry]] = await db.execute(
    "SELECT id FROM audit_events WHERE actorId=? AND action='ai.parse' AND objectType='aiDraft' AND objectId=? AND result='success' AND machineId <=> ? AND createdAt>=UTC_TIMESTAMP(3)-INTERVAL 10 MINUTE LIMIT 1",
    [actor.id, draftId, id],
  );
  if (!entry) invalid("AI 草稿已失效或不属于当前设备，请重新解析");
  return draftId;
}

export async function saveMachine(actor, id, input) {
  return transaction(async (db) => {
    const current = id == null ? null : await machineRow(db, actor, id);
    if (current) {
      checkVersion(current, input.version);
      if (Object.hasOwn(input, "ownerId")) invalid("请使用负责人交接功能");
    }
    const data = machineData(input, !current);
    const accounts = input.accounts ?? [];
    if (!Array.isArray(accounts) || accounts.length > 100)
      invalid("每次最多同时填写 100 条账号");
    if (
      !current &&
      actor.role !== "admin" &&
      input.ownerId != null &&
      Number(input.ownerId) !== actor.id
    )
      throw new RequestError(403, "只能为本人建设备");
    const ownerId =
      current?.ownerId ?? (await validOwner(db, input.ownerId ?? actor.id));
    if (ownerId !== actor.id && !current) requireAdmin(actor);
    const category =
      input.categoryId != null
        ? recordId(input.categoryId)
        : (current?.categoryId ?? (await defaultCategory(db, ownerId)));
    if (category !== current?.categoryId)
      data.categoryId = (
        await usableItem(db, "categories", category, ownerId)
      ).id;
    if (!current) {
      data.ownerId = ownerId;
      data.creatorId = actor.id;
    }
    const changes = machineChanges(current, data);
    if (input.aiDraftId)
      changes.draftId = await verifiedDraft(
        db,
        actor,
        current?.id ?? null,
        input.aiDraftId,
      );
    let machine = current;
    if (!current) {
      machine = { ...(await insertMachine(db, data)), ownerId, version: 1 };
      await auditEvent(db, actor, machine, "machine.created", changes);
    } else if (Object.keys(changes).length) {
      await patchRow(db, "machines", id, data);
      machine = { ...current, version: current.version + 1 };
      await auditEvent(db, actor, machine, "machine.updated", changes);
    }
    const savedAccounts = [];
    for (const account of accounts) {
      requireObject(account);
      savedAccounts.push(
        await mutateAccount(db, actor, machine, account.id ?? null, account),
      );
    }
    return {
      id: machine.id,
      version: machine.version,
      uniqueCode: machine.uniqueCode,
      accounts: savedAccounts,
    };
  });
}

export async function credentials(actor, id, { field, action = "view" } = {}) {
  return transaction(async (db) => {
    const m = await machineRow(db, actor, id);
    if (
      !["uuId", "uuPassword"].includes(field) ||
      !["view", "copy"].includes(action)
    )
      invalid("请选择一项 UU 凭据及有效操作");
    await auditEvent(db, actor, m, "credential." + action, { field });
    return { value: field === "uuId" ? m.uuId : openSecret(m.uuSecret, "uu") };
  });
}

export async function machineAction(actor, id, input) {
  return transaction(async (db) => {
    const m = await machineRow(db, actor, id);
    const { action, field, result } = input;
    if (!["detail", "copyCode", "copyResult"].includes(action))
      invalid("记录操作无效");
    const changes = {};
    if (action === "copyResult") {
      if (
        ![
          "login",
          "password",
          "info",
          "uniqueCode",
          "uuId",
          "uuPassword",
        ].includes(field) ||
        !["success", "failure"].includes(result)
      )
        invalid("复制结果无效");
      changes.field = field;
      changes.status = result;
    }
    await auditEvent(db, actor, m, "machine." + action, changes);
    return action === "copyCode" ? { value: m.uniqueCode } : { id: m.id };
  });
}

export async function setMaintenance(actor, id, input) {
  if (typeof input.maintenance !== "boolean") invalid("请选择维护状态");
  return transaction(async (db) => {
    const m = await machineRow(db, actor, id);
    checkVersion(m, input.version);
    if (!!m.maintenance === input.maintenance)
      return { id, version: m.version };
    if (input.maintenance) {
      const [[active]] = await db.execute(
        "SELECT id FROM leases WHERE activeMachineId=?",
        [id],
      );
      if (active) conflict("设备正在出租，请先办理归还");
    }
    await patchRow(db, "machines", id, { maintenance: input.maintenance });
    await auditEvent(db, actor, m, "maintenance.changed", {
      maintenance: [!!m.maintenance, input.maintenance],
    });
    return { id, version: m.version + 1 };
  });
}

function utc(row) {
  return { ...row, createdAt: row.createdAt.replace(" ", "T") + "Z" };
}

export async function bootstrap(actor, options = {}) {
  const owner = scopeOf(actor, options);
  return transaction(async (db) => {
    const filter = owner === null ? "" : " WHERE m.ownerId=?",
      args = owner === null ? [] : [owner];
    const [machineRows] = await db.execute(
      "SELECT m.id,m.ownerId,m.creatorId,m.categoryId,m.version,m.uniqueCode,m.machineId,m.name,m.deliveredAt,m.activatedAt,m.macExpiresOn,m.model,m.chip,m.memory,m.storage,m.serial,m.os,m.notes,m.maintenance,m.createdAt,u.displayName AS ownerName FROM machines m JOIN users u ON u.id=m.ownerId" +
        filter +
        " ORDER BY m.id DESC",
      args,
    );
    const [leaseRows] = await db.execute(
      "SELECT l.id,l.machineId,l.customer,l.contact,l.startDate,l.endDate,l.amount,l.notes,l.returnedAt,l.deliveredAt,l.version,l.coverageNote,l.createdAt," +
        "LAG(l.returnedAt) OVER (PARTITION BY l.machineId ORDER BY l.id) AS previousReturnedAt FROM leases l JOIN machines m ON m.id=l.machineId" +
        filter +
        " ORDER BY l.id DESC",
      args,
    );
    const [accounts] = await db.execute(
      "SELECT a.id,a.machineId,a.typeId,a.name,a.expiresOn,a.active,a.version," +
        "IF(t.systemKey='claude',COALESCE(a.billingCycle,'monthly'),NULL) AS billingCycle," +
        "IF(t.systemKey='claude',a.autoRenew,0) AS autoRenew,a.billingAnchorOn,a.subscriptionRef,a.productCode,a.renewalAmount,a.renewalCurrency," +
        "a.loginSecret IS NOT NULL AS hasLogin,a.passwordSecret IS NOT NULL AS hasPassword,a.infoSecret IS NOT NULL AS hasInfo " +
        "FROM machine_accounts a JOIN machines m ON m.id=a.machineId JOIN account_types t ON t.id=a.typeId" +
        filter +
        " ORDER BY a.id",
      args,
    );
    const dicts = {};
    for (const [kind, table] of [
      ["categories", "categories"],
      ["accountTypes", "account_types"],
    ]) {
      const [rows] = await db.execute(
        "SELECT id,name,ownerId,active,sortOrder,systemKey,version,everUsed FROM " +
          table +
          (actor.role === "admin"
            ? ""
            : " WHERE ownerId IS NULL OR ownerId=?") +
          " ORDER BY sortOrder,id",
        actor.role === "admin" ? [] : args,
      );
      dicts[kind] = rows.map((row) => ({
        ...row,
        active: !!row.active,
        everUsed: !!row.everUsed,
      }));
    }
    const activity = await auditRows(db, actor, options, true);
    const [[channel]] = await db.query(
      "SELECT version,name,enabled FROM renewal_provider_versions ORDER BY version DESC LIMIT 1",
    );
    const renewalOrders = await loadRenewalOrders(db, owner);
    const latest = new Map();
    for (const order of renewalOrders)
      if (!latest.has(order.accountId)) latest.set(order.accountId, order);
    await audit(db, actor, {
      action: "scope.read",
      objectType: "workspace",
      ownerId: owner,
      changes: { scope: options.scope ?? "mine", count: machineRows.length },
    });
    return {
      today: today(),
      renewalProviderReady: !!channel?.enabled,
      renewalProviderVersion: channel?.version || 0,
      renewalProviderName: channel?.enabled ? channel.name : "",
      machines: machineRows.map((row) =>
        utc({ ...row, maintenance: !!row.maintenance }),
      ),
      leases: leaseRows.map(utc),
      renewalOrders,
      accounts: accounts.map(({ billingAnchorOn, ...row }) => ({
        ...row,
        active: !!row.active,
        autoRenew: !!row.autoRenew,
        latestRenewalOrder: latest.get(row.id) ?? null,
        nextRenewalOn: advanceBillingDate(
          row.expiresOn,
          row.billingCycle,
          billingAnchorOn,
        ),
        hasLogin: !!row.hasLogin,
        hasPassword: !!row.hasPassword,
        hasInfo: !!row.hasInfo,
      })),
      ...dicts,
      activity,
    };
  });
}
