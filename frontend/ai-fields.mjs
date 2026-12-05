// Only canonical labels and local references may cross the model boundary.
export const fields = Object.freeze({
  machineId: "业务机器 ID",
  uuId: "UU 远程 ID",
  uuPassword: "UU 长期远程密码",
  name: "设备名称",
  deliveredAt: "交付日期",
  activatedAt: "激活日期",
  macExpiresOn: "设备到期日",
  notes: "设备备注",
  model: "设备型号",
  chip: "芯片",
  memory: "内存",
  storage: "存储",
  serial: "序列号",
  os: "系统版本",
  macAccount: "macOS 登录账号",
  macPassword: "macOS 登录密码",
  claudeName: "Claude 账号名称",
  claudeLogin: "Claude 登录标识",
  claudePassword: "Claude 密码",
  claudeInfo: "Claude 补充信息",
  claudeExpiresOn: "Claude 到期日",
});
export const labels = Object.freeze({
  ...fields,
  deviceId: "设备 ID",
  verification: "设备验证码",
  password: "密码",
  expires: "到期日期",
  manual: "手动标注",
});
const aliases = {
  machineId: ["业务机器id", "机器id", "资产编号", "机器编号"],
  deviceId: ["设备id", "设备编号"],
  uuId: ["uu远程id", "uu设备id", "uuid"],
  uuPassword: ["uu远程密码", "uu密码", "长期远程密码"],
  verification: ["设备验证码", "远程验证码", "验证码"],
  name: ["设备名称", "机器名称"],
  notes: ["设备备注", "备注"],
  macAccount: [
    "macos登陆账号",
    "macos登录账号",
    "mac登陆账号",
    "mac登录账号",
    "mac账号",
    "mac用户名",
  ],
  macPassword: [
    "macos登录密码",
    "macos密码",
    "mac登陆密码",
    "mac登录密码",
    "mac密码",
  ],
  claudeName: ["claude账号名称", "claude账号", "claude名称"],
  claudeLogin: ["claude登录标识", "claude邮箱"],
  claudePassword: ["claude密码"],
  claudeInfo: ["claude补充信息", "claude账号信息"],
  claudeExpiresOn: [
    "claude账号到期时间",
    "claude到期日期",
    "claude到期时间",
    "claude到期日",
    "claude到期",
  ],
  deliveredAt: ["交付日期", "交付时间"],
  activatedAt: ["激活日期", "激活时间"],
  macExpiresOn: [
    "macmini到期时间",
    "macmini到期日",
    "mac到期时间",
    "设备到期日期",
    "设备到期日",
    "机器到期",
  ],
  expires: ["到期日期", "到期时间", "到期日"],
  password: ["密码"],
  model: ["设备型号", "机型"],
  chip: ["芯片"],
  memory: ["内存"],
  storage: ["存储空间", "存储"],
  serial: ["序列号"],
  os: ["macos版本", "系统版本"],
};
const terms = Object.entries(aliases)
  .flatMap(([code, names]) => names.map((name) => [name, code]))
  .sort(([a], [b]) => b.length - a.length);
const canonical = new Map(terms);
function normalizeLabel(s) {
  return s
    .toLowerCase()
    .replace(/\s+/g, "")
    .replaceAll("帐号", "账号")
    .replaceAll("账户", "账号")
    .replaceAll("登陸", "登陆");
}
const pattern = terms
  .map(([name]) =>
    Array.from(name)
      .map((c) => (c === "账" ? "[帐账]" : c === "号" ? "[号户]" : c))
      .join("\\s*"),
  )
  .join("|");
const expression = new RegExp(
  "(?:^|[\\s,，;；、]+)(" + pattern + ")\\s*[：:=＝]?\\s*",
  "giu",
);
export function localRows(source) {
  const rows = [];
  const add = (label, value) => {
    if (value) rows.push({ ref: "R" + (rows.length + 1), label, value });
  };
  for (const line of source.split(/\r?\n/)) {
    const clean = line
      .trim()
      .replace(/\\\s*$/, "")
      .trimEnd();
    const matches = [...clean.matchAll(expression)];
    if (!matches.length) {
      add("manual", clean);
      continue;
    }
    add("manual", clean.slice(0, matches[0].index).trim());
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      add(
        canonical.get(normalizeLabel(m[1])) || "manual",
        clean.slice(m.index + m[0].length, matches[i + 1]?.index).trim(),
      );
    }
  }
  return rows;
}
export function wireRows(rows) {
  return rows
    .filter((r) => r.label !== "manual")
    .map(({ ref, label }) => ({ ref, label }));
}
export function accountType(field) {
  if (field === "macAccount" || field === "macPassword") return "macos";
  if (field.startsWith("claude")) return "claude";
  return "";
}
export function normalizeDate(value) {
  const s = value.trim().match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
  if (!s) return "";
  const iso = s[1] + "-" + s[2].padStart(2, "0") + "-" + s[3].padStart(2, "0");
  const time = Date.parse(iso + "T00:00:00Z");
  return Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === iso
    ? iso
    : "";
}
