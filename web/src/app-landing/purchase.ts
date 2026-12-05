import { accountUI } from "./account";
import { desktopLinkParameters, desktopLinkCallback } from "./desktopLink";
const element = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const buy = element<HTMLButtonElement>("buy"),
  status = element("purchase-status"),
  error = element("purchase-error");
const retry = element<HTMLButtonElement>("retry"),
  installer = element<HTMLAnchorElement>("installer");
const input = element<HTMLInputElement>("receipt-input"),
  restore = element<HTMLDetailsElement>("restore");
const promo = element<HTMLInputElement>("promo-input");
const pairing = window.top === window ? desktopLinkParameters(location.hash) : null;
const desktopLink = document.createElement("div");
desktopLink.hidden = true;
installer.after(desktopLink);
if (pairing) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Link this SplitBoy app";
  const feedback = document.createElement("p");
  feedback.setAttribute("role", "status");
  desktopLink.append(button, feedback);
  button.addEventListener("click", async () => {
    const current = generation;
    button.disabled = true;
    feedback.textContent = "";
    try {
      const { response, result } = await api("desktop-link", { challenge: pairing.challenge });
      if (current !== generation) return;
      if (!response.ok) throw new Error();
      location.replace(desktopLinkCallback(pairing, result.code));
    } catch {
      if (current === generation) feedback.textContent = "Could not link this purchase. Return to SplitBoy and try again.";
    } finally {
      button.disabled = false;
    }
  });
}
let session = new URL(location.href).searchParams.get("session_id"),
  requestId = crypto.randomUUID();
let signedIn = false,
  busy = false,
  canBuy = false,
  generation = 0;
async function api(path: string, data?: object) {
  const response = await fetch("/api/billing/" + path, {
    method: data ? "POST" : "GET",
    credentials: "same-origin",
    cache: "no-store",
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  return { response, result: await response.json() };
}
function fail(message: string) {
  error.textContent = message;
  error.hidden = false;
}
async function check() {
  const current = ++generation;
  busy = true;
  canBuy = false;
  error.hidden = retry.hidden = installer.hidden = true;
  desktopLink.hidden = true;
  const linkFeedback = desktopLink.querySelector("p");
  if (linkFeedback) linkFeedback.textContent = "";
  buy.disabled = true;
  buy.hidden = !signedIn;
  restore.hidden = element("promo").hidden = !signedIn;
  if (!signedIn) {
    status.textContent = "Mac app · $15 USD once.";
    busy = false;
    return;
  }
  status.textContent = "Checking your purchases…";
  try {
    const { response, result } = await api(
      "access",
      session ? { sessionId: session } : undefined,
    );
    if (current !== generation) return;
    if (response.ok) {
      buy.hidden = true;
      restore.hidden = element("promo").hidden = true;
      installer.hidden = false;
      desktopLink.hidden = !desktopLink.childElementCount;
      status.textContent = "Your Mac download is ready.";
      session = null;
      history.replaceState(null, "", desktopLink.hidden ? "/app" : "/app" + location.hash);
    } else {
      canBuy = response.status === 403 && !session;
      status.textContent = "One-time purchase for the Mac app.";
      if (response.status !== 403 || session) {
        fail(
          result.detail ||
            result.error ||
            "Could not check your purchase. Please retry.",
        );
        retry.hidden = false;
        restore.open = !!session;
      } else if (
        new URL(location.href).searchParams.get("checkout") === "cancelled"
      )
        status.textContent = "Checkout cancelled. You have not been charged.";
    }
  } catch {
    if (current === generation) {
      fail("Check your connection, then try again.");
      retry.hidden = false;
    }
  } finally {
    if (current === generation) {
      busy = false;
      buy.disabled = !canBuy;
      buy.setAttribute("aria-busy", "false");
    }
  }
}
accountUI("/api/billing", (account) => {
  signedIn = !!account;
  requestId = crypto.randomUUID();
  void check();
});
buy.addEventListener("click", async () => {
  if (busy || !canBuy) return;
  busy = true;
  buy.disabled = true;
  buy.setAttribute("aria-busy", "true");
  error.hidden = true;
  status.textContent = "Opening checkout…";
  try {
    const { response, result } = await api("checkout", {
      requestId,
      promotionCode: promo.value.trim(),
    });
    if (!response.ok)
      throw new Error(
        result.detail || "Checkout is unavailable. Please try again.",
      );
    const url = new URL(result.url);
    if (
      url.origin !== "https://checkout.stripe.com" &&
      !(url.origin === location.origin && url.pathname === "/app")
    )
      throw new Error("Checkout is unavailable.");
    location.assign(url.href);
  } catch (reason) {
    fail(
      reason instanceof Error
        ? reason.message
        : "Check your connection, then retry.",
    );
    busy = false;
    buy.disabled = false;
    buy.setAttribute("aria-busy", "false");
  }
});
element<HTMLFormElement>("restore-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy) return;
  try {
    const url = new URL(input.value.trim());
    if (
      ![
        location.origin,
        "https://split.boy.dev",
        "https://app.splitboy.com",
        "https://splitboy.com",
      ].includes(url.origin)
    )
      throw new Error();
    const id = url.searchParams.get("session_id");
    if (!id || !/^cs_(live|test)_[A-Za-z0-9]{12,240}$/.test(id))
      throw new Error();
    session = id;
    void check();
  } catch {
    fail(
      "Paste your original SplitBoy receipt link. Use the Google account matching its purchase email.",
    );
  }
});
promo.addEventListener("input", () => {
  requestId = crypto.randomUUID();
  error.hidden = true;
});
retry.addEventListener("click", () => void check());
window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    requestId = crypto.randomUUID();
    busy = false;
    void check();
  }
});
