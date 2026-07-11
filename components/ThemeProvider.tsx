"use client";

import { usePathname } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  type EffectiveTheme,
  isMeetingPath,
  isThemePreference,
  resolveTheme,
  THEME_STORAGE_KEY,
  type ThemePreference,
} from "@/lib/theme";

const THEME_COLORS: Record<EffectiveTheme, string> = {
  light: "#f7f7fa",
  dark: "#16161a",
};

interface ThemeContextValue {
  preference: ThemePreference;
  effectiveTheme: EffectiveTheme;
  setPreference: (preference: ThemePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function readPreference(): ThemePreference {
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  return isThemePreference(stored) ? stored : "system";
}

function readSystemTheme(query: MediaQueryList): EffectiveTheme {
  return query.matches ? "dark" : "light";
}

function applyEffectiveTheme(theme: EffectiveTheme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;

  let themeColor = document.querySelector<HTMLMetaElement>(
    'meta[name="theme-color"]',
  );
  if (!themeColor) {
    themeColor = document.createElement("meta");
    themeColor.name = "theme-color";
    document.head.appendChild(themeColor);
  }
  themeColor.content = THEME_COLORS[theme];
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const meetingForcesDark = isMeetingPath(pathname);
  const [preference, setPreferenceState] = useState<ThemePreference>("system");
  const [systemTheme, setSystemTheme] = useState<EffectiveTheme>("light");
  const [ready, setReady] = useState(false);
  const effectiveTheme = meetingForcesDark
    ? "dark"
    : resolveTheme(preference, systemTheme);

  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => setSystemTheme(readSystemTheme(query));
    const initialPreference = readPreference();
    const initialSystemTheme = readSystemTheme(query);
    setPreferenceState(initialPreference);
    setSystemTheme(initialSystemTheme);
    applyEffectiveTheme(
      meetingForcesDark
        ? "dark"
        : resolveTheme(initialPreference, initialSystemTheme),
    );
    setReady(true);
    query.addEventListener("change", handleChange);
    return () => query.removeEventListener("change", handleChange);
  }, [meetingForcesDark]);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY) {
        setPreferenceState(
          isThemePreference(event.newValue) ? event.newValue : "system",
        );
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  useEffect(() => {
    if (ready) applyEffectiveTheme(effectiveTheme);
  }, [effectiveTheme, ready]);

  const setPreference = useCallback((nextPreference: ThemePreference) => {
    window.localStorage.setItem(THEME_STORAGE_KEY, nextPreference);
    setPreferenceState(nextPreference);
  }, []);

  const value = useMemo(
    () => ({ preference, effectiveTheme, setPreference }),
    [effectiveTheme, preference, setPreference],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) throw new Error("useTheme must be used within ThemeProvider");
  return context;
}
