import { api, apiFetch, state, toast } from "./store.js";
import {
  fields,
  labels,
  localRows,
  wireRows,
  accountType,
  normalizeDate,
} from "./ai-fields.mjs";

const el = (tag, content, cls) => {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  if (cls) node.className = cls;
  return node;
};
function button(text, fn, primary = false) {
  const b = el("button", text, "fm-btn" + (primary ? " fm-primary" : ""));
  b.type = "button";
  b.onclick = fn;
  return b;
}
function select(entries, value) {
  const n = el("select");
  for (const [k, v] of entries) n.add(new Option(v, k));
  if (value != null) n.value = value;
  return n;
}
function label(text, control) {
  const n = el("label", null, "ai-field");
  n.append(el("span", text), control);
  return n;
}
function input(type, value = "") {
  const n = el("input");
  n.type = type;
  n.value = value;
  n.autocomplete = "off";
  return n;
}
function dialog(title) {
  const d = el("dialog", null, "fm-dialog ai-dialog");
  const box = el("div", null, "fm-shell"),
    header = el("header", null, "fm-header");
  const heading = el("h2", title);
  heading.id = "ai-" + crypto.randomUUID();
  d.setAttribute("aria-labelledby", heading.id);
  header.append(
    heading,
    button("关闭", () => d.close()),
  );
  const content = el("div", null, "fm-scroll ai-content"),
    status = el("p", "", "ai-status");
  status.setAttribute("role", "status");
  const footer = el("footer", null, "fm-footer");
  box.append(header, content, status, footer);
  d.append(box);
  document.body.append(d);
  d.showModal();
  const life = new AbortController();
  const dismiss = () => {
    life.abort();
    d.replaceChildren();
    d.remove();
  };
  d.addEventListener("close", dismiss, { once: true });
  window.addEventListener("pagehide", () => d.close(), { signal: life.signal });
  return { d, content, footer, status, life };
}
function statusError(s, msg) {
  s.setAttribute("role", "alert");
  s.textContent = msg;
}
const deadline = (life, ms = 50000) =>
  AbortSignal.any([life, AbortSignal.timeout(ms)]);
export async function openAiSettings() {
  const { d, content, footer, status, life } = dialog("AI 解析设置");
  status.textContent = "读取模型配置…";
  try {
    const c = await api("/ai/config", { signal: life.signal });
    if (!d.open) return;
    const name = input("text", c.name),
      endpoint = input("url", c.endpoint),
      model = input("text", c.model);
    endpoint.placeholder = "http://localhost:11434/v1/chat/completions";
    model.placeholder = "服务所使用的模型名称";
    const keyMode = select([
      ...(c.hasKey ? [["keep", "保留已保存的密钥"]] : []),
      ["clear", "无密钥"],
      ["replace", "填写新密钥"],
    ]);
    const key = input("password"),
      keyField = label("新接口密钥", key);
    key.autocomplete = "new-password";
    keyField.hidden = true;
    keyMode.onchange = () => {
      keyField.hidden = keyMode.value !== "replace";
      if (keyField.hidden) key.value = "";
    };
    const structured = input("checkbox");
    structured.checked = c.structured;
    const format = el("label", null, "fm-check");
    format.append(structured, "接口支持 JSON 对象输出");
    content.append(
      label("服务名称", name),
      label("完整 Chat 接口地址", endpoint),
      label("模型名称", model),
      label("接口认证", keyMode),
      keyField,
      format,
    );
    let token = "",
      busy = false;
    const controls = [name, endpoint, model, keyMode, key, structured];
    const test = button("测试连接", () => run("test")),
      enable = button("保存并启用", () => run("enable"), true);
    const disable = button("停用解析", () => run("disable"));
    function buttons() {
      controls.forEach((n) => (n.disabled = busy));
      enable.disabled = busy || !token;
      test.disabled = busy;
      disable.disabled = busy;
    }
    controls.forEach((n) =>
      n.addEventListener("input", () => {
        token = "";
        status.textContent = "请测试修改后的配置";
        buttons();
      }),
    );
    if (c.enabled) footer.append(disable);
    footer.append(test, enable);
    buttons();
    status.textContent = c.enabled
      ? "当前配置已启用。测试通过后可替换。"
      : "当前未启用。使用虚构字段测试连接后可启用。";
    async function run(action) {
      if (busy) return;
      if (
        action !== "disable" &&
        (!name.value.trim() ||
          !model.value.trim() ||
          !endpoint.value.trim() ||
          (keyMode.value === "replace" && !key.value))
      ) {
        return statusError(
          status,
          "请填写服务名称、接口地址、模型名称及所需密钥",
        );
      }
      busy = true;
      buttons();
      status.textContent =
        action === "test" ? "正在使用虚构字段测试流式响应…" : "正在保存…";
      const body = {
        name: name.value,
        endpoint: endpoint.value,
        model: model.value,
        keyMode: keyMode.value,
        structured: structured.checked,
        revision: c.revision,
        ...(keyMode.value === "replace" ? { key: key.value } : {}),
      };
      try {
        const suffix = { test: "/test", enable: "", disable: "/disable" }[
          action
        ];
        const result = await api("/ai/config" + suffix, {
          method: "POST",
          body:
            action === "disable"
              ? { revision: c.revision }
              : { ...body, token },
          signal: deadline(life.signal),
        });
        if (!d.open) return;
        if (action === "test") {
          token = result.token;
          status.textContent = "测试通过，可在 5 分钟内保存并启用。";
        } else {
          toast(action === "disable" ? "AI 解析已停用" : "AI 解析已启用");
          d.close();
        }
      } catch (e) {
        token = "";
        if (d.open) statusError(status, e.message);
      } finally {
        busy = false;
        buttons();
      }
    }
  } catch (e) {
    if (d.open) statusError(status, e.message);
  }
}

async function readEvents(response, onProgress) {
  if (!response.ok) {
    const message = await response.json().catch(() => ({}));
    throw new Error(message.error || "解析请求失败，请重试");
  }
  if (!response.headers.get("content-type")?.startsWith("text/event-stream"))
    throw new Error("未收到流式响应，请检查后端");
  let buffer = "",
    result = null;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      let end;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const type = block.match(/^event: (.+)$/m)?.[1],
          raw = block.match(/^data: (.+)$/m)?.[1];
        if (!type || !raw) continue;
        const item = JSON.parse(raw);
        if (type === "progress") onProgress(item);
        if (type === "error") throw new Error(item.message);
        if (type === "result") result = item;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (!result || !Array.isArray(result.mappings))
    throw new Error("结果不完整，请重试");
  return result;
}
const columns = {
  macAccount: "login",
  macPassword: "password",
  claudeName: "name",
  claudeLogin: "login",
  claudeInfo: "info",
  claudePassword: "password",
  claudeExpiresOn: "expiresOn",
};
const hiddenField = (k) => /password|account|login|info|verification/i.test(k);
const valueHint = (k, v) => (!v ? "空" : hiddenField(k) ? "••••••" : v);
function makeGroups(rows) {
  const active = {};
  const groups = [];
  for (const row of rows) {
    const type = accountType(row.field);
    row.group = null;
    if (!type) continue;
    const key = columns[row.field];
    let g = active[type];
    if (!g || g.used.has(key)) {
      g = { type, id: groups.length + 1, used: new Set(), rows: [] };
      active[type] = g;
      groups.push(g);
    }
    g.used.add(key);
    g.rows.push(row);
    row.group = g;
  }
  return groups;
}
function currentField(form, k) {
  return form.elements.namedItem(k);
}
export function attachAiToMachineForm(form, machineId, options = {}) {
  if (!form || form.querySelector("[data-ai-open]")) return;
  const b = button("粘贴并解析", () => openDraft(form, machineId, options));
  b.dataset.aiOpen = "";
  const entry = el("div", null, "ai-entry");
  entry.append(b);
  (form.querySelector(".fm-scroll") || form).prepend(entry);
}

function openDraft(form, machineId, options) {
  const { d, content, status, footer, life } = dialog("粘贴并解析");
  const owner = state.user?.id;
  const initial = Object.fromEntries(
    Object.keys(fields).map((k) => [k, currentField(form, k)?.value ?? ""]),
  );
  const targets = () => options.accountTargets?.() || [];
  const targetVersions = new Map(
    targets().map((a) => [String(a.key), a.version]),
  );
  let timer,
    attempt,
    rows = [],
    unknown = [],
    received = null;
  const expire = () => {
    toast("AI 草稿已过期，请重新粘贴");
    d.close();
  };
  const restart = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, 600000);
  };
  restart();
  ["input", "click", "keydown"].forEach((ev) =>
    d.addEventListener(ev, restart, { signal: life.signal }),
  );
  life.signal.addEventListener("abort", () => {
    clearTimeout(timer);
    attempt?.abort();
    rows = [];
    unknown = [];
    received = null;
  });
  const sourceDialog = form.closest("dialog");
  sourceDialog?.addEventListener("close", () => d.close(), {
    once: true,
    signal: life.signal,
  });
  window.addEventListener(
    "fleet-update",
    () => {
      if (
        !state.user ||
        owner !== state.user.id ||
        !form.isConnected ||
        (machineId &&
          !state.machines.some((m) => String(m.id) === String(machineId)))
      )
        d.close();
    },
    { signal: life.signal },
  );
  const draftId = crypto.randomUUID();
  const raw = el("textarea");
  raw.rows = 5;
  raw.maxLength = 16000;
  raw.autocomplete = "off";
  raw.spellcheck = false;
  raw.placeholder = "例如：设备 ID、设备验证码、Mac 登录账号和密码";
  raw.className = "ai-masked";
  const show = input("checkbox"),
    showLabel = el("label", null, "fm-check");
  showLabel.append(show, "在本机显示输入内容");
  show.onchange = () => raw.classList.toggle("ai-masked", !show.checked);
  const rawBox = label("交付文本", raw);
  const stage = el("section", null, "ai-stage");
  content.append(rawBox, showLabel, stage);
  const preview = button("预览发送内容", prepare, true),
    cancel = button("取消", () => d.close());
  footer.append(cancel, preview);
  function prepare() {
    if (!raw.value.trim()) return statusError(status, "请先粘贴交付文本");
    rows = localRows(raw.value);
    unknown = rows.filter((r) => r.label === "manual");
    if (rows.length > 80)
      return statusError(status, "一次最多处理 80 个字段，请分段粘贴");
    for (const keys of [["uuId", "deviceId"], ["machineId"]]) {
      if (rows.filter((r) => keys.includes(r.label)).length > 1)
        return statusError(
          status,
          "发现多组设备编号，请按设备分开粘贴并分别核对",
        );
    }
    rawBox.hidden = showLabel.hidden = true;
    stage.replaceChildren();
    footer.replaceChildren(cancel);
    const out = el(
      "pre",
      JSON.stringify(wireRows(rows), null, 2),
      "ai-preview",
    );
    stage.append(el("h3", "即将发给模型的标签与引用"), out);
    if (unknown.length) {
      const manual = el("details", null, "ai-manual");
      manual.append(
        el("summary", "手工标注未识别片段（" + unknown.length + "）"),
      );
      for (const row of unknown) {
        const choice = select(
          [["manual", "保留在本机"], ...Object.entries(fields)],
          "manual",
        );
        const editValue = input("password", row.value);
        const showValue = input("checkbox"),
          toggle = el("label", null, "fm-check");
        toggle.append(showValue, "显示本机源值");
        showValue.onchange = () => {
          editValue.type = showValue.checked ? "text" : "password";
        };
        editValue.oninput = () => {
          row.value = editValue.value;
        };
        choice.onchange = () => {
          row.label = choice.value;
          out.textContent = JSON.stringify(wireRows(rows), null, 2);
        };
        manual.append(
          label(row.ref + " 目标类型", choice),
          label("源值（可修正）", editValue),
          toggle,
        );
      }
      stage.append(manual);
    }
    const edit = button("修改原文", () => {
      stage.replaceChildren();
      rawBox.hidden = showLabel.hidden = false;
      footer.replaceChildren(cancel, preview);
      status.textContent = "";
    });
    const run = button("开始解析", () => parseNow(run, edit), true);
    footer.append(edit, run);
    status.textContent = "源值只在此页面保留。";
  }
  async function parseNow(run, edit) {
    const refs = wireRows(rows);
    if (!refs.length) {
      statusError(status, "请先展开手工标注，为至少一个片段选择字段");
      return;
    }
    if (rows.some((r) => r.label !== "manual" && !r.value.trim())) {
      statusError(status, "请补全已标注片段的源值，或将它保留在本机");
      return;
    }
    const localControls = [...stage.querySelectorAll("input,select")];
    localControls.forEach((control) => (control.disabled = true));
    attempt?.abort();
    const request = new AbortController();
    attempt = request;
    edit.disabled = run.disabled = true;
    const abort = button("停止解析", () => request.abort());
    footer.prepend(abort);
    status.textContent = "连接模型…";
    try {
      const response = await apiFetch("/ai/parse", {
        method: "POST",
        body: { rows: refs, draftId, machineId: machineId || null },
        signal: deadline(AbortSignal.any([life.signal, request.signal])),
      });
      received = await readEvents(response, (p) => {
        if (d.open && !request.signal.aborted)
          status.textContent =
            p.stage +
            (p.fragments ? " · 已收 " + p.fragments + " 个片段" : "") +
            "…";
      });
      if (request.signal.aborted || !d.open || attempt !== request) return;
      if (received.draftId !== draftId)
        throw new Error("草稿引用已变化，请重试");
      const byRef = new Map(received.mappings.map((m) => [m.ref, m.field]));
      for (const r of rows)
        r.field = Object.hasOwn(fields, byRef.get(r.ref))
          ? byRef.get(r.ref)
          : "";
      raw.value = "";
      show.checked = false;
      review();
    } catch (e) {
      received = null;
      if (d.open)
        statusError(
          status,
          request.signal.aborted ? "解析已停止，可重试或返回手填" : e.message,
        );
    } finally {
      abort.remove();
      edit.disabled = run.disabled = false;
      localControls.forEach((control) => (control.disabled = false));
    }
  }
  function review() {
    stage.replaceChildren();
    footer.replaceChildren(cancel);
    stage.append(el("h3", "核对字段与目标"));
    const groups = makeGroups(rows);
    const accounts = targets();
    const accountChoices = new Map();
    if (options.applyAccounts) {
      for (const g of groups) {
        const choices = [
          ["new", "新增账号"],
          ...accounts
            .filter((a) => a.type === g.type)
            .map((a) => [String(a.key), "更新 · " + a.label]),
        ];
        const choice = select([["", "选择新增或更新"], ...choices]);
        accountChoices.set(g, choice);
        stage.append(
          label(
            (g.type === "macos" ? "macOS" : "Claude") + " 账号 " + g.id,
            choice,
          ),
        );
        choice.onchange = () => {
          g.rows.forEach((r) => {
            r.targetKey = choice.value;
            r.checked = false;
          });
          review();
        };
        if (g.rows[0].targetKey != null) choice.value = g.rows[0].targetKey;
      }
    }
    for (const r of rows) {
      const line = el("div", null, "ai-row"),
        local = el("small", r.ref + " · " + labels[r.label]);
      const mapping = select(
        [["", "忽略"], ...Object.entries(fields)],
        r.field,
      );
      mapping.setAttribute("aria-label", "目标字段 " + r.ref);
      mapping.onchange = () => {
        r.field = mapping.value;
        r.checked = false;
        r.targetKey = undefined;
        review();
      };
      const checkbox = input("checkbox"),
        field = r.field,
        group = r.group;
      const dest =
        group && options.applyAccounts
          ? accountChoices.get(group)?.value
          : null;
      const destAccount = accounts.find((a) => String(a.key) === dest);
      const unsupported =
        (!group || !options.applyAccounts) &&
        (!currentField(form, field) || currentField(form, field).disabled);
      const targetValue =
        group && options.applyAccounts
          ? destAccount?.[columns[field]] ||
            destAccount?.[
              "has" + columns[field][0].toUpperCase() + columns[field].slice(1)
            ] ||
            ""
          : currentField(form, field)?.value;
      const validDate = !/At$|On$/.test(field) || normalizeDate(r.value);
      const normalized =
        validDate && /At$|On$/.test(field) ? normalizeDate(r.value) : r.value;
      const blocked =
        !field ||
        unsupported ||
        !validDate ||
        (group && options.applyAccounts && !dest);
      const conflict =
        Boolean(targetValue) ||
        Boolean(machineId && ["uuId", "uuPassword"].includes(field));
      const sensitive =
        r.label === "verification" ||
        r.label === "deviceId" ||
        r.label === "expires" ||
        hiddenField(field) ||
        r.label === "manual";
      checkbox.checked = !blocked && (r.checked ?? (!sensitive && !conflict));
      checkbox.disabled = Boolean(blocked);
      checkbox.onchange = () => (r.checked = checkbox.checked);
      r.control = checkbox;
      r.resolved = normalized;
      const value = el(
        "span",
        valueHint(field || r.label, r.value),
        "ai-sample",
      );
      if (r.label === "manual" || hiddenField(field || r.label) || !field)
        value.textContent = "••••••";
      const sourceEdit = button("核对源值", () => {
        if (line.querySelector(".ai-source-edit")) return;
        const box = el("div", null, "ai-source-edit"),
          editor = input("text", r.value);
        box.append(
          label("本机源值（可修正）", editor),
          button("完成核对", () => {
            r.value = editor.value;
            r.checked = false;
            review();
          }),
        );
        line.append(box);
        editor.focus();
      });
      const msg = !field
        ? "请选择目标或忽略"
        : unsupported
          ? "本表单无此字段，请手动处理"
          : !validDate
            ? "请输入有效日期（年-月-日）"
            : r.label === "verification"
              ? "仅确认是长期密码时勾选，一次性验证码请另填"
              : r.label === "expires"
                ? "请核对是设备还是 Claude 的期限；租约日期到租约页填写"
                : conflict
                  ? "已有值或已保存凭据；勾选将替换"
                  : "勾选后写入此表单";
      const destination =
        group && options.applyAccounts ? "账号 " + group.id : "设备表单";
      const current =
        targetValue === true ||
        (!targetValue && machineId && ["uuId", "uuPassword"].includes(field))
          ? "••••••"
          : valueHint(field, targetValue);
      const info = el(
        "small",
        destination + " · 当前 " + current + " · " + msg,
      );
      const pick = el("label", null, "fm-check");
      pick.append(checkbox, "采用此值");
      line.append(local, mapping, value, sourceEdit, info, pick);
      stage.append(line);
    }
    status.textContent = "请核对设备与账号。未勾选的字段保留原值。";
    footer.append(button("填入表单", () => apply(accountChoices), true));
  }
  function apply(choices) {
    if (!form.isConnected || (sourceDialog && !sourceDialog.open)) {
      d.close();
      return;
    }
    if (state.user?.id !== owner) {
      d.close();
      return;
    }
    const chosen = rows.filter((r) => r.control.checked && !r.control.disabled);
    if (!chosen.length) return statusError(status, "请至少勾选一个字段");
    const seen = new Set(),
      updates = [],
      accountDrafts = new Map();
    for (const r of chosen) {
      if (!r.resolved)
        return statusError(status, "所选字段缺少值，请修正或取消勾选");
      if (r.group && options.applyAccounts) {
        const k = choices.get(r.group).value;
        if (
          !k ||
          (k !== "new" &&
            !targets().some(
              (a) =>
                String(a.key) === k &&
                targetVersions.has(k) &&
                a.version === targetVersions.get(k),
            ))
        )
          return statusError(status, "目标账号已变化，请重新核对");
        const id = k === "new" ? "new-" + r.group.id : "update-" + k;
        const item = accountDrafts.get(id) || {
          type: r.group.type,
          targetKey: k === "new" ? null : k,
        };
        const col = columns[r.field];
        if (Object.hasOwn(item, col))
          return statusError(
            status,
            "同一目标账号的字段被选择了两次，请调整分组",
          );
        item[col] = r.resolved;
        accountDrafts.set(id, item);
        continue;
      }
      const dest = currentField(form, r.field);
      if (!dest || dest.disabled || dest.value !== initial[r.field])
        return statusError(status, "表单在解析期间已修改，请取消并重新核对");
      if (seen.has(r.field))
        return statusError(status, "同一字段被选择两次，请指定唯一来源");
      seen.add(r.field);
      updates.push([dest, r.resolved]);
    }
    try {
      if (accountDrafts.size)
        options.applyAccounts([...accountDrafts.values()]);
      for (const [dest, value] of updates) {
        dest.value = value;
        dest.dispatchEvent(new Event("input", { bubbles: true }));
      }
      let id = currentField(form, "aiDraftId");
      if (!id) {
        id = input("hidden");
        id.name = "aiDraftId";
        form.append(id);
      }
      id.value = draftId;
      toast("已填入所选字段，核对后请保存设备");
      d.close();
    } catch (e) {
      statusError(status, e.message || "账号草稿未能填入，请重新核对");
    }
  }
}
