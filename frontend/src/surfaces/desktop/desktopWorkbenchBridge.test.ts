import { describe, expect, it } from "vitest";
import { workbenchRouteTarget } from "./desktopWorkbenchBridge";

describe("native workbench navigation", () => {
  it("resolves each supported destination in the current profile", () => {
    expect(workbenchRouteTarget("/workspaces/w-1")).toEqual({ kind: "workspace", resource_id: "w-1" });
    expect(workbenchRouteTarget("/chat/c_2")).toEqual({ kind: "conversation", resource_id: "c_2" });
    expect(workbenchRouteTarget("/chat/%E7%A0%94%E7%A9%B6%20A")).toEqual({
      kind: "conversation",
      resource_id: "研究 A",
    });
    expect(workbenchRouteTarget("/system?card=approvals")).toEqual({ kind: "approval", resource_id: null });
    expect(workbenchRouteTarget("/system?card=approvals&approval=p-3")).toEqual({
      kind: "approval",
      resource_id: "p-3",
    });
  });

  it("rejects external, malformed and unrelated destinations", () => {
    for (const path of [
      "https://example.org",
      "/settings",
      "/chat/a/b",
      "/chat/%",
      "/chat/a%2Fb",
      "/chat/c?redirect=1",
      "/system?card=approvals&approval=a#details",
    ]) {
      expect(workbenchRouteTarget(path)).toBeNull();
    }
  });
});
