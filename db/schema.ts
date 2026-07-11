import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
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
    scheduledStart: timestamp("scheduled_start"),
    scheduledDurationMinutes: integer("scheduled_duration_minutes"),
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
    check(
      "meeting_scheduled_duration_minutes_check",
      sql`${table.scheduledDurationMinutes} is null or (${table.scheduledDurationMinutes} > 0 and ${table.scheduledDurationMinutes} <= 1440)`,
    ),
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
    groupId: text("group_id")
      .notNull()
      .references(() => group.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    // mobility | transnational_meeting | workshop | rehearsal | local_workshop | concert | milestone | preparation | other
    type: text("type").notNull().default("other"),
    location: text("location"),
    externalLink: text("external_link"),
    meetingId: text("meeting_id").references(() => meeting.id, { onDelete: "set null" }),
    // UTC instant of the FIRST occurrence start
    startAt: timestamp("start_at").notNull(),
    // Length of every occurrence, in minutes. Informational only for plain
    // events; the feed's derived `end` = start + durationMinutes.
    durationMinutes: integer("duration_minutes").notNull().default(60),
    // Preset color key — see the allowed-set validation in calendar-service.ts.
    color: text("color").notNull().default("violet"),
    // IANA zone
    timezone: text("timezone").notNull(),
    // RRULE string, no DTSTART inside — DTSTART is derived from startAt+timezone
    rrule: text("rrule"),
    createdById: text("created_by_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("calendar_event_group_idx").on(table.groupId),
    check(
      "calendar_event_duration_minutes_check",
      sql`${table.durationMinutes} >= 15 and ${table.durationMinutes} <= 1440`,
    ),
  ],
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
    newDurationMinutes: integer("new_duration_minutes"),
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
    check(
      "calendar_event_exception_new_duration_minutes_check",
      sql`${table.newDurationMinutes} is null or (${table.newDurationMinutes} >= 15 and ${table.newDurationMinutes} <= 1440)`,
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

// Meeting audio recordings (client-side chunked capture, uploaded then remuxed
// server-side — see ticket13_14_audio_recorder_plan.md). The row is created
// before the R2 object exists, so `id` is a plain nanoid, not the R2 key.
export const audio = pgTable(
  "audio",
  {
    id: text("id").primaryKey(), // nanoid
    groupId: text("group_id")
      .notNull()
      .references(() => group.id, { onDelete: "cascade" }),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meeting.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    startedById: text("started_by_id").references(() => user.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at").notNull(),
    endedAt: timestamp("ended_at"),
    finalizedAt: timestamp("finalized_at"),
    durationSec: integer("duration_sec"),
    fileSize: integer("file_size"),
    r2Key: text("r2_key"),
    mimeType: text("mime_type"),
    // 'recording' | 'processing' | 'ready' | 'failed'
    status: text("status").notNull().default("recording"),
    // A partial clip is ready+partial=true; a clean manual stop is never partial.
    partial: boolean("partial").notNull().default(false),
    failureReason: text("failure_reason"),
    uploadId: text("upload_id"), // tus upload id
    recorderSessionId: text("recorder_session_id"), // nonce per recorder session
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("audio_group_created_idx").on(table.groupId, table.createdAt),
    index("audio_meeting_status_idx").on(table.meetingId, table.status),
    // One active recording per meeting, enforced by the DB — start is atomic.
    // Scoped to status='recording' only (not 'processing'): a recording that
    // is already finalizing must not block the next one from starting
    // immediately, and the finalize engine's first-chunk-failure
    // auto-restart also needs to start a fresh recording while the previous
    // attempt is still processing.
    uniqueIndex("audio_meeting_active_uq")
      .on(table.meetingId)
      .where(sql`${table.status} = 'recording'`),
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

// Persistent operational error sink (see lib/observability.ts's `captureError`).
// Deliberately carries NO foreign keys: incident history must survive
// deletion of the group/meeting/audio/user row it happened to reference — a
// deleted meeting shouldn't silently erase the evidence that its recording
// pipeline was failing. Rows are aggregated into 10-minute buckets per
// fingerprint (source+event+errorClass+errorCode, see the unique index
// below) rather than one row per occurrence, to keep an error storm from
// becoming its own incident.
export const operationalError = pgTable(
  "operational_error",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    bucketStart: timestamp("bucket_start", { withTimezone: true }).notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    severity: text("severity").notNull(), // 'warning' | 'error' | 'fatal'
    source: text("source").notNull(), // e.g. "recording-service", "server.mjs", "route:recording/start"
    event: text("event").notNull(), // fixed event name, e.g. "recording.finalize_failed" — never an id/message
    fingerprint: text("fingerprint").notNull(), // sha256(source+event+errorClass+errorCode)
    errorClass: text("error_class"),
    errorCode: text("error_code"),
    message: text("message").notNull(), // capped at 2KB
    stack: text("stack"), // capped at 8KB
    groupId: text("group_id"),
    meetingId: text("meeting_id"),
    audioId: text("audio_id"),
    userId: text("user_id"),
    requestId: text("request_id"),
    context: jsonb("context").notNull().default({}), // capped at 8KB, secrets stripped
    occurrenceCount: bigint("occurrence_count", { mode: "number" }).notNull().default(1),
    release: text("release"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
  },
  (table) => [
    // One row per fingerprint per 10-minute bucket — this is the aggregation key.
    uniqueIndex("operational_error_fingerprint_bucket_uq").on(table.fingerprint, table.bucketStart),
    // The admin Monitoring page's primary query: newest unresolved buckets first.
    index("operational_error_unresolved_idx")
      .on(table.lastSeenAt.desc())
      .where(sql`${table.resolvedAt} is null`),
    index("operational_error_source_event_idx").on(
      table.source,
      table.event,
      table.lastSeenAt.desc(),
    ),
    index("operational_error_audio_idx").on(table.audioId, table.lastSeenAt.desc()),
    check(
      "operational_error_severity_check",
      sql`${table.severity} in ('warning','error','fatal')`,
    ),
  ],
);

// Singleton-per-subsystem heartbeat row (e.g. subsystem='recording-sweep'),
// upserted by long-running background loops so app/api/health/route.ts can
// detect "the process is up but the sweep loop died/never started" — a
// failure mode a plain HTTP 200 from Next can't see on its own.
export const subsystemHeartbeat = pgTable("subsystem_heartbeat", {
  subsystem: text("subsystem").primaryKey(),
  processStartedAt: timestamp("process_started_at", { withTimezone: true }).notNull(),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  lastDurationMs: integer("last_duration_ms"),
  lastErrorId: bigint("last_error_id", { mode: "number" }),
});
