import { calendar } from "./calendar.js";
import { auditPage, dictionaries } from "./admin.js";
import { drawLogin, drawUsers, logout, ownPassword } from "./session.js";
import { options, billingCycleLabel } from "./ui.js";
import { openAiSettings } from "./ai.js";
import { openPaymentChannel, openPayment } from "./billing.js";
import { state, refresh, toast, clearData, api } from "./store.js";
import {
  openMachineForm,
  openAccountDetail,
  openClaudeAccountForm,
  openMachineDetail,
  openLeaseForm,
  openLeaseDetail,
  openClientDetail,
} from "./forms.js";

const pages = {
  overview: ["运营总览", "layout-dashboard"],
  machines: ["我的设备", "hard-drive"],
  leases: ["租约管理", "clipboard-list"],
  claude: ["Claude 账号", "user-round"],
  clients: ["客户档案", "users"],
  calendar: ["交付日历", "calendar-days"],
  dictionaries: ["分类管理", "layers"],
  users: ["人员管理", "users"],
  settings: ["模型接口", "command"],
  channel: ["续费渠道", "receipt-text"],
  activity: ["操作记录", "history"],
};
const filters = {
  overview: "all",
  machines: "all",
  leases: "all",
  claude: "all",
};
const search = {
  overview: "",
  machines: "",
  leases: "",
  clients: "",
  claude: "",
  activity: "",
};
const pageNumbers = {};
const limit = 20;
const main = document.getElementById("main");
const icon = (name, cls = "") =>
  `<svg class="icon ${cls}" aria-hidden="true"><use href="./assets/icons.svg#${name}"></use></svg>`;
const html = (value) =>
  String(value ?? "").replace(
    /[<>&"']/g,
    (c) =>
      ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
let currentLeases = new Map();
let machinesById = new Map();
const activeLease = (id) => currentLeases.get(id);
const machineById = (id) => machinesById.get(id);
const daysTo = (value) =>
  Math.round(
    (Date.parse(value + "T00:00:00Z") -
      Date.parse(state.today + "T00:00:00Z")) /
      86400000,
  );
const machineStatus = (m) =>
  activeLease(m.id) ? "rented" : m.maintenance ? "maintenance" : "available";
const names = {
  all: "全部",
  available: "可出租",
  rented: "出租中",
  maintenance: "维护中",
  late: "已逾期",
  expired: "已过期",
  inactive: "已停用",
  soon: "即将到期",
  returned: "已归还",
  open: "履约中",
};
const badge = (status) =>
  `<span class="badge ${status}"><i></i>${names[status]}</span>`;
const leaseStatus = (l) =>
  l.returnedAt
    ? "returned"
    : daysTo(l.endDate) < 0
      ? "late"
      : daysTo(l.endDate) <= 7
        ? "soon"
        : "open";
const dueLabel = (n) =>
  n < 0 ? `逾期 ${-n} 天` : n === 0 ? "今天到期" : `${n} 天后到期`;
const money = (v) =>
  v == null
    ? "—"
    : "¥" + Number(v).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
const route = () => {
  const key = location.hash.slice(1).replace(/^all-/, "");
  return Object.hasOwn(pages, key) ? key : "machines";
};
const scoped = (p) =>
  state.scope === "all" &&
  !["users", "settings", "channel", "dictionaries"].includes(p)
    ? "all-" + p
    : p;
const jump = (page, filter = "all") => {
  filters[page] = filter;
  search[page] = "";
  pageNumbers[page] = 1;
  if (route() === page) render();
  else location.hash = scoped(page);
};
function navLink(id, href = id, label = pages[id][0]) {
  const active =
    location.hash.slice(1) === href || (!location.hash && href === "machines");
  return `<a href="#${href}" class="nav-item${active ? " active" : ""}" ${active ? 'aria-current="page"' : ""}>${icon(pages[id][1])}<span>${label}</span></a>`;
}
function nav() {
  const admin = state.user?.role === "admin",
    global = state.scope === "all";
  document.querySelector("#navigation").innerHTML =
    '<div class="nav-group">个人工作区</div>' +
    navLink("machines") +
    (admin
      ? '<div class="nav-group second">全局管理</div>' +
        navLink("machines", "all-machines", "全部设备")
      : "") +
    '<div class="nav-group second">' +
    (global ? "全部负责人" : "我的业务") +
    "</div>" +
    ["overview", "claude", "leases", "calendar", "clients", "activity"]
      .map((p) => navLink(p, scoped(p)))
      .join("") +
    '<div class="nav-group second">设置</div>' +
    navLink("dictionaries") +
    (admin ? navLink("users") + navLink("settings") + navLink("channel") : "");
}
function action(name, label, cls = "btn", glyph = "plus") {
  return `<button type="button" class="${cls}" data-action="${name}">${icon(glyph)}${label}</button>`;
}
function empty(symbol, title, body = "", cta = "") {
  return `<div class="empty"><div class="empty-icon">${icon(symbol)}</div><b>${title}</b>${body ? `<p>${body}</p>` : ""}${cta}</div>`;
}
function heading(title, note, actions = "") {
  return `<div class="page-heading"><div><h1>${title}</h1><p>${note}</p></div><div class="heading-actions">${actions}</div></div>`;
}
function hero() {
  return `<section class="hero"><div class="hero-art" aria-hidden="true"><div class="grid-plane"></div><div class="orbit o1"></div><div class="orbit o2"></div><div class="orbit o3"></div><span class="cross c1">+</span><span class="cross c2">+</span><img src="./assets/mac-mini.webp" alt=""></div>
    <div class="hero-copy"><div class="hero-label">${icon("layers")}机群工作台</div><h1>Mac mini 控制台</h1><p>集中管理设备、远程凭据与租赁周期。</p><div class="hero-actions">${action("add-machine", "添加设备", "btn primary")}${action("add-lease", "登记出租", "btn glass", "clipboard-list")}</div></div></section>`;
}
function metrics() {
  const counts = {
    all: state.machines.length,
    rented: state.leases.filter((l) => !l.returnedAt).length,
    available: state.machines.filter((m) => machineStatus(m) === "available")
      .length,
    soon: state.leases.filter((l) => leaseStatus(l) === "soon").length,
  };
  const info = [
    ["all", "设备总数", "hard-drive", "blue", "台", "含在租、空闲及维护设备"],
    [
      "rented",
      "出租中",
      "ethernet-port",
      "violet",
      "台",
      `出租率 ${counts.all ? Math.round((counts.rented / counts.all) * 100) : 0}%`,
    ],
    [
      "available",
      "可出租",
      "circle-check",
      "teal",
      "台",
      `另有 ${state.machines.filter((m) => m.maintenance).length} 台维护中`,
    ],
    [
      "soon",
      "租约即将到期",
      "calendar-clock",
      "amber",
      "笔",
      "今天至未来 7 天",
    ],
  ];
  return `<div class="metrics">${info.map(([key, label, glyph, color, unit, foot]) => `<button class="metric" data-jump="${key === "soon" ? "leases" : "machines"}" data-filter="${key}"><div class="metric-head"><span>${label}</span><span class="ico-tile ${color}">${icon(glyph)}</span></div><div class="metric-number">${counts[key]}<small>${unit}</small></div><div class="metric-foot"><span class="dot ${color}"></span>${foot}</div></button>`).join("")}</div>`;
}
const panelHead = (title, glyph, link = "", count = "") =>
  `<div class="panel-head"><h2>${icon(glyph)}${title}${count}</h2>${link}</div>`;
const linkTo = (p, label) =>
  `<button class="text-link" data-jump="${p}">${label}${icon("arrow-right")}</button>`;
const miniMachine = (m) =>
  `<div class="cell-machine"><span class="mini-mark">${icon("hard-drive")}</span><div><b>${html(m.name || m.machineId)}</b><small>${html(m.name ? m.machineId : m.model || state.categories.find((c) => c.id === m.categoryId)?.name || "")}</small></div></div>`;
function filterBar(page, keys, placeholder) {
  return `<div class="tools-row">${keys.length ? `<div class="tabs" aria-label="状态筛选">${keys.map((k) => `<button data-tab="${k}" aria-pressed="${filters[page] === k}" class="${filters[page] === k ? "chosen" : ""}">${names[k]}</button>`).join("")}</div>` : ""}<label class="search-box">${icon("search")}<input type="search" id="list-search" aria-label="${placeholder}" placeholder="${placeholder}" value="${html(search[page])}"></label></div>`;
}
function matches(page, ...vals) {
  const query = search[page].trim().toLowerCase();
  return (
    !query ||
    vals.some((v) =>
      String(v ?? "")
        .toLowerCase()
        .includes(query),
    )
  );
}
function table(headers, rows, otherwise) {
  return `<div class="table-scroll"><table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>${rows ? "" : otherwise}`;
}
function pageSlice(list, page) {
  const count = Math.max(1, Math.ceil(list.length / limit));
  const num = Math.max(1, Math.min(pageNumbers[page] || 1, count));
  const foot = `<div class="pagination"><span>共 ${list.length} 条</span>${count > 1 ? `<div><button class="icon-btn" aria-label="上一页" data-page="${num - 1}" ${num === 1 ? "disabled" : ""}>${icon("chevron-left")}</button><span>${num} / ${count}</span><button class="icon-btn" aria-label="下一页" data-page="${num + 1}" ${num >= count ? "disabled" : ""}>${icon("chevron-right")}</button></div>` : ""}</div>`;
  return [list.slice((num - 1) * limit, num * limit), foot];
}
let categoryFilter = "";
window.addEventListener("fleet-reset", () => {
  for (const key of Object.keys(filters)) filters[key] = "all";
  for (const key of Object.keys(search)) search[key] = "";
  for (const key of Object.keys(pageNumbers)) delete pageNumbers[key];
  categoryFilter = "";
});
function machineTable(page) {
  const summary = page === "overview";
  const list = state.machines.filter(
    (m) =>
      (!categoryFilter || m.categoryId === Number(categoryFilter)) &&
      (filters[page] === "all" || machineStatus(m) === filters[page]) &&
      matches(
        page,
        m.machineId,
        m.uniqueCode,
        m.name,
        m.uuId,
        m.model,
        m.chip,
        activeLease(m.id)?.customer,
      ),
  );
  const [selected, foot] = summary
    ? [list.slice(0, 5), ""]
    : pageSlice(list, page);
  const rows = selected
    .map((m) => {
      const lease = activeLease(m.id);
      const codeCell = m.uniqueCode
        ? `<span class="device-code">${html(m.uniqueCode)}</span>
           <button type="button" class="inline-link copy-code" data-copy-code="${m.id}" aria-label="复制 ${html(m.machineId)} 的唯一码">复制</button>`
        : "—";
      const equipmentCells = summary
        ? ""
        : `
        <td>${codeCell}</td>
        <td>${html(state.categories.find((c) => c.id === m.categoryId)?.name)}</td><td>${html(state.users.find((u) => u.id === m.ownerId)?.displayName || state.user.displayName)}</td>
        <td class="mono">${html(m.macExpiresOn || "—")}</td>
        <td class="mono">${html(
          state.accounts
            .filter(
              (a) =>
                a.machineId === m.id &&
                a.active &&
                a.expiresOn &&
                state.accountTypes.find((t) => t.id === a.typeId)?.systemKey ===
                  "claude",
            )
            .map((a) => a.expiresOn)
            .sort()[0] || "—",
        )}</td>`;
      return `<tr>
        <td><button class="item-link" data-machine="${m.id}">${miniMachine(m)}</button></td>
        <td>${badge(machineStatus(m))}</td>
        ${equipmentCells}
        <td>${html(lease?.customer || "—")}</td>
        <td class="mono">${html(lease?.endDate || "—")}</td>
        <td><button class="go" aria-label="查看设备 ${html(m.machineId)}" data-machine="${m.id}">${icon("chevron-right")}</button></td>
      </tr>`;
    })
    .join("");
  const none =
    state.machines.length === 0
      ? empty(
          "hard-drive",
          "还没有设备",
          "添加第一台 Mac mini，开始管理设备与租约。",
          action("add-machine", "添加设备", "mini-action"),
        )
      : empty("search", "没有匹配的设备", "试试其他关键词或状态。");
  const headers = [
    "设备名称 / ID",
    "状态",
    ...(summary
      ? []
      : ["设备唯一码", "分类", "负责人", "设备到期日", "Claude 最近到期"]),
    "承租客户",
    "租约到期日",
    "",
  ];
  return table(headers, rows, none) + foot;
}
function devicePanel(page) {
  return `<section class="panel machine-panel">${panelHead(page === "overview" ? "设备台账" : "设备列表", "server", page === "overview" ? linkTo("machines", "查看全部") : "")}${filterBar(page, ["all", "available", "rented", "maintenance"], page === "overview" ? "搜索设备" : "搜索设备或唯一码")}<label class="scope-filter">设备分类 <select id="category-filter"><option value="">全部分类</option>${options(state.categories, categoryFilter)}</select></label><div id="results">${machineTable(page)}</div></section>`;
}
function expiryGroup(title, entries, status, target) {
  const count =
    target === "lease"
      ? `<button class="inline-link" data-jump="leases" data-filter="${status}" aria-label="查看${title}的租约">${entries.length} 笔</button>`
      : `<span>${entries.length} 条</span>`;
  const rows = entries
    .map(
      (item) => `
    <li><button class="expiry-row" data-${target}="${item.id}">
      <span class="expiry-record"><b>${html(item.name)}</b>${item.detail ? `<small>${html(item.detail)}</small>` : ""}</span>
      <span class="expiry-when"><time datetime="${html(item.date)}">${html(item.date)}</time><small>${dueLabel(item.days)}</small></span>
    </button></li>`,
    )
    .join("");
  return `<section class="expiry-group" aria-label="${title}">
    <h4><span><i class="dot ${status === "soon" ? "amber" : "red"}"></i>${title}</span>${count}</h4>
    ${entries.length ? `<ul>${rows}</ul>` : ""}
  </section>`;
}
function expiryColumn(title, glyph, target, records) {
  const entries = records
    .filter((item) => item.date)
    .map((item) => ({ ...item, days: daysTo(item.date) }))
    .filter((item) => item.days <= 7)
    .sort((a, b) => a.days - b.days || a.id - b.id);
  return `<section class="expiry-column" aria-label="${title}到期提醒">
    <h3>${icon(glyph)}${title}</h3>
    ${expiryGroup(
      "今天至未来 7 天",
      entries.filter((item) => item.days >= 0),
      "soon",
      target,
    )}
    ${expiryGroup(
      "已过期",
      entries.filter((item) => item.days < 0),
      "late",
      target,
    )}
  </section>`;
}
function reminders() {
  const typeKey = (id, items) => items.find((x) => x.id === id)?.systemKey;
  const equipment = (m) => ({
    id: m.id,
    name: m.name || m.machineId,
    detail: m.name ? m.machineId : "",
    date: m.macExpiresOn,
  });
  const macs = state.machines
    .filter((m) => typeKey(m.categoryId, state.categories) === "mac")
    .map(equipment);
  const others = state.machines
    .filter((m) => typeKey(m.categoryId, state.categories) !== "mac")
    .map(equipment);
  const accounts = state.accounts
    .filter(
      (a) => a.active && typeKey(a.typeId, state.accountTypes) === "claude",
    )
    .map((a) => ({
      id: a.id,
      name: a.name,
      detail: machineById(a.machineId)?.machineId,
      date: a.expiresOn,
    }));
  const leases = state.leases
    .filter((l) => !l.returnedAt)
    .map((l) => ({
      id: l.id,
      name: l.customer,
      detail: machineById(l.machineId)?.machineId,
      date: l.endDate,
    }));
  return `<section class="panel reminder-panel">${panelHead("到期提醒", "bell")}
    <div class="expiry-columns">
      ${expiryColumn("Mac mini", "hard-drive", "machine", macs)}
      ${expiryColumn("Claude", "user-round", "account", accounts)}
      ${others.length ? expiryColumn("其他设备", "server", "machine", others) : ""}
      ${expiryColumn("租约", "clipboard-list", "lease", leases)}
    </div>
  </section>`;
}
function activityList(compact = false) {
  const list = state.activity.filter(
    (a) =>
      compact ||
      matches(
        "activity",
        a.title,
        a.detail,
        machineById(a.machineId)?.machineId,
      ),
  );
  const [items, foot] = compact
    ? [list.slice(0, 4), ""]
    : pageSlice(list, "activity");
  return (
    (items.length
      ? `<ul class="events">${items
          .map((a) => {
            const m = machineById(a.machineId);
            const date = new Intl.DateTimeFormat("zh-CN", {
              timeZone: "Asia/Shanghai",
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            }).format(new Date(a.createdAt));
            return `<li><span class="event-icon">${icon("activity")}</span><div><b>${html(a.title)}</b><p>${html(a.detail)}${m ? ` · <button class="inline-link" data-machine="${m.id}">${html(m.machineId)}</button>` : ""}</p></div><time>${html(date)}</time></li>`;
          })
          .join("")}</ul>`
      : compact
        ? `<div class="quiet-empty">${icon("history")}<span>设备建档和租约变更后，这里会显示操作记录。</span></div>`
        : empty(
            "history",
            state.activity.length ? "没有匹配的操作记录" : "暂无操作记录",
          )) + foot
  );
}
function leaseTable() {
  const list = state.leases.filter((l) => {
    const f = filters.leases,
      m = machineById(l.machineId);
    return (
      (f === "all" || (f === "open" ? !l.returnedAt : leaseStatus(l) === f)) &&
      matches("leases", m?.machineId, m?.name, l.customer, l.contact, l.endDate)
    );
  });
  const [items, foot] = pageSlice(list, "leases");
  const rows = items
    .map((l) => {
      const m = machineById(l.machineId);
      return `<tr><td><button class="item-link" data-lease="${l.id}"><b>${html(m?.name || m?.machineId)}</b><small>租约 #${l.id}</small></button></td><td>${html(l.customer)}</td><td class="mono">${html(l.startDate)}</td><td class="mono">${html(l.endDate)}</td><td>${badge(leaseStatus(l))}</td><td class="mono">${money(l.amount)}</td><td><button class="go" aria-label="查看租约 ${l.id}" data-lease="${l.id}">${icon("chevron-right")}</button></td></tr>`;
    })
    .join("");
  return (
    table(
      [
        "设备 / 租约",
        "承租客户",
        "起租日期",
        "到期日期",
        "租约状态",
        "租金总额",
        "",
      ],
      rows,
      empty(
        "clipboard-list",
        state.leases.length ? "没有匹配的租约" : "尚未登记租约",
        state.leases.length
          ? "试试其他筛选条件。"
          : "为可出租的设备登记承租人和租期。",
      ),
    ) + foot
  );
}
function claudeTable() {
  const type = state.accountTypes.find((item) => item.systemKey === "claude");
  const accounts = state.accounts.filter((a) => type && a.typeId === type.id);
  const status = (a) => {
    if (!a.active) return "inactive";
    if (!a.expiresOn) return "undated";
    const days = daysTo(a.expiresOn);
    return days < 0 ? "expired" : days <= 7 ? "soon" : "current";
  };
  const matching = accounts
    .filter((a) => {
      const m = machineById(a.machineId);
      return (
        (filters.claude === "all" || filters.claude === status(a)) &&
        matches("claude", a.name, m?.name, m?.machineId)
      );
    })
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        (a.expiresOn || "9999").localeCompare(b.expiresOn || "9999") ||
        a.id - b.id,
    );
  const [items, footer] = pageSlice(matching, "claude");
  const rows = items
    .map((a) => {
      const m = machineById(a.machineId);
      const statusText = !a.active
        ? "已停用"
        : !a.expiresOn
          ? "未设置"
          : daysTo(a.expiresOn) <= 7
            ? dueLabel(daysTo(a.expiresOn))
            : "";
      const machine = m
        ? `<button type="button" class="item-link" data-machine="${m.id}"><b>${html(m.name || "未命名设备")}</b><small>${html(m.machineId)}</small></button>`
        : "—";
      const renew =
        a.active && a.expiresOn
          ? `<button type="button" class="inline-link" data-renew-claude="${a.id}">${a.latestRenewalOrder && ["pending", "processing", "unknown"].includes(a.latestRenewalOrder.status) ? "查看订单" : "发起续费"}</button>`
          : "";
      return `<tr><td><button type="button" class="item-link" data-account="${a.id}"><b>${html(a.name)}</b></button></td>
      <td>${machine}</td><td><span class="mono">${html(a.expiresOn || "—")}</span>${statusText ? `<small class="claude-date-note">${html(statusText)}</small>` : ""}</td>
      <td>${billingCycleLabel(a.billingCycle)}</td><td>${a.autoRenew ? "自动续费" : "手动续费"}</td>
      <td><div class="claude-actions"><button type="button" class="inline-link" data-edit-claude="${a.id}">编辑</button>${renew}</div></td></tr>`;
    })
    .join("");
  return (
    table(
      ["账号名称", "所属设备 / 机器 ID", "到期日", "周期", "续费设置", "操作"],
      rows,
      empty(
        "user-round",
        accounts.length ? "没有匹配的 Claude 账号" : "暂无 Claude 账号",
        accounts.length
          ? "可切换状态或搜索其他设备。"
          : "添加账号后，可在此查看关联设备与使用期限。",
      ),
    ) + footer
  );
}
function customers() {
  const grouped = new Map();
  for (const l of state.leases) {
    const key = JSON.stringify([l.customer, l.contact]);
    if (!grouped.has(key))
      grouped.set(key, {
        customer: l.customer,
        contact: l.contact,
        leases: [],
        key,
      });
    grouped.get(key).leases.push(l);
  }
  return [...grouped.values()];
}
function clientTable() {
  const all = customers();
  const [list, foot] = pageSlice(
    all.filter((c) => matches("clients", c.customer, c.contact)),
    "clients",
  );
  const rows = list
    .map((c) => {
      const active = c.leases
        .filter((l) => !l.returnedAt)
        .sort((a, b) => a.endDate.localeCompare(b.endDate));
      return `<tr><td><button class="client-button" data-client="${html(c.key)}"><span class="client-avatar">${html([...c.customer][0])}</span><b>${html(c.customer)}</b></button></td><td>${html(c.contact || "—")}</td><td>${c.leases.length}</td><td>${active.length}</td><td class="mono">${active[0]?.endDate || "—"}</td><td><button class="go" aria-label="查看客户" data-client="${html(c.key)}">${icon("chevron-right")}</button></td></tr>`;
    })
    .join("");
  return (
    table(
      ["客户名称", "联系方式", "累计租约", "在租设备", "最近到期日", ""],
      rows,
      empty(
        "users",
        all.length ? "没有匹配的客户" : "暂无客户档案",
        all.length
          ? "试试其他客户名称或联系方式。"
          : "登记出租后，这里会汇总客户名下的设备与租约。",
      ),
    ) + foot
  );
}
function render() {
  const page = route();
  if (
    state.sessionChecked &&
    (!state.user || state.user.mustChangePassword) &&
    !state.error
  ) {
    drawLogin(main);
    return;
  }
  document.body.classList.remove("signed-out");
  document.querySelector(".rail").hidden = false;
  document.querySelector(".topbar").hidden = false;
  const identity = document.querySelector(".owner");
  identity.innerHTML = state.user
    ? `<div><b>${html(state.user.displayName)}</b><small>${state.user.role === "admin" ? "管理员" : "运营者"}</small></div><div><button id="own-pw">改密</button><button id="exit">退出</button></div>`
    : "";
  if (state.user) {
    identity.querySelector("#exit").onclick = logout;
    identity.querySelector("#own-pw").onclick = ownPassword;
  }
  const picker = document.querySelector("#scope-picker");
  picker.innerHTML =
    state.user?.role === "admin" && state.scope === "all"
      ? `<label>负责人 <select id="owner-filter"><option value="">全部负责人</option>${options(state.users, state.ownerId, (u) => u.displayName)}</select></label>`
      : "";
  const sel = picker.querySelector("select");
  if (sel)
    sel.onchange = () => {
      state.ownerId = sel.value;
      clearData();
      render();
      reloadData();
    };
  currentLeases = new Map(
    state.leases.filter((l) => !l.returnedAt).map((l) => [l.machineId, l]),
  );
  machinesById = new Map(state.machines.map((m) => [m.id, m]));
  nav();
  const pageTitle =
    page === "machines" && state.scope === "all" ? "全部设备" : pages[page][0];
  document.title = pageTitle + " · MiniFleet";
  document.getElementById("crumb").textContent = pageTitle;
  document.getElementById("service-title").textContent = state.error
    ? "服务连接异常"
    : state.ready
      ? "本地服务正常"
      : "正在连接服务";
  document.getElementById("service-dot").className =
    "indicator " + (state.error ? "offline" : state.ready ? "online" : "");
  const time = state.today
    ? new Date(state.today + "T12:00:00+08:00")
    : new Date();
  const dateText = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "Asia/Shanghai",
  }).format(time);
  const weekday = new Intl.DateTimeFormat("zh-CN", {
    weekday: "long",
    timeZone: "Asia/Shanghai",
  }).format(time);
  document.getElementById("top-date").innerHTML =
    icon("calendar-days") +
    html(dateText) +
    '<span class="weekday">' +
    html(weekday) +
    "</span>";
  if (state.error) {
    main.innerHTML = `<section class="panel status-page">${empty("circle-alert", "本地服务连接失败", html(state.error), action("refresh", "重新连接", "btn primary", "rotate-cw"))}</section>`;
    return;
  }
  if (!state.ready) {
    main.innerHTML = '<div class="loading">正在读取本地设备数据…</div>';
    return;
  }
  if (page === "calendar") return calendar(main);
  if (page === "dictionaries") return dictionaries(main);
  if (page === "activity") return auditPage(main);
  if (["users", "settings", "channel"].includes(page)) {
    if (state.user.role !== "admin") {
      main.textContent = "此页面仅对管理员开放";
      return;
    }
    if (page === "users") return drawUsers(main);
    if (page === "channel") {
      main.innerHTML = heading(
        "续费渠道",
        "管理 Claude 续费服务的连接和付款授权。",
        action(
          "channel-settings",
          "配置续费渠道",
          "btn primary",
          "receipt-text",
        ),
      );
      main.querySelector('[data-action="channel-settings"]').onclick =
        openPaymentChannel;
      return;
    }
    main.innerHTML = heading(
      "模型接口",
      "配置用于设备资料解析的流式 Chat 接口。",
      action("ai-settings", "配置模型", "btn primary", "command"),
    );
    main.querySelector('[data-action="ai-settings"]').onclick = openAiSettings;
    return;
  }
  if (page === "overview")
    main.innerHTML =
      hero() +
      metrics() +
      reminders() +
      `<div class="overview-panels">${devicePanel(page)}</div><section class="panel activity-panel">${panelHead("最近动态", "activity", linkTo("activity", "全部记录"))}${activityList(true)}</section>`;
  if (page === "machines")
    main.innerHTML =
      heading(
        state.scope === "all" ? "全部设备" : "我的设备",
        "管理机器档案、硬件配置和远程访问凭据。",
        action("add-machine", "添加设备", "btn primary") +
          (state.scope === "all"
            ? action("delegate", "代运营建档", "btn", "users")
            : ""),
      ) + devicePanel(page);
  if (page === "claude")
    main.innerHTML =
      heading(
        "Claude 账号",
        "按所属设备管理账号、订阅周期和到期日。",
        action("add-claude", "添加 Claude 账号", "btn primary"),
      ) +
      `<section class="panel">${filterBar("claude", ["all", "soon", "expired", "inactive"], "搜索账号、设备或 ID")}<div id="results">${claudeTable()}</div></section>`;
  if (page === "leases")
    main.innerHTML =
      heading(
        "租约管理",
        "跟进租期、续租与归还，保留每一笔交付记录。",
        action("add-lease", "登记出租", "btn primary"),
      ) +
      `<section class="panel">${panelHead("租约台账", "clipboard-list")}${filterBar(page, ["all", "open", "soon", "late", "returned"], "搜索设备或客户")}<div id="results">${leaseTable()}</div></section>`;
  if (page === "clients")
    main.innerHTML =
      heading("客户档案", "按客户和联系方式汇总在租设备与历史租约。") +
      `<section class="panel">${panelHead("全部客户", "users")}${filterBar(page, [], "搜索姓名或联系方式")}<div id="results">${clientTable()}</div></section>`;
  if (page === "activity")
    main.innerHTML =
      heading("操作记录", "按时间查看设备、凭据与租约的操作记录。") +
      `<section class="panel">${panelHead("操作历史", "history")}${filterBar(page, [], "搜索操作或设备")}<div id="results">${activityList()}</div></section>`;
}
const reload = document.getElementById("reload");
async function reloadData(notify = false) {
  reload.disabled = true;
  try {
    await refresh();
    if (notify) toast("已刷新本地数据");
  } catch {
    /* render() displays the retry control. */
  } finally {
    reload.disabled = false;
  }
}
function setMenu(open) {
  document.body.classList.toggle("menu-open", open);
  document.getElementById("scrim").hidden = !open;
  document
    .getElementById("menubtn")
    .setAttribute("aria-expanded", String(open));
}
document.querySelector(".skip-link").onclick = (e) => {
  e.preventDefault();
  main.focus();
};
document.getElementById("menubtn").onclick = () =>
  setMenu(!document.body.classList.contains("menu-open"));
document.getElementById("scrim").onclick = () => setMenu(false);
document.getElementById("navigation").onclick = () => setMenu(false);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setMenu(false);
});
reload.onclick = () => reloadData(true);
window.addEventListener("fleet-update", render);
window.addEventListener("hashchange", () => {
  setMenu(false);
  const scope =
    state.user?.role === "admin" && location.hash.startsWith("#all-")
      ? "all"
      : "mine";
  if (scope !== state.scope) {
    clearData();
    state.scope = scope;
    state.ownerId = "";
    categoryFilter = "";
    render();
    reloadData();
  } else render();
  window.scrollTo(0, 0);
});
main.addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  const d = btn.dataset,
    p = route();
  if (d.action === "delegate") openMachineForm(null, true);
  if (d.account) openAccountDetail(Number(d.account));
  if (d.action === "add-claude") openClaudeAccountForm();
  if (d.editClaude) openClaudeAccountForm(Number(d.editClaude));
  if (d.renewClaude) openPayment(Number(d.renewClaude));
  if (d.action === "add-machine") openMachineForm();
  if (d.action === "add-lease") openLeaseForm();
  if (d.action === "refresh") reloadData(true);
  if (d.jump) jump(d.jump, d.filter || "all");
  if (d.tab) {
    filters[p] = d.tab;
    pageNumbers[p] = 1;
    render();
    main.querySelector('[data-tab="' + d.tab + '"]')?.focus();
  }
  if (d.copyCode) {
    const code = machineById(Number(d.copyCode))?.uniqueCode;
    if (code) {
      try {
        const { value } = await api("/machines/" + d.copyCode + "/actions", {
          method: "POST",
          body: { action: "copyCode" },
        });
        await navigator.clipboard.writeText(value);
        await api("/machines/" + d.copyCode + "/actions", {
          method: "POST",
          body: {
            action: "copyResult",
            result: "success",
            field: "uniqueCode",
          },
        });
        toast("设备唯一码已复制");
      } catch {
        toast("浏览器未允许复制，可选中唯一码后手动复制。");
      }
    }
  }
  if (d.machine) openMachineDetail(Number(d.machine));
  if (d.lease) openLeaseDetail(Number(d.lease));
  if (d.client) openClientDetail(...JSON.parse(d.client));
  if (d.page) {
    pageNumbers[p] = Number(d.page);
    render();
  }
});
main.addEventListener("change", (e) => {
  if (e.target.id === "category-filter") {
    categoryFilter = e.target.value;
    render();
  }
});
main.addEventListener("input", (e) => {
  if (e.target.id !== "list-search") return;
  const p = route();
  search[p] = e.target.value;
  pageNumbers[p] = 1;
  document.getElementById("results").innerHTML =
    p === "claude"
      ? claudeTable()
      : p === "leases"
        ? leaseTable()
        : p === "clients"
          ? clientTable()
          : p === "activity"
            ? activityList()
            : machineTable(p);
});
const localDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
});
let lastBillingCheck = 0;
function refreshCalendarDay() {
  if (
    document.hidden ||
    !state.ready ||
    reload.disabled ||
    document.querySelector("dialog[open]") ||
    document.activeElement?.matches(
      "input, textarea, select, [contenteditable=true]",
    )
  )
    return;
  const now = new Date();
  const today = localDay.format(now);
  const typeId = state.accountTypes.find(
    (item) => item.systemKey === "claude",
  )?.id;
  const awaitingRenewal = state.accounts.some(
    (a) =>
      a.typeId === typeId &&
      a.active &&
      a.autoRenew &&
      a.expiresOn &&
      a.expiresOn < today,
  );
  if (
    state.today !== today ||
    (awaitingRenewal && now.getTime() - lastBillingCheck >= 15000)
  ) {
    lastBillingCheck = now.getTime();
    reloadData();
  }
}
document.addEventListener("visibilitychange", refreshCalendarDay);
setInterval(refreshCalendarDay, 60000);
render();
reloadData();
