import { isDeepStrictEqual } from "node:util";
import { audit, requireAdmin } from "./access.js";
import { conflict } from "./domain-common.js";
import {
  pool,
  transaction,
  text,
  seal,
  openSecret,
  invalid,
} from "./domain-db.js";
import {
  defaultMapping,
  validateMapping,
  sendRenewalRequest,
} from "./renewal-json.js";

function view(row) {
  return {
    version: row.version,
    name: row.name,
    enabled: !!row.enabled,
    createUrl: row.createUrl,
    queryUrl: row.queryUrl,
    hasApiKey: !!row.apiKeyEnc,
    mapping: row.mappingJson || defaultMapping,
  };
}
export async function getProviderSettings(actor) {
  requireAdmin(actor);
  const [[row]] = await pool.query(
    "SELECT * FROM renewal_provider_versions ORDER BY version DESC LIMIT 1",
  );
  return view(row);
}
function endpoint(value) {
  if (!value) return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    invalid("请填写完整的渠道接口地址");
  }
  const loopback =
    url.protocol === "http:" &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !loopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    invalid("渠道接口请使用 HTTPS 或本机回环地址，凭据请填在密钥栏");
  return url.href;
}
export async function saveProviderSettings(actor, input) {
  requireAdmin(actor);
  return transaction(async (db) => {
    const [[row]] = await db.query(
      "SELECT * FROM renewal_provider_versions ORDER BY version DESC LIMIT 1 FOR UPDATE",
    );
    if (Number(input.version) !== row.version)
      conflict("渠道配置已更新，请刷新后核对");
    const enabled = input.enabled ?? !!row.enabled;
    if (typeof enabled !== "boolean") invalid("渠道启用状态无效");
    const name = text(input.name ?? row.name, "渠道名称", 120);
    const createUrl = endpoint(
      text(input.createUrl ?? row.createUrl, "创建订单接口", 1024),
    );
    const queryUrl = endpoint(
      text(input.queryUrl ?? row.queryUrl, "查询订单接口", 1024),
    );
    const mapping = input.mapping ?? row.mappingJson ?? defaultMapping;
    if (!validateMapping(mapping))
      invalid("请核对渠道的 JSON 字段映射及完成、处理中和失败状态");
    let key = row.apiKeyEnc;
    if (Object.hasOwn(input, "apiKey")) {
      const raw = text(input.apiKey, "渠道密钥", 2048, { secret: true });
      if (/[\r\n]/.test(raw)) invalid("渠道密钥格式不正确");
      if (raw !== openSecret(key, "renewal-provider-key"))
        key = seal(raw, "renewal-provider-key");
    } else if (
      key &&
      (createUrl !== row.createUrl || queryUrl !== row.queryUrl)
    ) {
      invalid("更换接口地址时请重新填写或清除渠道密钥");
    }
    if (
      enabled &&
      (!name || !createUrl || !queryUrl || (mapping.auth !== "none" && !key))
    )
      invalid("启用前请填写渠道名称、下单与查单接口以及渠道所需密钥");
    if (enabled && createUrl === queryUrl)
      invalid("下单和查单需分别配置渠道的写入和只读接口");
    if (
      name === row.name &&
      enabled === !!row.enabled &&
      createUrl === row.createUrl &&
      queryUrl === row.queryUrl &&
      key === row.apiKeyEnc &&
      isDeepStrictEqual(mapping, row.mappingJson || defaultMapping)
    )
      return view(row);
    const next = row.version + 1;
    await db.execute(
      "INSERT INTO renewal_provider_versions (version,name,enabled,createUrl,queryUrl,apiKeyEnc,mappingJson) VALUES (?,?,?,?,?,?,?)",
      [next, name, enabled, createUrl, queryUrl, key, JSON.stringify(mapping)],
    );
    // Each channel revision requires fresh consent from operators for future charges.
    await db.execute(
      "UPDATE machine_accounts SET autoRenew=0,autoRenewRevision=NULL,version=version+1 WHERE autoRenew=1",
    );
    await audit(db, actor, {
      action: "renewal.providerConfigured",
      objectType: "renewalProvider",
      objectId: next,
      changes: { enabled, version: [row.version, next] },
    });
    return view({
      version: next,
      name,
      enabled,
      createUrl,
      queryUrl,
      apiKeyEnc: key,
      mappingJson: mapping,
    });
  });
}
export async function loadRenewalProvider(db, revision) {
  const [[row]] =
    revision == null
      ? await db.query(
          "SELECT * FROM renewal_provider_versions ORDER BY version DESC LIMIT 1",
        )
      : await db.execute(
          "SELECT * FROM renewal_provider_versions WHERE version=?",
          [revision],
        );
  if (!row?.enabled) return null;
  return {
    revision: row.version,
    createUrl: row.createUrl,
    queryUrl: row.queryUrl,
    apiKey: openSecret(row.apiKeyEnc, "renewal-provider-key"),
    mapping: row.mappingJson,
  };
}
export const dispatchRenewal = (config, order) =>
  sendRenewalRequest(config, order);
export const queryRenewal = (config, order) =>
  sendRenewalRequest(config, order, true);
