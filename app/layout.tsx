import "./globals.css";
import { ChatSocketProvider } from "@/components/chat/ChatSocketProvider";
import { ToastProvider } from "@/components/Toast";
import { TranslationProvider } from "@/components/TranslationProvider";
import { resolveLocale } from "@/lib/locale";
import { getActiveLanguages, getMessages } from "@/lib/services/translation-service";

export const metadata = {
  title: "Concerto",
  description: "Collaborative music education platform",
  // The app ships its own dark theme. This tag tells the Dark Reader extension
  // to leave the page alone so it doesn't double-darken an already-dark UI.
  other: { "darkreader-lock": "" },
};

// Declare the UI as dark so browsers (and extensions) render native controls,
// scrollbars, and form fields to match instead of assuming light mode.
export const viewport = {
  colorScheme: "dark",
};

// Every route depends on per-request state (locale cookie + DB-backed
// translations + auth), so nothing should be statically prerendered at build
// time — where the database and secrets are unavailable.
export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const { code, rtl } = await resolveLocale();
  const [messages, languages] = await Promise.all([getMessages(code), getActiveLanguages()]);

  return (
    <html lang={code} dir={rtl ? "rtl" : "ltr"} suppressHydrationWarning>
      <body>
        <TranslationProvider
          locale={code}
          messages={messages}
          languages={languages.map((l) => ({
            code: l.code,
            label: l.label,
            isDefault: l.isDefault,
            rtl: l.rtl,
          }))}
        >
          <ToastProvider>
            <ChatSocketProvider>{children}</ChatSocketProvider>
          </ToastProvider>
        </TranslationProvider>
        <div id="portal-root" />
      </body>
    </html>
  );
}
