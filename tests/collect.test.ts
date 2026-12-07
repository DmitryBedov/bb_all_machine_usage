// collectDshReport: только ветки без сети (нет DSH, нет/битый файл учётных данных).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectDshReport } from "../dsh.js";

let dir: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dsh-test-"));
  // Ни одна из веток ниже не должна ходить в сеть.
  vi.stubGlobal("fetch", () => {
    throw new Error("network is not allowed in tests");
  });
  vi.stubEnv("PATH", join(dir, "empty-bin"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("collectDshReport", () => {
  it("нет DSH_HOME и dsh нет в PATH -> not_installed", async () => {
    vi.stubEnv("DSH_HOME", join(dir, "missing"));
    expect(await collectDshReport(signal)).toEqual({ status: "not_installed" });
  });

  it("DSH_HOME есть, файла учётных данных нет -> unauthenticated", async () => {
    vi.stubEnv("DSH_HOME", dir);
    expect(await collectDshReport(signal)).toEqual({ status: "unauthenticated" });
  });

  it("пустой файл учётных данных -> unauthenticated", async () => {
    vi.stubEnv("DSH_HOME", dir);
    await writeFile(join(dir, ".credentials.yaml"), "");
    expect(await collectDshReport(signal)).toEqual({ status: "unauthenticated" });
  });

  it("битый YAML -> error без содержимого файла в сообщении", async () => {
    vi.stubEnv("DSH_HOME", dir);
    await writeFile(join(dir, ".credentials.yaml"), "refs: {DEEPSEEK_API_KEY: sk-leak\n  : [");
    const report = await collectDshReport(signal);
    expect(report).toEqual({
      status: "error",
      message: "Не удалось прочитать учётные данные DSH.",
      accountKey: null,
    });
  });

  it("аккаунт с недоверенным issuer и без ключа -> unauthenticated, запросов нет", async () => {
    vi.stubEnv("DSH_HOME", dir);
    await writeFile(
      join(dir, ".credentials.yaml"),
      [
        "version: 1",
        "records:",
        "  deepseek-account-platform/default:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        "      token: tok",
        "      issuer: https://deepseek.com.evil.io",
      ].join("\n"),
    );
    expect(await collectDshReport(signal)).toEqual({ status: "unauthenticated" });
  });
});
