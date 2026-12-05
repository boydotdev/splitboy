import { expect, test } from "vitest";
import { desktopLinkCallback, desktopLinkParameters } from "./desktopLink";

const challenge = "a".repeat(64);
const state = "b".repeat(64);
const fragment = `#desktop-update=${challenge}&state=${state}&port=`;

test("purchase pairing rejects remote callback addresses and requires a complete local pairing", () => {
  expect(desktopLinkParameters(`#desktop-update=${challenge}`)).toBeNull();
  for (const port of ["443", "65536", "5000@elsewhere.example", "//elsewhere.example", "5000%2f.."]) {
    expect(desktopLinkParameters(fragment + port)).toBeNull();
  }
});

test("a link code goes to this Mac in the callback fragment without the proof or a URL query", () => {
  const pairing = desktopLinkParameters(fragment + "4199&callback=https://elsewhere.example")!;
  const callback = new URL(desktopLinkCallback(pairing, "fixture-code"));
  expect(callback.origin).toBe("http://127.0.0.1:4199");
  expect(callback.pathname).toBe("/desktop-update");
  expect(callback.search).toBe("");
  expect(new URLSearchParams(callback.hash.slice(1)).get("code")).toBe("fixture-code");
  expect(new URLSearchParams(callback.hash.slice(1)).get("state")).toBe(state);
  expect(() => desktopLinkCallback(pairing, "invalid&#token")).toThrow();
});
