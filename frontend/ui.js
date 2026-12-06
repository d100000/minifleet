export const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
export function options(rows, id = null, label = (x) => x.name) {
  return rows
    .map(
      (x) =>
        `<option value="${esc(x.id)}" ${String(id) === String(x.id) ? "selected" : ""}>${esc(label(x))}</option>`,
    )
    .join("");
}
export function billingCycleLabel(cycle) {
  return cycle === "yearly" ? "按年" : "按月";
}
const actions = {
  "renewal.providerConfigured": "修改续费渠道",
  "machine.created": "添加设备",
  "machine.updated": "修改设备档案",
  "machine.transferred": "交接负责人",
  "machine.view": "查看设备",
  "machine.detail": "查看设备详情",
  "machine.maintenance": "变更维护状态",
  "maintenance.changed": "变更维护状态",
  "account.created": "添加设备账号",
  "account.renewed": "登记账号续期",
  "account.autoRenewed": "自动顺延账号到期日",
  "account.updated": "修改设备账号",
  "account.deleted": "删除设备账号",
  "lease.created": "登记出租",
  "lease.renewed": "办理续租",
  "lease.endDateChanged": "修改租约到期日",
  "lease.delivered": "登记租户交付",
  "lease.deliveryCorrected": "更正租户交付日",
  "lease.returned": "登记归还",
  "credential.view": "查看凭据",
  "credential.copy": "取用凭据以复制",
  "auth.login": "登录",
  "auth.logout": "退出登录",
  "auth.password": "修改密码",
  "user.created": "添加运营者",
  "user.updated": "更新运营者",
  "request.failed": "请求未完成",
  "ai.parse": "AI 解析资料",
  "system.migrated": "升级数据库",
  "workspace.read": "读取工作区",
  "machine.copyCode": "取用唯一码",
  "machine.copyResult": "复制结果",
};
export function actionLabel(code) {
  return actions[code] || code;
}
export function localTime(date) {
  const d = new Date(date);
  return Number.isNaN(d.valueOf())
    ? "—"
    : d.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}
