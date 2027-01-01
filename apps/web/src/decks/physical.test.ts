import { describe, expect, it } from "vitest";

import { copyRegistrationStatus } from "./copy-registration.js";
import { type PhysicalStatus, showsRegisteredMarker } from "./physical.js";

describe("registered status model", () => {
  const status = (model: PhysicalStatus["model"], registered: boolean): PhysicalStatus => ({
    supported: true,
    registered,
    model,
  });

  it("marks missing entries only on the copy-owned model", () => {
    expect(showsRegisteredMarker(status("copies", true))).toBe(true);
    expect(showsRegisteredMarker(status("copies", false))).toBe(false);
    expect(showsRegisteredMarker(status("checking", true))).toBe(false);
    expect(showsRegisteredMarker(status("unsupported", true))).toBe(false);
    expect(showsRegisteredMarker(status("error", true))).toBe(false);
  });

  it("resets copy registration status through loading and error without carrying a stale registration", () => {
    expect(copyRegistrationStatus({ loaded: false })).toEqual({
      supported: false,
      registered: false,
      model: "copies",
    });
    expect(copyRegistrationStatus({ loaded: true, error: "unavailable", copyCount: 2 })).toEqual({
      supported: false,
      registered: false,
      model: "copies",
    });
    expect(copyRegistrationStatus({ loaded: true, copyCount: 0 })).toEqual({
      supported: true,
      registered: true,
      model: "copies",
    });
    expect(copyRegistrationStatus({ loaded: true })).toEqual({
      supported: true,
      registered: false,
      model: "copies",
    });
  });
});
