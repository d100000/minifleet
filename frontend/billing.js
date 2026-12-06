import { api, state, refresh } from "./store.js";
import { esc, billingCycleLabel } from "./ui.js";

function billingDialog(title, subtitle = "") {
  const node = document.createElement("dialog");
  node.className = "fm-dialog payment-dialog";
  const id = "payment-" + crypto.randomUUID();
  node.setAttribute("aria-labelledby", id);
  node.innerHTML = `<div class="fm-shell">
    <header class="fm-header"><div class="fm-heading-group"><h2 tabindex="-1" id="${id}">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div><button class="fm-icon-btn" type="button" data-close aria-label="关闭">×</button></header>
    <div class="fm-main"><div class="fm-scroll" data-content></div><p class="fm-error" role="alert" hidden></p><footer class="fm-footer"></footer></div></div>`;
  document.body.append(node);
  const life = new AbortController();
  node.addEventListener(
    "close",
    () => {
      life.abort();
      node.remove();
    },
    { once: true },
  );
  window.addEventListener("pagehide", () => node.close(), {
    signal: life.signal,
  });
  node.querySelector("[data-close]").onclick = () => node.close();
  node.showModal();
  node.querySelector("h2").focus();
  const content = node.querySelector("[data-content]");
  const footer = node.querySelector("footer");
  const alert = node.querySelector("[role=alert]");
  function message(text = "") {
    alert.textContent = text;
    alert.hidden = !text;
  }
  function action(label, fn, primary = false) {
    const b = document.createElement("button");
    b.className = primary ? "fm-btn fm-primary" : "fm-btn";
    b.type = "button";
    b.textContent = label;
    b.onclick = async () => {
      if (b.disabled) return;
      b.disabled = true;
      message();
      try {
        await fn();
      } catch (e) {
        if (node.open) message(e.message || "操作未完成，请核对记录后重试");
      } finally {
        if (b.isConnected) b.disabled = false;
      }
    };
    footer.append(b);
    return b;
  }
  function reset(html) {
    message();
    content.innerHTML = html;
    footer.replaceChildren();
  }
  return { node, content, footer, action, message, reset, signal: life.signal };
}
function facts(items) {
  return `<dl class="fm-info-grid">${items.map(([key, value]) => `<div><dt>${esc(key)}</dt><dd>${esc(value ?? "—")}</dd></div>`).join("")}</dl>`;
}
function machineName(m) {
  return m.name ? m.name + " · " + m.machineId : m.machineId;
}

const orderStatus = {
  pending: ["等待渠道确认", "本次续费订单仍在处理中，可查询原订单查看进度。"],
  processing: ["渠道处理中", "请等待渠道确认，当前到期日保持原值。"],
  succeeded: ["续费成功", "渠道已确认续费，本地到期日已更新。"],
  failed: ["续费失败", "请核对该笔订单的失败原因与渠道记录。"],
  unknown: ["待核对", "当前无法确认渠道结果。请先查询原订单，避免重复付款。"],
};
const orderDetails = {
  configuration_changed: "账号或渠道配置已变更，本单已停止",
  provider_declined: "渠道已确认续费失败",
  awaiting_channel: "渠道正在处理",
  confirmation_required: "缺少可核实的渠道结果",
  expiry_mismatch: "渠道返回的有效期与订单不一致",
  account_changed: "账号信息与订单不一致",
  receipt_verified: "管理员已按渠道凭证核对",
  transport_uncertain: "渠道请求结果未知",
  query_uncertain: "暂时无法确认渠道查询结果",
  interrupted: "订单提交曾中断",
};
function orderSummary(order) {
  const [label, detail] = orderStatus[order.status] || orderStatus.unknown;
  return `<section class="fm-section"><h3>${esc(label)}</h3><p class="fm-explain">${esc(detail)}</p>
    ${facts([
      ["本地订单号", order.id],
      ["渠道订单号", order.providerOrderRef],
      ["订阅周期", billingCycleLabel(order.billingCycle)],
      ["商品编号", order.productCode],
      [
        "订单金额",
        order.currency && order.amount
          ? order.currency + " " + order.amount
          : "—",
      ],
      ["本期到期日", order.previousExpiresOn],
      ["目标到期日", order.targetExpiresOn],
      ...(order.detailCode
        ? [["渠道结果", orderDetails[order.detailCode] || order.detailCode]]
        : []),
    ])}</section>`;
}

const unsettled = new Set(["pending", "processing", "unknown"]);
function accountOrders(a) {
  return (state.renewalOrders || [])
    .filter((o) => o.accountId === a.id)
    .sort((x, y) => y.id - x.id);
}
export function chargeTerms(amount, rawCurrency, rawProduct) {
  const currency = String(rawCurrency || "")
      .trim()
      .toUpperCase(),
    productCode = String(rawProduct || "").trim();
  if (
    !/^\d+(?:\.\d{1,2})?$/.test(String(amount ?? "").trim()) ||
    Number(amount) <= 0 ||
    !/^[A-Z]{3}$/.test(currency) ||
    !productCode
  )
    return null;
  return { amount: String(amount).trim(), currency, productCode };
}
function withHistory(dlg, orders, selectOrder) {
  if (!orders.length) return;
  const history = document.createElement("section");
  history.className = "fm-section";
  history.innerHTML = '<h3>续费订单</h3><div class="fm-list"></div>';
  const list = history.querySelector(".fm-list");
  for (const o of orders) {
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "fm-list-row";
    entry.innerHTML = `<span><strong>订单 ${esc(o.id)} · ${esc((orderStatus[o.status] || orderStatus.unknown)[0])}</strong><small>${esc(o.previousExpiresOn)} → ${esc(o.targetExpiresOn)}</small></span>`;
    entry.onclick = () => selectOrder(o);
    list.append(entry);
  }
  dlg.content.append(history);
}
export function openPayment(id, afterRefresh) {
  const initial = state.accounts.find((item) => item.id === id);
  const m =
    initial && state.machines.find((item) => item.id === initial.machineId);
  if (!m) return;
  const dlg = billingDialog("Claude 续费", machineName(m));
  const account = () =>
    state.accounts.find((item) => item.id === id && item.machineId === m.id);
  const root = `/machines/${m.id}/accounts/${id}`;
  async function reload() {
    await refresh();
    if (!dlg.node.open || !account()) {
      if (dlg.node.open) dlg.node.close();
      return false;
    }
    afterRefresh?.();
    return true;
  }
  function reconcileForm(order) {
    if (state.user?.role !== "admin" || order.status !== "unknown") return;
    dlg.reset(`<form class="payment-config" autocomplete="off">
      <h3>按渠道凭证核对</h3>
      ${facts([
        ["本地订单号", order.id],
        ["账号", account()?.name],
        ["订单金额", order.currency + " " + order.amount],
        ["目标到期日", order.targetExpiresOn],
      ])}
      <p class="fm-explain">本次只登记渠道核对结果，不会再次发起付款。核实成功后，账号到期日将更新到订单目标日期。</p>
      <label class="control">渠道核对结果<select name="status" required><option value="">请选择核对结果</option><option value="succeeded">续费已成功</option><option value="failed">续费已失败</option></select></label>
      <label class="control">渠道凭证编号<input name="providerOrderRef" required maxlength="191" autocomplete="off"></label>
      <label class="control" data-verified-date hidden>渠道确认的实际到期日<input type="date" name="expiresOn" min="${esc(order.targetExpiresOn)}" max="${esc(order.targetExpiresOn)}"></label>
      <label class="fm-check"><input name="confirmed" type="checkbox" required>已核对渠道原始凭证、订阅账号与订单金额</label>
    </form>`);
    const form = dlg.content.querySelector("form"),
      controls = form.elements;
    controls.status.onchange = () => {
      const paid = controls.status.value === "succeeded";
      form.querySelector("[data-verified-date]").hidden = !paid;
      controls.expiresOn.required = paid;
      controls.expiresOn.disabled = !paid;
      if (!paid) controls.expiresOn.value = "";
    };
    controls.status.onchange();
    dlg.action("返回订单", () => showOrder(order));
    const save = dlg.action(
      "保存核对结果",
      async () => {
        if (!form.reportValidity()) return;
        const body = {
          orderId: order.id,
          status: controls.status.value,
          confirmed: controls.confirmed.checked,
          providerOrderRef: controls.providerOrderRef.value.trim(),
        };
        if (body.status === "succeeded")
          body.expiresOn = controls.expiresOn.value;
        const result = await api(root + "/reconcile-renew", {
          method: "POST",
          body,
        });
        if (dlg.node.open) showOrder(result.order);
        await reload();
      },
      true,
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      save.click();
    };
  }
  function showOrder(o) {
    dlg.reset(orderSummary(o));
    dlg.action("返回账号续费", draw);
    if (o.status === "unknown" && state.user?.role === "admin")
      dlg.action("按渠道凭证核对", () => reconcileForm(o));
    if (unsettled.has(o.status))
      dlg.action(
        "查询渠道订单",
        async () => {
          const b = await api(root + "/check-renewal", {
            method: "POST",
            body: { orderId: o.id },
          });
          if (dlg.node.open) showOrder(b.order);
          await reload();
        },
        true,
      );
  }
  function draw() {
    const a = account();
    if (!a) return dlg.node.close();
    const charge = chargeTerms(
        a.renewalAmount,
        a.renewalCurrency,
        a.productCode,
      ),
      orders = accountOrders(a);
    const waiting = orders.find(
      (o) => unsettled.has(o.status) || o.previousExpiresOn === a.expiresOn,
    );
    const trouble = !state.renewalProviderReady
      ? "管理员尚未启用续费渠道"
      : !a.active || !a.expiresOn
        ? "请先启用账号并填写本期到期日"
        : !a.subscriptionRef
          ? "请在账号资料中填写渠道订阅账号标识"
          : !charge
            ? "请先填写渠道续费商品编号、单期正数金额和币种"
            : !a.nextRenewalOn
              ? "当前日期无法计算下期有效期"
              : "";
    const reviewedProviderVersion = state.renewalProviderVersion;
    const displayAmount = charge
      ? charge.currency + " " + charge.amount
      : "未设置";
    dlg.reset(
      '<section class="fm-section"><h3>本期续费</h3>' +
        facts([
          ["账号", a.name],
          ["渠道订阅标识", a.subscriptionRef],
          ["订阅周期", billingCycleLabel(a.billingCycle)],
          ["续费渠道", state.renewalProviderName || "未启用"],
          ["商品编号", charge?.productCode],
          ["本次支付金额", displayAmount],
          ["当前到期日", a.expiresOn],
          ["目标到期日", a.nextRenewalOn],
        ]) +
        "</section>",
    );
    withHistory(dlg, orders, showOrder);
    if (waiting) {
      dlg.action("查看本期订单", () => showOrder(waiting), true);
      return;
    }
    if (trouble) {
      dlg.message(trouble);
      dlg.action("关闭", () => dlg.node.close());
      return;
    }
    const consent = document.createElement("label");
    consent.className = "fm-check";
    const check = document.createElement("input");
    check.type = "checkbox";
    consent.append(check, "已核对渠道订阅标识和金额，授权本次实际续费。");
    dlg.content.append(consent);
    dlg.action("取消", () => dlg.node.close());
    const submit = dlg.action(
      "确认支付 " + displayAmount,
      async () => {
        if (!check.checked) return;
        // After dispatch, never offer a second payment on an ambiguous response.
        dlg.reset('<p class="fm-explain" role="status">正在创建续费订单…</p>');
        try {
          const result = await api(root + "/request-renew", {
            method: "POST",
            body: {
              version: a.version,
              confirmed: true,
              providerVersion: reviewedProviderVersion,
            },
          });
          if (dlg.node.open) showOrder(result.order);
          try {
            await reload();
          } catch {
            if (dlg.node.open)
              dlg.message("订单结果已显示，暂时无法同步账号列表。");
          }
        } catch (e) {
          if (!dlg.node.open) return;
          dlg.reset(
            '<p class="fm-explain">请先查询本期订单，再处理这笔续费。</p>',
          );
          dlg.message(e.message);
          dlg.action(
            "查询本期订单",
            async () => {
              if (!(await reload())) return;
              const order = accountOrders(account()).find(
                (o) => o.previousExpiresOn === a.expiresOn,
              );
              if (order) showOrder(order);
              else dlg.message("尚未找到本期订单，请核对渠道记录后重新打开。");
            },
            true,
          );
        }
      },
      true,
    );
    submit.disabled = true;
    check.onchange = () => {
      submit.disabled = !check.checked;
    };
  }
  dlg.reset('<p class="fm-explain" role="status">正在核对渠道和账号信息…</p>');
  reload()
    .then((ok) => {
      if (ok) draw();
    })
    .catch((e) => {
      if (dlg.node.open) {
        dlg.reset("");
        dlg.message(e.message);
        dlg.action("关闭", () => dlg.node.close());
      }
    });
}
export async function openPaymentChannel() {
  if (state.user?.role !== "admin") return;
  const dlg = billingDialog("配置续费渠道");
  dlg.reset('<p role="status" class="fm-explain">读取渠道配置…</p>');
  try {
    const c = await api("/renewal-provider", { signal: dlg.signal });
    if (!dlg.node.open) return;
    dlg.reset(`<form autocomplete="off" class="payment-config">
      <label class="control">渠道名称<input name="name" maxlength="120" value="${esc(c.name)}"></label>
      <label class="control">创建订单接口地址<input name="createUrl" type="url" value="${esc(c.createUrl)}" placeholder="HTTPS JSON POST"></label>
      <label class="control">查询订单接口地址<input name="queryUrl" type="url" value="${esc(c.queryUrl)}" placeholder="HTTPS JSON POST"></label>
      <label class="control">接口密钥<select name="keyMode">
        ${c.hasApiKey ? '<option value="keep">保留已保存的密钥</option>' : ""}
        <option value="clear">使用无密钥连接</option><option value="replace">填写新密钥</option>
      </select></label>
      <label class="control" data-key hidden>新接口密钥<input name="key" type="password" autocomplete="new-password"></label>
      <label class="control">接口字段映射（JSON）<textarea rows="8" name="mapping" required spellcheck="false"></textarea></label>
      <p class="fm-explain">按服务提供方文档核对认证方式、请求字段及成功回执。密钥只填写在密钥栏。变更渠道配置会关闭已有账号的自动续费授权。</p>
      <label class="fm-check"><input name="enabled" type="checkbox" ${c.enabled ? "checked" : ""}>启用此渠道接收实际续费订单</label>
    </form>`);
    const form = dlg.content.querySelector("form"),
      fields = form.elements;
    fields.mapping.value = JSON.stringify(c.mapping || {}, null, 2);
    fields.keyMode.onchange = () => {
      const replace = fields.keyMode.value === "replace";
      form.querySelector("[data-key]").hidden = !replace;
      fields.key.required = replace;
      if (!replace) fields.key.value = "";
    };
    const save = dlg.action(
      "保存渠道设置",
      async () => {
        if (!form.reportValidity()) return;
        const createUrl = fields.createUrl.value.trim(),
          queryUrl = fields.queryUrl.value.trim();
        if (
          fields.keyMode.value === "keep" &&
          (c.createUrl !== createUrl || c.queryUrl !== queryUrl)
        ) {
          dlg.message("接口地址已更换，请为新渠道重新填写密钥或选择无密钥连接");
          return;
        }
        let mapping;
        try {
          mapping = JSON.parse(fields.mapping.value);
        } catch {
          dlg.message("接口字段映射需要填写有效 JSON");
          fields.mapping.focus();
          return;
        }
        if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) {
          dlg.message("字段映射必须是 JSON 对象");
          return;
        }
        const body = {
          version: c.version,
          name: fields.name.value.trim(),
          createUrl,
          queryUrl,
          mapping,
          enabled: fields.enabled.checked,
        };
        if (fields.keyMode.value !== "keep")
          body.apiKey =
            fields.keyMode.value === "clear" ? "" : fields.key.value;
        const changed =
          c.name !== body.name ||
          c.createUrl !== createUrl ||
          c.queryUrl !== queryUrl ||
          JSON.stringify(mapping) !== JSON.stringify(c.mapping) ||
          fields.keyMode.value === "replace" ||
          (fields.keyMode.value === "clear" && c.hasApiKey);
        if (!changed && body.enabled === c.enabled) {
          dlg.node.close();
          return;
        }
        if (
          body.enabled &&
          (!c.enabled || changed) &&
          !confirm(
            "确认已按实际服务商文档核对接口、映射和凭据，并允许此渠道接收续费订单？",
          )
        )
          return;
        await api("/renewal-provider", { method: "PATCH", body });
        fields.key.value = "";
        if (dlg.node.open) {
          dlg.node.close();
          await refresh();
        }
      },
      true,
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      save.click();
    };
  } catch (e) {
    if (dlg.node.open) {
      dlg.reset("");
      dlg.message(e.message);
      dlg.action("关闭", () => dlg.node.close());
    }
  }
}
