import { audit } from "./access.js";
import {
  invalid,
  recordId,
  text,
  RequestError,
  transaction,
} from "./domain-db.js";
import {
  checkVersion,
  conflict,
  missing,
  patchRow,
  validOwner,
} from "./domain-common.js";

const tables = new Map([
  ["categories", "categories"],
  ["accountTypes", "account_types"],
]);
function tableOf(kind) {
  const table = tables.get(kind);
  if (!table) invalid("字典类型无效");
  return table;
}

export async function usableItem(db, kind, id, ownerId) {
  const table = tableOf(kind);
  const [[row]] = await db.execute(
    "SELECT * FROM " +
      table +
      " WHERE id=? AND (ownerId IS NULL OR ownerId=?) FOR UPDATE",
    [recordId(id), ownerId],
  );
  if (!row || !row.active) invalid("请选择负责人可用的启用分类或账号类型");
  if (!row.everUsed)
    await db.execute("UPDATE " + table + " SET everUsed=1 WHERE id=?", [
      row.id,
    ]);
  return row;
}

export async function defaultCategory(db, ownerId) {
  const [[row]] = await db.execute(
    "SELECT id FROM categories WHERE active=1 AND (ownerId IS NULL OR ownerId=?) ORDER BY CASE WHEN systemKey='mac' THEN 0 ELSE 1 END,sortOrder,id LIMIT 1",
    [ownerId],
  );
  if (!row) invalid("请先建立并启用一个设备分类");
  return row.id;
}

async function lockItems(db, table) {
  // Both public and private names participate in collision checks. Serialize edits
  // on a stable, seeded row even when the requested name has never been used.
  await db.query(
    "SELECT id FROM " +
      table +
      " WHERE systemKey IS NOT NULL ORDER BY id LIMIT 1 FOR UPDATE",
  );
}

async function recordDictionary(db, actor, kind, item, action, changes) {
  const eventId = await audit(db, actor, {
    objectType: kind,
    objectId: item.id,
    ownerId: item.ownerId,
    action: kind + "." + action,
    changes,
  });
  const refs =
    kind === "categories"
      ? "SELECT ?,id FROM machines WHERE categoryId=?"
      : "SELECT DISTINCT ?,machineId FROM machine_accounts WHERE typeId=?";
  await db.execute("INSERT INTO audit_machines(eventId,machineId) " + refs, [
    eventId,
    item.id,
  ]);
}

export async function saveDictionary(actor, kind, id, input) {
  const table = tableOf(kind);
  return transaction(async (db) => {
    await lockItems(db, table);
    let item;
    if (id != null) {
      [[item]] = await db.execute(
        "SELECT * FROM " + table + " WHERE id=? FOR UPDATE",
        [recordId(id)],
      );
      if (
        !item ||
        (actor.role !== "admin" &&
          item.ownerId !== actor.id &&
          item.ownerId !== null)
      )
        missing();
      if (actor.role !== "admin" && item.ownerId === null)
        throw new RequestError(403, "公共字典由管理员维护");
      if (Object.hasOwn(input, "ownerId") && input.ownerId !== item.ownerId)
        invalid("字典归属不能修改");
      checkVersion(item, input.version);
    }
    const ownerId = item
      ? item.ownerId
      : Object.hasOwn(input, "ownerId")
        ? input.ownerId
        : actor.id;
    if (actor.role !== "admin" && Number(ownerId) !== actor.id)
      throw new RequestError(403, "只能管理个人字典项");
    if (ownerId !== null && !item) await validOwner(db, ownerId);
    const name = text(input.name ?? item?.name, "名称", 32, { required: true });
    const sortOrder = Number(input.sortOrder ?? item?.sortOrder ?? 0);
    if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 65535)
      invalid("排序值应为 0 至 65535 的整数");
    if (input.active !== undefined && typeof input.active !== "boolean")
      invalid("启用状态无效");
    const active = input.active ?? !!(item?.active ?? 1);
    const [[dup]] = await db.execute(
      "SELECT id FROM " +
        table +
        " WHERE id<>? AND LOWER(name)=LOWER(?) AND (? IS NULL OR ownerId IS NULL OR ownerId=?) LIMIT 1 FOR UPDATE",
      [item?.id ?? 0, name, ownerId, ownerId],
    );
    if (dup) conflict("同一使用范围已有同名项目");
    if (!item) {
      const [result] = await db.execute(
        "INSERT INTO " +
          table +
          " (name,ownerId,sortOrder,active) VALUES (?,?,?,?)",
        [name, ownerId, sortOrder, active],
      );
      const entry = { id: result.insertId, ownerId };
      await recordDictionary(db, actor, kind, entry, "created", {
        name: [null, name],
      });
      return { id: entry.id, version: 1 };
    }
    const changes = {};
    for (const [k, v] of Object.entries({ name, sortOrder, active })) {
      const old = k === "active" ? !!item.active : item[k];
      if (v !== old) changes[k] = [old, v];
    }
    if (!Object.keys(changes).length)
      return { id: item.id, version: item.version };
    await patchRow(db, table, item.id, { name, sortOrder, active });
    await recordDictionary(db, actor, kind, item, "updated", changes);
    return { id: item.id, version: item.version + 1 };
  });
}

export async function deleteDictionary(actor, kind, id, input = {}) {
  const table = tableOf(kind);
  return transaction(async (db) => {
    await lockItems(db, table);
    const [[item]] = await db.execute(
      "SELECT * FROM " + table + " WHERE id=? FOR UPDATE",
      [recordId(id)],
    );
    if (
      !item ||
      (actor.role !== "admin" &&
        item.ownerId !== actor.id &&
        item.ownerId !== null)
    )
      missing();
    if (actor.role !== "admin" && item.ownerId === null)
      throw new RequestError(403, "公共字典由管理员维护");
    if (input.version != null) checkVersion(item, input.version);
    if (item.systemKey || item.everUsed) conflict("预设项及已使用项可停用");
    await recordDictionary(db, actor, kind, item, "deleted", {
      name: [item.name, null],
    });
    await db.execute("DELETE FROM " + table + " WHERE id=?", [item.id]);
    return { id: item.id };
  });
}

export async function mappedItem(db, actor, kind, from, ownerId, selection) {
  const table = tableOf(kind);
  const [[old]] = await db.execute(
    "SELECT id,ownerId FROM " + table + " WHERE id=? FOR UPDATE",
    [from],
  );
  if (!old) missing();
  if (old.ownerId === null && selection == null) return old.id;
  if (selection == null) invalid("请为接收人选择可用的设备分类和账号类型");
  if (typeof selection !== "object")
    return (await usableItem(db, kind, selection, ownerId)).id;
  const name = text(selection.name, "映射名称", 32, { required: true });
  await lockItems(db, table);
  const [[existing]] = await db.execute(
    "SELECT id FROM " +
      table +
      " WHERE (ownerId IS NULL OR ownerId=?) AND LOWER(name)=LOWER(?) FOR UPDATE",
    [ownerId, name],
  );
  if (existing) return (await usableItem(db, kind, existing.id, ownerId)).id;
  const [newItem] = await db.execute(
    "INSERT INTO " + table + " (name,ownerId,everUsed) VALUES (?,?,1)",
    [name, ownerId],
  );
  await recordDictionary(
    db,
    actor,
    kind,
    { id: newItem.insertId, ownerId },
    "created",
    { name: [null, name] },
  );
  return newItem.insertId;
}
