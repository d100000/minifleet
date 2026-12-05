import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chatMappings, validateRows } from "./ai-stream.js";
import { localRows, wireRows, normalizeDate } from "../frontend/ai-fields.mjs";

const doc =
  "设备ID：0080001\\\n设备验证码：SYNTHETIC-CODE\\\nmac登陆帐号synthetic_user 密码00007\n未识别的私有信息";
const source = localRows(doc),
  refs = wireRows(source);
test("本地保留秘密和前导零，模型只接收代码和引用", () => {
  assert.deepEqual(
    source.map((i) => i.value),
    [
      "0080001",
      "SYNTHETIC-CODE",
      "synthetic_user",
      "00007",
      "未识别的私有信息",
    ],
  );
  assert.deepEqual(
    refs.map((i) => i.label),
    ["deviceId", "verification", "macAccount", "password"],
  );
  assert.equal(normalizeDate("2028年2月29日"), "2028-02-29");
  assert.equal(normalizeDate("2027-02-29"), "");
  assert.throws(() => validateRows([{ ...refs[0], value: "secret" }]));
  assert.throws(() => validateRows([{ ref: "R1", label: ["uuId"] }]));
  assert.throws(() => validateRows([{ ref: ["R1"], label: "uuId" }]));
});
test("兼容 Chat 完整 SSE 和损坏或拒绝的传输", async (t) => {
  let mode = "valid",
    asked;
  const model = http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    asked = JSON.parse(Buffer.concat(parts));
    if (mode === "429" || mode === "401") {
      res.writeHead(Number(mode));
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (mode === "cancel") {
      res.write(": keepalive\n\n");
      return;
    }
    const mapping =
      mode === "unknown"
        ? { ref: "R99", field: "uuId" }
        : mode === "secret-to-note"
          ? { ref: "R2", field: "notes" }
          : { ref: "R1", field: "uuId" };
    const content =
      mode === "bad-json" ? "invalid" : JSON.stringify({ mappings: [mapping] });
    const chunk = (delta, reason) =>
      JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] });
    const stream = [
      chunk({ role: "assistant" }, null),
      chunk({ content: content.slice(0, 8) }, null),
      chunk({ content: content.slice(8) }, null),
      chunk({}, mode === "truncated" ? "length" : "stop"),
    ];
    if (mode !== "broken") stream.push("[DONE]");
    const separator = mode === "bare-cr" ? "\r" : "\r\n";
    const data = stream
      .map((x) => "data: " + x + separator + separator)
      .join("");
    for (let i = 0; i < data.length; i += 7) {
      res.write(data.slice(i, i + 7));
      await new Promise((r) => setImmediate(r));
    }
    res.end();
  });
  await new Promise((r) => model.listen(0, "127.0.0.1", r));
  t.after(() => {
    model.closeAllConnections();
    model.close();
  });
  const config = {
    endpoint:
      "http://127.0.0.1:" + model.address().port + "/v1/chat/completions",
    model: "synthetic",
    structured: true,
  };
  const run = (signal = AbortSignal.timeout(3000)) =>
    chatMappings(config, refs, signal);
  assert.deepEqual(await run(), [{ ref: "R1", field: "uuId" }]);
  mode = "bare-cr";
  assert.deepEqual(await run(), [{ ref: "R1", field: "uuId" }]);
  assert.equal(asked.stream, true);
  assert.equal(asked.response_format.type, "json_object");
  for (const row of source)
    assert.ok(!JSON.stringify(asked).includes(row.value));
  for (mode of [
    "broken",
    "truncated",
    "unknown",
    "bad-json",
    "secret-to-note",
    "429",
    "401",
  ])
    await assert.rejects(() => run());
  mode = "cancel";
  await assert.rejects(() => run(AbortSignal.timeout(75)));
});
