const bridgeOrigin = "https://app.budgie.help";
type Account = { email: string };
export function accountUI(
  prefix: string,
  changed: (account: Account | null) => void,
) {
  const signIn = document.querySelector<HTMLButtonElement>("#google-signin")!;
  const signOut = document.querySelector<HTMLButtonElement>("#google-signout")!;
  const status = document.querySelector<HTMLElement>("#account-status")!;
  let nonce = "",
    popup: Window | null = null,
    timer = 0;
  async function api(path: string, data?: object) {
    const response = await fetch(prefix + path, {
      method: data ? "POST" : "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: data ? { "Content-Type": "application/json" } : {},
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const result = await response.json();
    if (!response.ok)
      throw new Error(
        result.error ||
          result.detail ||
          "Sign-in is unavailable. Please try again.",
      );
    return result;
  }
  function render(account: Account | null) {
    signIn.hidden = !!account;
    signOut.hidden = !account;
    status.textContent = account
      ? account.email
      : "Sign in to buy or download your purchases.";
    changed(account);
  }
  async function refresh() {
    signIn.disabled = true;
    try {
      const result = await api("/auth");
      nonce = result.nonce;
      render(result.account);
    } catch (e) {
      status.textContent =
        e instanceof Error ? e.message : "Sign-in is unavailable.";
      signIn.textContent = "Retry sign-in";
    } finally {
      signIn.disabled = false;
    }
  }
  signIn.addEventListener("click", () => {
    if (!nonce) {
      void refresh();
      return;
    }
    popup = window.open(
      bridgeOrigin +
        "/purchase-login.html#" +
        new URLSearchParams({ origin: location.origin, nonce }),
      "boy-google-signin",
      "popup,width=460,height=620",
    );
    if (!popup) {
      status.textContent = "Allow the sign-in popup, then try again.";
      return;
    }
    status.textContent = "Continue in the Google sign-in window.";
    clearInterval(timer);
    timer = window.setInterval(() => {
      if (popup?.closed) {
        clearInterval(timer);
        popup = null;
        status.textContent = "Sign-in window closed. You can try again.";
      }
    }, 1000);
  });
  window.addEventListener("message", async (event) => {
    if (
      event.origin !== bridgeOrigin ||
      !popup ||
      event.source !== popup ||
      event.data?.type !== "boy-google-credential" ||
      typeof event.data.credential !== "string"
    )
      return;
    clearInterval(timer);
    popup.close();
    popup = null;
    status.textContent = "Signing in…";
    try {
      const result = await api("/auth/login", {
        credential: event.data.credential,
      });
      nonce = "";
      render(result.account);
    } catch (e) {
      status.textContent =
        e instanceof Error ? e.message : "Sign-in failed. Please try again.";
      nonce = "";
      signIn.textContent = "Retry sign-in";
    }
  });
  signOut.addEventListener("click", async () => {
    signOut.disabled = true;
    try {
      await api("/auth/logout", {});
      render(null);
      await refresh();
    } catch (e) {
      status.textContent =
        e instanceof Error ? e.message : "Could not sign out. Please retry.";
    } finally {
      signOut.disabled = false;
    }
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void refresh();
  });
  void refresh();
}
