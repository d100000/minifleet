import { state, api, refresh, clearData, toast } from "./store.js";
import { esc } from "./ui.js";
function input(name, label, type = "text", attrs = "") {
  return `<label class="control">${label}<input name="${name}" type="${type}" ${attrs}></label>`;
}
export function drawLogin(main) {
  document.querySelector(".rail").hidden = true;
  document.querySelector(".topbar").hidden = true;
  document.body.classList.add("signed-out");
  const change = Boolean(state.user?.mustChangePassword);
  main.innerHTML = `<section class="login-panel"><img src="./assets/mark.svg" width="42" height="42" alt=""><div><small>MiniFleet</small><h1>${change ? "设置新密码" : "登录设备工作区"}</h1></div><form>${change ? "" : input("username", "登录名", "text", 'required autocomplete="username"')}${input("password", change ? "临时密码" : "密码", "password", 'required autocomplete="current-password"')}${change ? input("newPassword", "新密码", "password", 'required minlength="10" autocomplete="new-password"') : ""}<p role="alert"></p><button class="btn primary">${change ? "保存新密码" : "登录"}</button></form></section>`;
  const form = main.querySelector("form");
  form.onsubmit = async (e) => {
    e.preventDefault();
    const b = form.querySelector("button");
    b.disabled = true;
    const d = Object.fromEntries(new FormData(form));
    try {
      await api(change ? "/auth/password" : "/auth/login", {
        method: "POST",
        body: change
          ? { currentPassword: d.password, newPassword: d.newPassword }
          : d,
      });
      clearData();
      state.user = null;
      state.scope = "mine";
      state.ownerId = "";
      location.hash = "machines";
      await refresh();
    } catch (err) {
      form.querySelector("[role=alert]").textContent = err.message;
    } finally {
      b.disabled = false;
    }
  };
}
export async function logout() {
  try {
    await api("/auth/logout", { method: "POST", body: {} });
    clearData();
    state.user = null;
    state.scope = "mine";
    state.ownerId = "";
    location.hash = "machines";
    await refresh();
  } catch (e) {
    toast(e.message);
  }
}
export function drawUsers(main) {
  main.innerHTML = `<div class="page-heading"><h1>人员管理</h1><button class="btn primary" id="new-user">添加运营者</button></div><section class="panel"><div class="table-scroll"><table><thead><tr><th>姓名</th><th>登录名</th><th>角色</th><th>状态</th><th>管理</th></tr></thead><tbody>${state.users.map((u) => `<tr><td>${esc(u.displayName)}</td><td>${esc(u.username)}</td><td>${u.role === "admin" ? "管理员" : "运营者"}</td><td>${u.enabled ? "启用" : "停用"}</td><td>${u.role === "admin" ? "—" : `<button class="inline-link" data-user-id="${u.id}">编辑</button>`}</td></tr>`).join("")}</tbody></table></div></section>`;
  main.querySelector("#new-user").onclick = () => userForm();
  main
    .querySelectorAll("[data-user-id]")
    .forEach(
      (el) =>
        (el.onclick = () =>
          userForm(
            state.users.find((u) => u.id === Number(el.dataset.userId)),
          )),
    );
}
export function dialogForm(title, fields, save) {
  const dialog = document.createElement("dialog");
  dialog.className = "simple-dialog";
  dialog.innerHTML = `<form><h2>${esc(title)}</h2>${fields}<p role="alert"></p><footer><button type="button" class="btn">取消</button><button class="btn primary">保存</button></footer></form>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.onclose = () => dialog.remove();
  const form = dialog.querySelector("form");
  form.querySelector("footer button[type=button]").onclick = () =>
    dialog.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector(".primary");
    btn.disabled = true;
    try {
      await save(Object.fromEntries(new FormData(form)), form);
      dialog.close();
      await refresh();
    } catch (err) {
      form.querySelector("[role=alert]").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
  return form;
}
function userForm(u) {
  dialogForm(
    u ? "编辑运营者" : "添加运营者",
    input(
      "username",
      "登录名",
      "text",
      u ? `readonly value="${esc(u.username)}"` : 'required autocomplete="off"',
    ) +
      input(
        "displayName",
        "姓名",
        "text",
        `required value="${esc(u?.displayName)}"`,
      ) +
      input(
        "password",
        u ? "重置临时密码（留空保留）" : "临时密码",
        "password",
        `minlength="10" autocomplete="new-password" ${u ? "" : "required"}`,
      ) +
      (u
        ? `<label><input type="checkbox" name="enabled" ${u.enabled ? "checked" : ""}> 启用账号</label>`
        : ""),
    (d) => {
      if (!d.password) delete d.password;
      return api("/users" + (u ? "/" + u.id : ""), {
        method: u ? "PATCH" : "POST",
        body: { ...d, enabled: u ? !!d.enabled : true },
      });
    },
  );
}
export function ownPassword() {
  dialogForm(
    "修改登录密码",
    input(
      "currentPassword",
      "当前密码",
      "password",
      'required autocomplete="current-password"',
    ) +
      input(
        "newPassword",
        "新密码",
        "password",
        'required minlength="10" autocomplete="new-password"',
      ),
    async (d) => {
      await api("/auth/password", { method: "POST", body: d });
      toast("密码已更新，请重新登录");
    },
  );
}
