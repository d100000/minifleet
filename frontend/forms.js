import { options, actionLabel, localTime, billingCycleLabel } from "./ui.js";
import { attachAiToMachineForm } from "./ai.js";
import { openPayment, chargeTerms } from "./billing.js";
import { state, api, refresh, toast } from "./store.js";

const panel = document.createElement("dialog");
panel.className = "fm-dialog";
panel.setAttribute("aria-labelledby", "fm-heading");
document.body.append(panel);

const icons = {
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  back: '<path d="m14 5-7 7 7 7"/>',
  machine:
    '<rect x="3" y="5" width="18" height="13" rx="3"/><path d="M8 21h8"/><circle cx="16.5" cy="14" r=".7"/>',
  lease: '<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h5"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/>',
  key: '<circle cx="8" cy="9" r="4"/><path d="m11 12 8 8 2-2-2-2 1-1"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  show: '<path d="M2 12s3.4-7 10-7 10 7 10 7-3.4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V3H3v13h5"/>',
};
const icon = (name) =>
  `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const machineFor = (id) =>
  state.machines.find((m) => String(m.id) === String(id));
const leaseFor = (id) => state.leases.find((l) => String(l.id) === String(id));
const currentLease = (id) =>
  state.leases.find((l) => String(l.machineId) === String(id) && !l.returnedAt);
const machineName = (m) => m.name || m.machineId;
function leaseStatus(l) {
  if (l.returnedAt) return ["ended", "已归还"];
  const daysLeft = (Date.parse(l.endDate) - Date.parse(state.today)) / 86400000;
  if (daysLeft < 0) return ["late", "已逾期"];
  return daysLeft <= 7 ? ["service", "即将到期"] : ["rented", "履约中"];
}
const machineStatus = (m) =>
  currentLease(m.id)
    ? ["rented", "出租中"]
    : m.maintenance
      ? ["service", "维护中"]
      : ["idle", "可出租"];
const badge = ([type, text]) =>
  `<span class="fm-badge fm-${type}"><i></i>${text}</span>`;
const money = (value) =>
  value == null || value === ""
    ? "未登记"
    : Number(value).toLocaleString("zh-CN", {
        style: "currency",
        currency: "CNY",
      });
const byRecent = (a, b) =>
  b.startDate.localeCompare(a.startDate) || Number(b.id) - Number(a.id);

let views = [];
let busy = false;
let opener = null;
function show(view, nested = false) {
  if (busy) return;
  if (!panel.open) opener = document.activeElement;
  views = nested && panel.open ? [...views, view] : [view];
  view();
}
function goBack() {
  if (busy) return;
  if (views.length < 2) return close();
  views.pop();
  views.at(-1)();
}
function close() {
  if (!busy && panel.open) panel.close();
}
panel.addEventListener("cancel", (e) => {
  if (busy) e.preventDefault();
});
panel.addEventListener("close", () => {
  if (panel.open) return;
  views = [];
  panel.replaceChildren();
  const returnTarget = opener?.isConnected
    ? opener
    : document.querySelector("#main");
  returnTarget?.focus?.({ preventScroll: true });
  opener = null;
});

function render({
  title,
  subtitle = "",
  symbol = "machine",
  content,
  footer = "",
  form = false,
  submitLabel = "",
}) {
  const back =
    views.length > 1
      ? `<button type="button" class="fm-back" data-back aria-label="返回上一级">${icon("back")}</button>`
      : "";
  panel.innerHTML = `<div class="fm-shell">
    <header class="fm-header">${back}<span class="fm-mark">${icon(symbol)}</span><div class="fm-heading-group"><h2 id="fm-heading" tabindex="-1">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div><button class="fm-icon-btn fm-close" aria-label="关闭" data-close>${icon("close")}</button></header>
    <${form ? "form" : "div"} class="fm-main">
      <div class="fm-scroll">${content}</div>
      <div class="fm-error" role="alert" hidden></div>
      ${footer || form ? `<footer class="fm-footer">${form ? `<button class="fm-btn" type="button" data-cancel>取消</button>${footer}<button type="submit" class="fm-btn fm-primary">${esc(submitLabel)}</button>` : footer}</footer>` : ""}
    </${form ? "form" : "div"}></div>`;
  panel.querySelector("[data-close]").onclick = close;
  panel.querySelector("[data-back]")?.addEventListener("click", goBack);
  panel.querySelector("[data-cancel]")?.addEventListener("click", goBack);
  if (!panel.open) panel.showModal();
  panel.querySelector("h2").focus({ preventScroll: true });
}
function error(message) {
  const box = panel.querySelector(".fm-error");
  if (!box) return;
  box.textContent = message;
  box.hidden = false;
}
function action(id, fn) {
  panel.querySelector(`[data-action="${id}"]`)?.addEventListener("click", fn);
}
function button(id, text, primary = false) {
  return `<button class="fm-btn${primary ? " fm-primary" : ""}" type="button" data-action="${id}">${esc(text)}</button>`;
}
function field(
  name,
  label,
  {
    value = "",
    type = "text",
    required = false,
    wide = false,
    hint = "",
    attrs = "",
    placeholder = "",
    options,
  } = {},
) {
  const props = `id="fm-${name}" name="${name}" ${required ? "required" : ""} ${hint ? `aria-describedby="fm-hint-${name}"` : ""} ${attrs}`;
  const control = options
    ? `<select ${props}>${options}</select>`
    : type === "textarea"
      ? `<textarea ${props} placeholder="${esc(placeholder)}" rows="2">${esc(value)}</textarea>`
      : `<input type="${type}" ${props} value="${esc(value)}" placeholder="${esc(placeholder)}">`;
  return `<div class="fm-field${wide ? " fm-wide" : ""}"><label for="fm-${name}">${esc(label)}${required ? '<span aria-hidden="true"> *</span>' : ""}</label>${control}${hint ? `<small id="fm-hint-${name}">${esc(hint)}</small>` : ""}</div>`;
}
function section(heading, body) {
  return `<section class="fm-section"><h3>${heading}</h3>${body}</section>`;
}
function grid(...items) {
  return `<div class="fm-grid">${items.join("")}</div>`;
}
function disclosure(title, fields, expanded = false) {
  return `<details class="fm-disclosure"${expanded ? " open" : ""}><summary>${title}${icon("chevron")}</summary><div>${fields}</div></details>`;
}
function infoGrid(pairs) {
  return `<dl class="fm-info-grid">${pairs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v === null || v === undefined || v === "" ? '<span class="fm-muted">未填写</span>' : esc(v)}</dd></div>`).join("")}</dl>`;
}
function bindSave(path, method, build, success, after) {
  const form = panel.querySelector("form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy || !form.reportValidity()) return;
    const submit = form.querySelector("[type=submit]");
    const label = submit.textContent;
    let disabled = [];
    try {
      const body = build(Object.fromEntries(new FormData(form)));
      const box = panel.querySelector(".fm-error");
      box.hidden = true;
      busy = true;
      disabled = [
        ...panel.querySelectorAll("button, input, textarea, select"),
      ].filter((el) => !el.disabled);
      disabled.forEach((el) => {
        el.disabled = true;
      });
      submit.textContent = "保存中…";
      let result;
      try {
        result = await api(path, { method, body });
      } catch (err) {
        if (
          err.status !== 409 ||
          !err.message.includes("相同登录标识或同类型同名账号")
        )
          throw err;
        if (!confirm(err.message + "。确认保存本次重复的账号吗？"))
          throw new Error("请核对重复的账号后再保存");
        if (Array.isArray(body.accounts)) {
          body.accounts = body.accounts.map((a) => ({
            ...a,
            confirmDuplicate: true,
          }));
        } else body.confirmDuplicate = true;
        result = await api(path, { method, body });
      }
      try {
        await refresh();
      } catch {
        busy = false;
        close();
        toast(`${success}，请刷新页面以查看最新数据`);
        return;
      }
      busy = false;
      toast(success);
      after ? after(result) : close();
    } catch (err) {
      error(err.message || "保存失败，请重试");
    } finally {
      busy = false;
      disabled.forEach((el) => {
        el.disabled = false;
      });
      submit.textContent = label;
    }
  });
}
function usable(rows, ownerId, current) {
  return rows.filter(
    (x) =>
      x.id === current ||
      (x.active && (x.ownerId === null || x.ownerId === Number(ownerId))),
  );
}
function machineForm(machine, nested, delegate = false) {
  show(() => {
    const m = machine?.id ? machineFor(machine.id) : null;
    if (machine?.id && !m) return close();
    const owner = m?.ownerId || state.user.id;
    const edits = new Map();
    const fixed = (name, label, opts = {}) =>
      field(name, label, { value: m?.[name] ?? "", ...opts });
    render({
      title: m ? "编辑设备" : delegate ? "代运营建档" : "添加设备",
      subtitle: m ? machineName(m) : "新设备",
      form: true,
      submitLabel: m ? "保存修改" : "添加设备",
      content:
        section(
          "设备与远程连接",
          grid(
            ...(delegate
              ? [
                  field("ownerId", "负责人", {
                    options:
                      '<option value="">选择负责人</option>' +
                      options(
                        state.users.filter(
                          (u) => u.enabled && u.role === "operator",
                        ),
                        null,
                        (u) => u.displayName,
                      ),
                    required: true,
                  }),
                ]
              : []),
            fixed("machineId", "机器 ID", { required: true }),
            fixed("name", "设备名称"),
            field("categoryId", "设备分类", {
              options: options(
                usable(state.categories, owner, m?.categoryId),
                m?.categoryId ||
                  state.categories.find((x) => x.systemKey === "mac")?.id,
              ),
              required: true,
            }),
            field("uuId", "UU 远程 ID", {
              required: !m,
              placeholder: m ? "留空保留现有 ID" : "",
              attrs: 'autocomplete="off"',
            }),
            field("uuPassword", "UU 远程密码", {
              type: "password",
              required: !m,
              placeholder: m ? "留空保留现有密码" : "",
              attrs: 'autocomplete="new-password"',
            }),
            fixed("notes", "设备备注", { type: "textarea", wide: true }),
          ),
        ) +
        section(
          "设备日期",
          grid(
            fixed("deliveredAt", "设备交付日", { type: "date" }),
            fixed("activatedAt", "设备激活日", { type: "date" }),
            fixed("macExpiresOn", "设备到期日", { type: "date" }),
          ),
        ) +
        (!m
          ? disclosure(
              "初始账号",
              grid(
                field("macAccount", "Mac 登录账号"),
                field("macPassword", "Mac 登录密码", {
                  type: "password",
                  attrs: 'autocomplete="new-password"',
                }),
                field("claudeName", "Claude 账号名称"),
                field("claudeInfo", "Claude 账号信息", { type: "password" }),
                field("claudeExpiresOn", "Claude 到期日", { type: "date" }),
              ),
            )
          : "") +
        "<div data-ai-accounts></div>" +
        disclosure(
          "硬件与系统",
          grid(
            ...[
              ["model", "设备型号"],
              ["chip", "芯片"],
              ["memory", "内存"],
              ["storage", "存储空间"],
              ["serial", "序列号"],
              ["os", "macOS 版本"],
            ].map(([k, v]) => fixed(k, v)),
          ),
        ),
    });
    const form = panel.querySelector("form");
    const target = () => Number(form.elements.ownerId?.value || owner);
    if (delegate)
      form.elements.ownerId.onchange = () => {
        form.elements.categoryId.innerHTML = options(
          usable(state.categories, target()),
          state.categories.find((c) => c.systemKey === "mac")?.id,
        );
      };
    const formAccounts = state.accounts.filter((a) => a.machineId === m?.id);
    attachAiToMachineForm(form, m?.id, {
      accountTargets: () =>
        formAccounts.map((a) => ({
          ...a,
          key: String(a.id),
          label: a.name,
          type: state.accountTypes.find((t) => t.id === a.typeId)?.systemKey,
        })),
      applyAccounts: (drafts) => {
        for (const d of drafts) {
          const key = d.targetKey || crypto.randomUUID();
          edits.set(key, { ...edits.get(key), ...d });
        }
        form.querySelector("[data-ai-accounts]").textContent =
          "待保存账号 · " +
          [...edits.values()].map((d) => d.name || d.type).join("、");
      },
    });
    bindSave(
      m ? "/machines/" + m.id : "/machines",
      m ? "PATCH" : "POST",
      (data) => {
        const accounts = [];
        const preset = (k) => {
          const id = state.accountTypes.find(
            (t) => t.systemKey === k && t.active,
          )?.id;
          if (!id) throw new Error("请先启用对应的预设账号类型");
          return id;
        };
        if (data.macAccount || data.macPassword)
          accounts.push({
            typeId: preset("macos"),
            name: "macOS 登录",
            login: data.macAccount,
            password: data.macPassword,
          });
        if (data.claudeName || data.claudeInfo || data.claudeExpiresOn)
          accounts.push({
            typeId: preset("claude"),
            name: data.claudeName || "Claude",
            info: data.claudeInfo,
            expiresOn: data.claudeExpiresOn,
          });
        for (const d of edits.values()) {
          const prior = d.targetKey
            ? formAccounts.find((a) => String(a.id) === String(d.targetKey))
            : null;
          const { type, targetKey, ...fields } = d;
          accounts.push({
            ...fields,
            typeId: prior?.typeId || preset(type),
            name:
              fields.name ||
              prior?.name ||
              (type === "macos" ? "macOS 登录" : "Claude"),
            ...(prior ? { id: prior.id, version: prior.version } : {}),
          });
        }
        for (const k of [
          "macAccount",
          "macPassword",
          "claudeName",
          "claudeInfo",
          "claudeExpiresOn",
        ])
          delete data[k];
        if (m) {
          data.version = m.version;
          if (!data.uuId) delete data.uuId;
          if (!data.uuPassword) delete data.uuPassword;
        }
        if (data.ownerId) data.ownerId = Number(data.ownerId);
        if (accounts.length) data.accounts = accounts;
        data.categoryId = Number(data.categoryId);
        return data;
      },
      m ? "设备资料已更新" : "设备已添加",
      (result) => {
        if (machineFor(result.id)) show(() => machineDetail(result.id));
        else close();
      },
    );
  }, nested);
}
export function openMachineForm(machine, delegate = false) {
  machineForm(machine?.id ? machine : machineFor(machine), false, delegate);
}

function rentalList(leases, mode) {
  if (!leases.length) return '<p class="fm-empty">暂无租赁记录</p>';
  return `<div class="fm-list">${leases
    .map((l) => {
      const m = machineFor(l.machineId);
      return `<button type="button" class="fm-list-row" data-lease="${esc(l.id)}"><span><strong>${esc(mode === "machine" ? l.customer : m ? machineName(m) : "设备")}</strong><small>${esc(l.startDate)} 至 ${esc(l.endDate)}</small></span>${badge(leaseStatus(l))}${icon("chevron")}</button>`;
    })
    .join("")}</div>`;
}
function linkRentals() {
  panel.querySelectorAll("[data-lease]").forEach((el) => {
    el.onclick = () => show(() => leaseDetail(el.dataset.lease), true);
  });
}
function credentialBlock(rows) {
  return rows
    .map(
      ([key, label]) =>
        `<div class="cred-line"><div><b>${esc(label)}</b><output data-output="${key}">••••••</output></div><span><button type="button" data-cred="${key}" data-op="view">查看</button><button type="button" data-cred="${key}" data-op="copy">复制</button></span></div>`,
    )
    .join("");
}
function bindCredentials(path, machineId) {
  for (const b of panel.querySelectorAll("[data-cred]")) {
    b.onclick = async () => {
      const field = b.dataset.cred,
        action = b.dataset.op;
      const out = panel.querySelector('[data-output="' + field + '"]');
      if (action === "view" && b.dataset.visible) {
        out.textContent = "••••••";
        delete b.dataset.visible;
        b.textContent = "查看";
        return;
      }
      b.disabled = true;
      try {
        const { value } = await api(path, {
          method: "POST",
          body: { field, action },
        });
        if (!b.isConnected || !panel.open) return;
        if (action === "copy") {
          let result = "failure";
          try {
            await navigator.clipboard.writeText(value);
            result = "success";
            toast("已复制");
          } finally {
            await api("/machines/" + machineId + "/actions", {
              method: "POST",
              body: { action: "copyResult", field, result },
            });
          }
        } else {
          out.textContent = value || "未填写";
          b.dataset.visible = "1";
          b.textContent = "隐藏";
          setTimeout(() => {
            out.textContent = "••••••";
            b.textContent = "查看";
            delete b.dataset.visible;
          }, 30000);
        }
      } catch (e) {
        error(e.message);
      } finally {
        b.disabled = false;
      }
    };
  }
}
function claudeKind() {
  return state.accountTypes.find((kind) => kind.systemKey === "claude");
}
function machineLabel(m) {
  return m.name ? m.name + " · " + m.machineId : m.machineId;
}
function accountEdit(m, a, fixedClaude = false) {
  const reviewedProviderVersion = state.renewalProviderVersion;
  const reviewedProviderName = state.renewalProviderName;
  const kinds = usable(state.accountTypes, m.ownerId, a?.typeId);
  const claude = claudeKind();
  const billing = `<section data-claude-billing class="claude-billing">${grid(
    field("subscriptionRef", "渠道订阅账号标识", {
      value: a?.subscriptionRef || "",
      attrs: 'maxlength="191" autocomplete="off" spellcheck="false"',
      hint: "填写续费服务识别该订阅所用的编号。",
    }),
    field("productCode", "渠道续费商品编号", {
      value: a?.productCode || "",
      attrs: 'maxlength="160" autocomplete="off" spellcheck="false"',
    }),
    field("renewalAmount", "单期续费金额", {
      value: a?.renewalAmount || "",
      attrs: 'inputmode="decimal" autocomplete="off"',
      placeholder: "例如 20.00",
    }),
    field("renewalCurrency", "币种代码", {
      value: a?.renewalCurrency || "",
      attrs: 'maxlength="3" pattern="[a-zA-Z]{3}" autocapitalize="characters"',
      placeholder: "例如 USD",
    }),
    field("billingCycle", "订阅周期", {
      options: options(
        [
          { id: "monthly", name: "按月" },
          { id: "yearly", name: "按年" },
        ],
        a?.billingCycle || "monthly",
      ),
    }),
  )}<label class="fm-check"><input type="checkbox" name="autoRenew" ${a?.autoRenew ? "checked" : ""}>允许到期后通过渠道自动续费</label>
    <p data-auto-help></p>
    <p data-cycle-preview aria-live="polite"></p></section>`;
  render({
    title: fixedClaude
      ? a
        ? "编辑 Claude 账号"
        : "添加 Claude 账号"
      : a
        ? "编辑账号"
        : "添加账号",
    subtitle: machineLabel(m),
    form: true,
    submitLabel: "保存账号",
    content: section(
      "账号资料",
      grid(
        field("typeId", "账号类型", {
          options: options(
            fixedClaude ? kinds.filter((k) => k.id === claude?.id) : kinds,
            fixedClaude ? claude.id : a?.typeId,
          ),
          required: true,
        }),
        field("name", "显示名称", { value: a?.name, required: true }),
        field("expiresOn", "账号到期日", { type: "date", value: a?.expiresOn }),
        ...[
          ["login", "登录标识"],
          ["password", "密码"],
          ["info", "敏感补充信息"],
        ].map(([k, v]) =>
          field(k, v, {
            type: "password",
            attrs: 'autocomplete="new-password"',
            placeholder: a ? "留空保留原值" : "",
          }),
        ),
      ) +
        billing +
        `<label class="fm-check"><input type="checkbox" name="active" ${!a || a.active ? "checked" : ""}>启用账号</label>` +
        (a
          ? disclosure(
              "清除已保存的字段",
              [
                ["login", "登录标识"],
                ["password", "密码"],
                ["info", "敏感信息"],
              ]
                .map(
                  ([k, v]) =>
                    `<label class="fm-check"><input type="checkbox" name="clear" value="${k}">${v}</label>`,
                )
                .join(""),
            )
          : ""),
    ),
  });
  const form = panel.querySelector("form");
  const controls = form.elements;
  const settings = form.querySelector("[data-claude-billing]");
  const preview = form.querySelector("[data-cycle-preview]");
  function syncBilling(event) {
    const isClaude = Number(controls.typeId.value) === claude?.id;
    settings.hidden = !isClaude;
    for (const name of [
      "billingCycle",
      "subscriptionRef",
      "productCode",
      "renewalAmount",
      "renewalCurrency",
    ]) {
      controls[name].disabled = !isClaude;
    }
    if (
      event &&
      [
        "billingCycle",
        "subscriptionRef",
        "productCode",
        "renewalAmount",
        "renewalCurrency",
      ].includes(event.target.name)
    ) {
      controls.autoRenew.checked = false;
    }
    const charge = chargeTerms(
      controls.renewalAmount.value,
      controls.renewalCurrency.value,
      controls.productCode.value,
    );
    const eligible =
      isClaude &&
      controls.active.checked &&
      controls.expiresOn.value &&
      controls.subscriptionRef.value.trim() &&
      charge &&
      state.renewalProviderReady;
    controls.autoRenew.disabled = !eligible;
    if (!eligible) controls.autoRenew.checked = false;
    settings.querySelector("[data-auto-help]").textContent = eligible
      ? `授权「${reviewedProviderName}」在账号到期后按${billingCycleLabel(controls.billingCycle.value) === "按月" ? "月" : "年"}自动续费，每期 ${charge.currency} ${charge.amount}，商品 ${charge.productCode}。`
      : !state.renewalProviderReady
        ? "管理员启用续费渠道后，可授权自动续费。"
        : "启用账号并填写到期日、渠道订阅标识、商品编号和正数金额及币种后，可授权自动续费。";
    const previewStillValid =
      a?.nextRenewalOn &&
      controls.expiresOn.value === a.expiresOn &&
      controls.billingCycle.value === a.billingCycle;
    preview.textContent =
      isClaude && previewStillValid
        ? "顺延一期后到期日：" + a.nextRenewalOn
        : "";
    preview.hidden = !preview.textContent;
  }
  form.addEventListener("input", syncBilling);
  syncBilling();
  bindSave(
    "/machines/" + m.id + "/accounts" + (a ? "/" + a.id : ""),
    a ? "PATCH" : "POST",
    (d) => {
      const clearFields = new FormData(panel.querySelector("form")).getAll(
        "clear",
      );
      delete d.clear;
      if (clearFields.length && !confirm("确认清除所选字段？"))
        throw new Error("已取消清除");
      return {
        ...d,
        ...(Number(d.typeId) === claude?.id
          ? {
              autoRenew: !!d.autoRenew,
              confirmAutoRenew: !!d.autoRenew,
              ...(d.autoRenew
                ? { providerVersion: reviewedProviderVersion }
                : {}),
              renewalCurrency: (d.renewalCurrency || "").trim().toUpperCase(),
            }
          : {}),
        typeId: Number(d.typeId),
        active: !!d.active,
        clearFields,
        ...(a ? { version: a.version } : {}),
      };
    },
    "账号资料已保存",
    (r) => show(() => accountDetail(r.id)),
  );
}
export function openClaudeAccountForm(accountId) {
  const kind = claudeKind();
  const a = state.accounts.find((item) => item.id === accountId);
  if (accountId) {
    const m = a && machineFor(a.machineId);
    if (m && a.typeId === kind?.id) show(() => accountEdit(m, a, true));
    return;
  }
  if (!kind?.active) {
    toast("请先在分类管理中启用 Claude 账号类型");
    return;
  }
  if (state.machines.length === 1) {
    show(() => accountEdit(state.machines[0], null, true));
    return;
  }
  show(() => {
    if (!state.machines.length) {
      render({
        title: "添加 Claude 账号",
        content: '<p class="fm-explain">请先添加账号所属的设备。</p>',
        footer: button("add-machine", "添加设备", true),
      });
      action("add-machine", () => machineForm(null, true));
      return;
    }
    render({
      title: "选择所属设备",
      subtitle: "添加 Claude 账号",
      form: true,
      submitLabel: "下一步",
      content: field("machine", "所属设备", {
        required: true,
        options:
          '<option value="">请选择设备</option>' +
          options(state.machines, null, machineLabel),
      }),
    });
    const form = panel.querySelector("form");
    form.onsubmit = (event) => {
      event.preventDefault();
      const m = machineFor(form.elements.machine.value);
      if (m) show(() => accountEdit(m, null, true), true);
    };
  });
}
function renewClaudeAccount(a, m) {
  if (!a?.active || !a.expiresOn || a.typeId !== claudeKind()?.id || !m)
    return close();
  render({
    title: "补录渠道已付款续期",
    subtitle: machineLabel(m),
    form: true,
    submitLabel: "确认补录",
    content: section(
      a.name ? esc(a.name) : "账号",
      infoGrid([
        ["订阅周期", billingCycleLabel(a.billingCycle)],
        ["当前到期日", a.expiresOn],
        ["续期后到期日", a.nextRenewalOn],
      ]) +
        '<p class="fm-explain">适用于已在其他渠道完成付款且订阅已生效的本期续费。补录会更新台账到期日。</p>' +
        field("receiptRef", "付款凭证编号", {
          required: true,
          attrs: 'maxlength="191" autocomplete="off"',
        }) +
        '<label class="fm-check"><input name="confirmedPaid" type="checkbox" required>已核对付款凭证、订阅账号和本期有效期</label>',
    ),
  });
  bindSave(
    `/machines/${m.id}/accounts/${a.id}/renew`,
    "POST",
    (d) => ({
      version: a.version,
      confirmedPaid: !!d.confirmedPaid,
      receiptRef: d.receiptRef.trim(),
    }),
    "已补录已付款续期",
    () => show(() => accountDetail(a.id)),
  );
}
function accountStatus(a) {
  if (!a.active) return "已停用";
  if (!a.expiresOn) return "未设到期日";
  const days = (Date.parse(a.expiresOn) - Date.parse(state.today)) / 86400000;
  return days < 0
    ? "已过期"
    : days === 0
      ? "今天到期"
      : days <= 7
        ? days + " 天后到期"
        : "有效";
}
function accountDetail(id) {
  const a = state.accounts.find((x) => x.id === Number(id));
  if (!a) return close();
  const m = machineFor(a.machineId);
  const isClaude = a.typeId === claudeKind()?.id;
  const renewal = isClaude && a.active && a.expiresOn;
  render({
    title: a.name,
    subtitle: machineLabel(m),
    content:
      section(
        "账号信息",
        infoGrid([
          ["类型", state.accountTypes.find((t) => t.id === a.typeId)?.name],
          ["状态", accountStatus(a)],
          ["到期日", a.expiresOn],
          ...(isClaude
            ? [
                ["订阅周期", billingCycleLabel(a.billingCycle)],
                ["续费设置", a.autoRenew ? "自动续费" : "手动续费"],
                ["渠道订阅账号标识", a.subscriptionRef || "未绑定"],
                ["续费商品编号", a.productCode],
                [
                  "单期金额",
                  chargeTerms(a.renewalAmount, a.renewalCurrency, a.productCode)
                    ? a.renewalCurrency + " " + a.renewalAmount
                    : "未设置",
                ],
                ...(renewal ? [["顺延一期后到期日", a.nextRenewalOn]] : []),
              ]
            : []),
        ]) +
          (isClaude
            ? '<a class="inline-link" href="https://claude.ai/settings/billing" target="_blank" rel="noopener noreferrer">打开 Claude 网页订阅账单 ↗</a>' +
              (renewal ? button("record-claude", "补录已付款") : "")
            : ""),
      ) +
      section(
        "登录凭据",
        credentialBlock([
          ["login", "登录标识"],
          ["password", "密码"],
          ["info", "敏感补充信息"],
        ]),
      ),
    footer:
      button("delete-account", "删除账号") +
      button("device", "设备详情") +
      (isClaude
        ? button("pay-claude", a.latestRenewalOrder ? "续费与订单" : "发起续费")
        : "") +
      button("edit", "编辑账号", true),
  });
  action("pay-claude", () =>
    openPayment(a.id, () => {
      if (panel.open) accountDetail(a.id);
    }),
  );
  action("record-claude", () => show(() => renewClaudeAccount(a, m), true));
  action("delete-account", () =>
    show(() => confirmAccountDeletion(m, a), true),
  );
  action("edit", () => show(() => accountEdit(m, a), true));
  action("device", () => show(() => machineDetail(m.id), true));
  bindCredentials(
    "/machines/" + m.id + "/accounts/" + a.id + "/credentials",
    m.id,
  );
}
export function openAccountDetail(id) {
  show(() => accountDetail(id));
}
function confirmAccountDeletion(m, a) {
  render({
    title: "删除设备账号",
    subtitle: machineName(m),
    form: true,
    submitLabel: "确认删除",
    content: section(
      "即将删除的账号",
      infoGrid([
        ["账号名称", a.name],
        ["账号类型", state.accountTypes.find((t) => t.id === a.typeId)?.name],
      ]) +
        '<p class="fm-explain">删除后，本机保存的登录标识、密码、补充信息和到期提醒会一并移除。此操作无法在面板中撤销。</p>',
    ),
  });
  panel.querySelector('[type="submit"]').classList.add("fm-destructive");
  bindSave(
    `/machines/${m.id}/accounts/${a.id}`,
    "DELETE",
    () => ({ version: a.version }),
    "设备账号已删除",
    () => show(() => machineDetail(m.id)),
  );
}
function transferForm(m) {
  const receivers = state.users.filter((u) => u.enabled && u.id !== m.ownerId);
  const accs = state.accounts.filter((a) => a.machineId === m.id),
    lease = currentLease(m.id);
  render({
    title: "交接负责人",
    subtitle: machineName(m),
    form: true,
    submitLabel: "确认交接",
    content:
      section(
        "交接范围",
        infoGrid([
          ["当前承租人", lease?.customer],
          ["租约到期", lease?.endDate],
          ["随设备交接的账号", accs.length],
        ]),
      ) +
      section(
        "接收人",
        field("ownerId", "新负责人", {
          options:
            '<option value="">选择接收人</option>' +
            options(receivers, null, (u) => u.displayName),
          required: true,
        }) + "<div data-mapping></div>",
      ),
  });
  const owner = panel.querySelector("[name=ownerId]"),
    map = panel.querySelector("[data-mapping]");
  owner.onchange = () => {
    const id = Number(owner.value);
    const cat = state.categories.find((x) => x.id === m.categoryId);
    let fields =
      cat?.ownerId && cat.ownerId !== id
        ? field("categoryId", "接收后的分类", {
            options: options(usable(state.categories, id), null),
            required: true,
          })
        : "";
    for (const typeId of new Set(accs.map((x) => x.typeId))) {
      const t = state.accountTypes.find((x) => x.id === typeId);
      if (t?.ownerId && t.ownerId !== id)
        fields += field("map" + typeId, t.name + " 转为", {
          options: options(usable(state.accountTypes, id)),
          required: true,
        });
    }
    map.innerHTML = fields;
  };
  bindSave(
    "/machines/" + m.id + "/transfer",
    "POST",
    (d) => {
      const typeMap = {};
      for (const [k, v] of Object.entries(d))
        if (k.startsWith("map")) typeMap[k.slice(3)] = Number(v);
      return {
        ownerId: Number(d.ownerId),
        version: m.version,
        typeMap,
        ...(d.categoryId ? { categoryId: Number(d.categoryId) } : {}),
      };
    },
    "设备已交接",
  );
}
function machineLog(m) {
  render({
    title: "设备操作日志",
    subtitle: machineName(m),
    content: "<div data-history>正在读取…</div>",
  });
  const root = panel.querySelector("[data-history]");
  let cursor = "";
  async function load() {
    try {
      const rows = await api(
        "/audit?scope=" +
          state.scope +
          "&machineId=" +
          m.id +
          "&limit=50" +
          (cursor ? "&beforeId=" + cursor : ""),
      );
      if (!root.isConnected) return;
      if (!cursor) root.replaceChildren();
      const list = document.createElement("div");
      list.innerHTML =
        rows
          .map(
            (x) =>
              `<article class="audit-entry"><b>${esc(x.title || actionLabel(x.action))}</b> · ${esc(x.actorName || "系统")}<small>${esc(localTime(x.createdAt))}</small><pre>${esc(JSON.stringify(x.changes || {}, null, 2))}</pre></article>`,
          )
          .join("") || "<p>暂无记录</p>";
      root.append(list);
      if (rows.length === 50) {
        cursor = rows.at(-1).id;
        const b = document.createElement("button");
        b.className = "btn";
        b.textContent = "加载更早记录";
        b.onclick = () => {
          b.remove();
          load();
        };
        root.append(b);
      }
    } catch (e) {
      error(e.message);
    }
  }
  load();
}
function machineDetail(id) {
  const m = machineFor(id);
  if (!m) return close();
  const lease = currentLease(id),
    accounts = state.accounts.filter((a) => a.machineId === m.id);
  const accountRows = (rows) =>
    rows
      .map(
        (a) =>
          `<button type="button" class="fm-list-row" data-account-id="${a.id}"><span><strong>${esc(a.name)}</strong><small>${esc(state.accountTypes.find((t) => t.id === a.typeId)?.name)} · ${esc(a.expiresOn || "未设到期日")} · ${esc(accountStatus(a))}</small></span>${icon("chevron")}</button>`,
      )
      .join("");
  render({
    title: machineName(m),
    subtitle: "设备详情",
    content:
      section(
        `设备资料 ${badge(machineStatus(m))}`,
        `<div class="fm-identifier"><code>${esc(m.uniqueCode)}</code>${button("copy-code", "复制唯一码")}</div>` +
          infoGrid([
            ["机器 ID", m.machineId],
            [
              "负责人",
              state.users.find((u) => u.id === m.ownerId)?.displayName ||
                state.user.displayName,
            ],
            [
              "设备分类",
              state.categories.find((c) => c.id === m.categoryId)?.name,
            ],
            ["设备交付日", m.deliveredAt],
            ["设备激活日", m.activatedAt],
            ["设备到期日", m.macExpiresOn],
          ]) +
          credentialBlock([
            ["uuId", "UU 远程 ID"],
            ["uuPassword", "UU 远程密码"],
          ]),
      ) +
      section(
        "设备账号",
        accountRows(accounts.filter((a) => a.active)) +
          (accounts.some((a) => !a.active)
            ? disclosure(
                "已停用账号",
                accountRows(accounts.filter((a) => !a.active)),
              )
            : "") +
          button("add-account", "添加账号"),
      ) +
      section(
        "设备备注",
        `<p class="fm-note">${esc(m.notes || "暂无备注")}</p>`,
      ) +
      disclosure(
        "硬件与系统",
        infoGrid([
          ["型号", m.model],
          ["芯片", m.chip],
          ["内存", m.memory],
          ["存储", m.storage],
          ["序列号", m.serial],
          ["系统", m.os],
        ]),
      ) +
      section(
        "租赁记录",
        rentalList(
          state.leases.filter((l) => l.machineId === m.id).sort(byRecent),
          "machine",
        ),
      ) +
      button("history", "操作日志") +
      (state.user.role === "admin" ? button("transfer", "交接负责人") : ""),
    footer:
      button("edit", "编辑设备") +
      (lease
        ? button("lease", "管理租约", true)
        : button("maintenance", m.maintenance ? "结束维护" : "登记维护") +
          (m.maintenance ? "" : button("rent", "登记出租", true))),
  });
  bindCredentials("/machines/" + m.id + "/credentials", m.id);
  action("copy-code", async () => {
    try {
      const { value } = await api("/machines/" + m.id + "/actions", {
        method: "POST",
        body: { action: "copyCode" },
      });
      let result = "failure";
      try {
        await navigator.clipboard.writeText(value);
        result = "success";
        toast("唯一码已复制");
      } finally {
        await api("/machines/" + m.id + "/actions", {
          method: "POST",
          body: { action: "copyResult", result, field: "uniqueCode" },
        });
      }
    } catch (e) {
      error(e.message);
    }
  });
  panel
    .querySelectorAll("[data-account-id]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          show(() => accountDetail(b.dataset.accountId), true)),
    );
  action("edit", () => machineForm(m, true));
  action("lease", () => show(() => leaseDetail(lease.id), true));
  action("rent", () => show(() => leaseForm(id), true));
  action("maintenance", () => show(() => maintenanceForm(m), true));
  action("transfer", () => show(() => transferForm(m), true));
  action("history", () => show(() => machineLog(m), true));
  action("add-account", () => show(() => accountEdit(m), true));
  linkRentals();
}
export async function openMachineDetail(id) {
  try {
    await api("/machines/" + id + "/actions", {
      method: "POST",
      body: { action: "detail" },
    });
    show(() => machineDetail(id));
  } catch (e) {
    toast(e.message);
    await refresh().catch(() => {});
  }
}

function maintenanceForm(m) {
  const end = m.maintenance;
  render({
    title: end ? "结束维护" : "登记维护",
    subtitle: machineName(m),
    form: true,
    submitLabel: end ? "结束维护" : "开始维护",
    content: `<p class="fm-explain">${end ? "结束后，这台设备将恢复为可出租。" : "维护期间，这台设备将暂停出租。完成维修或交付准备后，可以在设备详情中结束维护。"}</p>`,
  });
  bindSave(
    `/machines/${m.id}/maintenance`,
    "POST",
    () => ({ maintenance: !end, version: m.version }),
    end ? "设备已恢复可出租" : "设备已进入维护",
    () => show(() => machineDetail(m.id)),
  );
}

function coverageHint(getMachine) {
  const form = panel.querySelector("form"),
    end = form.elements.endDate,
    note = form.elements.coverageNote;
  const hint = document.createElement("small");
  hint.setAttribute("role", "status");
  note.after(hint);
  const update = () => {
    const machine = getMachine();
    const expiry = machine?.macExpiresOn;
    note.required = Boolean(
      machine && end.value && (!expiry || expiry < end.value),
    );
    hint.textContent = "";
    if (note.required) {
      const days = expiry
        ? Math.round((Date.parse(end.value) - Date.parse(expiry)) / 86400000)
        : null;
      hint.textContent =
        machineName(machine) +
        (days === null ? " · 期限待核实" : ` · 将提前 ${days} 天到期`);
    }
  };
  form.addEventListener("change", update);
  end.addEventListener("input", update);
  update();
}
function leaseForm(machineId) {
  const available = state.machines.filter(
    (m) => !m.maintenance && !currentLease(m.id),
  );
  const m = machineFor(machineId);
  if (!available.length || (m && !available.includes(m))) {
    render({
      title: "登记出租",
      symbol: "lease",
      content:
        '<p class="fm-explain">当前没有可出租的设备。可以先添加设备，或在设备详情中完成归还、结束维护后再登记。</p>',
      footer: button("add", "添加设备", true),
    });
    action("add", () => machineForm(null, true));
    return;
  }
  const options =
    '<option value="">选择可出租的设备</option>' +
    available
      .map(
        (item) =>
          `<option value="${esc(item.id)}" ${m?.id === item.id ? "selected" : ""}>${esc(machineName(item))}${item.name ? ` · ${esc(item.machineId)}` : ""}</option>`,
      )
      .join("");
  const known = [...new Set(state.leases.map((l) => l.customer))];
  const start = state.today;
  render({
    title: "登记出租",
    symbol: "lease",
    form: true,
    submitLabel: "确认出租",
    content:
      section(
        "出租设备",
        field("machineId", "设备", { options, required: true }),
      ) +
      section(
        "租户信息",
        grid(
          field("customer", "租户名称", {
            required: true,
            attrs: 'list="fm-known-customers" autocomplete="off"',
          }),
          field("contact", "联系方式", { placeholder: "电话、微信或邮箱" }),
        ) +
          `<datalist id="fm-known-customers">${known.map((c) => `<option value="${esc(c)}"></option>`).join("")}</datalist>`,
      ) +
      section(
        "租约信息",
        grid(
          field("startDate", "起租日期", {
            type: "date",
            value: start,
            required: true,
            attrs: `max="${esc(start)}"`,
          }),
          field("endDate", "到期日期", {
            type: "date",
            required: true,
            attrs: `min="${esc(start)}"`,
          }),
          field("coverageNote", "期限处理说明", {
            wide: true,
            placeholder: "设备到期日早于租约到期日或尚未设置时填写",
          }),
          field("amount", "租约总额（元）", {
            type: "number",
            attrs: 'min="0" step="0.01"',
            placeholder: "0.00",
          }),
          field("notes", "租约备注", {
            type: "textarea",
            wide: true,
            placeholder: "例如交付要求、收款约定",
          }),
        ),
      ),
  });
  const machineInput = panel.querySelector("[name=machineId]");
  coverageHint(() => machineFor(machineInput.value));
  const contact = panel.querySelector("[name=contact]");
  let suggested = "";
  panel.querySelector("[name=customer]").onchange = (e) => {
    const matches = new Set(
      state.leases
        .filter((l) => l.customer === e.target.value)
        .map((l) => l.contact || ""),
    );
    if (!contact.value || suggested === contact.value) {
      suggested = matches.size === 1 ? [...matches][0] : "";
      contact.value = suggested;
    }
  };
  panel.querySelector("[name=startDate]").oninput = (e) => {
    panel.querySelector("[name=endDate]").min = e.target.value;
  };
  bindSave(
    "/leases",
    "POST",
    (data) => ({
      ...data,
      machineId: Number(data.machineId),
      amount: data.amount || null,
      machineVersion: machineFor(data.machineId)?.version,
    }),
    "租约已登记",
    (result) => show(() => leaseDetail(result.id)),
  );
}
export function openLeaseForm(machineId) {
  show(() => leaseForm(machineId));
}

function leaseDetail(id) {
  const l = leaseFor(id);
  if (!l) return close();
  const m = machineFor(l.machineId);
  render({
    title: "租约详情",
    subtitle: m ? machineName(m) : l.customer,
    symbol: "lease",
    content:
      section(
        `租约信息 ${badge(leaseStatus(l))}`,
        infoGrid([
          ["租户名称", l.customer],
          ["联系方式", l.contact],
          ["起租日期", l.startDate],
          ["到期日期", l.endDate],
          ["实际交付日", l.deliveredAt],
          ["期限处理说明", l.coverageNote],
          ["租约总额", money(l.amount)],
          ...(l.returnedAt ? [["归还日期", l.returnedAt]] : []),
        ]) + button("end-date", "修改到期日"),
      ) +
      (l.notes
        ? section("租约备注", `<p class="fm-note">${esc(l.notes)}</p>`)
        : "") +
      (m
        ? `<button type="button" class="fm-current" data-action="device"><span><small>出租设备</small><strong>${esc(machineName(m))}</strong></span><span class="fm-id">${esc(m.machineId)}</span>${icon("chevron")}</button>`
        : ""),
    footer:
      button("tenant", "租户档案") +
      button("deliver", l.deliveredAt ? "更正交付日" : "确认交付") +
      (l.returnedAt
        ? ""
        : button("return", "登记归还") + button("renew", "续租", true)),
  });
  action("device", () => show(() => machineDetail(l.machineId), true));
  action("deliver", () =>
    show(() => {
      const earliest = l.previousReturnedAt;
      const latest =
        l.returnedAt && l.returnedAt < state.today ? l.returnedAt : state.today;
      const upperLabel = latest === l.returnedAt ? "本次归还日" : "今天";
      let hint = `最晚可选 ${latest}（${upperLabel}）。提前交付可填写起租日前的日期。`;
      if (earliest === latest)
        hint = `上次归还日和${upperLabel}都是 ${latest}，只能选择这一天。`;
      else if (earliest)
        hint = `可选 ${earliest}（上次归还日）至 ${latest}（${upperLabel}），含首尾两天。`;
      render({
        title: l.deliveredAt ? "更正实际交付日" : "登记实际交付",
        subtitle: l.customer,
        symbol: "lease",
        form: true,
        submitLabel: l.deliveredAt ? "保存更正" : "确认交付",
        content: field("deliveredAt", "租户实际交付日", {
          type: "date",
          value: l.deliveredAt || latest,
          required: true,
          attrs: `${earliest ? 'min="' + esc(earliest) + '"' : ""} max="${esc(latest)}"`,
          hint,
        }),
      });
      bindSave(
        "/leases/" + l.id + "/deliver",
        "POST",
        (d) => ({ ...d, version: l.version }),
        l.deliveredAt ? "实际交付日已更正" : "交付已记录",
        () => show(() => leaseDetail(l.id)),
      );
    }, true),
  );
  action("tenant", () => show(() => clientDetail(l.customer, l.contact), true));
  action("return", () => show(() => returnForm(l), true));
  action("renew", () => show(() => leaseEndDateForm(l, "renew"), true));
  action("end-date", () => show(() => leaseEndDateForm(l, "correct"), true));
}
export function openLeaseDetail(id) {
  show(() => leaseDetail(id));
}

function leaseEndDateForm(l, mode) {
  const renewing = mode === "renew";
  let minimum = l.startDate;
  if (renewing) {
    const next = new Date(`${l.endDate}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    minimum = next.toISOString().slice(0, 10);
  }
  render({
    title: renewing ? "办理续租" : "修改到期日",
    subtitle: l.customer,
    symbol: "lease",
    form: true,
    submitLabel: renewing ? "确认续租" : "保存到期日",
    content: section(
      l.returnedAt ? "已归还租约的约定日期" : "租约日期",
      grid(
        field("previousDate", "原到期日期", {
          type: "date",
          value: l.endDate,
          attrs: "disabled",
        }),
        field("endDate", "新到期日期", {
          type: "date",
          value: renewing ? "" : l.endDate,
          required: true,
          attrs: `min="${esc(minimum)}"`,
        }),
        l.returnedAt
          ? ""
          : field("coverageNote", "期限处理说明", {
              wide: true,
              value: renewing ? "" : l.coverageNote,
              placeholder: "设备期限不足或未填时，记录跟进安排",
            }),
      ) +
        (l.returnedAt
          ? '<p class="fm-explain">本次更正只更新约定到期日，实际归还日仍为 ' +
            esc(l.returnedAt) +
            "。</p>"
          : ""),
    ),
  });
  if (!l.returnedAt) {
    const end = panel.querySelector('[name="endDate"]');
    const note = panel.querySelector('[name="coverageNote"]');
    coverageHint(() => {
      const extending = renewing || end.value > l.endDate;
      note.closest(".fm-field").hidden = !extending;
      note.disabled = !extending;
      return extending ? machineFor(l.machineId) : null;
    });
  }
  bindSave(
    `/leases/${l.id}/${renewing ? "renew" : "end-date"}`,
    "POST",
    (d) => ({
      endDate: d.endDate,
      coverageNote: d.coverageNote,
      version: l.version,
    }),
    renewing ? "租约已续期" : "租约到期日已保存",
    () => show(() => leaseDetail(l.id)),
  );
}
function returnForm(l) {
  const m = machineFor(l.machineId);
  render({
    title: "登记归还",
    subtitle: m ? machineName(m) : "",
    symbol: "lease",
    form: true,
    submitLabel: "确认归还",
    content:
      section(
        "归还信息",
        infoGrid([
          ["租户名称", l.customer],
          ["归还日期", state.today],
          ["原到期日期", l.endDate],
        ]),
      ) +
      '<p class="fm-explain">归还后，设备恢复为可出租，绑定的 Claude 账号继续归这台机器。再次出租前请更换 UU 远程密码，并检查上一位租户的个人账号是否已退出。</p>',
  });
  bindSave(
    `/leases/${l.id}/return`,
    "POST",
    () => ({ version: l.version }),
    "已完成归还",
    () => show(() => leaseDetail(l.id)),
  );
}
function clientDetail(customer, contact) {
  const rentals = state.leases
    .filter(
      (l) => l.customer === customer && (l.contact || "") === (contact || ""),
    )
    .sort(byRecent);
  const active = rentals.filter((l) => !l.returnedAt);
  render({
    title: customer,
    subtitle: "租户档案",
    symbol: "user",
    content:
      section(
        "租户信息",
        infoGrid([
          ["联系方式", contact],
          ["当前在租", `${active.length} 台`],
        ]),
      ) + section("租赁记录", rentalList(rentals, "customer")),
  });
  linkRentals();
}
export function openClientDetail(customer, contact) {
  show(() => clientDetail(customer, contact));
}
