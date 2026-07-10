/**
 * Seeds DE (German), UA (Ukrainian), and PL (Polish) translations for the
 * dashboard Audio tab UI strings: audio.*, plus the related nav label
 * common.navigation.audio.
 *
 * Idempotent: only inserts (languageCode, key) pairs that don't already
 * exist. Never overwrites an existing translation row. Safe to re-run
 * (including against prod later) — a second run inserts 0 rows.
 *
 * Languages not present in the `language` table are skipped gracefully
 * (translation.languageCode has an FK to language.code).
 *
 * Run with: bun --env-file=.env.local run db/seed-audio-translations.ts
 */
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/db";
import { language as languageTable, translation as translationTable } from "@/db/schema";

// German (de)
const de: Record<string, string> = {
  "common.navigation.audio": "Audio",
  "audio.loadingMessage": "Audioaufnahmen werden geladen...",
  "audio.loadFailed": "Audioaufnahmen konnten nicht geladen werden",
  "audio.retry": "Erneut versuchen",
  "audio.emptyTitle": "Noch keine Audioaufnahmen",
  "audio.emptySubtitle": "Während Meetings aufgenommenes Audio erscheint hier.",
  "audio.playTitle": "Aufnahme abspielen",
  "audio.playFailed": "Aufnahme konnte nicht abgespielt werden",
  "audio.closePlayer": "Player schließen",
  "audio.englishCaptions": "Englische Untertitel",
  "audio.download": "Herunterladen",
  "audio.downloadTitle": "Aufnahme herunterladen",
  "audio.downloadFailed": "Aufnahme konnte nicht heruntergeladen werden",
  "audio.delete": "Löschen",
  "audio.deleteTitle": "Aufnahme löschen",
  "audio.deleteSuccess": "Aufnahme gelöscht",
  "audio.delete.confirmTitle": "Aufnahme löschen",
  "audio.delete.confirmMessage":
    'Möchten Sie „{name}" wirklich löschen? Diese Aktion kann nicht rückgängig gemacht werden.',
  "audio.delete.failed": "Aufnahme konnte nicht gelöscht werden",
  "audio.status.recording": "Aufnahme läuft…",
  "audio.status.processing": "Wird verarbeitet…",
  "audio.status.failed": "Fehlgeschlagen",
  "audio.partialLabel": "Teilweise",
  "audio.startedBy": "Gestartet von {name}",
  "audio.startedByUnknown": "—",
  "audio.unknownMeeting": "—",
  "audio.playbackUnsupportedHint":
    "Wiedergabe wird in diesem Browser nicht unterstützt — zum Anhören herunterladen.",
  "sidebar.audio": "Audio",
  "audio.meeting.record": "Aufnehmen",
  "audio.meeting.recordTitle": "Audioaufnahme starten",
  "audio.meeting.stopTitle": "Audioaufnahme stoppen",
  "audio.meeting.starting": "Wird gestartet…",
  "audio.meeting.stopping": "Wird gestoppt…",
  "audio.meeting.indicatorStartedBy": "Aufnahme läuft · gestartet von {name}",
  "audio.meeting.indicatorUnknown": "Aufnahme läuft",
  "audio.meeting.startedToast": "{name} hat die Audioaufnahme gestartet",
  "audio.meeting.stoppedToast": "Audioaufnahme beendet",
  "audio.meeting.partialStoppedToast":
    "Die Aufnahme wurde unerwartet beendet — ein Teilausschnitt wurde gespeichert",
  "audio.meeting.warningParticipantSilent": "{name} scheint in der Aufnahme stumm zu sein",
  "audio.meeting.warningParticipantSilentUnknown":
    "Ein Teilnehmer scheint in der Aufnahme stumm zu sein",
  "audio.meeting.warningMixSilent": "Die Aufnahme empfängt keinen Ton",
  "audio.meeting.warningContextSuspended":
    "Die Audioaufnahme wurde vom Browser pausiert — klicken Sie irgendwohin, um sie fortzusetzen",
};

// Ukrainian (ua)
const ua: Record<string, string> = {
  "common.navigation.audio": "Аудіо",
  "audio.loadingMessage": "Завантаження аудіозаписів...",
  "audio.loadFailed": "Не вдалося завантажити аудіозаписи",
  "audio.retry": "Повторити спробу",
  "audio.emptyTitle": "Ще немає аудіозаписів",
  "audio.emptySubtitle": "Аудіо, записане під час зустрічей, з'явиться тут.",
  "audio.playTitle": "Відтворити запис",
  "audio.playFailed": "Не вдалося відтворити запис",
  "audio.closePlayer": "Закрити плеєр",
  "audio.englishCaptions": "Англійські субтитри",
  "audio.download": "Завантажити",
  "audio.downloadTitle": "Завантажити запис",
  "audio.downloadFailed": "Не вдалося завантажити запис",
  "audio.delete": "Видалити",
  "audio.deleteTitle": "Видалити запис",
  "audio.deleteSuccess": "Запис видалено",
  "audio.delete.confirmTitle": "Видалити запис",
  "audio.delete.confirmMessage":
    "Ви впевнені, що хочете видалити «{name}»? Цю дію неможливо скасувати.",
  "audio.delete.failed": "Не вдалося видалити запис",
  "audio.status.recording": "Запис…",
  "audio.status.processing": "Обробка…",
  "audio.status.failed": "Помилка",
  "audio.partialLabel": "Частковий",
  "audio.startedBy": "Розпочав(-ла) {name}",
  "audio.startedByUnknown": "—",
  "audio.unknownMeeting": "—",
  "audio.playbackUnsupportedHint":
    "Відтворення не підтримується в цьому браузері — завантажте файл, щоб прослухати.",
  "sidebar.audio": "Аудіо",
  "audio.meeting.record": "Записати",
  "audio.meeting.recordTitle": "Почати запис аудіо",
  "audio.meeting.stopTitle": "Зупинити запис аудіо",
  "audio.meeting.starting": "Запускається…",
  "audio.meeting.stopping": "Зупиняється…",
  "audio.meeting.indicatorStartedBy": "Запис · розпочав(-ла) {name}",
  "audio.meeting.indicatorUnknown": "Запис триває",
  "audio.meeting.startedToast": "{name} розпочав(-ла) запис аудіо",
  "audio.meeting.stoppedToast": "Аудіозапис зупинено",
  "audio.meeting.partialStoppedToast": "Запис несподівано зупинився — частковий запис збережено",
  "audio.meeting.warningParticipantSilent": "{name}, здається, мовчить у записі",
  "audio.meeting.warningParticipantSilentUnknown": "Здається, один з учасників мовчить у записі",
  "audio.meeting.warningMixSilent": "Запис не отримує звук",
  "audio.meeting.warningContextSuspended":
    "Браузер призупинив запис аудіо — клацніть будь-де, щоб відновити",
};

// Polish (pl)
const pl: Record<string, string> = {
  "common.navigation.audio": "Audio",
  "audio.loadingMessage": "Ładowanie nagrań audio...",
  "audio.loadFailed": "Nie udało się załadować nagrań audio",
  "audio.retry": "Spróbuj ponownie",
  "audio.emptyTitle": "Brak nagrań audio",
  "audio.emptySubtitle": "Dźwięk nagrany podczas spotkań pojawi się tutaj.",
  "audio.playTitle": "Odtwórz nagranie",
  "audio.playFailed": "Nie udało się odtworzyć nagrania",
  "audio.closePlayer": "Zamknij odtwarzacz",
  "audio.englishCaptions": "Angielskie napisy",
  "audio.download": "Pobierz",
  "audio.downloadTitle": "Pobierz nagranie",
  "audio.downloadFailed": "Nie udało się pobrać nagrania",
  "audio.delete": "Usuń",
  "audio.deleteTitle": "Usuń nagranie",
  "audio.deleteSuccess": "Nagranie usunięte",
  "audio.delete.confirmTitle": "Usuń nagranie",
  "audio.delete.confirmMessage":
    'Czy na pewno chcesz usunąć „{name}"? Tej czynności nie można cofnąć.',
  "audio.delete.failed": "Nie udało się usunąć nagrania",
  "audio.status.recording": "Nagrywanie…",
  "audio.status.processing": "Przetwarzanie…",
  "audio.status.failed": "Niepowodzenie",
  "audio.partialLabel": "Częściowe",
  "audio.startedBy": "Rozpoczęte przez {name}",
  "audio.startedByUnknown": "—",
  "audio.unknownMeeting": "—",
  "audio.playbackUnsupportedHint":
    "Odtwarzanie nie jest obsługiwane w tej przeglądarce — pobierz plik, aby odsłuchać.",
  "sidebar.audio": "Audio",
  "audio.meeting.record": "Nagrywaj",
  "audio.meeting.recordTitle": "Rozpocznij nagrywanie audio",
  "audio.meeting.stopTitle": "Zatrzymaj nagrywanie audio",
  "audio.meeting.starting": "Uruchamianie…",
  "audio.meeting.stopping": "Zatrzymywanie…",
  "audio.meeting.indicatorStartedBy": "Nagrywanie · rozpoczęte przez {name}",
  "audio.meeting.indicatorUnknown": "Nagrywanie",
  "audio.meeting.startedToast": "{name} rozpoczął(-ęła) nagrywanie audio",
  "audio.meeting.stoppedToast": "Nagrywanie audio zatrzymane",
  "audio.meeting.partialStoppedToast":
    "Nagrywanie zostało nieoczekiwanie przerwane — zapisano nagranie częściowe",
  "audio.meeting.warningParticipantSilent": "{name} wydaje się być wyciszony(-a) w nagraniu",
  "audio.meeting.warningParticipantSilentUnknown":
    "Wygląda na to, że jeden z uczestników jest wyciszony w nagraniu",
  "audio.meeting.warningMixSilent": "Nagranie nie odbiera żadnego dźwięku",
  "audio.meeting.warningContextSuspended":
    "Przeglądarka wstrzymała nagrywanie audio — kliknij gdziekolwiek, aby wznowić",
};

const translationsByLanguage: Record<string, Record<string, string>> = { de, ua, pl };

async function main() {
  const existingLanguageRows = await db.select({ code: languageTable.code }).from(languageTable);
  const existingLanguageCodes = new Set(existingLanguageRows.map((r) => r.code));

  for (const [languageCode, translations] of Object.entries(translationsByLanguage)) {
    if (!existingLanguageCodes.has(languageCode)) {
      console.log(`${languageCode}: skipped (language not found in DB)`);
      continue;
    }

    const existingRows = await db
      .select({ key: translationTable.key })
      .from(translationTable)
      .where(eq(translationTable.languageCode, languageCode));
    const existingKeys = new Set(existingRows.map((r) => r.key));

    const rows = Object.entries(translations)
      .filter(([key]) => !existingKeys.has(key))
      .map(([key, value]) => ({
        id: nanoid(),
        languageCode,
        key,
        value,
      }));

    if (rows.length > 0) {
      await db.insert(translationTable).values(rows).onConflictDoNothing();
    }

    console.log(`${languageCode}: inserted ${rows.length} translation(s)`);
  }

  console.log("audio translation seed complete");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
