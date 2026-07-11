import { test } from "bun:test";
import assert from "node:assert/strict";
import { isMeetingPath, isThemePreference, resolveTheme } from "./theme";

test("accepts only supported stored theme preferences", () => {
  assert.equal(isThemePreference("system"), true);
  assert.equal(isThemePreference("light"), true);
  assert.equal(isThemePreference("dark"), true);
  assert.equal(isThemePreference("auto"), false);
  assert.equal(isThemePreference(null), false);
});

test("resolves system and explicit theme preferences", () => {
  assert.equal(resolveTheme("system", "dark"), "dark");
  assert.equal(resolveTheme("system", "light"), "light");
  assert.equal(resolveTheme("light", "dark"), "light");
  assert.equal(resolveTheme("dark", "light"), "dark");
});

test("matches meeting routes without matching similar names", () => {
  assert.equal(isMeetingPath("/meet"), true);
  assert.equal(isMeetingPath("/meet/abc"), true);
  assert.equal(isMeetingPath("/meetings"), false);
  assert.equal(isMeetingPath("/dashboard"), false);
});
