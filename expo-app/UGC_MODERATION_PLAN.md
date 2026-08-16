# App Store 1.2 — UGC Moderation Compliance Plan

Resolves Apple **Guideline 1.2 – Safety – User-Generated Content** rejection.
All five precautions below are currently **absent** and must be added.

UGC surfaces in the app: `chat_message.content`, `chat_reaction.emoji`,
`file.name`, `user.name`. Primary surface = chat messages.

Two chat UIs are visible inside the iOS app:
1. Native `expo-app/components/meeting/ChatPanel.tsx` (meeting-detail screen) — **Phase 1 target** (easiest to demo).
2. Web `components/chat/MeetChatPanel.tsx` shown inside the in-meeting WebView — **Phase 2**.

---

## Apple's 5 requirements → implementation

| # | Requirement | Plan | Phase |
|---|---|---|---|
| 1 | EULA before register/login, no-tolerance language | Native Terms screen + required checkbox on register & login | 1 |
| 2 | Filter objectionable content | Server-side wordlist filter on chat create | 1 |
| 3 | Flag/report content | `content_report` table + API + per-message "Report" action | 1 |
| 4 | Block abusive users (instant feed removal + notify dev) | `user_block` table + API + per-message "Block" action; exclude blocked senders from history/WS; auto-create admin report + email | 1 |
| 5 | Act on reports within 24h (remove content, eject user) | Admin "Reports" view → delete message + ban user (`user.banned`) | 1 (minimal) / 2 (polish) |

Screen recording for resubmission must show **#1, #3, #4** on a physical iOS device.

---

## Backend (web app / shared)

### Schema — `db/schema.ts` (migration `0009`)

```ts
// New: content reports
export const contentReport = pgTable("content_report", {
  id: text("id").primaryKey(),                         // nanoid
  reporterId: text("reporter_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  messageId: text("message_id").references(() => chatMessage.id, { onDelete: "cascade" }), // nullable for future content types
  reportedUserId: text("reported_user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  reason: text("reason"),                              // optional category/free text
  source: text("source").notNull().default("report"), // "report" | "block"
  status: text("status").notNull().default("pending"),// "pending" | "actioned" | "dismissed"
  createdAt: timestamp("created_at").notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at"),
}, (t) => [index("content_report_status_idx").on(t.status), index("content_report_message_idx").on(t.messageId)]);

// New: user blocks
export const userBlock = pgTable("user_block", {
  id: text("id").primaryKey(),
  blockerId: text("blocker_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  blockedUserId: text("blocked_user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("user_block_pair_idx").on(t.blockerId, t.blockedUserId), index("user_block_blocker_idx").on(t.blockerId)]);

// Optional: record EULA acceptance on user
//   termsAcceptedAt: timestamp("terms_accepted_at"),
```

Generate with `bun run db:generate`; it auto-applies on app startup (migration runner is already folded into deploy).

### Content filter — `lib/content-filter.ts` (new)
- Wordlist-based `containsObjectionable(text): boolean` + `assertClean(text)`.
- Use the `bad-words` package or a bundled/extendable list (kept server-side so it updates without an app release).
- Apply in **every** chat write path:
  - `app/api/mobile/meetings/[meetingId]/chat/route.ts` POST (mobile)
  - the web send path / WS message handler (`/ws/chat`)
- On hit → reject `400 { error: "Message violates our community guidelines" }`. (Reject, not mask — clearer audit trail.)
- Stretch: also filter `file.name` on upload and `user.name` on register/update.

### Report API — `app/api/mobile/chat/report/route.ts` (new)
- `POST { messageId }` → look up message, insert `content_report` (reporterId = session user, reportedUserId = message.senderId, source "report"). Idempotent per (reporter, message). Returns `{ ok: true }`.

### Block API — `app/api/mobile/users/block/route.ts` (new)
- `POST { userId }` → upsert `user_block(blockerId = me, blockedUserId = userId)`.
  - **Notify developer**: insert a `content_report` row with `source: "block"` (surfaces in admin) **and** send an email to the dev address if email is configured.
  - Returns `{ ok: true }`.
- `DELETE { userId }` → remove block (for the unblock/settings UI; optional Phase 1).

### Block enforcement (instant feed removal)
- **History GET** (`.../chat`): add `and(... , notInArray(chatMessage.senderId, blockedIdsSubquery))` where the subquery = `select blockedUserId from user_block where blockerId = me`.
- **WebSocket broadcast** (`/ws/chat`): when fanning a new message to each connected client, skip clients who have blocked the sender (load each client's block set on join; update on block).
- Reactions from blocked users: filter out in history mapping (minor; can defer).

### Admin / 24h action (`components/manage/…`, web)
- Add a **Reports** tab/table: list `content_report` where `status = pending`, showing message content, reporter, reported user, timestamp.
- Row actions: **Delete message** (delete `chat_message`), **Ban user** (better-auth admin `setBanned` → `user.banned = true`; existing `UsersTable` already bans). Mark report `actioned` + `resolvedAt`.
- This is the mechanism that lets you act within 24h. Minimal version = a read-only list + the two existing actions.

---

## Mobile (expo-app)

### EULA (requirement #1)
- **New native screen** `expo-app/app/(legal)/terms.tsx` (or a modal): scrollable EULA text, fully in-app (no web link). Reachable from auth screens and ideally a Settings/About link.
- **`app/(auth)/register.tsx`**: add a checkbox row above "Create Account":
  - `☐ I agree to the Terms of Use & EULA` with the bolded portion tappable → opens the Terms screen.
  - Gate the button: `disabled={... || !agreed}`. (Already disabled until fields filled; add `!agreed`.)
- **`app/(auth)/login.tsx`**: same checkbox (rejection text says "before registering **or logging in**"), gating "Sign In".
- Optional: on first successful register, POST acceptance so `user.termsAcceptedAt` is set.
- New small `Checkbox` UI primitive under `components/ui/` (none exists yet).

### Report + Block (requirements #3, #4) — `components/meeting/ChatPanel.tsx`
- The bubble already has `onLongPress` → reaction picker. Extend that affordance: on long-press of **another user's** message, show an action sheet / inline menu with:
  - **React** (existing emojis)
  - **Report message**
  - **Block {senderName}**
- **Report**: `meetingsApi.reportMessage(messageId)` → toast "Reported. Our team reviews within 24 hours."
- **Block**: `meetingsApi.blockUser(senderId)` → **instantly** remove all messages from that sender from local `messages` state, toast "Blocked", and they won't return on refetch (server excludes them).
- Own messages: no report/block (only the existing reaction/none).
- Add API client methods in `expo-app/lib/api.ts` (`reportMessage`, `blockUser`, `unblockUser`).

### (Optional) Blocked-users management
- A Settings entry listing blocked users with Unblock. Not required by Apple for approval; nice-to-have.

---

## Out of scope for Phase 1 (Phase 2)
- Web in-meeting chat (`MeetChatPanel`) report/block parity.
- Filtering file names / display names.
- Polished admin reports dashboard, email templates, unblock UI.

---

## EULA copy (drop-in, no-tolerance language)

> **Terms of Use & End User License Agreement**
>
> By creating an account or signing in, you agree to these Terms.
>
> **Zero tolerance for objectionable content and abusive behavior.** Concerto
> has no tolerance for objectionable, abusive, harassing, hateful, or otherwise
> inappropriate content or behavior. You agree not to post, share, or transmit
> any content that is unlawful, threatening, harassing, defamatory, obscene, or
> objectionable, and not to harass, bully, or abuse other users.
>
> **Moderation.** Content is filtered, and users may report objectionable
> content or block abusive users. Reported content and reported users are
> reviewed, and we will remove offending content and may suspend or terminate
> the accounts of users who violate these Terms, typically within 24 hours of a
> report.
>
> **Termination.** We may remove content and suspend or permanently ban any
> account that violates these Terms, at our sole discretion and without notice.
>
> You may also review Apple's standard EULA. Continued use constitutes
> acceptance of these Terms.

(Adjust the company/legal specifics; this satisfies Apple's required no-tolerance + action language.)

---

## Build & resubmission
1. Implement Phase 1 (backend + mobile). Backend can deploy independently (dokploy); mobile needs a **new native build** (new screen + checkbox; no new native modules, so it's a JS-level change but still ship a fresh build).
2. New EAS build → release (Android APK via existing pipeline; iOS build + `eas submit` for App Store).
3. Record on a **physical iOS device**: EULA before login → report a message → block a user.
4. Add a note describing the recording in **App Store Connect → App Review Information → Notes**, and reply to the reviewer referencing it.

---

## Effort / sequencing
1. Schema + migration (`content_report`, `user_block`) — small.
2. Content filter + wire into chat POST/WS — small.
3. Report + Block API routes + block enforcement in history/WS — medium.
4. Mobile: Checkbox primitive, Terms screen, register/login gating — medium.
5. Mobile: report/block in ChatPanel + api.ts methods — medium.
6. Admin Reports list + actions — small/medium.
7. Build + record + resubmit.
