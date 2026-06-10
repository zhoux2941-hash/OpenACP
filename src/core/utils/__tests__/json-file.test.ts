import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  readJsonSafe,
  writeJsonAtomic,
  backupCorruptFile,
  cleanupOrphanedTmpFile,
} from "../json-file.js";

describe("json-file utilities", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "json-file-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("readJsonSafe", () => {
    it("returns missing for non-existent file", () => {
      const result = readJsonSafe(path.join(tmpDir, "nope.json"));
      expect(result).toEqual({ status: "missing" });
    });

    it("returns ok with parsed data for valid JSON", () => {
      const filePath = path.join(tmpDir, "valid.json");
      fs.writeFileSync(filePath, JSON.stringify({ foo: 1, bar: "baz" }));
      const result = readJsonSafe<{ foo: number; bar: string }>(filePath);
      expect(result).toEqual({ status: "ok", data: { foo: 1, bar: "baz" } });
    });

    it("returns corrupt for invalid JSON", () => {
      const filePath = path.join(tmpDir, "bad.json");
      fs.writeFileSync(filePath, "{not valid json!!!");
      const result = readJsonSafe(filePath);
      expect(result.status).toBe("corrupt");
      if (result.status === "corrupt") {
        expect(result.error).toBeInstanceOf(SyntaxError);
      }
    });

    it("returns corrupt for empty file", () => {
      const filePath = path.join(tmpDir, "empty.json");
      fs.writeFileSync(filePath, "");
      const result = readJsonSafe(filePath);
      expect(result.status).toBe("corrupt");
    });

    it("returns corrupt for permission errors", () => {
      // Skip on Windows where chmod has no effect
      if (process.platform === "win32") return;
      const filePath = path.join(tmpDir, "noperm.json");
      fs.writeFileSync(filePath, "{}");
      fs.chmodSync(filePath, 0o000);
      const result = readJsonSafe(filePath);
      expect(result.status).toBe("corrupt");
      fs.chmodSync(filePath, 0o644); // restore for cleanup
    });
  });

  describe("writeJsonAtomic", () => {
    it("writes valid JSON to file", () => {
      const filePath = path.join(tmpDir, "out.json");
      writeJsonAtomic(filePath, { x: 42 });
      const content = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      expect(content).toEqual({ x: 42 });
    });

    it("creates parent directories", () => {
      const filePath = path.join(tmpDir, "a", "b", "c", "deep.json");
      writeJsonAtomic(filePath, { deep: true });
      expect(JSON.parse(fs.readFileSync(filePath, "utf-8"))).toEqual({ deep: true });
    });

    it("leaves no .tmp file after success", () => {
      const filePath = path.join(tmpDir, "clean.json");
      writeJsonAtomic(filePath, { ok: true });
      expect(fs.existsSync(`${filePath}.tmp`)).toBe(false);
    });

    it("overwrites existing file atomically", () => {
      const filePath = path.join(tmpDir, "overwrite.json");
      writeJsonAtomic(filePath, { v: 1 });
      writeJsonAtomic(filePath, { v: 2 });
      expect(JSON.parse(fs.readFileSync(filePath, "utf-8"))).toEqual({ v: 2 });
    });

    it("produces pretty-printed JSON", () => {
      const filePath = path.join(tmpDir, "pretty.json");
      writeJsonAtomic(filePath, { a: 1 });
      const raw = fs.readFileSync(filePath, "utf-8");
      expect(raw).toContain("\n"); // indented
    });
  });

  describe("backupCorruptFile", () => {
    it("renames file to .bak", () => {
      const filePath = path.join(tmpDir, "corrupt.json");
      fs.writeFileSync(filePath, "bad data");
      const logger = { warn: vi.fn(), error: vi.fn() } as any;

      backupCorruptFile(filePath, logger);

      expect(fs.existsSync(filePath)).toBe(false);
      expect(fs.readFileSync(`${filePath}.bak`, "utf-8")).toBe("bad data");
      expect(logger.warn).toHaveBeenCalledOnce();
    });

    it("overwrites existing .bak", () => {
      const filePath = path.join(tmpDir, "overwrite.json");
      fs.writeFileSync(`${filePath}.bak`, "old backup");
      fs.writeFileSync(filePath, "new corrupt data");
      const logger = { warn: vi.fn(), error: vi.fn() } as any;

      backupCorruptFile(filePath, logger);

      expect(fs.readFileSync(`${filePath}.bak`, "utf-8")).toBe("new corrupt data");
    });

    it("logs error if file does not exist", () => {
      const logger = { warn: vi.fn(), error: vi.fn() } as any;
      backupCorruptFile(path.join(tmpDir, "nonexistent.json"), logger);
      expect(logger.error).toHaveBeenCalledOnce();
    });
  });

  describe("cleanupOrphanedTmpFile", () => {
    it("removes .tmp file if present", () => {
      const filePath = path.join(tmpDir, "store.json");
      fs.writeFileSync(`${filePath}.tmp`, "orphaned");
      cleanupOrphanedTmpFile(filePath);
      expect(fs.existsSync(`${filePath}.tmp`)).toBe(false);
    });

    it("does nothing if no .tmp file exists", () => {
      // Should not throw
      cleanupOrphanedTmpFile(path.join(tmpDir, "no-tmp.json"));
    });
  });
});
