"use client";

import { nanoid } from "nanoid";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useToast } from "@/components/Toast";
import { useTranslation } from "@/hooks/useTranslation";
import { chatApi } from "@/lib/api-client";
import { useSession } from "@/lib/auth-client";
import type { ChatMessage, ChatReaction } from "@/types/chat";
import { useChatSocket } from "./ChatSocketProvider";

interface ChatContextValue {
  messages: ChatMessage[];
  isLoadingHistory: boolean;
  sendMessage: (content: string) => Promise<ChatMessage>;
  toggleReaction: (messageId: string, emoji: string) => Promise<void>;
}

const ChatContext = createContext<ChatContextValue | null>(null);

// Locally apply a reaction toggle for the current user; the server response /
// websocket reaction_update event overwrites this with the authoritative state.
function toggleLocalReaction(
  reactions: ChatReaction[],
  emoji: string,
  userName: string,
): ChatReaction[] {
  const existing = reactions.find((r) => r.emoji === emoji);
  if (existing?.reacted) {
    const idx = existing.userNames.indexOf(userName);
    const userNames =
      idx === -1 ? existing.userNames : existing.userNames.filter((_, i) => i !== idx);
    if (userNames.length === 0) {
      return reactions.filter((r) => r.emoji !== emoji);
    }
    return reactions.map((r) =>
      r.emoji === emoji ? { emoji, count: userNames.length, userNames, reacted: false } : r,
    );
  }
  if (existing) {
    return reactions.map((r) =>
      r.emoji === emoji
        ? { emoji, count: r.count + 1, userNames: [...r.userNames, userName], reacted: true }
        : r,
    );
  }
  return [...reactions, { emoji, count: 1, userNames: [userName], reacted: true }];
}

/**
 * Hosts the meeting chat connection (WebSocket) + history at the meeting level so
 * it is established in the background as soon as the meeting opens, independent of
 * whether the chat tab/sidebar is open. Mounted in VideoRoom, which stays mounted
 * for the whole meeting — so the connection survives sidebar/tab open-close.
 */
export function ChatProvider({
  meetingId,
  participantName,
  children,
}: {
  meetingId: string;
  participantName?: string;
  children: ReactNode;
}) {
  const toast = useToast();
  const { t } = useTranslation();
  const { data: session } = useSession();
  const { joinRoom, leaveRoom, addMessageListener } = useChatSocket();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(true);

  // Load history
  useEffect(() => {
    if (!meetingId) return;
    let mounted = true;

    chatApi
      .list(meetingId, 100, { participantName })
      .then((history) => {
        if (!mounted) return;
        setMessages(history);
      })
      .catch((error) => {
        if (mounted) {
          toast.error(error instanceof Error ? error.message : t("chat.loadHistoryFailed"));
        }
      })
      .finally(() => {
        if (mounted) setIsLoadingHistory(false);
      });

    return () => {
      mounted = false;
    };
  }, [meetingId, participantName, t, toast]);

  // Join this meeting's room on the shared, app-level socket and listen for its
  // messages. The connection itself is owned by ChatSocketProvider (opened on
  // page init and kept alive), so leaving the meeting only unsubscribes — it
  // does not close the socket.
  useEffect(() => {
    if (!meetingId) return;

    joinRoom(meetingId);

    const remove = addMessageListener((data) => {
      const msg = data as {
        type?: string;
        messageId?: string;
        reactions?: ChatMessage["reactions"];
      } & Partial<ChatMessage>;

      if (msg.type === "reaction_update") {
        setMessages((prev) =>
          prev.map((m) => (m.id === msg.messageId ? { ...m, reactions: msg.reactions ?? [] } : m)),
        );
        return;
      }

      // Regular chat message — ignore anything not for this room.
      if (!msg.id || msg.meetingId !== meetingId) return;
      const incoming = msg as ChatMessage;
      setMessages((prev) => {
        if (prev.some((m) => m.id === incoming.id)) return prev;
        return [...prev, incoming];
      });
    });

    return () => {
      remove();
      leaveRoom(meetingId);
    };
  }, [meetingId, joinRoom, leaveRoom, addMessageListener]);

  const sendMessage = useCallback(
    async (content: string) => {
      // Optimistic: show the message immediately, reconcile with the server
      // response (or the websocket echo, whichever lands first).
      const tempId = `temp-${nanoid()}`;
      const optimistic: ChatMessage = {
        id: tempId,
        content,
        senderId: session?.user.id ?? "",
        senderName: session?.user.name ?? participantName ?? "",
        groupId: "",
        meetingId,
        reactions: [],
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, optimistic]);
      try {
        const created = await chatApi.create({ content, meetingId });
        setMessages((prev) => {
          // The websocket echo may have delivered the real message already —
          // it dedups by real id only, so just drop the temp in that case.
          if (prev.some((m) => m.id === created.id)) {
            return prev.filter((m) => m.id !== tempId);
          }
          return prev.map((m) => (m.id === tempId ? created : m));
        });
        return created;
      } catch (error) {
        setMessages((prev) => prev.filter((m) => m.id !== tempId));
        throw error;
      }
    },
    [meetingId, session, participantName],
  );

  const toggleReaction = useCallback(
    async (messageId: string, emoji: string) => {
      const userName = session?.user.name;
      if (!userName || messageId.startsWith("temp-")) return;
      let previous: ChatReaction[] | undefined;
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId) return m;
          previous = m.reactions;
          return { ...m, reactions: toggleLocalReaction(m.reactions, emoji, userName) };
        }),
      );
      try {
        const { reactions } = await chatApi.toggleReaction({ messageId, emoji });
        setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, reactions } : m)));
      } catch (error) {
        const restore = previous;
        if (restore) {
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, reactions: restore } : m)),
          );
        }
        throw error;
      }
    },
    [session],
  );

  const value = useMemo<ChatContextValue>(
    () => ({ messages, isLoadingHistory, sendMessage, toggleReaction }),
    [messages, isLoadingHistory, sendMessage, toggleReaction],
  );

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}

export function useChat(): ChatContextValue {
  const ctx = useContext(ChatContext);
  if (!ctx) {
    throw new Error("useChat must be used within a ChatProvider");
  }
  return ctx;
}
