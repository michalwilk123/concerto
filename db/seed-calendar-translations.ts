/**
 * Seeds DE (German), UA (Ukrainian), and PL (Polish) translations for the
 * calendar-effort UI strings: calendar.*, room.waitingForStart.*,
 * room.countdown.*, createMeeting.*, plus a handful of related keys
 * (repertoires nav, meetings table/edit labels).
 *
 * Idempotent: only inserts (languageCode, key) pairs that don't already
 * exist. Never overwrites an existing translation row. Safe to re-run
 * (including against prod later) — a second run inserts 0 rows.
 *
 * Languages not present in the `language` table are skipped gracefully
 * (translation.languageCode has an FK to language.code).
 *
 * Run with: bun --env-file=.env.local run db/seed-calendar-translations.ts
 */
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/db";
import { language as languageTable, translation as translationTable } from "@/db/schema";

// German (de)
const de: Record<string, string> = {
  "breadcrumbs.repertoires": "Repertoires",
  "calendar.createButton": "Neues Ereignis",
  "calendar.dayCreate": "Ereignis am {date} erstellen",
  "calendar.delete.confirmMessage":
    "Möchten Sie dieses Ereignis wirklich löschen? Diese Aktion kann nicht rückgängig gemacht werden.",
  "calendar.delete.confirmTitle": "Ereignis löschen",
  "calendar.delete.failed": "Ereignis konnte nicht gelöscht werden",
  "calendar.detail.close": "Schließen",
  "calendar.detail.date": "Datum",
  "calendar.detail.delete": "Löschen",
  "calendar.detail.description": "Beschreibung",
  "calendar.detail.duration": "Dauer",
  "calendar.detail.edit": "Bearbeiten",
  "calendar.detail.join": "Meeting beitreten",
  "calendar.detail.link": "Link",
  "calendar.detail.linkedMeeting": "Verknüpftes Meeting",
  "calendar.detail.linkedMeetingYes": "Dieses Ereignis hat ein verknüpftes Meeting",
  "calendar.detail.recurrence": "Wiederholung",
  "calendar.detail.repeatsWeekly": "Wiederholt sich wöchentlich",
  "calendar.form.addDescription": "Beschreibung hinzufügen",
  "calendar.form.cancel": "Abbrechen",
  "calendar.form.color.amber": "Bernstein",
  "calendar.form.color.blue": "Blau",
  "calendar.form.color.green": "Grün",
  "calendar.form.color.orange": "Orange",
  "calendar.form.color.rose": "Rosé",
  "calendar.form.color.sky": "Himmelblau",
  "calendar.form.color.teal": "Türkis",
  "calendar.form.color.violet": "Violett",
  "calendar.form.colorLabel": "Farbe",
  "calendar.form.createTitle": "Neues Ereignis",
  "calendar.form.customRecurrenceNote": "(individuelles Wiederholungsmuster beibehalten)",
  "calendar.form.dateLabel": "Datum & Uhrzeit",
  "calendar.form.descriptionLabel": "Beschreibung",
  "calendar.form.durationHelpContent":
    "Wie lange das Ereignis dauert. Bei einem verknüpften Meeting dient dies nur zur Information — der eigene Zeitplan des Meetings bestimmt, wann es betreten werden kann.",
  "calendar.form.durationHelpLabel": "Über die Dauer",
  "calendar.form.durationLabel": "Dauer",
  "calendar.form.editTitle": "Ereignis bearbeiten",
  "calendar.form.error.generic": "Ereignis konnte nicht gespeichert werden",
  "calendar.form.error.titleRequired": "Titel ist erforderlich",
  "calendar.form.lastDateHelpContent":
    "Der letzte Tag, an dem sich dieses Ereignis wiederholt. Muss ein {day} sein. Leer lassen, um es unbegrenzt zu wiederholen.",
  "calendar.form.lastDateHelpLabel": "Über das letzte Datum",
  "calendar.form.lastDateLabel": "Letztes Datum",
  "calendar.form.meetingLabel": "Verknüpftes Meeting",
  "calendar.form.meetingNone": "Kein verknüpftes Meeting",
  "calendar.form.repeatsHelpContent":
    "Ein wöchentliches Ereignis wiederholt sich jede Woche am selben Wochentag wie sein Startdatum.",
  "calendar.form.repeatsHelpLabel": "Über die Wiederholung",
  "calendar.form.repeatsLabel": "Wiederholung",
  "calendar.form.repeatsWeeklyOn": "Wiederholt sich wöchentlich am {day}",
  "calendar.form.save": "Speichern",
  "calendar.form.saving": "Wird gespeichert...",
  "calendar.form.scopeNotice":
    "Bei einem einzelnen Termin können nur Titel, Beschreibung und Uhrzeit geändert werden.",
  "calendar.form.titleLabel": "Titel",
  "calendar.form.titlePlaceholder": "z. B. Probe",
  "calendar.help.content":
    "Bewegen Sie die Maus über ein Ereignis für Details, klicken Sie darauf, um es zu öffnen. Klicken Sie auf einen leeren Tag, um ein Ereignis zu erstellen. Farben gelten pro Ereignis.",
  "calendar.help.label": "Über den Kalender",
  "calendar.hover.repeatsWeekly": "Wiederholt sich wöchentlich",
  "calendar.loadFailed": "Kalender konnte nicht geladen werden",
  "calendar.nav.current": "Aktuell",
  "calendar.nav.next": "Weiter",
  "calendar.nav.previous": "Zurück",
  "calendar.navLabel": "Kalender",
  "calendar.scope.all": "Alle Ereignisse",
  "calendar.scope.cancel": "Abbrechen",
  "calendar.scope.following": "Dieses und folgende Ereignisse",
  "calendar.scope.this": "Dieses Ereignis",
  "calendar.scope.title": "Wiederkehrendes Ereignis bearbeiten",
  "calendar.scope.titleDelete": "Wiederkehrendes Ereignis löschen",
  "calendar.source.meeting": "Meeting",
  "calendar.title": "Kalender",
  "calendar.weekdayHeaderCreate": "Wöchentliches Ereignis am {day} erstellen",
  "sidebar.group": "Gruppe",
  "sidebar.language": "Sprache",
  "common.navigation.repertoires": "Repertoires",
  "createMeeting.accessPolicyAssigned": "Nur zugewiesene Teilnehmer",
  "createMeeting.accessPolicyHelp":
    "Jeder mit dem Link: keine Anmeldung erforderlich. Angemeldete Gruppenmitglieder: jedes angemeldete Mitglied dieser Gruppe. Nur zugewiesene Teilnehmer: beschränkt auf die unten ausgewählten Personen.",
  "createMeeting.accessPolicyLabel": "Wer kann teilnehmen",
  "createMeeting.accessPolicyLink": "Jeder mit dem Link",
  "createMeeting.accessPolicySignedIn": "Angemeldete Gruppenmitglieder",
  "createMeeting.cancel": "Abbrechen",
  "createMeeting.createFailed": "Meeting konnte nicht erstellt werden",
  "createMeeting.durationHelp":
    "Wie lange das Meeting geplant ist. Wenn es endet, wird das Meeting geschlossen, es sei denn, eine Lehrkraft ist noch anwesend.",
  "createMeeting.durationLabel": "Dauer",
  "createMeeting.groupLabel": "Gruppe",
  "createMeeting.loadGroupsFailed": "Gruppen konnten nicht geladen werden",
  "createMeeting.loadMeetingFailed": "Meeting konnte nicht geladen werden",
  "createMeeting.loadingGroups": "Gruppen werden geladen...",
  "createMeeting.nameLabel": "Meeting-Name",
  "createMeeting.namePlaceholder": "z. B. Klaviermeisterkurs",
  "createMeeting.noGroups":
    "Keine Gruppen verfügbar. Bitten Sie einen Administrator, eine zu erstellen.",
  "createMeeting.participantsLabel": "Teilnehmer",
  "createMeeting.participantsLoadFailed": "Gruppenmitglieder konnten nicht geladen werden",
  "createMeeting.participantsNoMembers": "Diese Gruppe hat noch keine Mitglieder.",
  "createMeeting.participantsNoneWarning":
    "Keine Teilnehmer ausgewählt — nur Lehrkräfte können beitreten.",
  "createMeeting.participantsSearchPlaceholder": "Mitglieder suchen...",
  "createMeeting.publicLabel": "Öffentliches Meeting (jeder mit Link kann beitreten)",
  "createMeeting.requiresApprovalHelp":
    "Wenn aktiviert, müssen Gruppenmitglieder in einem Warteraum warten, bis eine Lehrkraft oder ein Administrator sie zulässt.",
  "createMeeting.requiresApprovalLabel": "Genehmigung zum Beitritt erforderlich",
  "createMeeting.saveChanges": "Änderungen speichern",
  "createMeeting.scheduleDateLabel": "Datum",
  "createMeeting.scheduleIncomplete":
    "Wählen Sie ein Datum und eine Startzeit, oder deaktivieren Sie die Planung",
  "createMeeting.scheduleStartTimeLabel": "Startzeit",
  "createMeeting.scheduleToggleHelp":
    "Schüler und Mitglieder können ab der geplanten Zeit beitreten. Lehrkräfte und Administratoren können 5 Minuten früher beitreten, um Mikrofon und Kamera zu testen. Wenn die geplante Zeit endet, wird das Meeting geschlossen, es sei denn, eine Lehrkraft ist noch anwesend. Ohne Zeitplan warten Mitglieder einfach, bis ein Gastgeber eintrifft.",
  "createMeeting.scheduleToggleLabel": "Meeting planen",
  "createMeeting.selectGroupFirst": "Wählen Sie eine Gruppe, um Teilnehmer auszuwählen.",
  "createMeeting.submit": "Speichern",
  "createMeeting.title": "Speichern",
  "createMeeting.titleCreate": "Meeting erstellen",
  "createMeeting.titleEdit": "Meeting bearbeiten",
  "createMeeting.updateFailed": "Meeting konnte nicht aktualisiert werden",
  "datePicker.done": "Fertig",
  "datePicker.placeholder": "Datum wählen",
  "datePicker.timeLabel": "Uhrzeit",
  "duration.ariaLabel": "Dauer",
  "duration.unitHour": "h",
  "duration.unitMinute": "min",
  "meetings.editButton": "Bearbeiten",
  "meetings.editTitle": "Meeting bearbeiten",
  "meetings.scheduleNotSet": "Nicht geplant",
  "meetings.tableScheduled": "Geplant",
  "meetings.visibilityAssigned": "Nur zugewiesen",
  "room.countdown.days": "Tage",
  "room.countdown.hours": "Std.",
  "room.countdown.minutes": "Min.",
  "room.countdown.seconds": "Sek.",
  "room.meetingEnded.message":
    "Dieses Meeting ist beendet. Wenn Sie sich erneut treffen möchten, bitten Sie Ihre Lehrkraft oder einen Administrator, ein neues zu planen.",
  "room.meetingEnded.title": "Dieses Meeting ist beendet",
  "room.waitingForStart.countdownLabel": "Beginnt in",
  "room.waitingForStart.earlyJoinHint":
    "Lehrkräfte und Administratoren können 5 Minuten vor Beginn beitreten.",
  "room.waitingForStart.message": "Dieses Meeting hat noch nicht begonnen. Bitte warten...",
  "room.waitingForStart.messageWithTime": "Dieses Meeting soll um {time} beginnen.",
  "room.waitingForStart.scheduledFor": "Geplant für {time}",
  "room.waitingForStart.startingNow": "Beginnt jeden Moment...",
  "room.waitingForStart.title": "Meeting hat noch nicht begonnen",
};

// Ukrainian (ua)
const ua: Record<string, string> = {
  "breadcrumbs.repertoires": "Репертуари",
  "calendar.createButton": "Нова подія",
  "calendar.dayCreate": "Створити подію на {date}",
  "calendar.delete.confirmMessage":
    "Ви впевнені, що хочете видалити цю подію? Цю дію неможливо скасувати.",
  "calendar.delete.confirmTitle": "Видалити подію",
  "calendar.delete.failed": "Не вдалося видалити подію",
  "calendar.detail.close": "Закрити",
  "calendar.detail.date": "Дата",
  "calendar.detail.delete": "Видалити",
  "calendar.detail.description": "Опис",
  "calendar.detail.duration": "Тривалість",
  "calendar.detail.edit": "Редагувати",
  "calendar.detail.join": "Приєднатися до зустрічі",
  "calendar.detail.link": "Посилання",
  "calendar.detail.linkedMeeting": "Пов'язана зустріч",
  "calendar.detail.linkedMeetingYes": "Ця подія має пов'язану зустріч",
  "calendar.detail.recurrence": "Повторення",
  "calendar.detail.repeatsWeekly": "Повторюється щотижня",
  "calendar.form.addDescription": "Додати опис",
  "calendar.form.cancel": "Скасувати",
  "calendar.form.color.amber": "Бурштиновий",
  "calendar.form.color.blue": "Синій",
  "calendar.form.color.green": "Зелений",
  "calendar.form.color.orange": "Помаранчевий",
  "calendar.form.color.rose": "Рожевий",
  "calendar.form.color.sky": "Небесний",
  "calendar.form.color.teal": "Бірюзовий",
  "calendar.form.color.violet": "Фіолетовий",
  "calendar.form.colorLabel": "Колір",
  "calendar.form.createTitle": "Нова подія",
  "calendar.form.customRecurrenceNote": "(індивідуальний шаблон повторення збережено)",
  "calendar.form.dateLabel": "Дата й час",
  "calendar.form.descriptionLabel": "Опис",
  "calendar.form.durationHelpContent":
    "Як довго триває подія. Для пов'язаної зустрічі це лише довідкова інформація — власний розклад зустрічі визначає, коли до неї можна приєднатися.",
  "calendar.form.durationHelpLabel": "Про тривалість",
  "calendar.form.durationLabel": "Тривалість",
  "calendar.form.editTitle": "Редагувати подію",
  "calendar.form.error.generic": "Не вдалося зберегти подію",
  "calendar.form.error.titleRequired": "Потрібно вказати назву",
  "calendar.form.lastDateHelpContent":
    "Останній день, коли ця подія повторюється. Має бути {day}. Залиште порожнім, щоб повторювати без обмежень.",
  "calendar.form.lastDateHelpLabel": "Про останню дату",
  "calendar.form.lastDateLabel": "Остання дата",
  "calendar.form.meetingLabel": "Пов'язана зустріч",
  "calendar.form.meetingNone": "Без пов'язаної зустрічі",
  "calendar.form.repeatsHelpContent":
    "Щотижнева подія повторюється щотижня в той самий день тижня, що й дата початку.",
  "calendar.form.repeatsHelpLabel": "Про повторення",
  "calendar.form.repeatsLabel": "Повторення",
  "calendar.form.repeatsWeeklyOn": "Повторюється щотижня у {day}",
  "calendar.form.save": "Зберегти",
  "calendar.form.saving": "Збереження...",
  "calendar.form.scopeNotice": "Для одного випадку можна змінити лише назву, опис та час.",
  "calendar.form.titleLabel": "Назва",
  "calendar.form.titlePlaceholder": "напр. Репетиція",
  "calendar.help.content":
    "Наведіть курсор на подію, щоб побачити деталі, натисніть, щоб відкрити. Натисніть на порожній день, щоб створити подію. Кольори призначаються для кожної події окремо.",
  "calendar.help.label": "Про календар",
  "calendar.hover.repeatsWeekly": "Повторюється щотижня",
  "calendar.loadFailed": "Не вдалося завантажити календар",
  "calendar.nav.current": "Поточний",
  "calendar.nav.next": "Далі",
  "calendar.nav.previous": "Назад",
  "calendar.navLabel": "Календар",
  "calendar.scope.all": "Усі події",
  "calendar.scope.cancel": "Скасувати",
  "calendar.scope.following": "Ця та наступні події",
  "calendar.scope.this": "Ця подія",
  "calendar.scope.title": "Редагувати повторювану подію",
  "calendar.scope.titleDelete": "Видалити повторювану подію",
  "calendar.source.meeting": "Зустріч",
  "calendar.title": "Календар",
  "calendar.weekdayHeaderCreate": "Створити щотижневу подію у {day}",
  "sidebar.group": "Група",
  "sidebar.language": "Мова",
  "common.navigation.repertoires": "Репертуари",
  "createMeeting.accessPolicyAssigned": "Лише призначені учасники",
  "createMeeting.accessPolicyHelp":
    "Будь-хто з посиланням: реєстрація не потрібна. Авторизовані учасники групи: будь-який учасник цієї групи, який увійшов у систему. Лише призначені учасники: обмежено людьми, обраними нижче.",
  "createMeeting.accessPolicyLabel": "Хто може приєднатися",
  "createMeeting.accessPolicyLink": "Будь-хто з посиланням",
  "createMeeting.accessPolicySignedIn": "Авторизовані учасники групи",
  "createMeeting.cancel": "Скасувати",
  "createMeeting.createFailed": "Не вдалося створити зустріч",
  "createMeeting.durationHelp":
    "Скільки часу планується на зустріч. Коли час завершується, зустріч закривається, якщо в ній ще немає викладача.",
  "createMeeting.durationLabel": "Тривалість",
  "createMeeting.groupLabel": "Група",
  "createMeeting.loadGroupsFailed": "Не вдалося завантажити групи",
  "createMeeting.loadMeetingFailed": "Не вдалося завантажити зустріч",
  "createMeeting.loadingGroups": "Завантаження груп...",
  "createMeeting.nameLabel": "Назва зустрічі",
  "createMeeting.namePlaceholder": "напр. Майстер-клас з фортепіано",
  "createMeeting.noGroups": "Немає доступних груп. Попросіть адміністратора створити групу.",
  "createMeeting.participantsLabel": "Учасники",
  "createMeeting.participantsLoadFailed": "Не вдалося завантажити учасників групи",
  "createMeeting.participantsNoMembers": "У цій групі поки немає учасників.",
  "createMeeting.participantsNoneWarning":
    "Учасників не вибрано — приєднатися зможуть лише викладачі.",
  "createMeeting.participantsSearchPlaceholder": "Пошук учасників...",
  "createMeeting.publicLabel": "Публічна зустріч (приєднатися може будь-хто з посиланням)",
  "createMeeting.requiresApprovalHelp":
    "Якщо ввімкнено, учасники групи повинні чекати в кімнаті очікування, поки викладач або адміністратор не допустить їх.",
  "createMeeting.requiresApprovalLabel": "Потрібне підтвердження для приєднання",
  "createMeeting.saveChanges": "Зберегти зміни",
  "createMeeting.scheduleDateLabel": "Дата",
  "createMeeting.scheduleIncomplete": "Виберіть дату та час початку або вимкніть планування",
  "createMeeting.scheduleStartTimeLabel": "Час початку",
  "createMeeting.scheduleToggleHelp":
    "Студенти та учасники можуть приєднатися, починаючи із запланованого часу. Викладачі та адміністратори можуть увійти на 5 хвилин раніше, щоб перевірити мікрофон і камеру. Коли запланований час закінчується, зустріч закривається, якщо в ній ще немає викладача. Без розкладу учасники просто чекають на прихід ведучого.",
  "createMeeting.scheduleToggleLabel": "Запланувати цю зустріч",
  "createMeeting.selectGroupFirst": "Виберіть групу, щоб обрати учасників.",
  "createMeeting.submit": "Зберегти",
  "createMeeting.title": "Зберегти",
  "createMeeting.titleCreate": "Створити зустріч",
  "createMeeting.titleEdit": "Редагувати зустріч",
  "createMeeting.updateFailed": "Не вдалося оновити зустріч",
  "datePicker.done": "Готово",
  "datePicker.placeholder": "Виберіть дату",
  "datePicker.timeLabel": "Час",
  "duration.ariaLabel": "Тривалість",
  "duration.unitHour": "год",
  "duration.unitMinute": "хв",
  "meetings.editButton": "Редагувати",
  "meetings.editTitle": "Редагувати зустріч",
  "meetings.scheduleNotSet": "Не заплановано",
  "meetings.tableScheduled": "Заплановано",
  "meetings.visibilityAssigned": "Лише призначені",
  "room.countdown.days": "Дні",
  "room.countdown.hours": "Год",
  "room.countdown.minutes": "Хв",
  "room.countdown.seconds": "Сек",
  "room.meetingEnded.message":
    "Ця зустріч завершилася. Якщо потрібно зустрітися знову, попросіть викладача або адміністратора запланувати нову.",
  "room.meetingEnded.title": "Ця зустріч завершена",
  "room.waitingForStart.countdownLabel": "Почнеться через",
  "room.waitingForStart.earlyJoinHint":
    "Викладачі та адміністратори можуть приєднатися за 5 хвилин до початку.",
  "room.waitingForStart.message": "Ця зустріч ще не почалася. Будь ласка, зачекайте...",
  "room.waitingForStart.messageWithTime": "Ця зустріч запланована на {time}.",
  "room.waitingForStart.scheduledFor": "Заплановано на {time}",
  "room.waitingForStart.startingNow": "Починається з хвилини на хвилину...",
  "room.waitingForStart.title": "Зустріч ще не почалася",
};

// Polish (pl)
const pl: Record<string, string> = {
  "breadcrumbs.repertoires": "Repertuary",
  "calendar.createButton": "Nowe wydarzenie",
  "calendar.dayCreate": "Utwórz wydarzenie w dniu {date}",
  "calendar.delete.confirmMessage":
    "Czy na pewno chcesz usunąć to wydarzenie? Tej czynności nie można cofnąć.",
  "calendar.delete.confirmTitle": "Usuń wydarzenie",
  "calendar.delete.failed": "Nie udało się usunąć wydarzenia",
  "calendar.detail.close": "Zamknij",
  "calendar.detail.date": "Data",
  "calendar.detail.delete": "Usuń",
  "calendar.detail.description": "Opis",
  "calendar.detail.duration": "Czas trwania",
  "calendar.detail.edit": "Edytuj",
  "calendar.detail.join": "Dołącz do spotkania",
  "calendar.detail.link": "Link",
  "calendar.detail.linkedMeeting": "Powiązane spotkanie",
  "calendar.detail.linkedMeetingYes": "To wydarzenie ma powiązane spotkanie",
  "calendar.detail.recurrence": "Powtarzanie",
  "calendar.detail.repeatsWeekly": "Powtarza się co tydzień",
  "calendar.form.addDescription": "Dodaj opis",
  "calendar.form.cancel": "Anuluj",
  "calendar.form.color.amber": "Bursztynowy",
  "calendar.form.color.blue": "Niebieski",
  "calendar.form.color.green": "Zielony",
  "calendar.form.color.orange": "Pomarańczowy",
  "calendar.form.color.rose": "Różowy",
  "calendar.form.color.sky": "Błękitny",
  "calendar.form.color.teal": "Morski",
  "calendar.form.color.violet": "Fioletowy",
  "calendar.form.colorLabel": "Kolor",
  "calendar.form.createTitle": "Nowe wydarzenie",
  "calendar.form.customRecurrenceNote": "(zachowano niestandardowy wzorzec powtarzania)",
  "calendar.form.dateLabel": "Data i godzina",
  "calendar.form.descriptionLabel": "Opis",
  "calendar.form.durationHelpContent":
    "Jak długo trwa wydarzenie. W przypadku powiązanego spotkania ma to charakter wyłącznie informacyjny — o tym, kiedy można dołączyć, decyduje własny harmonogram spotkania.",
  "calendar.form.durationHelpLabel": "O czasie trwania",
  "calendar.form.durationLabel": "Czas trwania",
  "calendar.form.editTitle": "Edytuj wydarzenie",
  "calendar.form.error.generic": "Nie udało się zapisać wydarzenia",
  "calendar.form.error.titleRequired": "Tytuł jest wymagany",
  "calendar.form.lastDateHelpContent":
    "Ostatni dzień, w którym to wydarzenie się powtarza. Musi przypadać na {day}. Pozostaw puste, aby powtarzać bezterminowo.",
  "calendar.form.lastDateHelpLabel": "O ostatniej dacie",
  "calendar.form.lastDateLabel": "Ostatnia data",
  "calendar.form.meetingLabel": "Powiązane spotkanie",
  "calendar.form.meetingNone": "Brak powiązanego spotkania",
  "calendar.form.repeatsHelpContent":
    "Wydarzenie cotygodniowe powtarza się co tydzień w tym samym dniu tygodnia co data rozpoczęcia.",
  "calendar.form.repeatsHelpLabel": "O powtarzaniu",
  "calendar.form.repeatsLabel": "Powtarzanie",
  "calendar.form.repeatsWeeklyOn": "Powtarza się co tydzień w {day}",
  "calendar.form.save": "Zapisz",
  "calendar.form.saving": "Zapisywanie...",
  "calendar.form.scopeNotice":
    "Dla pojedynczego wystąpienia można zmienić tylko tytuł, opis i godzinę.",
  "calendar.form.titleLabel": "Tytuł",
  "calendar.form.titlePlaceholder": "np. Próba",
  "calendar.help.content":
    "Najedź kursorem na wydarzenie, aby zobaczyć szczegóły, kliknij, aby je otworzyć. Kliknij pusty dzień, aby utworzyć wydarzenie. Kolory są przypisywane osobno do każdego wydarzenia.",
  "calendar.help.label": "O kalendarzu",
  "calendar.hover.repeatsWeekly": "Powtarza się co tydzień",
  "calendar.loadFailed": "Nie udało się załadować kalendarza",
  "calendar.nav.current": "Bieżący",
  "calendar.nav.next": "Dalej",
  "calendar.nav.previous": "Wstecz",
  "calendar.navLabel": "Kalendarz",
  "calendar.scope.all": "Wszystkie wydarzenia",
  "calendar.scope.cancel": "Anuluj",
  "calendar.scope.following": "To i kolejne wydarzenia",
  "calendar.scope.this": "To wydarzenie",
  "calendar.scope.title": "Edytuj powtarzające się wydarzenie",
  "calendar.scope.titleDelete": "Usuń powtarzające się wydarzenie",
  "calendar.source.meeting": "Spotkanie",
  "calendar.title": "Kalendarz",
  "calendar.weekdayHeaderCreate": "Utwórz cotygodniowe wydarzenie w {day}",
  "sidebar.group": "Grupa",
  "sidebar.language": "Język",
  "common.navigation.repertoires": "Repertuary",
  "createMeeting.accessPolicyAssigned": "Tylko przypisani uczestnicy",
  "createMeeting.accessPolicyHelp":
    "Każdy z linkiem: logowanie nie jest wymagane. Zalogowani członkowie grupy: dowolny zalogowany członek tej grupy. Tylko przypisani uczestnicy: ograniczone do osób wybranych poniżej.",
  "createMeeting.accessPolicyLabel": "Kto może dołączyć",
  "createMeeting.accessPolicyLink": "Każdy z linkiem",
  "createMeeting.accessPolicySignedIn": "Zalogowani członkowie grupy",
  "createMeeting.cancel": "Anuluj",
  "createMeeting.createFailed": "Nie udało się utworzyć spotkania",
  "createMeeting.durationHelp":
    "Jak długo planowane jest spotkanie. Gdy ten czas się skończy, spotkanie zostanie zamknięte, chyba że nauczyciel nadal w nim uczestniczy.",
  "createMeeting.durationLabel": "Czas trwania",
  "createMeeting.groupLabel": "Grupa",
  "createMeeting.loadGroupsFailed": "Nie udało się załadować grup",
  "createMeeting.loadMeetingFailed": "Nie udało się załadować spotkania",
  "createMeeting.loadingGroups": "Ładowanie grup...",
  "createMeeting.nameLabel": "Nazwa spotkania",
  "createMeeting.namePlaceholder": "np. Kurs mistrzowski gry na fortepianie",
  "createMeeting.noGroups": "Brak dostępnych grup. Poproś administratora o utworzenie grupy.",
  "createMeeting.participantsLabel": "Uczestnicy",
  "createMeeting.participantsLoadFailed": "Nie udało się załadować członków grupy",
  "createMeeting.participantsNoMembers": "Ta grupa nie ma jeszcze żadnych członków.",
  "createMeeting.participantsNoneWarning":
    "Nie wybrano uczestników — dołączyć będą mogli tylko nauczyciele.",
  "createMeeting.participantsSearchPlaceholder": "Szukaj członków...",
  "createMeeting.publicLabel": "Spotkanie publiczne (każdy z linkiem może dołączyć)",
  "createMeeting.requiresApprovalHelp":
    "Gdy ta opcja jest włączona, członkowie grupy muszą czekać w poczekalni, aż nauczyciel lub administrator ich wpuści.",
  "createMeeting.requiresApprovalLabel": "Wymagane zatwierdzenie dołączenia",
  "createMeeting.saveChanges": "Zapisz zmiany",
  "createMeeting.scheduleDateLabel": "Data",
  "createMeeting.scheduleIncomplete": "Wybierz datę i godzinę rozpoczęcia lub wyłącz planowanie",
  "createMeeting.scheduleStartTimeLabel": "Godzina rozpoczęcia",
  "createMeeting.scheduleToggleHelp":
    "Uczniowie i członkowie mogą dołączać od zaplanowanej godziny. Nauczyciele i administratorzy mogą dołączyć 5 minut wcześniej, aby przetestować mikrofon i kamerę. Gdy zaplanowany czas się skończy, spotkanie zostanie zamknięte, chyba że nauczyciel nadal w nim uczestniczy. Bez harmonogramu członkowie po prostu czekają na przybycie prowadzącego.",
  "createMeeting.scheduleToggleLabel": "Zaplanuj to spotkanie",
  "createMeeting.selectGroupFirst": "Wybierz grupę, aby wybrać uczestników.",
  "createMeeting.submit": "Zapisz",
  "createMeeting.title": "Zapisz",
  "createMeeting.titleCreate": "Utwórz spotkanie",
  "createMeeting.titleEdit": "Edytuj spotkanie",
  "createMeeting.updateFailed": "Nie udało się zaktualizować spotkania",
  "datePicker.done": "Gotowe",
  "datePicker.placeholder": "Wybierz datę",
  "datePicker.timeLabel": "Godzina",
  "duration.ariaLabel": "Czas trwania",
  "duration.unitHour": "godz.",
  "duration.unitMinute": "min",
  "meetings.editButton": "Edytuj",
  "meetings.editTitle": "Edytuj spotkanie",
  "meetings.scheduleNotSet": "Nie zaplanowano",
  "meetings.tableScheduled": "Zaplanowano",
  "meetings.visibilityAssigned": "Tylko przypisani",
  "room.countdown.days": "Dni",
  "room.countdown.hours": "Godz.",
  "room.countdown.minutes": "Min",
  "room.countdown.seconds": "Sek",
  "room.meetingEnded.message":
    "To spotkanie się zakończyło. Jeśli chcesz spotkać się ponownie, poproś nauczyciela lub administratora o zaplanowanie nowego.",
  "room.meetingEnded.title": "To spotkanie zostało zakończone",
  "room.waitingForStart.countdownLabel": "Rozpoczyna się za",
  "room.waitingForStart.earlyJoinHint":
    "Nauczyciele i administratorzy mogą dołączyć 5 minut przed rozpoczęciem.",
  "room.waitingForStart.message": "To spotkanie jeszcze się nie rozpoczęło. Proszę czekać...",
  "room.waitingForStart.messageWithTime": "To spotkanie ma się rozpocząć o {time}.",
  "room.waitingForStart.scheduledFor": "Zaplanowano na {time}",
  "room.waitingForStart.startingNow": "Rozpoczyna się lada chwila...",
  "room.waitingForStart.title": "Spotkanie jeszcze się nie rozpoczęło",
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

  console.log("calendar translation seed complete");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
