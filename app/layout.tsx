import "./globals.css";
import { ChatSocketProvider } from "@/components/chat/ChatSocketProvider";
import { ToastProvider } from "@/components/Toast";
import { TranslationProvider } from "@/components/TranslationProvider";
import { ThemeProvider } from "@/components/ThemeProvider";
import { resolveLocale } from "@/lib/locale";
import {
  getActiveLanguages,
  getMessages,
} from "@/lib/services/translation-service";

export const metadata = {
  title: "Concerto",
  description: "Collaborative music education platform",
};

// Advertise both supported schemes. The runtime sets the effective scheme.
export const viewport = {
  colorScheme: "light dark",
};

const themeBootstrap = `(() => {
  const key = "concerto-theme";
  const stored = localStorage.getItem(key);
  const preference = stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
  const meeting = location.pathname === "/meet" || location.pathname.startsWith("/meet/");
  const theme = meeting ? "dark" : preference === "system"
    ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    : preference;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  const meta = document.createElement("meta");
  meta.name = "theme-color";
  meta.content = theme === "dark" ? "#16161a" : "#f7f7fa";
  document.head.appendChild(meta);
})();`;

// Every route depends on per-request state (locale cookie + DB-backed
// translations + auth), so nothing should be statically prerendered at build
// time — where the database and secrets are unavailable.
export const dynamic = "force-dynamic";

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { code, rtl } = await resolveLocale();
  const [messages, languages] = await Promise.all([
    getMessages(code),
    getActiveLanguages(),
  ]);

  return (
    <html lang={code} dir={rtl ? "rtl" : "ltr"} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
      </head>
      <body>
        <ThemeProvider>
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
        </ThemeProvider>
        <div id="portal-root" />
      </body>
    </html>
  );
}
