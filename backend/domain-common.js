import { audit } from "./access.js";
import { invalid, recordId, RequestError } from "./domain-db.js";

export function missing() {
  throw new RequestError(404, "记录不存在或已移交，请刷新列表");
}
export function conflict(message) {
  throw new RequestError(409, message);
}
export function checkVersion(row, value) {
  if (
    value == null ||
    !Number.isInteger(Number(value)) ||
    Number(value) !== row.version
  ) {
    conflict("记录已更新，请刷新后重试");
  }
}

export async function machineRow(db, actor, machineId) {
  const id = recordId(machineId);
  const params = [id];
  let scope = "";
  if (actor.role !== "admin") {
    scope = " AND ownerId=?";
    params.push(actor.id);
  }
  const [[row]] = await db.execute(
    "SELECT * FROM machines WHERE id=?" + scope + " FOR UPDATE",
    params,
  );
  if (!row) missing();
  return row;
}

export function auditEvent(
  db,
  actor,
  machine,
  action,
  changes = {},
  objectType = "machine",
  objectId = machine?.id,
) {
  return audit(db, actor, {
    machineId: machine?.id,
    ownerId: machine?.ownerId,
    objectType,
    objectId,
    action,
    changes,
  });
}

export function patchRow(db, table, id, data, versioned = true) {
  const keys = Object.keys(data);
  const assignments = keys.map((key) => key + "=?");
  if (versioned) assignments.push("version=version+1");
  return db.execute(
    "UPDATE " + table + " SET " + assignments.join(",") + " WHERE id=?",
    [...Object.values(data), id],
  );
}

export function requireObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid("填写内容无效");
  return value;
}

export async function validOwner(db, ownerId) {
  const [[user]] = await db.execute(
    "SELECT id FROM users WHERE id=? AND enabled=1 FOR SHARE",
    [recordId(ownerId)],
  );
  if (!user) invalid("请选择启用的负责人");
  return user.id;
}

export function scopeOf(actor, { scope = "mine", ownerId } = {}) {
  if (scope === "mine") return actor.id;
  if (scope !== "all") invalid("查看范围无效");
  if (actor.role !== "admin") throw new RequestError(403, "需要管理员权限");
  return ownerId ? recordId(ownerId) : null;
}
