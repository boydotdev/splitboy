export function desktopLinkParameters(hash: string) {
  const parameters = new URLSearchParams(hash.slice(1));
  const challenge = parameters.get("desktop-update");
  const state = parameters.get("state");
  const port = parameters.get("port");
  const hex = /^[a-f0-9]{64}$/;
  if (!challenge || !hex.test(challenge) || !state || !hex.test(state) ||
      !port || !/^[1-9][0-9]{3,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) return null;
  return { challenge, state, port };
}

export function desktopLinkCallback(pairing: NonNullable<ReturnType<typeof desktopLinkParameters>>, code: unknown) {
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{1,2046}={0,2}$/.test(code)) throw new Error("Invalid link code");
  const callback = new URL("/desktop-update", "http://127.0.0.1:" + pairing.port);
  callback.hash = new URLSearchParams({ state: pairing.state, code }).toString();
  return callback.href;
}
