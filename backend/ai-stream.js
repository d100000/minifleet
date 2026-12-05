import { fields, labels } from "../frontend/ai-fields.mjs";

export class AiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const reject = (message, status = 400) => {
  throw new AiError(status, message);
};
export function validateRows(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 80)
    reject("一次请解析 1 到 80 个有标签的字段");
  const seen = new Set();
  return rows.map((row) => {
    if (
      !row ||
      typeof row.ref !== "string" ||
      typeof row.label !== "string" ||
      !/^R[1-9]\d{0,2}$/.test(row.ref) ||
      seen.has(row.ref) ||
      Object.keys(row).some((k) => !["ref", "label"].includes(k)) ||
      !Object.hasOwn(labels, row.label) ||
      row.label === "manual"
    )
      reject("字段引用或标签无效，请重新预览");
    seen.add(row.ref);
    return { ref: row.ref, label: row.label };
  });
}
const invalidOutput = () => reject("模型结果格式无效，请重试或手工填写", 502);
function mappedResult(content, rows) {
  let value;
  try {
    value = JSON.parse(content);
  } catch {
    invalidOutput();
  }
  if (
    !value ||
    !Array.isArray(value.mappings) ||
    Object.keys(value).length !== 1 ||
    value.mappings.length > rows.length
  )
    invalidOutput();
  const refs = new Map(rows.map((r) => [r.ref, r.label]));
  return value.mappings.map((item) => {
    if (
      !item ||
      typeof item.ref !== "string" ||
      typeof item.field !== "string" ||
      Object.keys(item).length !== 2 ||
      !refs.has(item.ref) ||
      !Object.hasOwn(fields, item.field)
    )
      invalidOutput();
    const source = refs.get(item.ref);
    refs.delete(item.ref);
    if (Object.hasOwn(fields, source) && item.field !== source) invalidOutput();
    if (
      ["verification", "password"].includes(source) &&
      !["uuPassword", "macPassword", "claudePassword"].includes(item.field)
    )
      invalidOutput();
    if (source === "deviceId" && !["uuId", "machineId"].includes(item.field))
      invalidOutput();
    if (
      source === "expires" &&
      !["macExpiresOn", "claudeExpiresOn"].includes(item.field)
    )
      invalidOutput();
    return { ref: item.ref, field: item.field };
  });
}
export async function chatMappings(
  config,
  rawRows,
  signal,
  progress = () => {},
) {
  const rows = validateRows(rawRows);
  const messages = [
    {
      role: "system",
      content:
        '把以下标签和引用匹配至设备表单。只返回 JSON 对象 {"mappings":[{"ref":"R1","field":"uuId"}]}。每条使用已有引用和一个允许的字段，无法判断时省略。deviceId 与 verification 成对时选 uuId 和 uuPassword；密码根据前一个账号的类型匹配。expires 若无上下文则省略。允许字段：' +
        JSON.stringify(fields),
    },
    {
      role: "user",
      content: JSON.stringify(
        rows.map(({ ref, label }) => ({ ref, label, meaning: labels[label] })),
      ),
    },
  ];
  const payload = { model: config.model, messages, stream: true };
  if (config.structured) payload.response_format = { type: "json_object" };
  const response = await fetch(config.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...(config.key ? { Authorization: "Bearer " + config.key } : {}),
    },
    body: JSON.stringify(payload),
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429) reject("模型接口限流，请稍后重试", 429);
    if ([401, 403].includes(response.status))
      reject("模型认证失败，请管理员检查接口凭据", 502);
    reject("模型接口请求失败，请管理员检查地址及模型名称", 502);
  }
  if (
    !response.headers
      .get("content-type")
      ?.toLowerCase()
      .includes("text/event-stream")
  ) {
    await response.body?.cancel();
    reject("接口没有返回 SSE 事件流，请检查 Chat 地址", 502);
  }
  let buffer = "",
    data = [],
    content = "",
    reason = null,
    done = false,
    received = 0,
    fragments = 0;
  let lastProgress = 0,
    skipLineFeed = false;
  const decoder = new TextDecoder();
  function dispatch() {
    if (!data.length) return;
    const raw = data.join("\n");
    data = [];
    if (raw.trim() === "[DONE]") {
      done = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(raw);
    } catch {
      invalidOutput();
    }
    if (!chunk || chunk.error || !Array.isArray(chunk.choices)) invalidOutput();
    const choice = chunk.choices.find((c) => (c?.index ?? 0) === 0);
    if (!choice) return;
    const delta = choice.delta?.content;
    if (delta && (typeof delta !== "string" || reason)) invalidOutput();
    if (delta) {
      content += delta;
      fragments++;
      if (content.length > 32000) invalidOutput();
      if (Date.now() - lastProgress > 150) {
        progress(fragments);
        lastProgress = Date.now();
      }
    }
    if (choice.finish_reason != null) {
      if (reason !== null || choice.finish_reason !== "stop")
        reject("模型输出未完整结束，请重试或手工填写", 502);
      reason = choice.finish_reason;
    }
  }
  for await (const bytes of response.body) {
    received += bytes.length;
    if (received > 600000) invalidOutput();
    let piece = decoder.decode(bytes, { stream: true });
    // CR alone is a valid separator, including at EOF; suppress its optional LF.
    if (skipLineFeed && piece.length) {
      if (piece[0] === "\n") piece = piece.slice(1);
      skipLineFeed = false;
    }
    buffer += piece;
    let lineEnd;
    while ((lineEnd = buffer.search(/[\r\n]/)) !== -1) {
      if (buffer[lineEnd] === "\r" && lineEnd === buffer.length - 1)
        skipLineFeed = true;
      const line = buffer.slice(0, lineEnd);
      buffer = buffer.slice(
        lineEnd + (buffer.startsWith("\r\n", lineEnd) ? 2 : 1),
      );
      if (line === "") dispatch();
      else if (line === "data" || line.startsWith("data:"))
        data.push(line === "data" ? "" : line.slice(5).replace(/^ /, ""));
      if (done) break;
    }
    if (done) break;
  }
  if (!done || reason !== "stop")
    reject("模型流中断或缺少结束标志，请重试", 502);
  return mappedResult(content, rows);
}
