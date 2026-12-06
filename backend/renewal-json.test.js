import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultMapping,
  sendRenewalRequest,
  validateMapping,
} from "./renewal-json.js";

const config = {
  createUrl: "https://provider.example/orders",
  queryUrl: "https://provider.example/lookup",
  apiKey: "test",
  mapping: defaultMapping,
};
const order = {
  idempotencyKey: "local-order",
  subscriptionRef: "subscription-4",
  productCode: "monthly",
  amount: "12.50",
  currency: "USD",
  billingCycle: "monthly",
  previousExpiresOn: "2027-01-31",
  targetExpiresOn: "2027-02-28",
};
const receipt = {
  idempotencyKey: order.idempotencyKey,
  providerOrderRef: "remote-1",
  subscriptionRef: order.subscriptionRef,
  productCode: order.productCode,
  amount: 12.5,
  currency: "USD",
  expiresOn: order.targetExpiresOn,
  status: "succeeded",
};
const via = (reply) => async () => Response.json(reply);

test("下单使用账期唯一号，查单使用只读地址", async () => {
  const calls = [];
  const transport = async (url, init) => {
    calls.push({
      url,
      body: JSON.parse(init.body),
      headers: init.headers,
      redirect: init.redirect,
    });
    return Response.json(receipt);
  };
  const result = await sendRenewalRequest(config, order, false, transport);
  assert.equal(result.status, "succeeded");
  assert.equal(calls[0].body.amount, "12.50");
  assert.equal(calls[0].headers["Idempotency-Key"], order.idempotencyKey);
  assert.equal(calls[0].redirect, "error");
  const lookup = await sendRenewalRequest(
    config,
    { ...order, providerOrderRef: result.providerOrderRef },
    true,
    transport,
  );
  assert.equal(lookup.status, "succeeded");
  assert.equal(calls[1].url, config.queryUrl);
  assert.deepEqual(calls[1].body, {
    idempotencyKey: order.idempotencyKey,
    providerOrderRef: "remote-1",
  });
});
test("回执须匹配本地单、渠道单、商品、账号、金额、币种及已返回的到期日", async () => {
  for (const [field, value] of Object.entries({
    idempotencyKey: "another",
    providerOrderRef: "other",
    amount: 12.51,
    currency: "CNY",
    productCode: "annual",
    subscriptionRef: "another account",
    expiresOn: "2027-03-01",
    status: "ambiguous",
  })) {
    const result = await sendRenewalRequest(
      config,
      { ...order, providerOrderRef: "remote-1" },
      true,
      via({ ...receipt, [field]: value }),
    );
    assert.equal(result.status, "unknown", field);
  }
  assert.equal(
    (
      await sendRenewalRequest(
        config,
        order,
        false,
        via({ ...receipt, status: "pending" }),
      )
    ).status,
    "pending",
  );
  assert.equal(
    (
      await sendRenewalRequest(
        config,
        order,
        false,
        via({ ...receipt, status: "failed" }),
      )
    ).status,
    "failed",
  );
  assert.equal(
    (
      await sendRenewalRequest(config, order, false, async () => {
        throw Error("socket closed");
      })
    ).status,
    "unknown",
  );
});
test("支持映射渠道的嵌套字段并拒绝冲突映射", async () => {
  const mapping = structuredClone(defaultMapping);
  mapping.create.subscriptionRef = "target.ref";
  mapping.response.status = "data.result";
  mapping.states.succeeded = ["fulfilled"];
  assert.equal(validateMapping(mapping), true);
  const result = await sendRenewalRequest(
    { ...config, mapping },
    order,
    false,
    async (_, r) => {
      assert.equal(JSON.parse(r.body).target.ref, order.subscriptionRef);
      return Response.json({ ...receipt, data: { result: "fulfilled" } });
    },
  );
  assert.equal(result.status, "succeeded");
  assert.equal(
    validateMapping({
      ...mapping,
      states: { ...mapping.states, failed: ["fulfilled"] },
    }),
    false,
  );
  assert.equal(
    validateMapping({
      ...mapping,
      create: { ...mapping.create, productCode: "target" },
    }),
    false,
  );
});
