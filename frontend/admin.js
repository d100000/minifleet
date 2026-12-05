import { state, api, toast } from "./store.js";
import { esc, options, actionLabel, localTime } from "./ui.js";
import { dialogForm } from "./session.js";
let dictKind = "categories";
export function dictionaries(main) {
  const admin = state.user.role === "admin";
  const owner = (x) =>
    x.ownerId
      ? state.users.find((u) => u.id === x.ownerId)?.displayName || "我的个人项"
      : "公共";
  const editable = (x) => admin || x.ownerId === state.user.id;
  main.innerHTML = `<div class="page-heading"><div><h1>分类管理</h1><p>维护设备分类和账号类型</p></div><button class="btn primary" data-new>新增分类</button></div><section class="panel"><div class="tools-row tabs">${[
    ["categories", "设备分类"],
    ["accountTypes", "账号类型"],
  ]
    .map(
      ([k, v]) =>
        `<button data-kind="${k}" class="${dictKind === k ? "chosen" : ""}">${v}</button>`,
    )
    .join(
      "",
    )}</div><div class="table-scroll"><table><thead><tr><th>名称</th><th>归属</th><th>排序</th><th>状态</th><th></th></tr></thead><tbody>${state[dictKind].map((x) => `<tr><td>${esc(x.name)}</td><td>${esc(owner(x))}</td><td>${x.sortOrder}</td><td>${x.active ? "启用" : "停用"}</td><td>${editable(x) ? `<button class="inline-link" data-edit="${x.id}">管理</button>` : ""}</td></tr>`).join("")}</tbody></table></div></section>`;
  main.querySelectorAll("[data-kind]").forEach(
    (b) =>
      (b.onclick = () => {
        dictKind = b.dataset.kind;
        dictionaries(main);
      }),
  );
  function edit(x) {
    const form = dialogForm(
      x ? "管理分类" : "新增分类",
      `<label class="control">名称<input name="name" required maxlength="32" value="${esc(x?.name)}"></label>${
        !x && admin
          ? `<label class="control">归属<select name="ownerId"><option value="">公共</option>${options(
              state.users.filter((u) => u.enabled),
              state.user.id,
              (u) => u.displayName,
            )}</select></label>`
          : ""
      }<label class="control">排序<input type="number" name="sortOrder" value="${x?.sortOrder ?? 0}" min="0"></label><label><input type="checkbox" name="active" ${x && !x.active ? "" : "checked"}> 启用</label>${x && !x.systemKey ? '<button type="button" data-remove class="inline-link">删除未使用的分类</button>' : ""}`,
      (d) => {
        if ("ownerId" in d) d.ownerId = d.ownerId ? Number(d.ownerId) : null;
        return api("/" + dictKind + (x ? "/" + x.id : ""), {
          method: x ? "PATCH" : "POST",
          body: {
            ...d,
            ...(x ? { version: x.version } : {}),
            sortOrder: Number(d.sortOrder),
            active: !!d.active,
          },
        });
      },
    );
    const del = form.querySelector("[data-remove]");
    if (del)
      del.onclick = async () => {
        if (!confirm("删除这个未使用的分类？")) return;
        try {
          await api("/" + dictKind + "/" + x.id, { method: "DELETE" });
          form.closest("dialog").close();
          const { refresh } = await import("./store.js");
          await refresh();
        } catch (e) {
          toast(e.message);
        }
      };
  }
  main.querySelector("[data-new]").onclick = () => edit();
  main
    .querySelectorAll("[data-edit]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          edit(state[dictKind].find((x) => x.id === Number(b.dataset.edit)))),
    );
}

export function auditPage(main) {
  const root = document.createElement("section");
  root.className = "panel audit-panel";
  main.innerHTML = '<div class="page-heading"><h1>操作日志</h1></div>';
  main.append(root);
  root.innerHTML = `<form class="cal-filters"><label>设备 <select name="machineId"><option value="">全部</option>${options(state.machines, null, (m) => m.name || m.machineId)}</select></label><label>结果 <select name="result"><option value="">全部</option><option value="success">成功</option><option value="denied">拒绝</option><option value="failure">失败</option></select></label><label>请求 ID <input name="requestId" placeholder="请求编号"></label><label>起始日 <input type="date" name="from"></label><label>截止日 <input type="date" name="to"></label><label>动作 <input name="action" placeholder="动作代码"></label>${state.user.role === "admin" ? `<label>操作人 <select name="actorId"><option value="">全部</option>${options(state.users, null, (u) => u.displayName)}</select></label>` : ""}<button class="btn">查询</button></form><div data-log></div><button class="btn" data-more hidden>加载更早记录</button>`;
  const form = root.querySelector("form"),
    log = root.querySelector("[data-log]"),
    more = root.querySelector("[data-more]");
  let items = [],
    seq = 0;
  async function load(append = false) {
    const key = ++seq,
      q = new URLSearchParams({ scope: state.scope, limit: "50" });
    if (state.scope === "all" && state.ownerId) q.set("ownerId", state.ownerId);
    for (const [k, v] of new FormData(form)) if (v) q.set(k, v);
    if (append && items.length) q.set("beforeId", items.at(-1).id);
    more.disabled = true;
    try {
      const rows = await api("/audit?" + q);
      if (key !== seq || !root.isConnected) return;
      items = append ? [...items, ...rows] : rows;
      more.hidden = rows.length < 50;
      log.innerHTML = items.length
        ? `<div class="table-scroll"><table><thead><tr><th>时间 / 操作者</th><th>动作 / 设备</th><th>结果</th><th>记录</th></tr></thead><tbody>${items.map((e) => `<tr><td>${esc(localTime(e.createdAt))}<br>${esc(e.actorName || "系统")}</td><td>${esc(e.title || actionLabel(e.action))}<br>${esc(state.machines.find((m) => m.id === e.machineId)?.machineId || "")}</td><td>${esc({ success: "成功", failure: "失败", denied: "拒绝" }[e.result] || e.result)}</td><td><details><summary>详情</summary><p>${esc(e.requestId)}</p><pre>${esc(JSON.stringify(e.changes || {}, null, 2))}</pre></details></td></tr>`).join("")}</tbody></table></div>`
        : '<p class="quiet-empty">没有符合条件的记录</p>';
    } catch (e) {
      if (key === seq) log.textContent = e.message;
    } finally {
      if (key === seq) more.disabled = false;
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    load();
  };
  more.onclick = () => load(true);
  load();
}
