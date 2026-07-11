export const THEME_STORAGE_KEY = "concerto-theme";

export const themePreferences = ["system", "light", "dark"] as const;
export type ThemePreference = (typeof themePreferences)[number];
export type EffectiveTheme = Exclude<ThemePreference, "system">;

export function isThemePreference(value: unknown): value is ThemePreference {
  return (
    typeof value === "string" &&
    themePreferences.includes(value as ThemePreference)
  );
}

export function resolveTheme(
  preference: ThemePreference,
  systemTheme: EffectiveTheme,
): EffectiveTheme {
  return preference === "system" ? systemTheme : preference;
}

export function isMeetingPath(pathname: string): boolean {
  return pathname === "/meet" || pathname.startsWith("/meet/");
}
