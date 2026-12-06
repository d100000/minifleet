import { audit } from "./access.js";
import { date, invalid, recordId, transaction } from "./domain-db.js";
import { machineRow, scopeOf } from "./domain-common.js";

const titles = {
  "renewal.providerConfigured": "修改续费渠道",
  "machine.created": "新增设备",
  "machine.updated": "更新设备档案",
  "machine.transferred": "交接负责人",
  "maintenance.changed": "变更维护状态",
  "lease.created": "登记出租",
  "lease.delivered": "确认租户交付",
  "lease.deliveryCorrected": "更正租户交付日",
  "lease.renewed": "办理续租",
  "lease.endDateChanged": "修改租约到期日",
  "lease.returned": "办理归还",
  "account.created": "添加设备账号",
  "account.updated": "修改设备账号",
  "account.deleted": "删除设备账号",
  "account.renewed": "人工登记 Claude 账号续期",
  "renewal.pending": "创建渠道续费订单",
  "renewal.processing": "向渠道提交续费订单",
  "renewal.succeeded": "确认渠道续费成功",
  "renewal.failed": "渠道续费未完成",
  "renewal.unknown": "续费结果待核对",
  "account.channelRenewed": "渠道确认后更新到期日",
  "account.autoRenewed": "自动顺延 Claude 账期",
  "machine.detail": "查看设备详情",
  "credential.view": "查看凭据",
  "credential.copy": "请求复制凭据",
  "machine.copyCode": "请求复制设备唯一码",
  "machine.copyResult": "反馈复制结果",
  "categories.created": "添加设备分类",
  "categories.updated": "修改设备分类",
  "categories.deleted": "删除设备分类",
  "accountTypes.created": "添加账号类型",
  "accountTypes.updated": "修改账号类型",
  "accountTypes.deleted": "删除账号类型",
  "scope.read": "读取工作区",
  "audit.read": "查询操作日志",
  "credential.clearDenied": "拒绝清空 UU 主凭据",
  "request.failed": "请求失败",
  "auth.login": "登录后台",
  "auth.logout": "退出后台",
  "system.migrated": "升级数据",
  "ai.parse": "AI 解析",
  "credentials.viewed": "历史凭据查看",
};
const labels = {
  ownerId: "负责人",
  creatorId: "创建人",
  categoryId: "设备分类",
  typeId: "账号类型",
  expiresOn: "账号到期日",
  billingCycle: "订阅周期",
  autoRenew: "自动续费",
  autoRenewRevision: "授权渠道版本",
  subscriptionRef: "渠道订阅绑定",
  productCode: "商品编号",
  renewalAmount: "续费金额",
  renewalCurrency: "续费币种",
  detailCode: "订单结果",
  receiptRef: "付款凭据编号",
  periods: "续期期数",
  macExpiresOn: "设备到期日",
  deliveredAt: "交付日",
  activatedAt: "激活日",
  startDate: "起租日",
  endDate: "租约到期日",
  returnedAt: "归还日",
  amount: "约定金额",
  name: "名称",
  notes: "备注",
  machineId: "机器 ID",
  maintenance: "维护状态",
  active: "启用状态",
  accountIds: "随租账号",
  customer: "租户",
  contact: "联系方式",
  coverageNote: "期限处理说明",
  uuId: "UU ID",
  uuPassword: "UU 密码",
  login: "登录标识",
  password: "密码",
  info: "敏感补充信息",
  field: "字段",
  count: "数量",
  draftId: "草稿编号",
  sortOrder: "排序",
  model: "机型",
  chip: "芯片",
  memory: "内存",
  storage: "存储",
  serial: "序列号",
  os: "系统",
};
function label(action) {
  return titles[action] || action;
}
export async function auditRows(db, actor, filters = {}, bootstrap = false) {
  const currentScope = scopeOf(actor, filters);
  const owner = !bootstrap && filters.scope === "all" ? null : currentScope;
  const where = [],
    params = [];
  if (owner !== null) {
    // Dictionary events follow the devices that referenced the dictionary at the time.
    // Account-free login events and private dictionary actions remain personal.
    const clauses = [
      "m.ownerId=?",
      "EXISTS (SELECT 1 FROM audit_machines x JOIN machines d ON d.id=x.machineId WHERE x.eventId=e.id AND d.ownerId=?)",
      "(e.machineId IS NULL AND e.ownerId=? AND e.objectType IN ('categories','accountTypes'))",
    ];
    params.push(owner, owner, owner);
    if (owner === actor.id) {
      clauses.push(
        "(e.machineId IS NULL AND e.actorId=? AND (e.action LIKE 'auth.%' OR e.action LIKE 'session.%' OR e.action LIKE 'login.%'))",
      );
      params.push(actor.id);
    }
    where.push("(" + clauses.join(" OR ") + ")");
  }
  if (bootstrap || actor.role !== "admin") where.push("e.result='success'");
  if (filters.machineId) {
    await machineRow(db, actor, filters.machineId);
    where.push(
      "(e.machineId=? OR EXISTS (SELECT 1 FROM audit_machines x WHERE x.eventId=e.id AND x.machineId=?))",
    );
    params.push(recordId(filters.machineId), recordId(filters.machineId));
  }
  if (bootstrap) where.push("e.action NOT IN ('scope.read','audit.read')");
  if (filters.actorId) {
    where.push("e.actorId=?");
    params.push(recordId(filters.actorId));
  }
  if (!bootstrap && filters.ownerId && filters.scope === "all") {
    where.push("e.ownerId=?");
    params.push(recordId(filters.ownerId));
  }
  if (filters.action) {
    where.push("e.action=?");
    params.push(String(filters.action));
  }
  if (filters.result) {
    where.push("e.result=?");
    params.push(String(filters.result));
  }
  if (filters.requestId) {
    where.push("e.requestId=?");
    params.push(String(filters.requestId));
  }
  if (filters.startDate || filters.from) {
    where.push("e.createdAt>=DATE_SUB(?,INTERVAL 8 HOUR)");
    params.push(date(filters.startDate || filters.from, "开始日", true));
  }
  if (filters.endDate || filters.to) {
    where.push("e.createdAt<DATE_ADD(?,INTERVAL 16 HOUR)");
    params.push(date(filters.endDate || filters.to, "结束日", true));
  }
  if (filters.beforeId) {
    const id = recordId(filters.beforeId);
    where.push(
      "(e.createdAt,e.id)<(SELECT createdAt,id FROM audit_events WHERE id=?)",
    );
    params.push(id);
  }
  const limit = Number(filters.limit ?? (bootstrap ? 200 : 100));
  if (!Number.isInteger(limit) || limit < 1 || limit > 500)
    invalid("日志每页为 1–500 条");
  const [rows] = await db.execute(
    "SELECT e.*,u.displayName AS actorName,o.displayName AS ownerName FROM audit_events e LEFT JOIN users u ON u.id=e.actorId LEFT JOIN users o ON o.id=e.ownerId LEFT JOIN machines m ON m.id=e.machineId " +
      (where.length ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY e.createdAt DESC,e.id DESC LIMIT " +
      limit,
    params,
  );
  return rows.map((row) => {
    const changes =
      typeof row.changes === "string"
        ? JSON.parse(row.changes)
        : (row.changes ?? {});
    return {
      ...row,
      changes,
      actorName:
        row.actorName ||
        (row.source === "legacy" ? "历史操作，人员未知" : "系统"),
      type: row.action,
      title: label(row.action),
      detail: Object.entries(changes)
        .map(
          ([k, v]) =>
            (labels[k] || k) +
            " " +
            (Array.isArray(v)
              ? v.map((x) => x ?? "空").join(" → ")
              : k === "field"
                ? labels[v] || String(v)
                : String(v)),
        )
        .join(" · "),
      createdAt: row.createdAt.replace(" ", "T") + "Z",
    };
  });
}

export async function readAudit(actor, filters = {}) {
  return transaction(async (db) => {
    const rows = await auditRows(db, actor, filters);
    await audit(db, actor, {
      action: "audit.read",
      objectType: "audit",
      changes: { count: rows.length, scope: filters.scope || "mine" },
    });
    return { items: rows, nextBeforeId: rows.at(-1)?.id ?? null };
  });
}
