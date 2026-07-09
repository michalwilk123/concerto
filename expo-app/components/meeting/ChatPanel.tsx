import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Button } from "@/components/ui/Button";
import { Typography } from "@/components/ui/Typography";
import { colors, radius, spacing } from "@/constants/theme";
import { BASE_URL, meetingsApi } from "@/lib/api";
import type { ChatMessage } from "@/lib/types";
import { useAuthStore } from "@/stores/auth-store";

const EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "👏"];
const WS_RECONNECT_DELAY = 1200;

interface ChatPanelProps {
  meetingId: string;
  authToken: string;
}

export function ChatPanel({ meetingId, authToken }: ChatPanelProps) {
  const user = useAuthStore((s) => s.user);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [reactionTarget, setReactionTarget] = useState<string | null>(null);
  const listRef = useRef<FlatList<ChatMessage>>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mountedRef = useRef(true);

  // Load chat history
  useEffect(() => {
    let ignore = false;
    setMessages([]);

    meetingsApi
      .chatHistory(meetingId)
      .then((history) => {
        if (!ignore) {
          setMessages(history);
          setTimeout(() => listRef.current?.scrollToEnd({ animated: false }), 100);
        }
      })
      .catch(() => {});

    return () => {
      ignore = true;
    };
  }, [meetingId]);

  // WebSocket connection
  const connectWs = useCallback(() => {
    if (!mountedRef.current) return;

    const wsProtocol = BASE_URL.startsWith("https") ? "wss" : "ws";
    const wsHost = BASE_URL.replace(/^https?:\/\//, "");
    const ws = new WebSocket(
      `${wsProtocol}://${wsHost}/ws/chat?token=${encodeURIComponent(authToken)}`,
    );

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "join", meetingId }));
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);

        if (data.type === "reaction_update") {
          setMessages((prev) =>
            prev.map((m) => (m.id === data.messageId ? { ...m, reactions: data.reactions } : m)),
          );
          return;
        }

        // New message — deduplicate by id
        if (data.id && data.content) {
          setMessages((prev) => {
            if (prev.some((m) => m.id === data.id)) return prev;
            return [...prev, data as ChatMessage];
          });
          setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50);
        }
      } catch {}
    };

    ws.onclose = () => {
      if (mountedRef.current) {
        reconnectTimer.current = setTimeout(connectWs, WS_RECONNECT_DELAY);
      }
    };

    ws.onerror = () => ws.close();

    wsRef.current = ws;
  }, [meetingId, authToken]);

  useEffect(() => {
    mountedRef.current = true;
    connectWs();
    return () => {
      mountedRef.current = false;
      clearTimeout(reconnectTimer.current);
      const ws = wsRef.current;
      if (ws) {
        ws.onclose = null;
        ws.close();
        wsRef.current = null;
      }
    };
  }, [connectWs]);

  // Reconnect on app foreground
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active" && (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN)) {
        connectWs();
      }
    });
    return () => sub.remove();
  }, [connectWs]);

  const handleSend = async () => {
    const text = input.trim();
    if (!text || sending) return;
    setSending(true);
    setInput("");
    // Optimistic: show the message immediately, swap in the server copy (or
    // the websocket echo, whichever lands first) once the POST resolves.
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const optimistic: ChatMessage = {
      id: tempId,
      content: text,
      senderId: user?.id ?? "",
      senderName: user?.name ?? "",
      groupId: "",
      meetingId,
      reactions: [],
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);
    setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50);
    try {
      const created = await meetingsApi.sendChat(meetingId, text);
      setMessages((prev) =>
        prev.some((m) => m.id === created.id)
          ? prev.filter((m) => m.id !== tempId)
          : prev.map((m) => (m.id === tempId ? created : m)),
      );
    } catch {
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
      setInput(text);
    }
    setSending(false);
  };

  const handleReaction = async (messageId: string, emoji: string) => {
    setReactionTarget(null);
    if (messageId.startsWith("temp-")) return;
    try {
      const result = await meetingsApi.toggleReaction(messageId, emoji);
      setMessages((prev) =>
        prev.map((m) => (m.id === messageId ? { ...m, reactions: result.reactions } : m)),
      );
    } catch {}
  };

  const formatTime = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  };

  const isOwnMessage = (msg: ChatMessage) => msg.senderId === user?.id;

  const renderMessage = ({ item }: { item: ChatMessage }) => {
    const own = isOwnMessage(item);
    return (
      <View style={styles.messageWrapper}>
        <Pressable
          onLongPress={() => setReactionTarget(item.id)}
          style={[styles.messageBubble, own ? styles.ownBubble : styles.otherBubble]}
        >
          {!own && (
            <Typography variant="bodySm" weight="semibold" style={styles.senderName}>
              {item.senderName}
            </Typography>
          )}
          <Typography variant="body">{item.content}</Typography>
          <Text style={styles.messageTime}>{formatTime(item.createdAt)}</Text>
        </Pressable>

        {/* Reaction pills */}
        {item.reactions.length > 0 && (
          <View style={[styles.reactionsRow, own && styles.reactionsRowOwn]}>
            {item.reactions.map((r) => (
              <Pressable
                key={r.emoji}
                style={[styles.reactionPill, r.reacted && styles.reactionPillActive]}
                onPress={() => handleReaction(item.id, r.emoji)}
              >
                <Text style={styles.reactionEmoji}>
                  {r.emoji} {r.count}
                </Text>
              </Pressable>
            ))}
          </View>
        )}

        {/* Emoji picker */}
        {reactionTarget === item.id && (
          <View style={[styles.emojiPicker, own && styles.emojiPickerOwn]}>
            {EMOJIS.map((emoji) => (
              <Pressable
                key={emoji}
                style={styles.emojiButton}
                onPress={() => handleReaction(item.id, emoji)}
              >
                <Text style={styles.emojiText}>{emoji}</Text>
              </Pressable>
            ))}
          </View>
        )}
      </View>
    );
  };

  return (
    // Keyboard avoidance is handled by the screen-level KeyboardAvoidingView so
    // the nav header / back bar / tab bar above this panel are accounted for in
    // the offset. A KAV here (nested below those bars) would mis-measure and let
    // the keyboard overlap the input.
    <View style={styles.container}>
      {/* Dismiss reaction picker on tap */}
      <Pressable style={styles.listContainer} onPress={() => setReactionTarget(null)}>
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(m) => m.id}
          renderItem={renderMessage}
          contentContainerStyle={styles.listContent}
          onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
        />
      </Pressable>

      <View style={styles.inputBar}>
        <TextInput
          style={styles.textInput}
          placeholder="Type a message..."
          placeholderTextColor={colors.textTertiary}
          value={input}
          onChangeText={setInput}
          multiline
          maxLength={2000}
          returnKeyType="send"
          onSubmitEditing={handleSend}
          blurOnSubmit
        />
        <Button
          title="Send"
          onPress={handleSend}
          variant="primary"
          size="sm"
          disabled={!input.trim() || sending}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  listContainer: {
    flex: 1,
  },
  listContent: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
  },
  messageWrapper: {
    marginBottom: spacing.md,
  },
  messageBubble: {
    maxWidth: "80%",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.xl,
  },
  ownBubble: {
    alignSelf: "flex-end",
    backgroundColor: colors.accentPurple,
    borderBottomRightRadius: radius.sm,
  },
  otherBubble: {
    alignSelf: "flex-start",
    backgroundColor: colors.bgTertiary,
    borderBottomLeftRadius: radius.sm,
  },
  senderName: {
    color: "rgba(139, 92, 246, 0.9)",
    marginBottom: 2,
  },
  messageTime: {
    fontSize: 11,
    fontFamily: "DMSans_400Regular",
    color: "rgba(255, 255, 255, 0.4)",
    alignSelf: "flex-end",
    marginTop: 2,
  },
  reactionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
    marginTop: 4,
    paddingLeft: spacing.xs,
  },
  reactionsRowOwn: {
    justifyContent: "flex-end",
    paddingLeft: 0,
    paddingRight: spacing.xs,
  },
  reactionPill: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.bgTertiary,
    borderRadius: 12,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderWidth: 1,
    borderColor: "transparent",
  },
  reactionPillActive: {
    borderColor: "rgba(139, 92, 246, 0.5)",
    backgroundColor: "rgba(139, 92, 246, 0.15)",
  },
  reactionEmoji: {
    fontSize: 13,
    color: colors.textPrimary,
  },
  emojiPicker: {
    flexDirection: "row",
    backgroundColor: colors.bgSecondary,
    borderRadius: radius.xl,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    marginTop: spacing.xs,
    alignSelf: "flex-start",
    borderWidth: 1,
    borderColor: colors.borderMedium,
    gap: 2,
  },
  emojiPickerOwn: {
    alignSelf: "flex-end",
  },
  emojiButton: {
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  emojiText: {
    fontSize: 20,
  },
  inputBar: {
    flexDirection: "row",
    alignItems: "flex-end",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
    backgroundColor: colors.bgSecondary,
    gap: spacing.sm,
  },
  textInput: {
    flex: 1,
    backgroundColor: colors.inputBg,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: Platform.OS === "ios" ? spacing.sm : spacing.xs,
    fontSize: 15,
    fontFamily: "DMSans_400Regular",
    color: colors.textPrimary,
    maxHeight: 100,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
  },
});
