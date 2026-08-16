import { test } from "bun:test";
import assert from "node:assert/strict";
import { MAX_FILE_SIZE, validateFileSize } from "./file-helpers";

test("file size limit accepts files up to 1 GiB", () => {
  assert.equal(MAX_FILE_SIZE, 1024 * 1024 * 1024);
  assert.equal(validateFileSize(MAX_FILE_SIZE), true);
  assert.equal(validateFileSize(MAX_FILE_SIZE + 1), false);
});

test("large video fixture fits within the file size limit", () => {
  assert.equal(validateFileSize(92_942_336), true);
});
