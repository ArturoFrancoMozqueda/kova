import { describe, expect, it } from "vitest";
import { permissionsForSession } from "./permissions";
import { pinProblem } from "./quickSwitch";

describe("quick cashier switch rules", () => {
  it("accepts 4 to 6 digits that are not obvious", () => {
    for (const pin of ["2580", "36914", "904172"]) expect(pinProblem(pin)).toBeNull();
    for (const pin of ["123", "1234567", "12a4"]) expect(pinProblem(pin)).toBe("El PIN debe tener de 4 a 6 números.");
    for (const pin of ["1111", "1234", "98765", "000000"]) expect(pinProblem(pin)).toMatch(/menos obvio/);
  });

  it("removes administration from a PIN session, whatever the role", () => {
    const owner = permissionsForSession("owner", "pin");
    for (const permission of ["users.manage", "billing.view", "billing.manage", "settings.manage", "fiscal.view", "fiscal.manage"]) {
      expect(owner.has(permission)).toBe(false);
    }
    expect(owner.has("orders.create")).toBe(true);
    expect(owner.has("reports.view_all")).toBe(true);
    expect(permissionsForSession("owner", "password").has("billing.manage")).toBe(true);
    expect(permissionsForSession("owner", undefined).has("billing.view")).toBe(true);
  });
});
