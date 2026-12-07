// parseDshCredentials / trustedOrigin: что считается входом через аккаунт и
// куда разрешено отправлять токен.
import { describe, expect, it, vi } from "vitest";
import { parseDshCredentials, trustedOrigin } from "../dsh.js";

function credentialsYaml(options: {
  issuer?: string;
  token?: string;
  apiKey?: string;
}): string {
  const lines = ["version: 1", "records:"];
  if (options.token !== undefined || options.issuer !== undefined) {
    lines.push(
      "  deepseek-account-platform/default:",
      "    kind: grant",
      "    payload:",
      "      version: 1",
    );
    if (options.token !== undefined) lines.push(`      token: ${JSON.stringify(options.token)}`);
    if (options.issuer !== undefined) lines.push(`      issuer: ${options.issuer}`);
  } else {
    lines[1] = "records: {}";
  }
  if (options.apiKey !== undefined) {
    lines.push("refs:", `  DEEPSEEK_API_KEY: ${JSON.stringify(options.apiKey)}`);
  }
  return `${lines.join("\n")}\n`;
}

describe("parseDshCredentials", () => {
  it("аккаунт и ключ API вместе", () => {
    const text = credentialsYaml({
      token: "tok-1",
      issuer: "https://platform.deepseek.com",
      apiKey: "sk-1",
    });
    expect(parseDshCredentials(text)).toEqual({
      account: { token: "tok-1", origin: "https://platform.deepseek.com" },
      apiKey: "sk-1",
    });
  });

  it("origin берётся без пути и хвостового слэша", () => {
    const text = credentialsYaml({
      token: "tok-1",
      issuer: "https://platform.deepseek.com/some/path/",
    });
    expect(parseDshCredentials(text).account?.origin).toBe(
      "https://platform.deepseek.com",
    );
  });

  it("только ключ API (пробелы вокруг ключа обрезаются)", () => {
    const text = credentialsYaml({ apiKey: "  sk-only  " });
    expect(parseDshCredentials(text)).toEqual({ account: null, apiKey: "sk-only" });
  });

  it("пустой ключ и пустой токен не считаются учётными данными", () => {
    const text = credentialsYaml({
      token: "",
      issuer: "https://platform.deepseek.com",
      apiKey: "   ",
    });
    expect(parseDshCredentials(text)).toEqual({ account: null, apiKey: null });
  });

  it("запись аккаунта без payload игнорируется", () => {
    const text = [
      "version: 1",
      "records:",
      "  deepseek-account-platform/default:",
      "    kind: grant",
      "refs:",
      "  DEEPSEEK_API_KEY: sk-1",
    ].join("\n");
    expect(parseDshCredentials(text)).toEqual({ account: null, apiKey: "sk-1" });
  });

  it.each([
    ["http вместо https", "http://platform.deepseek.com"],
    ["чужой домен", "https://evil.example.com"],
    ["суффикс deepseek.com.evil.io", "https://deepseek.com.evil.io"],
    ["похожий домен без точки", "https://evildeepseek.com"],
    ["учётка в URL", "https://user:pass@platform.deepseek.com"],
    ["не URL", "platform.deepseek.com"],
  ])("недоверенный issuer (%s): аккаунт игнорируется, ключ остаётся", (_name, issuer) => {
    const text = credentialsYaml({ token: "tok-1", issuer, apiKey: "sk-1" });
    expect(parseDshCredentials(text)).toEqual({ account: null, apiKey: "sk-1" });
  });

  it("пустой файл — нет учётных данных", () => {
    expect(parseDshCredentials("")).toEqual({ account: null, apiKey: null });
  });

  it("YAML не объект (скаляр, список) — нет учётных данных", () => {
    expect(parseDshCredentials("just a string")).toEqual({ account: null, apiKey: null });
    expect(parseDshCredentials("- a\n- b\n")).toEqual({ account: null, apiKey: null });
  });

  it("предупреждения парсера YAML не печатают исходник (токен) в stderr", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      parseDshCredentials("refs:\n  token: !weird SECRET123\n");
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("битый YAML бросает исключение (его ловит collectDshReport)", () => {
    expect(() => parseDshCredentials("records: [unclosed\n  refs: {")).toThrow();
  });
});

describe("trustedOrigin", () => {
  // Белый список: токен уходит только на origin, который пишет DSH.
  it.each([
    ["https://platform.deepseek.com", "https://platform.deepseek.com"],
    ["HTTPS://Platform.DeepSeek.COM/x", "https://platform.deepseek.com"],
    ["https://platform.deepseek.com:443", "https://platform.deepseek.com"],
  ])("%s -> %s", (issuer, origin) => {
    expect(trustedOrigin(issuer)).toBe(origin);
  });

  it.each([
    "https://deepseek.com",
    "https://api.deepseek.com",
    "https://evil.deepseek.com",
    "https://platform.deepseek.com:8443",
    "https://user:pass@platform.deepseek.com",
    "http://platform.deepseek.com",
    "http://deepseek.com",
    "https://deepseek.com.evil.io",
    "https://notdeepseek.com",
    "https://platform.deepseek.com.",
    "javascript:alert(1)",
    "",
  ])("%s -> null", (issuer) => {
    expect(trustedOrigin(issuer)).toBeNull();
  });
});
