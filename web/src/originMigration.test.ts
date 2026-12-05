import { describe, expect, it } from "vitest";
import {
  canonicalDestination,
  getOriginMigrationMode,
  migrationTargetUrl,
} from "./originMigration";

const legacyLocation = {
  hostname: "app.splitboy.com",
  origin: "https://app.splitboy.com",
  pathname: "/saved/42",
  search: "?stems=4",
  hash: "#vocals",
};

describe("Splitboy origin migration routing", () => {
  it("preserves the complete legacy route at the canonical origin", () => {
    expect(canonicalDestination(legacyLocation)).toBe(
      "https://split.boy.dev/saved/42?stems=4#vocals",
    );
    const target = new URL(migrationTargetUrl(legacyLocation));
    expect(target.origin).toBe("https://split.boy.dev");
    expect(target.pathname).toBe("/origin-migration/");
    expect(target.searchParams.get("from")).toBe("https://app.splitboy.com");
    expect(target.searchParams.get("return")).toBe("/saved/42?stems=4#vocals");
  });

  it("migrates normal browsers while preserving installed native WebViews", () => {
    expect(getOriginMigrationMode(legacyLocation)).toBe("source");
    expect(getOriginMigrationMode({ ...legacyLocation, search: "?native=1" })).toBeNull();
    expect(getOriginMigrationMode({ ...legacyLocation, search: "?native=0" })).toBe("source");
    expect(getOriginMigrationMode({
      ...legacyLocation,
      hostname: "split.boy.dev",
      origin: "https://split.boy.dev",
      pathname: "/origin-migration/",
    })).toBe("target");
  });
});
