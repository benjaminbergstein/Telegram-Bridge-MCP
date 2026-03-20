import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getApi, toResult, toError, resolveChat } from "../telegram.js";
import { listSessions, renameSession, getSession, getSessionAnnouncementMessage, activeSessionCount } from "../session-manager.js";
import { deliverServiceMessage } from "../session-queue.js";
import { bypassProxy } from "../outbound-proxy.js";
import { requireAuth } from "../session-gate.js";
import { IDENTITY_SCHEMA } from "./identity-schema.js";
import { requestOperatorApproval } from "../built-in-commands.js";

const DESCRIPTION =
  "Rename the current session. The new name must not be taken " +
  "by another active session (checked case-insensitively). " +
  "Requires operator approval via Telegram button before taking effect. " +
  "Returns { sid, old_name, new_name }. Requires session credentials.";

export function register(server: McpServer) {
  server.registerTool(
    "rename_session",
    {
      description: DESCRIPTION,
      inputSchema: {
        identity: IDENTITY_SCHEMA,
        new_name: z
          .string()
          .describe("New session name. Must be alphanumeric (letters, digits, spaces only)."),
      },
    },
    async ({ identity, new_name }) => {
      const _sid = requireAuth(identity);
      if (typeof _sid !== "number") return toError(_sid);
      const sid = _sid;

      const trimmed = new_name.trim();

      if (!trimmed) {
        return toError({
          code: "INVALID_NAME",
          message: "Name cannot be empty or whitespace.",
        });
      }

      const VALID_NAME_RE = /^[a-zA-Z0-9 ]+$/;
      if (!VALID_NAME_RE.test(trimmed)) {
        return toError({
          code: "INVALID_NAME",
          message: "Session names must be alphanumeric (letters, digits, spaces only).",
        });
      }

      // Collision guard: reject if another active session already has this name
      const sessions = listSessions();
      const current = sessions.find(s => s.sid === sid);
      const collision = sessions.find(
        s => s.sid !== sid && s.name.toLowerCase() === trimmed.toLowerCase(),
      );
      if (collision) {
        return toError({
          code: "NAME_CONFLICT",
          message:
            `A session named "${collision.name}" already exists (SID ${collision.sid}). ` +
            `Choose a different name.`,
        });
      }

      const currentName = current?.name ?? `SID ${sid}`;

      // In single-session mode the outbound proxy won't add a nametag header,
      // so compose it inline. In multi-session mode the proxy handles it.
      const manualNametag = activeSessionCount() < 2
        ? `${current?.color ? `${current.color} ` : ""}🤖 \`${currentName}\`\n`
        : "";

      const decision = await requestOperatorApproval(
        `${manualNametag}🔒 *Session Rename Request*\n\nSession *${currentName}* (SID ${sid}) wants to rename itself to *${trimmed}*.\n\nApprove?`,
      );

      if (decision === "denied" || decision === "send_failed") {
        return toError({
          code: "APPROVAL_DENIED",
          message: decision === "send_failed"
            ? "Failed to send the approval prompt to the operator."
            : "The operator denied the rename request.",
        });
      }
      if (decision === "timed_out") {
        return toError({
          code: "APPROVAL_TIMEOUT",
          message: "The rename request timed out waiting for operator approval.",
        });
      }

      const result = renameSession(sid, trimmed);
      if (!result) {
        return toError({
          code: "SESSION_NOT_FOUND",
          message: `Session ${sid} not found.`,
        });
      }

      // Notify all active sessions of the rename.
      for (const s of listSessions()) {
        deliverServiceMessage(s.sid, `Session renamed: ${result.old_name} → ${result.new_name}`, "session_renamed", {
          sid,
          old_name: result.old_name,
          new_name: result.new_name,
        });
      }

      // Update the pinned session announcement message to reflect the new name.
      const announcementMsgId = getSessionAnnouncementMessage(sid);
      if (announcementMsgId !== undefined) {
        const chatId = resolveChat();
        if (typeof chatId === "number") {
          const renamedSession = getSession(sid);
          const colorPrefix = renamedSession?.color ? `${renamedSession.color} ` : "";
          const updatedText = `${colorPrefix}🤖 ${trimmed}\nSession ${sid} — 🟢 Online`;
          // Use bypassProxy so the outbound proxy doesn't double-prepend a nametag.
          void bypassProxy(() =>
            getApi().editMessageText(chatId, announcementMsgId, updatedText),
          ).catch(() => {});
        }
      }

      return toResult({ sid, old_name: result.old_name, new_name: result.new_name });
    },
  );
}
