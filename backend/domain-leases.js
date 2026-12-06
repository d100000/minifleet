import {
  amount,
  date,
  invalid,
  recordId,
  text,
  today,
  transaction,
} from "./domain-db.js";
import {
  auditEvent,
  checkVersion,
  conflict,
  machineRow,
  missing,
  patchRow,
} from "./domain-common.js";

async function lockedLease(db, actor, id) {
  const [[ref]] = await db.execute("SELECT machineId FROM leases WHERE id=?", [
    recordId(id),
  ]);
  if (!ref) missing();
  const machine = await machineRow(db, actor, ref.machineId);
  const [[lease]] = await db.execute(
    "SELECT * FROM leases WHERE machineId=? AND id=? FOR UPDATE",
    [machine.id, id],
  );
  if (!lease) missing();
  return { machine, lease };
}

async function bindings(db, machineId, ids) {
  if (!Array.isArray(ids) || ids.length > 100)
    invalid("随租账号最多可选 100 项");
  const keys = [...new Set(ids.map(recordId))];
  if (!keys.length) return [];
  const [rows] = await db.execute(
    "SELECT id,name,expiresOn,active FROM machine_accounts WHERE machineId=? AND id IN (" +
      keys.map(() => "?").join(",") +
      ") FOR UPDATE",
    [machineId, ...keys],
  );
  if (rows.length !== keys.length || rows.some((row) => !row.active))
    invalid("随租账号已停用或已变更，请重新选择");
  return rows;
}

function coverage(machine, accounts, end, note) {
  const gaps = [
    { name: "设备", expiresOn: machine.macExpiresOn },
    ...accounts,
  ].filter((x) => !x.expiresOn || x.expiresOn < end);
  const message = text(note, "期限处理说明", 512);
  if (gaps.length && !message) {
    const summary = gaps
      .slice(0, 4)
      .map(
        (x) =>
          x.name + (x.expiresOn ? "到期日为 " + x.expiresOn : "期限待核实"),
      )
      .join("、");
    conflict(summary + "，请填写期限处理说明后继续");
  }
  return message;
}

export async function createLease(actor, input) {
  const id = recordId(input.machineId);
  const customer = text(input.customer, "承租人", 160, { required: true });
  const contact = text(input.contact, "联系方式", 160);
  const start = date(input.startDate, "起租日期", true);
  const end = date(input.endDate, "到期日期", true);
  const notes = text(input.notes, "租约备注", 4000);
  const price = amount(input.amount);
  if (start > today() || end < start)
    invalid("起租日期不可晚于今天，到期日期不可早于起租日期");
  return transaction(async (db) => {
    const m = await machineRow(db, actor, id);
    checkVersion(m, input.machineVersion);
    if (m.maintenance) conflict("设备维护中，请先结束维护");
    const [[active]] = await db.execute(
      "SELECT id FROM leases WHERE activeMachineId=?",
      [id],
    );
    if (active) conflict("设备已有进行中的租约");
    const [[previous]] = await db.execute(
      "SELECT MAX(returnedAt) AS latest FROM leases WHERE machineId=?",
      [id],
    );
    if (previous.latest && start < previous.latest)
      invalid("起租日期不能早于上次归还日期 " + previous.latest);
    const accounts = await bindings(db, id, input.accountIds ?? []);
    const note = coverage(m, accounts, end, input.coverageNote);
    const [res] = await db.execute(
      "INSERT INTO leases (machineId,customer,contact,startDate,endDate,amount,notes,coverageNote) VALUES (?,?,?,?,?,?,?,?)",
      [id, customer, contact, start, end, price, notes, note],
    );
    for (const a of accounts)
      await db.execute(
        "INSERT INTO lease_accounts (leaseId,accountId,liveAccountId,label) VALUES (?,?,?,?)",
        [res.insertId, a.id, a.id, a.name],
      );
    await patchRow(db, "machines", m.id, {});
    await auditEvent(
      db,
      actor,
      m,
      "lease.created",
      {
        startDate: [null, start],
        endDate: [null, end],
        amount: [null, price],
        accountIds: [[], accounts.map((a) => a.id)],
        customer: "已设置",
        ...(contact && { contact: "已设置" }),
        ...(note && { coverageNote: "已设置" }),
      },
      "lease",
      res.insertId,
    );
    return { id: res.insertId, version: 1 };
  });
}

async function boundAccountsForCoverage(db, id) {
  const [accounts] = await db.execute(
    "SELECT COALESCE(a.name,CONCAT(la.label,'（已删除）')) AS name,IF(a.active,a.expiresOn,NULL) AS expiresOn " +
      "FROM lease_accounts la LEFT JOIN machine_accounts a ON a.id=la.liveAccountId WHERE la.leaseId=? FOR UPDATE",
    [id],
  );
  return accounts;
}

export async function renewLease(actor, id, input) {
  const end = date(input.endDate, "续租到期日期", true);
  return transaction(async (db) => {
    const { machine, lease } = await lockedLease(db, actor, id);
    checkVersion(lease, input.version);
    if (lease.returnedAt) conflict("设备已归还，无法续租");
    if (end <= lease.endDate) invalid("新到期日期必须晚于原到期日期");
    const accounts = await boundAccountsForCoverage(db, id);
    const note = coverage(machine, accounts, end, input.coverageNote);
    await patchRow(db, "leases", id, { endDate: end, coverageNote: note });
    await auditEvent(
      db,
      actor,
      machine,
      "lease.renewed",
      {
        endDate: [lease.endDate, end],
        ...(note && { coverageNote: "已设置" }),
      },
      "lease",
      id,
    );
    return { id, version: lease.version + 1 };
  });
}

export async function changeLeaseEndDate(actor, id, input) {
  return transaction(async (db) => {
    const { machine, lease } = await lockedLease(db, actor, id);
    checkVersion(lease, input.version);
    const end = date(input.endDate, "约定到期日", true);
    if (end < lease.startDate) invalid("约定到期日不可早于起租日期");
    const historical = lease.returnedAt !== null;
    const result = {
      id: lease.id,
      endDate: end,
      version: lease.version,
      historical,
    };
    if (end === lease.endDate) return result;

    const data = { endDate: end };
    const changes = {
      endDate: [lease.endDate, end],
      status: historical ? "已归还 · 历史约定日期更正" : "在租",
    };
    if (!historical && end > lease.endDate) {
      const accounts = await boundAccountsForCoverage(db, lease.id);
      const explanation = text(input.coverageNote, "期限处理说明", 512);
      const note = coverage(
        machine,
        accounts,
        end,
        explanation || lease.coverageNote,
      );
      if (note !== lease.coverageNote) {
        data.coverageNote = note;
        changes.coverageNote = "已设置";
      }
    }
    await patchRow(db, "leases", lease.id, data);
    await auditEvent(
      db,
      actor,
      machine,
      "lease.endDateChanged",
      changes,
      "lease",
      lease.id,
    );
    return { ...result, version: lease.version + 1 };
  });
}

export async function returnLease(actor, id, input = {}) {
  return transaction(async (db) => {
    const { machine, lease } = await lockedLease(db, actor, id);
    if (lease.returnedAt) return { id, version: lease.version };
    checkVersion(lease, input.version);
    const returnedAt = today();
    await patchRow(db, "leases", id, { returnedAt });
    await patchRow(db, "machines", machine.id, {});
    await auditEvent(
      db,
      actor,
      machine,
      "lease.returned",
      { returnedAt: [null, returnedAt] },
      "lease",
      id,
    );
    return { id, version: lease.version + 1 };
  });
}

export async function deliverLease(actor, id, input) {
  return transaction(async (db) => {
    const { machine, lease } = await lockedLease(db, actor, id);
    const currentDay = today();
    const deliveredAt = date(
      input.deliveredAt ?? currentDay,
      "实际交付日",
      true,
    );
    if (lease.deliveredAt === deliveredAt)
      return { id, version: lease.version };
    checkVersion(lease, input.version);
    if (deliveredAt > currentDay)
      invalid("实际交付日不能晚于今天 " + currentDay);
    if (lease.returnedAt && deliveredAt > lease.returnedAt)
      invalid("实际交付日不能晚于本次归还日 " + lease.returnedAt);
    const [[previous]] = await db.execute(
      "SELECT returnedAt FROM leases WHERE machineId=? AND id<? ORDER BY id DESC LIMIT 1",
      [machine.id, lease.id],
    );
    if (previous?.returnedAt && deliveredAt < previous.returnedAt)
      invalid("实际交付日不能早于上一份租约的归还日 " + previous.returnedAt);
    await patchRow(db, "leases", id, { deliveredAt });
    await auditEvent(
      db,
      actor,
      machine,
      lease.deliveredAt ? "lease.deliveryCorrected" : "lease.delivered",
      { deliveredAt: [lease.deliveredAt, deliveredAt] },
      "lease",
      id,
    );
    return { id, version: lease.version + 1 };
  });
}
