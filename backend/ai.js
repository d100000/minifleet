import { randomBytes, randomUUID, createHash } from "node:crypto";
import {
  pool,
  transaction,
  RequestError,
  seal,
  openSecret,
  recordId,
} from "./domain-db.js";
import { audit, requireAdmin } from "./access.js";
import { chatMappings, validateRows, AiError } from "./ai-stream.js";

const tested = new Map();
const fail = (status, message) => {
  throw new RequestError(status, message);
};
const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function send(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}
async function current(db, lock = false) {
  const [[row]] = await db.query(
    "SELECT * FROM ai_config WHERE id=1" + (lock ? " FOR UPDATE" : ""),
  );
  if (!row) fail(503, "模型配置表尚未初始化");
  return row;
}
function publicConfig(c) {
  return {
    revision: c.revision,
    name: c.service_name,
    endpoint: c.endpoint,
    model: c.model,
    hasKey: Boolean(c.api_key_enc),
    enabled: Boolean(c.enabled),
    structured: Boolean(c.structured),
  };
}
function textField(value, n, label) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > n ||
    /[\x00-\x1f\x7f]/u.test(value)
  )
    fail(400, label + "不正确");
  return value.trim();
}
function candidate(input, old) {
  if (input.revision !== old.revision) fail(409, "模型配置已变化，请重新打开");
  const name = textField(input.name, 100, "服务名称");
  const model = textField(input.model, 200, "模型名称");
  const address = textField(input.endpoint, 1000, "Chat 地址");
  let url;
  try {
    url = new URL(address);
  } catch {
    fail(400, "请输入完整 Chat 地址");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    url.pathname === "/"
  )
    fail(
      400,
      "请填写完整 HTTPS 接口地址，本机服务可使用 HTTP。认证信息请填写在密钥栏",
    );
  let key = "";
  if (input.keyMode === "keep") {
    if (old.api_key_enc && old.endpoint !== url.href)
      fail(400, "地址已变更，请为新地址重新填写密钥或选择无密钥");
    key = openSecret(old.api_key_enc, "ai-api-key");
  } else if (input.keyMode === "replace") {
    key = textField(input.key, 4000, "接口密钥");
  } else if (input.keyMode !== "clear") fail(400, "请选择密钥处理方式");
  return {
    name,
    model,
    endpoint: url.href,
    key,
    structured: input.structured === true,
  };
}
const digest = (c) =>
  createHash("sha256").update(JSON.stringify(c)).digest("hex");
async function machineAccess(db, user, id, lock = false) {
  if (!id) return null;
  const [[row]] = await db.execute(
    "SELECT id,ownerId FROM machines WHERE id=?" +
      (user.role === "admin" ? "" : " AND ownerId=?") +
      (lock ? " FOR UPDATE" : ""),
    user.role === "admin" ? [id] : [id, user.id],
  );
  if (!row) fail(404, "设备不存在");
  return row.ownerId;
}
function safeError(e) {
  if (e instanceof RequestError || e instanceof AiError)
    return new RequestError(e.status, e.message);
  if (e.name === "TimeoutError")
    return new RequestError(504, "模型响应超时，请重试或手工填写");
  if (e.name === "AbortError") return new RequestError(499, "本次解析已取消");
  return new RequestError(502, "连接模型或记录处理结果失败，请检查服务后重试");
}
const synthetic = [
  { ref: "R1", label: "uuId" },
  { ref: "R2", label: "macAccount" },
];
async function configure({ req, res, path, user, body }, signal) {
  requireAdmin(user);
  if (path === "/api/ai/config" && req.method === "GET")
    return send(res, 200, publicConfig(await current(pool)));
  if (req.method !== "POST") fail(404, "接口不存在");
  const input = await body(req);
  if (path === "/api/ai/config/test") {
    const old = await current(pool);
    const config = candidate(input, old);
    try {
      const mapping = await chatMappings(config, synthetic, signal);
      if (
        !synthetic.every((row) =>
          mapping.some((m) => m.ref === row.ref && m.field === row.label),
        )
      )
        fail(422, "测试字段未被正确匹配，请检查模型和输出格式");
      await audit(pool, user, {
        action: "ai.config.test",
        objectType: "aiConfig",
        objectId: "1",
        changes: { version: old.revision },
      });
      const token = randomBytes(24).toString("hex");
      tested.set(user.id, {
        token,
        hash: digest(config),
        until: Date.now() + 300000,
        revision: old.revision,
      });
      return send(res, 200, { token });
    } catch (e) {
      await audit(pool, user, {
        action: "ai.config.test",
        objectType: "aiConfig",
        objectId: "1",
        result: "failure",
        changes: { version: old.revision },
      });
      throw safeError(e);
    }
  }
  if (!["/api/ai/config", "/api/ai/config/disable"].includes(path))
    fail(404, "接口不存在");
  const snapshot = await transaction(async (db) => {
    const old = await current(db, true);
    if (input.revision !== old.revision)
      fail(409, "模型配置已变化，请重新打开");
    if (path.endsWith("/disable"))
      await db.execute(
        "UPDATE ai_config SET enabled=0,revision=revision+1 WHERE id=1",
      );
    else {
      const next = candidate(input, old);
      const check = tested.get(user.id);
      if (
        !check ||
        check.until < Date.now() ||
        input.token !== check.token ||
        check.revision !== old.revision ||
        check.hash !== digest(next)
      )
        fail(409, "请先测试当前配置，通过后再启用");
      await db.execute(
        "UPDATE ai_config SET service_name=?,endpoint=?,model=?,api_key_enc=?,structured=?,enabled=1,revision=revision+1 WHERE id=1",
        [
          next.name,
          next.endpoint,
          next.model,
          seal(next.key, "ai-api-key"),
          next.structured,
        ],
      );
    }
    await audit(db, user, {
      action: path.endsWith("/disable")
        ? "ai.config.disable"
        : "ai.config.enable",
      objectType: "aiConfig",
      objectId: "1",
      changes: { version: old.revision + 1 },
    });
    return publicConfig(await current(db));
  });
  tested.delete(user.id);
  send(res, 200, snapshot);
}
async function parse({ req, res, user, body }, signal) {
  const input = await body(req);
  if (
    Object.keys(input).some(
      (k) => !["rows", "machineId", "draftId"].includes(k),
    )
  )
    fail(400, "解析只接受标签和引用");
  const rows = validateRows(input.rows);
  const draftId = input.draftId || randomUUID();
  if (typeof draftId !== "string" || !validId.test(draftId))
    fail(400, "草稿编号无效");
  const machineId = input.machineId == null ? null : recordId(input.machineId);
  const ownerId = await machineAccess(pool, user, machineId);
  const meta = {
    action: "ai.parse",
    objectType: "aiDraft",
    objectId: draftId,
    machineId,
    ownerId,
  };
  const started = Date.now();
  const stored = await current(pool);
  const summary = () => ({
    modelConfigId: 1,
    version: stored.revision,
    draftId,
    durationMs: Date.now() - started,
  });
  const event = (type, data) => {
    if (!res.destroyed && !res.writableEnded)
      res.write("event: " + type + "\ndata: " + JSON.stringify(data) + "\n\n");
  };
  try {
    if (!stored.enabled) fail(409, "AI 解析尚未启用，请联系管理员或手工填写");
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    event("progress", { stage: "连接模型" });
    const config = {
      model: stored.model,
      key: openSecret(stored.api_key_enc, "ai-api-key"),
      endpoint: stored.endpoint,
      structured: !!stored.structured,
    };
    const mappings = await chatMappings(config, rows, signal, (fragments) =>
      event("progress", { stage: "正在匹配字段", fragments }),
    );
    signal.throwIfAborted();
    await transaction(async (db) => {
      const finalOwner = await machineAccess(db, user, machineId, true);
      if (ownerId !== finalOwner) fail(409, "设备负责人已变更，请重新打开设备");
      await audit(db, user, {
        ...meta,
        changes: {
          ...summary(),
          fields: [...new Set(mappings.map((r) => r.field))],
        },
      });
    });
    event("result", { mappings, draftId });
    res.end();
  } catch (e) {
    const err = safeError(e);
    await audit(pool, user, {
      ...meta,
      result: "failure",
      changes: { ...summary(), status: err.status },
    });
    if (res.headersSent) {
      event("error", { message: err.message });
      res.end();
    } else throw err;
  }
}
export async function handleAi(ctx) {
  const { req, res, path } = ctx;
  const abort = new AbortController();
  const closed = () => abort.abort();
  res.on("close", closed);
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(45000)]);
  try {
    if (path === "/api/ai/parse" && req.method === "POST")
      return await parse(ctx, signal);
    if (path.startsWith("/api/ai/config")) return await configure(ctx, signal);
    fail(404, "接口不存在");
  } catch (e) {
    if (res.destroyed) return;
    if (res.headersSent) {
      res.write(
        'event: error\ndata: {"message":"记录解析结果失败，请重试"}\n\n',
      );
      res.end();
      return;
    }
    if (e instanceof AiError) throw new RequestError(e.status, e.message);
    throw e;
  } finally {
    res.off("close", closed);
  }
}
