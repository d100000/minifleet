const emptyData = () => ({
  machines: [],
  leases: [],
  activity: [],
  accounts: [],
  renewalOrders: [],
  renewalProviderReady: false,
  renewalProviderVersion: 0,
  renewalProviderName: "",
  categories: [],
  accountTypes: [],
  users: [],
  today: "",
});
export const state = {
  ...emptyData(),
  user: null,
  sessionChecked: false,
  ready: false,
  error: "",
  scope: "mine",
  ownerId: "",
};
let pendingRead = 0;
const base =
  location.protocol === "https:"
    ? location.origin
    : location.protocol +
      "//" +
      location.hostname +
      ":" +
      (Number(location.port || 5830) + 1);
export function clearData() {
  ++pendingRead;
  window.dispatchEvent(new Event("fleet-reset"));
  Object.assign(state, emptyData(), { ready: false, error: "" });
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
}
export async function apiFetch(path, options = {}) {
  const { body, ...rest } = options;
  try {
    return await fetch(
      base + (path.startsWith("/api/") ? path : "/api" + path),
      {
        ...rest,
        cache: "no-store",
        credentials: "include",
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...rest.headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: rest.signal ?? AbortSignal.timeout(20000),
      },
    );
  } catch (e) {
    if (rest.signal?.aborted) throw e;
    throw new Error("无法连接本地服务，请稍后重试");
  }
}
export async function api(path, options = {}) {
  const r = await apiFetch(path, options);
  const data = r.status === 204 ? {} : await r.json();
  if (!r.ok) {
    if (r.status === 401 && state.user && !path.startsWith("/auth/")) {
      clearData();
      state.user = null;
      state.scope = "mine";
      state.ownerId = "";
      window.dispatchEvent(new Event("fleet-update"));
    }
    throw Object.assign(new Error(data.error || "操作失败"), {
      status: r.status,
    });
  }
  return data;
}
export async function refresh() {
  const read = ++pendingRead;
  try {
    const { user } = await api("/auth/me");
    if (read !== pendingRead) return;
    if (state.user && state.user.id !== user?.id) {
      clearData();
      state.user = user;
      state.ownerId = "";
      state.scope = "mine";
      return refresh();
    }
    state.user = user;
    state.sessionChecked = true;
    if (!user || user.mustChangePassword) {
      Object.assign(state, emptyData(), { ready: false, error: "" });
      return;
    }
    state.scope =
      user.role === "admin" && location.hash.startsWith("#all-")
        ? "all"
        : "mine";
    const query = new URLSearchParams({ scope: state.scope });
    if (state.scope === "all" && state.ownerId)
      query.set("ownerId", state.ownerId);
    const [data, users] = await Promise.all([
      api("/bootstrap?" + query),
      user.role === "admin" ? api("/users") : [],
    ]);
    if (read === pendingRead)
      Object.assign(state, data, { user, users, ready: true, error: "" });
  } catch (e) {
    if (read === pendingRead) state.error = e.message;
    throw e;
  } finally {
    if (read === pendingRead) window.dispatchEvent(new Event("fleet-update"));
  }
}
let toastTimer;
export function toast(text) {
  const box = document.querySelector("#toast");
  box.textContent = text;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), 3600);
}
