// These names are an editable example. An administrator maps them to the
// existing provider's order API and its final fulfillment states before use.
const requestFields = [
  "idempotencyKey",
  "subscriptionRef",
  "productCode",
  "amount",
  "currency",
  "billingCycle",
  "previousExpiresOn",
  "targetExpiresOn",
];
const responseFields = [
  "idempotencyKey",
  "providerOrderRef",
  "status",
  "expiresOn",
  "amount",
  "currency",
  "subscriptionRef",
  "productCode",
];
const identity = (fields) =>
  Object.fromEntries(fields.map((key) => [key, key]));
export const defaultMapping = {
  auth: "bearer",
  create: identity(requestFields),
  query: {
    idempotencyKey: "idempotencyKey",
    providerOrderRef: "providerOrderRef",
  },
  response: identity(responseFields),
  states: {
    succeeded: ["succeeded"],
    pending: ["pending", "processing"],
    failed: ["failed"],
  },
};
const pattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function validPath(path) {
  return (
    typeof path === "string" &&
    path.length <= 128 &&
    path
      .split(".")
      .every(
        (p) =>
          pattern.test(p) &&
          !["__proto__", "constructor", "prototype"].includes(p),
      )
  );
}
function validatePaths(map, allowed, required) {
  if (
    !map ||
    typeof map !== "object" ||
    Array.isArray(map) ||
    required.some((k) => !Object.hasOwn(map, k)) ||
    Object.entries(map).some(([k, v]) => !allowed.includes(k) || !validPath(v))
  )
    return false;
  const paths = Object.values(map);
  return (
    new Set(paths).size === paths.length &&
    paths.every((path) => !paths.some((p) => p.startsWith(path + ".")))
  );
}
export function validateMapping(map) {
  if (!map || !["bearer", "x-api-key", "none"].includes(map.auth)) return false;
  if (
    !validatePaths(map.create, requestFields, [
      "idempotencyKey",
      "subscriptionRef",
      "productCode",
      "amount",
      "currency",
    ])
  )
    return false;
  if (
    !validatePaths(
      map.query,
      ["idempotencyKey", "providerOrderRef"],
      ["idempotencyKey"],
    )
  )
    return false;
  if (
    !validatePaths(map.response, responseFields, [
      "status",
      "idempotencyKey",
      "providerOrderRef",
      "amount",
      "currency",
      "subscriptionRef",
      "productCode",
    ])
  )
    return false;
  const states = ["succeeded", "failed", "pending"].map((k) => map.states?.[k]);
  if (
    !states.every(
      (a) =>
        Array.isArray(a) &&
        a.length > 0 &&
        a.length <= 16 &&
        a.every(
          (s) =>
            typeof s === "string" &&
            s.length > 0 &&
            s.trim() === s &&
            s.length <= 64,
        ),
    )
  )
    return false;
  return new Set(states.flat()).size === states.flat().length;
}
function writePath(result, path, value) {
  const parts = path.split(".");
  let obj = result;
  for (const part of parts.slice(0, -1))
    obj = obj[part] ??= Object.create(null);
  obj[parts.at(-1)] = value;
}
function readPath(result, path) {
  if (!path) return undefined;
  return path
    .split(".")
    .reduce(
      (v, k) =>
        v && typeof v === "object" && Object.hasOwn(v, k) ? v[k] : undefined,
      result,
    );
}
function cents(value) {
  const raw = String(value ?? "");
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(raw)) return null;
  const [units, fraction = ""] = raw.split(".");
  return BigInt(units) * 100n + BigInt(fraction.padEnd(2, "0"));
}
const unknown = () => ({ status: "unknown" });
async function readReply(response) {
  const bytes = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > 65536) throw new Error("receipt too large");
    bytes.push(part);
  }
  return JSON.parse(Buffer.concat(bytes).toString("utf8"));
}

export async function sendRenewalRequest(
  config,
  order,
  query = false,
  transport = fetch,
) {
  const mapping = config.mapping;
  if (!validateMapping(mapping)) return unknown();
  const body = Object.create(null);
  for (const [field, path] of Object.entries(
    query ? mapping.query : mapping.create,
  )) {
    if (order[field] !== undefined && order[field] !== null)
      writePath(body, path, order[field]);
  }
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (!query) headers["Idempotency-Key"] = order.idempotencyKey;
  if (mapping.auth === "bearer")
    headers.Authorization = "Bearer " + config.apiKey;
  if (mapping.auth === "x-api-key") headers["X-API-Key"] = config.apiKey;
  try {
    const response = await transport(
      query ? config.queryUrl : config.createUrl,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      },
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return unknown();
    }
    const reply = await readReply(response);
    const field = (k) => readPath(reply, mapping.response[k]);
    if (field("idempotencyKey") !== order.idempotencyKey) return unknown();
    const rawRef = field("providerOrderRef");
    const providerOrderRef =
      typeof rawRef === "string" || Number.isSafeInteger(rawRef)
        ? String(rawRef)
        : "";
    if (
      !providerOrderRef ||
      providerOrderRef.length > 128 ||
      /[\u0000-\u001f]/.test(providerOrderRef) ||
      (order.providerOrderRef && providerOrderRef !== order.providerOrderRef)
    )
      return unknown();
    const raw = field("status");
    if (mapping.states.pending.includes(raw))
      return { status: "pending", providerOrderRef };
    if (mapping.states.failed.includes(raw))
      return { status: "failed", providerOrderRef };
    if (
      !mapping.states.succeeded.includes(raw) ||
      field("subscriptionRef") !== order.subscriptionRef ||
      field("productCode") !== order.productCode ||
      field("currency") !== order.currency ||
      cents(order.amount) === null ||
      cents(field("amount")) !== cents(order.amount)
    )
      return unknown();
    const expiresOn = field("expiresOn");
    if (expiresOn != null && expiresOn !== order.targetExpiresOn)
      return unknown();
    return {
      status: "succeeded",
      providerOrderRef,
      ...(expiresOn && { expiresOn }),
    };
  } catch {
    return unknown();
  }
}
