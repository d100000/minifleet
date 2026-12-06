import http from "node:http";
import { randomUUID } from "node:crypto";
import * as store from "./store.js";
import * as access from "./access.js";
import { handleAi } from "./ai.js";
import {
  getProviderSettings,
  saveProviderSettings,
} from "./renewal-provider.js";
import { startBillingScheduler } from "./billing-scheduler.js";

const port = Number(process.env.PORT || 5831);
const fePort = Number(process.env.FRONTEND_PORT || 5830);
const origins = new Set(
  ["localhost", "127.0.0.1"].map((h) => "http://" + h + ":" + fePort),
);
const configuredOrigin = process.env.FRONTEND_ORIGIN;
if (configuredOrigin && new URL(configuredOrigin).protocol === "https:")
  origins.add(new URL(configuredOrigin).origin);
const hosts = new Set(["127.0.0.1:" + port, "localhost:" + port]);
const fail = (code, msg) => {
  throw new store.RequestError(code, msg);
};
const cookieName = "mini_fleet_session";
function cookie(res, token, secure) {
  res.setHeader(
    "Set-Cookie",
    cookieName +
      "=" +
      token +
      "; Path=/api; HttpOnly; SameSite=Strict" +
      (secure ? "; Secure" : "") +
      (token ? "" : "; Max-Age=0"),
  );
}
function json(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}
async function body(req) {
  if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json")
    fail(415, "请求需要使用 JSON");
  let size = 0;
  const blocks = [];
  for await (const b of req) {
    size += b.length;
    if (size > 65536) fail(413, "请求内容太长");
    blocks.push(b);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(blocks).toString("utf8"));
  } catch {
    fail(400, "请求内容无法解析");
  }
  if (!input || typeof input !== "object" || Array.isArray(input))
    fail(400, "请求内容无效");
  return input;
}
async function dispatch(req, res, path, q, ctx) {
  const method = req.method;
  if (method === "GET" && path === "/api/health") {
    await store.pool.query("SELECT 1 FROM users LIMIT 1");
    return { ok: true };
  }
  const token =
    req.headers.cookie
      ?.split(/;\s*/)
      .find((s) => s.startsWith(cookieName + "="))
      ?.slice(cookieName.length + 1) || "";
  const secure = req.headers.origin?.startsWith("https://") || false;
  if (method === "POST" && path === "/api/auth/login") {
    const data = await access.login(await body(req), ctx.requestId);
    cookie(res, data.token, secure);
    return { user: data.user };
  }
  const user = token ? await access.sessionUser(token) : null;
  if (method === "GET" && path === "/api/auth/me") return { user };
  if (!user) fail(401, "请先登录");
  ctx.actor = Object.assign(user, { requestId: ctx.requestId });
  if (method === "POST" && path === "/api/auth/logout") {
    await body(req);
    await access.logout(token, user, ctx.requestId);
    cookie(res, "", secure);
    return { ok: true };
  }
  if (method === "POST" && path === "/api/auth/password") {
    const result = await access.changePassword(
      user,
      await body(req),
      ctx.requestId,
    );
    cookie(res, "", secure);
    return result;
  }
  if (user.mustChangePassword) fail(403, "请先修改临时密码");
  if (
    (q.scope === "all" || (q.ownerId && Number(q.ownerId) !== user.id)) &&
    user.role !== "admin"
  )
    fail(403, "仅管理员可查看全局设备");
  if (path.startsWith("/api/ai/")) {
    await handleAi({ req, res, path, user, body, requestId: ctx.requestId });
    return;
  }
  if (path === "/api/bootstrap" && method === "GET")
    return store.bootstrap(user, q);
  if (path === "/api/renewal-provider" && method === "GET")
    return getProviderSettings(user);
  if (path === "/api/renewal-provider" && method === "PATCH")
    return saveProviderSettings(user, await body(req));
  if (path === "/api/audit" && method === "GET")
    return access.listAudit(user, q);
  if (path === "/api/users" && method === "GET") return access.listUsers(user);
  if (path === "/api/users" && method === "POST")
    return access.saveUser(user, null, await body(req), ctx.requestId);
  let m = /^\/api\/users\/(\d+)$/.exec(path);
  if (m && method === "PATCH")
    return access.saveUser(
      user,
      store.recordId(m[1]),
      await body(req),
      ctx.requestId,
    );
  if (path === "/api/machines" && method === "POST")
    return store.saveMachine(user, null, await body(req));
  if (path === "/api/leases" && method === "POST")
    return store.createLease(user, await body(req));
  m = /^\/api\/(categories|accountTypes)(?:\/(\d+))?$/.exec(path);
  if (m) {
    const id = m[2] ? store.recordId(m[2]) : null;
    if ((!id && method === "POST") || (id && method === "PATCH"))
      return store.saveDictionary(user, m[1], id, await body(req));
    if (id && method === "DELETE")
      return store.deleteDictionary(user, m[1], id);
  }
  m =
    /^\/api\/machines\/(\d+)(?:\/(maintenance|credentials|transfer|actions|accounts)(?:\/(\d+)(?:\/(credentials|renew|request-renew|reconcile-renew|check-renewal))?)?)?$/.exec(
      path,
    );
  if (m) {
    const id = store.recordId(m[1]),
      op = m[2];
    ctx.machineId = id;
    if (!op && method === "PATCH")
      return store.saveMachine(user, id, await body(req));
    if (op === "accounts") {
      const accountId = m[3] ? store.recordId(m[3]) : null;
      if (accountId && !m[4] && method === "DELETE")
        return store.deleteAccount(user, id, accountId, await body(req));
      if (m[4] === "renew" && method === "POST")
        return store.renewAccount(user, id, accountId, await body(req));
      if (m[4] === "request-renew" && method === "POST")
        return store.requestRenewal(user, id, accountId, await body(req));
      if (m[4] === "check-renewal" && method === "POST")
        return store.checkRenewal(user, id, accountId, await body(req));
      if (m[4] === "reconcile-renew" && method === "POST")
        return store.reconcileRenewal(user, id, accountId, await body(req));
      if (m[4] === "credentials" && method === "POST")
        return store.accountCredential(user, id, accountId, await body(req));
      if (
        (!accountId && method === "POST") ||
        (accountId && !m[4] && method === "PATCH")
      )
        return store.saveAccount(user, id, accountId, await body(req));
    }
    if (!m[3] && method === "POST") {
      const fn = {
        maintenance: store.setMaintenance,
        credentials: store.credentials,
        transfer: store.transferMachine,
        actions: store.machineAction,
      }[op];
      if (fn) return fn(user, id, await body(req));
    }
  }
  m = /^\/api\/leases\/(\d+)\/(renew|return|deliver|end-date)$/.exec(path);
  if (m && method === "POST")
    return {
      "end-date": store.changeLeaseEndDate,
      renew: store.renewLease,
      return: store.returnLease,
      deliver: store.deliverLease,
    }[m[2]](user, store.recordId(m[1]), await body(req));
  fail(404, "接口不存在");
}
const server = http.createServer(async (req, res) => {
  const ctx = { requestId: randomUUID() };
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Vary", "Origin");
  try {
    if (!hosts.has(req.headers.host)) fail(403, "仅允许通过本地服务访问");
    if (req.headers.origin) {
      if (!origins.has(req.headers.origin)) fail(403, "请求来源未获允许");
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    if (req.headers["sec-fetch-site"] === "cross-site")
      fail(403, "请求来源未获允许");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      return res.end();
    }
    const url = new URL(req.url, "http://localhost");
    const obj = await dispatch(
      req,
      res,
      url.pathname,
      Object.fromEntries(url.searchParams),
      ctx,
    );
    if (!res.writableEnded && !res.headersSent)
      json(res, 200, obj ?? { ok: true });
  } catch (err) {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    let status = Number(err.status) || 503,
      msg = err.status ? err.message : "本地服务暂时无法完成操作";
    if (err.code === "ER_DUP_ENTRY") {
      status = 409;
      msg = "编号或名称已被使用，请检查后重试";
    }
    if (["ER_LOCK_WAIT_TIMEOUT", "ER_LOCK_DEADLOCK"].includes(err.code)) {
      status = 409;
      msg = "记录正在更新，请刷新后重试";
    }
    if (ctx.actor && req.method !== "OPTIONS") {
      try {
        await access.audit(store.pool, ctx.actor, {
          action: err.auditEntry?.action || "request.failed",
          changes: err.auditEntry?.changes,
          objectType: "request",
          machineId: ctx.machineId ?? null,
          result: [403, 404].includes(status) ? "denied" : "failure",
          requestId: ctx.requestId,
        });
      } catch {}
    }
    if (status >= 500)
      console.error("API 操作失败", ctx.requestId, err.code || err.name);
    json(res, status, { error: msg, requestId: ctx.requestId });
  }
});
server.headersTimeout = 10000;
server.requestTimeout = 30000;
let stopBilling;
server.listen(port, "127.0.0.1", () => {
  stopBilling = startBillingScheduler();
  console.log("MiniFleet API 已启动");
});
for (const sig of ["SIGTERM", "SIGINT"])
  process.once(sig, () => {
    const stopped = stopBilling?.();
    server.close(async () => {
      await stopped;
      await store.pool.end();
    });
  });
