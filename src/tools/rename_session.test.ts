import { vi, describe, it, expect, beforeEach } from "vitest";
import { createMockServer, parseResult, isError, type ToolHandler } from "./test-utils.js";

const mocks = vi.hoisted(() => ({
  listSessions: vi.fn().mockReturnValue([]),
  renameSession: vi.fn(),
  validateSession: vi.fn().mockReturnValue(true),
  requestOperatorApproval: vi.fn().mockResolvedValue("approved"),
  getSession: vi.fn().mockReturnValue(undefined),
  getSessionAnnouncementMessage: vi.fn().mockReturnValue(undefined),
  activeSessionCount: vi.fn().mockReturnValue(1),
  deliverServiceMessage: vi.fn().mockReturnValue(true),
  editMessageText: vi.fn().mockResolvedValue(undefined),
  resolveChat: vi.fn().mockReturnValue(42),
  bypassProxy: vi.fn().mockImplementation((fn: () => Promise<unknown>) => fn()),
}));

vi.mock("../session-manager.js", () => ({
  listSessions: mocks.listSessions,
  renameSession: mocks.renameSession,
  validateSession: mocks.validateSession,
  getSession: mocks.getSession,
  getSessionAnnouncementMessage: mocks.getSessionAnnouncementMessage,
  activeSessionCount: () => mocks.activeSessionCount(),
}));

vi.mock("../session-queue.js", () => ({
  deliverServiceMessage: mocks.deliverServiceMessage,
}));

vi.mock("../outbound-proxy.js", () => ({
  bypassProxy: mocks.bypassProxy,
}));

vi.mock("../telegram.js", async (importActual) => {
  const actual = await importActual<Record<string, unknown>>();
  return {
    ...actual,
    getApi: () => ({
      editMessageText: mocks.editMessageText,
    }),
    resolveChat: () => mocks.resolveChat(),
  };
});

vi.mock("../built-in-commands.js", () => ({
  requestOperatorApproval: mocks.requestOperatorApproval,
}));

import { register } from "./rename_session.js";

describe("rename_session tool", () => {
  let call: ToolHandler;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listSessions.mockReturnValue([]);
    mocks.validateSession.mockReturnValue(true);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });
    mocks.requestOperatorApproval.mockResolvedValue("approved");
    const server = createMockServer();
    register(server);
    call = server.getHandler("rename_session");
  });

  // =========================================================================
  // Success path
  // =========================================================================

  it("renames a session and returns sid, old_name, new_name", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });

    const result = parseResult(await call({ identity: [1, 111111], new_name: "Scout" }));

    expect(result).toEqual({ sid: 1, old_name: "Primary", new_name: "Scout" });
    expect(mocks.renameSession).toHaveBeenCalledWith(1, "Scout");
  });

  it("trims whitespace from new_name before applying", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });

    await call({ identity: [1, 111111], new_name: "  Scout  " });

    expect(mocks.renameSession).toHaveBeenCalledWith(1, "Scout");
  });

  it("allows rename to same name (no collision with own SID)", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Primary" });

    const result = parseResult(await call({ identity: [1, 111111], new_name: "Primary" }));

    expect(result.new_name).toBe("Primary");
    expect(mocks.renameSession).toHaveBeenCalledWith(1, "Primary");
  });

  // =========================================================================
  // Auth failures
  // =========================================================================

  it("returns AUTH_FAILED when credentials are invalid", async () => {
    mocks.validateSession.mockReturnValue(false);

    const result = await call({ identity: [1, 999999], new_name: "Scout" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("AUTH_FAILED");
    expect(mocks.renameSession).not.toHaveBeenCalled();
  });

  // =========================================================================
  // Name validation
  // =========================================================================

  it("rejects empty name → INVALID_NAME", async () => {
    const result = await call({ identity: [1, 111111], new_name: "" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("INVALID_NAME");
    expect(mocks.renameSession).not.toHaveBeenCalled();
  });

  it("rejects whitespace-only name → INVALID_NAME", async () => {
    const result = await call({ identity: [1, 111111], new_name: "   " });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("INVALID_NAME");
    expect(mocks.renameSession).not.toHaveBeenCalled();
  });

  it("rejects name with symbols → INVALID_NAME", async () => {
    const result = await call({ identity: [1, 111111], new_name: "Scout!" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("INVALID_NAME");
    expect(mocks.renameSession).not.toHaveBeenCalled();
  });

  it("rejects name with underscore → INVALID_NAME", async () => {
    const result = await call({ identity: [1, 111111], new_name: "Scout_2" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("INVALID_NAME");
  });

  it("rejects name with emoji → INVALID_NAME", async () => {
    const result = await call({ identity: [1, 111111], new_name: "Scout🤖" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("INVALID_NAME");
  });

  it("accepts alphanumeric name with spaces", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Old Name" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Old Name", new_name: "Scout Alpha" });

    const result = parseResult(await call({ identity: [1, 111111], new_name: "Scout Alpha" }));

    expect(result.new_name).toBe("Scout Alpha");
  });

  // =========================================================================
  // Collision guard
  // =========================================================================

  it("rejects rename when new name is taken by another session → NAME_CONFLICT", async () => {
    mocks.listSessions.mockReturnValue([
      { sid: 1, name: "Primary" },
      { sid: 2, name: "Scout" },
    ]);

    const result = await call({ identity: [1, 111111], new_name: "Scout" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("NAME_CONFLICT");
    expect(mocks.renameSession).not.toHaveBeenCalled();
  });

  it("collision check is case-insensitive", async () => {
    mocks.listSessions.mockReturnValue([
      { sid: 1, name: "Primary" },
      { sid: 2, name: "scout" },
    ]);

    const result = await call({ identity: [1, 111111], new_name: "SCOUT" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("NAME_CONFLICT");
  });

  it("does not collide with own SID (rename to same name)", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Primary" });

    const result = parseResult(await call({ identity: [1, 111111], new_name: "Primary" }));

    expect(result.new_name).toBe("Primary");
  });

  // =========================================================================
  // Session not found (edge case)
  // =========================================================================

  it("returns SESSION_NOT_FOUND if renameSession returns null", async () => {
    mocks.renameSession.mockReturnValue(null);

    const result = await call({ identity: [1, 111111], new_name: "NewName" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("SESSION_NOT_FOUND");
  });

  // =========================================================================
  // Operator approval gate
  // =========================================================================

  it("requests operator approval before renaming", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });

    await call({ identity: [1, 111111], new_name: "Scout" });

    expect(mocks.requestOperatorApproval).toHaveBeenCalledOnce();
  });

  it("returns APPROVAL_DENIED when operator denies", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.requestOperatorApproval.mockResolvedValue("denied");

    const result = await call({ identity: [1, 111111], new_name: "Scout" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("APPROVAL_DENIED");
    expect(mocks.renameSession).not.toHaveBeenCalled();
  });

  it("returns APPROVAL_TIMEOUT when operator does not respond", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.requestOperatorApproval.mockResolvedValue("timed_out");

    const result = await call({ identity: [1, 111111], new_name: "Scout" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("APPROVAL_TIMEOUT");
    expect(mocks.renameSession).not.toHaveBeenCalled();
  });

  it("returns APPROVAL_DENIED when approval prompt fails to send", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.requestOperatorApproval.mockResolvedValue("send_failed");

    const result = await call({ identity: [1, 111111], new_name: "Scout" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("APPROVAL_DENIED");
    expect(mocks.renameSession).not.toHaveBeenCalled();
  });

  it("does not request approval for invalid names (approval not reached)", async () => {
    const result = await call({ identity: [1, 111111], new_name: "" });

    expect(isError(result)).toBe(true);
    expect(mocks.requestOperatorApproval).not.toHaveBeenCalled();
  });

  it("does not request approval when auth fails", async () => {
    mocks.validateSession.mockReturnValue(false);

    const result = await call({ identity: [1, 999999], new_name: "Scout" });

    expect(isError(result)).toBe(true);
    expect(mocks.requestOperatorApproval).not.toHaveBeenCalled();
  });

  it("does not request approval when name collides", async () => {
    mocks.listSessions.mockReturnValue([
      { sid: 1, name: "Primary" },
      { sid: 2, name: "Scout" },
    ]);

    const result = await call({ identity: [1, 111111], new_name: "Scout" });

    expect(isError(result)).toBe(true);
    expect(JSON.stringify(result)).toContain("NAME_CONFLICT");
    expect(mocks.requestOperatorApproval).not.toHaveBeenCalled();
  });

  // =========================================================================
  // Nametag attribution (task 027)
  // =========================================================================

  it("approval prompt includes nametag in single-session mode", async () => {
    mocks.activeSessionCount.mockReturnValue(1);
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary", color: "🟦" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });

    await call({ identity: [1, 111111], new_name: "Scout" });

    const prompt = mocks.requestOperatorApproval.mock.calls[0]![0] as string;
    expect(prompt).toContain("🟦");
    expect(prompt).toContain("🤖");
    expect(prompt).toContain("`Primary`");
  });

  it("approval prompt does not manually add nametag in multi-session mode (proxy handles it)", async () => {
    mocks.activeSessionCount.mockReturnValue(2);
    mocks.listSessions.mockReturnValue([
      { sid: 1, name: "Primary", color: "🟦" },
      { sid: 2, name: "Worker", color: "🟩" },
    ]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });

    await call({ identity: [1, 111111], new_name: "Scout" });

    const prompt = mocks.requestOperatorApproval.mock.calls[0]![0] as string;
    // In multi-session mode, the proxy prepends the nametag — the raw prompt should NOT start with it
    expect(prompt.startsWith("🟦")).toBe(false);
    expect(prompt).toContain("🔒");
  });

  // =========================================================================
  // Broadcast notification (task 027)
  // =========================================================================

  it("broadcasts session_renamed service message to all active sessions after rename", async () => {
    mocks.listSessions
      .mockReturnValueOnce([{ sid: 1, name: "Primary", color: "🟦" }])  // for collision check
      .mockReturnValue([                                                   // for broadcast
        { sid: 1, name: "Primary", color: "🟦" },
        { sid: 2, name: "Worker", color: "🟩" },
      ]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });

    await call({ identity: [1, 111111], new_name: "Scout" });

    expect(mocks.deliverServiceMessage).toHaveBeenCalledWith(
      1, expect.stringContaining("Scout"), "session_renamed",
      expect.objectContaining({ sid: 1, old_name: "Primary", new_name: "Scout" }),
    );
    expect(mocks.deliverServiceMessage).toHaveBeenCalledWith(
      2, expect.stringContaining("Scout"), "session_renamed",
      expect.objectContaining({ sid: 1, old_name: "Primary", new_name: "Scout" }),
    );
  });

  it("does not broadcast when rename fails (SESSION_NOT_FOUND)", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.renameSession.mockReturnValue(null);

    await call({ identity: [1, 111111], new_name: "Scout" });

    expect(mocks.deliverServiceMessage).not.toHaveBeenCalled();
  });

  // =========================================================================
  // Announcement message update (task 027)
  // =========================================================================

  it("updates pinned announcement message text after rename", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary", color: "🟦" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });
    mocks.getSessionAnnouncementMessage.mockReturnValue(99);
    mocks.getSession.mockReturnValue({ sid: 1, name: "Scout", color: "🟦" });

    await call({ identity: [1, 111111], new_name: "Scout" });

    expect(mocks.bypassProxy).toHaveBeenCalled();
    expect(mocks.editMessageText).toHaveBeenCalledWith(42, 99, "🟦 🤖 Scout\nSession 1 — 🟢 Online");
  });

  it("does not attempt edit when no announcement message is present", async () => {
    mocks.listSessions.mockReturnValue([{ sid: 1, name: "Primary" }]);
    mocks.renameSession.mockReturnValue({ old_name: "Primary", new_name: "Scout" });
    mocks.getSessionAnnouncementMessage.mockReturnValue(undefined);

    await call({ identity: [1, 111111], new_name: "Scout" });

    expect(mocks.editMessageText).not.toHaveBeenCalled();
  });
});
