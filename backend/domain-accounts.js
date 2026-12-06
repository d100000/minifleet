import {
  date,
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
  if (typeId !== row?.typeId)
    await usableItem(db, "accountTypes", typeId, machine.ownerId);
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
  const data = { name, typeId, expiresOn, active };
  const changes = {};
  for (const [k, v] of Object.entries(data)) {
    const old = !row ? null : k === "active" ? !!row.active : row[k];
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

export function deleteAccount(actor, machineId, id, input = {}) {
  return transaction(async (db) => {
    const machine = await machineRow(db, actor, machineId);
    const account = await accountRow(db, machine, id);
    checkVersion(account, input.version);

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
