import {
  type AnyPgColumn,
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  role: text("role").default("student"),
  banned: boolean("banned").default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires"),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  impersonatedBy: text("impersonated_by"),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const group = pgTable("group", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  // The single onboarding group every user is auto-joined to; read-only for non-admins.
  isDefault: boolean("is_default").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const groupMember = pgTable(
  "group_member",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id")
      .notNull()
      .references(() => group.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("student"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("group_member_group_idx").on(table.groupId),
    index("group_member_user_idx").on(table.userId),
  ],
);

export const folder = pgTable(
  "folder",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    groupId: text("group_id")
      .notNull()
      .references(() => group.id, { onDelete: "cascade" }),
    parentId: text("parent_id"),
    meetingId: text("meeting_id").references(() => meeting.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("folder_group_parent_idx").on(table.groupId, table.parentId),
    index("folder_meeting_idx").on(table.meetingId),
  ],
);

export const meeting = pgTable(
  "meeting",
  {
    id: text("id").primaryKey(), // nanoid
    name: text("name").notNull(),
    groupId: text("group_id")
      .notNull()
      .references(() => group.id, { onDelete: "cascade" }),
    rtkMeetingId: text("rtk_meeting_id"),
    requiresApproval: boolean("requires_approval").notNull().default(false),
    // 'link' | 'signed_in' | 'assigned'
    accessPolicy: text("access_policy").notNull().default("signed_in"),
    // 'after_host' | 'at_start' | 'anytime'
    entryPolicy: text("entry_policy").notNull().default("after_host"),
    scheduledStart: timestamp("scheduled_start"),
    scheduledEnd: timestamp("scheduled_end"),
    scheduleTimezone: text("schedule_timezone"),
    // Links a meeting to its group-namespace folder under Repertoires/<meeting
    // name>, created lazily on first file/folder operation from the meeting
    // files tab. Meeting deletion leaves the folder (and its files) in place
    // — ON DELETE SET NULL, not cascade — since they're group files now.
    filesFolderId: text("files_folder_id").references((): AnyPgColumn => folder.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("meeting_group_idx").on(table.groupId),
    index("meeting_files_folder_idx").on(table.filesFolderId),
  ],
);

export const meetingSession = pgTable(
  "meeting_session",
  {
    id: text("id").primaryKey(), // RTK meeting ID
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meeting.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("meeting_session_meeting_idx").on(table.meetingId)],
);

export const meetingParticipant = pgTable(
  "meeting_participant",
  {
    id: text("id").primaryKey(),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meeting.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [uniqueIndex("meeting_participant_meeting_user_uq").on(table.meetingId, table.userId)],
);

export const calendarEvent = pgTable(
  "calendar_event",
  {
    id: text("id").primaryKey(),
    // null = general platform-wide event
    groupId: text("group_id").references(() => group.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    // mobility | transnational_meeting | workshop | rehearsal | local_workshop | concert | milestone | preparation | other
    type: text("type").notNull().default("other"),
    location: text("location"),
    externalLink: text("external_link"),
    meetingId: text("meeting_id").references(() => meeting.id, { onDelete: "set null" }),
    isAllDay: boolean("is_all_day").notNull().default(false),
    // UTC instant of the FIRST occurrence start
    startAt: timestamp("start_at").notNull(),
    // UTC instant of the FIRST occurrence end (>= startAt, multi-day allowed)
    endAt: timestamp("end_at").notNull(),
    // IANA zone
    timezone: text("timezone").notNull(),
    // RRULE string, no DTSTART inside — DTSTART is derived from startAt+timezone
    rrule: text("rrule"),
    createdById: text("created_by_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [index("calendar_event_group_idx").on(table.groupId)],
);

export const calendarEventException = pgTable(
  "calendar_event_exception",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => calendarEvent.id, { onDelete: "cascade" }),
    // UTC start of the ORIGINAL occurrence being overridden
    occurrenceStart: timestamp("occurrence_start").notNull(),
    isCancelled: boolean("is_cancelled").notNull().default(false),
    newStartAt: timestamp("new_start_at"),
    newEndAt: timestamp("new_end_at"),
    newTitle: text("new_title"),
    newDescription: text("new_description"),
    newLocation: text("new_location"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("calendar_event_exception_event_occurrence_uq").on(
      table.eventId,
      table.occurrenceStart,
    ),
  ],
);

export const chatMessage = pgTable(
  "chat_message",
  {
    id: text("id").primaryKey(),
    content: text("content").notNull(),
    senderId: text("sender_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    senderName: text("sender_name").notNull(),
    groupId: text("group_id")
      .notNull()
      .references(() => group.id, { onDelete: "cascade" }),
    meetingId: text("meeting_id").references(() => meeting.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("chat_message_group_created_idx").on(table.groupId, table.createdAt),
    index("chat_message_meeting_created_idx").on(table.meetingId, table.createdAt),
  ],
);

export const chatReaction = pgTable(
  "chat_reaction",
  {
    id: text("id").primaryKey(),
    messageId: text("message_id")
      .notNull()
      .references(() => chatMessage.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    userName: text("user_name").notNull(),
    emoji: text("emoji").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("chat_reaction_message_idx").on(table.messageId)],
);

export const file = pgTable(
  "file",
  {
    id: text("id").primaryKey(), // path-based: groupId/[folderId/]filename or meetings/meetingId/[folderId/]filename
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    groupId: text("group_id")
      .notNull()
      .references(() => group.id, { onDelete: "cascade" }),
    folderId: text("folder_id").references(() => folder.id, { onDelete: "set null" }),
    meetingId: text("meeting_id").references(() => meeting.id, { onDelete: "cascade" }),
    uploadedById: text("uploaded_by_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("file_group_folder_idx").on(table.groupId, table.folderId),
    index("file_meeting_idx").on(table.meetingId),
  ],
);

// App-wide UI languages. Fully dynamic: admins can add any code at runtime.
export const language = pgTable("language", {
  code: text("code").primaryKey(), // "eng", "pl", … arbitrary
  label: text("label").notNull(),
  isDefault: boolean("is_default").notNull().default(false),
  enabled: boolean("enabled").notNull().default(true),
  rtl: boolean("rtl").notNull().default(false), // drives <html dir="rtl">
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Per-language overrides of the default (English) translation keys.
// Missing keys fall back to defaultTranslations in lib/translations.ts.
export const translation = pgTable(
  "translation",
  {
    id: text("id").primaryKey(), // nanoid
    languageCode: text("language_code")
      .notNull()
      .references(() => language.code, { onDelete: "cascade" }),
    key: text("key").notNull(), // "sidebar.myFiles"
    value: text("value").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("translation_lang_idx").on(table.languageCode),
    uniqueIndex("translation_lang_key_uq").on(table.languageCode, table.key),
  ],
);
