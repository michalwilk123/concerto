/// <reference path="../../types/bun-test.d.ts" />

import { test } from "bun:test";
import { findAgendaSectionIndex } from "./calendar-utils";

const sectionDays = ["2026-08-04", "2026-08-12", "2026-08-27"];

function expectIndex(selectedDay: string, expected: number, days = sectionDays) {
  const actual = findAgendaSectionIndex(days, selectedDay);
  if (actual !== expected) throw new Error(`Expected ${expected}, received ${actual}`);
}

test("returns the section for the selected day", () => {
  expectIndex("2026-08-12", 1);
});

test("returns the next event day when the selected day is empty", () => {
  expectIndex("2026-08-09", 1);
});

test("returns the first event day when selecting an earlier day", () => {
  expectIndex("2026-08-01", 0);
});

test("returns -1 when there are no later events", () => {
  expectIndex("2026-08-28", -1);
  expectIndex("2026-08-12", -1, []);
});
