import { state } from "./store.js";
import { esc, options } from "./ui.js";
import {
  openMachineDetail,
  openLeaseDetail,
  openAccountDetail,
  openMachineForm,
} from "./forms.js";
let month = "",
  selected = "",
  mode = "month",
  category = "",
  type = "",
  accountType = "",
  term = "";
window.addEventListener("fleet-reset", () => {
  month = selected = category = accountType = type = term = "";
  mode = "month";
});
const addDays = (day, n) =>
  new Date(Date.parse(day + "T12:00:00Z") + n * 86400000)
    .toISOString()
    .slice(0, 10);
function records() {
  const events = [],
    periods = [],
    needle = term.trim().toLowerCase();
  for (const m of state.machines) {
    if (category && m.categoryId !== Number(category)) continue;
    if (
      needle &&
      ![m.name, m.uniqueCode, m.machineId].some((v) =>
        String(v || "")
          .toLowerCase()
          .includes(needle),
      )
    )
      continue;
    const machine = m.name || m.machineId;
    const event = (date, kind, label, leaseId, accountId) => {
      if (date && (!type || type === kind) && (!accountType || accountId))
        events.push({
          date,
          kind,
          label,
          machine,
          mid: m.id,
          leaseId,
          accountId,
        });
    };
    event(m.deliveredAt, "交付", "设备交付");
    event(m.activatedAt, "设备激活", "设备激活");
    event(m.macExpiresOn, "设备到期", "设备到期");
    for (const a of state.accounts.filter(
      (a) =>
        a.machineId === m.id &&
        a.active &&
        (!accountType || a.typeId === Number(accountType)),
    )) {
      const typeName = state.accountTypes.find((t) => t.id === a.typeId)?.name;
      const label =
        typeName && typeName !== a.name ? typeName + " · " + a.name : a.name;
      event(a.expiresOn, "账号到期", label + " 到期", null, a.id);
    }
    for (const l of state.leases.filter((l) => l.machineId === m.id)) {
      event(l.startDate, "起租", l.customer + " 起租", l.id);
      event(l.deliveredAt, "交付", l.customer + " 实际交付", l.id);
      if (!l.returnedAt)
        event(l.endDate, "租约到期", l.customer + " 到期", l.id);
      event(l.returnedAt, "归还", l.customer + " 归还", l.id);
      periods.push({
        ...l,
        machine,
        end: l.returnedAt || [l.endDate, state.today].sort().at(-1),
      });
    }
  }
  return { events, periods };
}
export function calendar(main) {
  if (!month) month = state.today.slice(0, 7);
  if (!selected || !selected.startsWith(month))
    selected = state.today.startsWith(month) ? state.today : month + "-01";
  const start = month + "-01",
    date = new Date(start + "T12:00:00Z"),
    first = addDays(start, -((date.getUTCDay() + 6) % 7));
  const end = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
  )
    .toISOString()
    .slice(0, 10);
  const { events, periods } = records();
  const kinds = [
    "交付",
    "设备激活",
    "起租",
    "设备到期",
    "账号到期",
    "租约到期",
    "归还",
  ];
  const list = events.filter((e) => e.date === selected);
  const cohort = periods.filter((x) => x.startDate <= end && x.end >= start);
  const timeCells =
    Math.ceil(((Date.parse(end) - Date.parse(first)) / 86400000 + 1) / 7) * 7;
  const idx = (d) => (Date.parse(d) - Date.parse(start)) / 86400000;
  function target(e) {
    return e.accountId
      ? 'data-cal-account="' + e.accountId + '"'
      : e.leaseId
        ? 'data-cal-lease="' + e.leaseId + '"'
        : 'data-cal-machine="' + e.mid + '"';
  }
  function tone(e) {
    return e.kind.includes("到期")
      ? e.date < state.today
        ? "overdue"
        : e.date <= addDays(state.today, 7)
          ? "due"
          : "later"
      : "normal";
  }
  main.innerHTML = `<div class="page-heading"><div><h1>交付与租期日历</h1><p>${state.scope === "all" ? "全部设备" : "我的设备"} · 上海时间</p></div><button class="btn" data-add>添加设备</button></div><section class="panel cal-panel"><div class="cal-head"><button class="btn" data-month="-1" aria-label="上个月">‹</button><h2>${month.replace("-", " 年 ")} 月</h2><button class="btn" data-month="1" aria-label="下个月">›</button><button class="btn" data-today>今天</button><div class="tabs"><button data-mode="month" class="${mode === "month" ? "chosen" : ""}">月历</button><button data-mode="timeline" class="${mode === "timeline" ? "chosen" : ""}">使用周期</button></div></div>
  <div class="cal-filters"><input aria-label="搜索机器" data-term placeholder="设备名称 / ID" value="${esc(term)}"><select data-cat aria-label="设备分类"><option value="">所有设备分类</option>${options(state.categories, category)}</select>${mode === "month" ? `<select data-kind aria-label="事件类型"><option value="">全部事件</option>${kinds.map((k) => `<option ${k === type ? "selected" : ""}>${k}</option>`).join("")}</select><select data-account-type aria-label="账号类型"><option value="">所有账号类型</option>${options(state.accountTypes, accountType)}</select>` : ""}</div>
  ${
    mode === "month"
      ? `<div class="cal-grid">${Array.from("一二三四五六日", (x) => "<b>" + x + "</b>").join("")}${Array.from(
          { length: timeCells },
          (_, i) => {
            const day = addDays(first, i),
              items = events.filter((e) => e.date === day);
            return `<button type="button" data-day="${day}" class="${day === selected ? "sel " : ""}${day === state.today ? "today " : ""}${day.startsWith(month) ? "" : "muted"}" aria-label="${day}，${items.length} 项"><strong>${Number(day.slice(-2))}</strong>${items
              .slice(0, 3)
              .map(
                (e) =>
                  `<span class="cal-event ${tone(e)}">${esc(e.machine + " · " + e.label)}</span>`,
              )
              .join(
                "",
              )}${items.length > 3 ? `<small>另 ${items.length - 3} 项</small>` : ""}</button>`;
          },
        ).join(
          "",
        )}</div><div class="day-list"><h3>${selected} · ${list.length} 项</h3>${list.map((e) => `<button class="day-record" ${target(e)}><b>${esc(e.machine)}</b><span class="cal-event ${tone(e)}">${esc(e.label)}</span></button>`).join("") || "<p>当天没有交付或到期事项</p>"}</div>`
      : `<div class="time-axis"><div class="axis-scale"><span>设备 / 承租人</span><span>1 日</span><span>${end.slice(-2)} 日</span></div>${
          cohort
            .map((l) => {
              const left = Math.max(0, idx(l.startDate)),
                right = Math.min(idx(end), idx(l.end)),
                span = right - left + 1,
                actualEnd = l.returnedAt
                  ? right
                  : Math.min(right, idx(state.today), idx(l.endDate)),
                planned = Math.max(
                  0,
                  Math.min(100, (100 * (actualEnd - left + 1)) / span),
                );
              return `<button data-cal-lease="${l.id}" class="period"><b>${esc(l.machine)}<small>${esc(l.customer)}</small></b><span><i class="${!l.returnedAt && l.endDate < state.today ? "expired" : ""}" style="--actual:${planned}%;left:${(100 * left) / (idx(end) + 1)}%;width:${(100 * (right - left + 1)) / (idx(end) + 1)}%"></i></span><small>${esc(l.startDate)} 至 ${esc(l.end)} · ${l.returnedAt ? "已归还" : l.endDate < state.today ? "逾期未还" : "在租"}</small></button>`;
            })
            .join("") || "<p>本月没有已登记的使用周期</p>"
        }</div>`
  }</section>`;
  main.querySelector("[data-add]").onclick = () => openMachineForm();
  const searchControl = main.querySelector("[data-term]");
  function updateSearch(event) {
    if (event.isComposing || term === searchControl.value) return;
    const start = searchControl.selectionStart,
      end = searchControl.selectionEnd;
    term = searchControl.value;
    calendar(main);
    const next = main.querySelector("[data-term]");
    next.focus();
    next.setSelectionRange(start, end);
  }
  searchControl.oninput = updateSearch;
  searchControl.oncompositionend = updateSearch;
  main.querySelector("[data-cat]").onchange = (e) => {
    category = e.target.value;
    calendar(main);
  };
  if (mode === "month") {
    main.querySelector("[data-kind]").onchange = (e) => {
      type = e.target.value;
      calendar(main);
    };
    main.querySelector("[data-account-type]").onchange = (e) => {
      accountType = e.target.value;
      calendar(main);
    };
  }
  main.querySelectorAll("[data-month]").forEach(
    (b) =>
      (b.onclick = () => {
        date.setUTCMonth(date.getUTCMonth() + Number(b.dataset.month));
        month = date.toISOString().slice(0, 7);
        calendar(main);
      }),
  );
  main.querySelector("[data-today]").onclick = () => {
    month = state.today.slice(0, 7);
    selected = state.today;
    calendar(main);
  };
  main.querySelectorAll("[data-mode]").forEach(
    (b) =>
      (b.onclick = () => {
        mode = b.dataset.mode;
        calendar(main);
      }),
  );
  main.querySelectorAll("[data-day]").forEach(
    (b) =>
      (b.onclick = () => {
        selected = b.dataset.day;
        month = selected.slice(0, 7);
        calendar(main);
        main.querySelector('[data-day="' + selected + '"]').focus();
      }),
  );
  main
    .querySelectorAll("[data-cal-machine]")
    .forEach(
      (b) =>
        (b.onclick = () => openMachineDetail(Number(b.dataset.calMachine))),
    );
  main
    .querySelectorAll("[data-cal-account]")
    .forEach(
      (b) =>
        (b.onclick = () => openAccountDetail(Number(b.dataset.calAccount))),
    );
  main
    .querySelectorAll("[data-cal-lease]")
    .forEach(
      (b) => (b.onclick = () => openLeaseDetail(Number(b.dataset.calLease))),
    );
}
