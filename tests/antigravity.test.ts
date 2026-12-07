// Тесты сборщика Antigravity CLI (antigravity.ts): поиск бинарника,
// парсинг JSON, нормализация reset_time, чтение identity без утечки токенов.
import { describe, expect, it, vi } from "vitest";
import {
  collectAntigravityReport,
  findAgyBinary,
  normalizeResetTime,
  parseAgyUsageOutput,
  parseSafeEmail,
  readAntigravityIdentity,
  type ExecFileImpl,
} from "../antigravity.js";
import { antigravityReportSchema } from "../contract.js";

const SAMPLE_AGY_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t94%\t2026-12-10T09:17:05Z\n",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9377094507217407,
              reset_time: "2026-12-10T09:17:05Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.7841979265213013,
              reset_time: "2026-12-05T21:11:37Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

describe("normalizeResetTime", () => {
  it("1970-01-01T00:00:00Z, <= 0 и невалидные даты -> null", () => {
    expect(normalizeResetTime("1970-01-01T00:00:00Z")).toBeNull();
    expect(normalizeResetTime("1969-12-31T23:59:59Z")).toBeNull();
    expect(normalizeResetTime("not-a-date")).toBeNull();
    expect(normalizeResetTime("")).toBeNull();
    expect(normalizeResetTime(null)).toBeNull();
    expect(normalizeResetTime("2026-12-10T09:17:05Z")).toBe("2026-12-10T09:17:05Z");
  });
});

describe("findAgyBinary", () => {
  it("проверяет AGY_BIN, затем PATH, затем стандартные директории", async () => {
    const checked: string[] = [];
    const found = await findAgyBinary({
      env: { AGY_BIN: "/custom/agy", PATH: "/usr/bin:/bin" },
      homedir: "/home/u",
      platform: "linux",
      isExecutableImpl: async (p) => {
        checked.push(p);
        return p === "/home/u/.local/bin/agy";
      },
    });
    expect(found).toBe("/home/u/.local/bin/agy");
    expect(checked).toEqual([
      "/custom/agy",
      "/usr/bin/agy",
      "/bin/agy",
      "/home/u/.local/bin/agy",
    ]);
  });

  it("предпочитает AGY_BIN если он исполняемый", async () => {
    const found = await findAgyBinary({
      env: { AGY_BIN: "/opt/agy" },
      homedir: "/home/u",
      isExecutableImpl: async (p) => p === "/opt/agy",
    });
    expect(found).toBe("/opt/agy");
  });
});

describe("readAntigravityIdentity", () => {
  it("читает id_token_email из antigravity-oauth-token и не утекает token", async () => {
    const identity = await readAntigravityIdentity({
      homedir: "/home/u",
      readFileImpl: async (path) => {
        if (path.endsWith("antigravity-oauth-token")) {
          return JSON.stringify({
            token: { access_token: "super-secret-oauth-token" },
            id_token_email: "Alice@Example.COM",
          });
        }
        return null;
      },
    });
    expect(identity).toEqual({
      accountEmail: "Alice@Example.COM",
      accountKey: "antigravity:email:alice@example.com",
    });
    expect(JSON.stringify(identity)).not.toContain("super-secret-oauth-token");
  });

  it("fallback на credential-user-scope: email -> antigravity:email, иначе sha256 scope", async () => {
    const emailScope = await readAntigravityIdentity({
      homedir: "/home/u",
      readFileImpl: async (path) =>
        path.endsWith("credential-user-scope") ? "Bob@Example.com\n" : null,
    });
    expect(emailScope).toEqual({
      accountEmail: "Bob@Example.com",
      accountKey: "antigravity:email:bob@example.com",
    });

    const opaqueScope = await readAntigravityIdentity({
      homedir: "/home/u",
      readFileImpl: async (path) =>
        path.endsWith("credential-user-scope") ? "opaque-user-scope-id" : null,
    });
    expect(opaqueScope.accountEmail).toBeNull();
    expect(opaqueScope.accountKey).toMatch(/^antigravity:scope:[0-9a-f]{64}$/u);
    expect(opaqueScope.accountKey).not.toContain("opaque-user-scope-id");
  });

  it("parseSafeEmail принимает корректные email и отвергает токены, управляющие символы и сверхдлинные строки", () => {
    expect(parseSafeEmail("  alice.bob+tag_1@sub.example.com  ")).toBe(
      "alice.bob+tag_1@sub.example.com",
    );
    expect(parseSafeEmail("a@b.co")).toBe("a@b.co");
    expect(parseSafeEmail("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig")).toBeNull();
    expect(parseSafeEmail("ya29.a0AfH6SMB_secret_token_value")).toBeNull();
    expect(parseSafeEmail("ya29.a0AfH6SM@secret-token")).toBeNull();
    expect(parseSafeEmail("Bearer tok@example.com")).toBeNull();
    expect(parseSafeEmail(".leading@example.com")).toBeNull();
    expect(parseSafeEmail("trailing.@example.com")).toBeNull();
    expect(parseSafeEmail("user@-bad.com")).toBeNull();
    expect(parseSafeEmail("a@b@c.com")).toBeNull();
    expect(parseSafeEmail("user@example.com\r\nX-Header: 1")).toBeNull();
    expect(parseSafeEmail("user@localhost")).toBeNull();
    expect(parseSafeEmail("user@example.c")).toBeNull();
    expect(parseSafeEmail("user@example.123")).toBeNull();
    expect(parseSafeEmail("user..name@example.com")).toBeNull();
    expect(parseSafeEmail("user name@example.com")).toBeNull();
    expect(parseSafeEmail("user\n@example.com")).toBeNull();
    expect(parseSafeEmail(`${"a".repeat(65)}@example.com`)).toBeNull();
    // 255 символов (> 254) -> отвергается
    const over254 = `user123@${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.com`;
    expect(over254.length).toBeGreaterThan(254);
    expect(parseSafeEmail(over254)).toBeNull();
    expect(parseSafeEmail(12345)).toBeNull();
  });

  it("невалидный id_token_email (JWT, ya29, строка >254 символов с @) отвергается и срабатывает fallback на credential-user-scope", async () => {
    const syntheticValues = [
      "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.secret-signature",
      "ya29.a0AfH6SM-super-secret-oauth-access-token",
      `${"a".repeat(50)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(60)}.com`,
    ];

    for (const badEmail of syntheticValues) {
      const report = await collectAntigravityReport(new AbortController().signal, {
        findBinaryImpl: async () => "/usr/local/bin/agy",
        execFileImpl: async () => ({ stdout: SAMPLE_AGY_JSON, stderr: "" }),
        readFileImpl: async (path) => {
          if (path.endsWith("antigravity-oauth-token")) {
            return JSON.stringify({
              token: { access_token: "ya29.hidden-token" },
              id_token_email: badEmail,
            });
          }
          if (path.endsWith("credential-user-scope")) {
            return "scope-fallback-user-id";
          }
          return null;
        },
      });

      expect(report.status).toBe("ok");
      if (report.status !== "ok") throw new Error("expected ok");
      expect(report.accountEmail).toBeNull();
      expect(report.accountKey).toMatch(/^antigravity:scope:[0-9a-f]{64}$/u);

      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain(badEmail);
      expect(serialized).not.toContain("scope-fallback-user-id");
      expect(serialized).not.toContain("ya29.hidden-token");
    }
  });

  it("синтетический токен в credential-user-scope не попадает в accountEmail и хэшируется в antigravity:scope", async () => {
    const scopeTokens = [
      "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.fake-sig",
      "ya29.a0AfH6SM@secret-token",
      `${"a".repeat(65)}@example.com`,
    ];
    for (const rawScope of scopeTokens) {
      const identity = await readAntigravityIdentity({
        homedir: "/home/u",
        readFileImpl: async (path) =>
          path.endsWith("credential-user-scope") ? rawScope : null,
      });
      expect(identity.accountEmail).toBeNull();
      expect(identity.accountKey).toMatch(/^antigravity:scope:[0-9a-f]{64}$/u);
      expect(JSON.stringify(identity)).not.toContain(rawScope);
    }
  });
});

describe("parseAgyUsageOutput & collectAntigravityReport", () => {
  it("разбирает реальный вывод agy usage --json", () => {
    const report = parseAgyUsageOutput(SAMPLE_AGY_JSON, {
      accountEmail: "alice@example.com",
      accountKey: "antigravity:email:alice@example.com",
    });
    expect(antigravityReportSchema.safeParse(report).success).toBe(true);
    if (report.status !== "ok") throw new Error(`unexpected ${report.status}`);
    expect(report.accountEmail).toBe("alice@example.com");
    expect(report.groups).toHaveLength(2);
    expect(report.groups[0].buckets[0].resetsAt).toBe("2026-12-10T09:17:05Z");
    expect(report.groups[1].buckets[0].resetsAt).toBeNull();
    expect(report.groups[1].buckets[1].resetsAt).toBeNull();
  });

  it("нет бинарника agy -> not_installed", async () => {
    const report = await collectAntigravityReport(new AbortController().signal, {
      findBinaryImpl: async () => null,
    });
    expect(report).toEqual({ status: "not_installed" });
  });

  it("вызывает execFile строго с shell: false и ['usage', '--json']", async () => {
    const execMock = vi.fn<ExecFileImpl>(async () => ({
      stdout: SAMPLE_AGY_JSON,
      stderr: "",
    }));
    const report = await collectAntigravityReport(new AbortController().signal, {
      findBinaryImpl: async () => "/usr/local/bin/agy",
      readFileImpl: async () => null,
      execFileImpl: execMock,
    });
    expect(report.status).toBe("ok");
    expect(execMock).toHaveBeenCalledTimes(1);
    const [file, args, opts] = execMock.mock.calls[0];
    expect(file).toBe("/usr/local/bin/agy");
    expect(args).toEqual(["usage", "--json"]);
    expect(opts.shell).toBe(false);
    expect(opts.timeout).toBe(15_000);
    expect(opts.maxBuffer).toBe(1_000_000);
  });

  it("распознаёт unauthenticated и expired, не прокидывая сырой stderr с секретами", async () => {
    const unauth = await collectAntigravityReport(new AbortController().signal, {
      findBinaryImpl: async () => "/usr/local/bin/agy",
      readFileImpl: async () => null,
      execFileImpl: async () => {
        throw Object.assign(new Error("exit 1"), {
          stderr: "Error: Not logged in. Please sign in. token=SECRET_123",
        });
      },
    });
    expect(unauth).toEqual({ status: "unauthenticated" });

    const expired = await collectAntigravityReport(new AbortController().signal, {
      findBinaryImpl: async () => "/usr/local/bin/agy",
      readFileImpl: async () => null,
      execFileImpl: async () => {
        throw Object.assign(new Error("exit 1"), {
          stderr: "HTTP 401 token expired Bearer SECRET_456",
        });
      },
    });
    expect(expired).toEqual({ status: "expired" });

    const err = await collectAntigravityReport(new AbortController().signal, {
      findBinaryImpl: async () => "/usr/local/bin/agy",
      readFileImpl: async () => null,
      execFileImpl: async () => {
        throw Object.assign(new Error("crash SECRET_789"), {
          stderr: "raw stack SECRET_789",
        });
      },
    });
    expect(err.status).toBe("error");
    if (err.status === "error") {
      expect(err.message).not.toContain("SECRET_789");
    }
  });

  it("секрет token из antigravity-oauth-token не утекает в ответ и ошибки collectAntigravityReport", async () => {
    const secretToken = "ya29.super-secret-antigravity-oauth-token";
    const readOauth = async (path: string) =>
      path.endsWith("antigravity-oauth-token")
        ? JSON.stringify({
            token: { access_token: secretToken, refresh_token: "1//secret-refresh" },
            id_token_email: "user@example.com",
          })
        : null;

    const okRes = await collectAntigravityReport(new AbortController().signal, {
      findBinaryImpl: async () => "/usr/local/bin/agy",
      readFileImpl: readOauth,
      execFileImpl: async () => ({ stdout: SAMPLE_AGY_JSON, stderr: "" }),
    });
    expect(okRes.status).toBe("ok");
    expect(JSON.stringify(okRes)).not.toContain(secretToken);
    expect(JSON.stringify(okRes)).not.toContain("1//secret-refresh");

    const badJsonRes = await collectAntigravityReport(new AbortController().signal, {
      findBinaryImpl: async () => "/usr/local/bin/agy",
      readFileImpl: readOauth,
      execFileImpl: async () => ({ stdout: `not json ${secretToken}`, stderr: "" }),
    });
    expect(badJsonRes.status).toBe("error");
    expect(JSON.stringify(badJsonRes)).not.toContain(secretToken);

    const statusErrRes = await collectAntigravityReport(new AbortController().signal, {
      findBinaryImpl: async () => "/usr/local/bin/agy",
      readFileImpl: readOauth,
      execFileImpl: async () => ({
        stdout: JSON.stringify({ status: "ERROR", error: `boom ${secretToken}` }),
        stderr: "",
      }),
    });
    expect(statusErrRes.status).toBe("error");
    expect(JSON.stringify(statusErrRes)).not.toContain(secretToken);
  });
});
