import { sweepRenewalOrders } from "./renewal-orders.js";

export function startBillingScheduler() {
  let pending;
  function run() {
    if (pending) return;
    pending = sweepRenewalOrders()
      .catch((error) => {
        console.error("账期检查等待重试", error.code || error.name);
      })
      .finally(() => {
        pending = null;
      });
  }
  run();
  const timer = setInterval(run, 60000);
  timer.unref();
  return async function stop() {
    clearInterval(timer);
    await pending;
  };
}
