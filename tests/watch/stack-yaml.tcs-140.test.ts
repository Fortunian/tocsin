import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { FALLBACK_STACK_MAX_LINE_CHARS, StackParseError, parseStackYaml } from "../../src/watchlists/stack";
import { call, seedKey, seedList, storedDeps } from "./helpers.tcs-37";

// TCS-140 item 6: the stack YAML reader refuses a line over the cap (settings
// row watchlists.stack_max_line_chars, seeded 1000 by migration 0048) and
// trims comments and trailing space with indexOf + trimEnd, not a regex, so
// a long run of spaces costs linear time. Each test seeds its own key and list.

const ITEMS = "items:\n  - product: nginx\n    version: 1.24.0\n";

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("stack YAML reader: line cap", () => {
  it("migration 0048 seeds the cap row at 1000, and the code fallback is the same", async () => {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'watchlists.stack_max_line_chars'").first<{ value: string }>();
    expect(row?.value).toBe("1000");
    expect(FALLBACK_STACK_MAX_LINE_CHARS).toBe(1000);
  });

  it("a 1 MB body that is one 80,000-space line is refused in under 50 ms", () => {
    const body = ITEMS + " ".repeat(80_000) + "x\n" + "#".repeat(1_000_000 - 80_000 - ITEMS.length);
    const t0 = performance.now();
    expect(() => parseStackYaml(body, 1000)).toThrow(StackParseError);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("the trim of an 80,000-space line is linear when no cap applies", () => {
    const body = ITEMS + "    " + " ".repeat(80_000) + "x" + "\n";
    const t0 = performance.now();
    expect(() => parseStackYaml(body, Number.MAX_SAFE_INTEGER)).toThrow(StackParseError);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("a 1,000-char line is read; a 1,001-char line is refused with its line number", () => {
    const pad = (n: number) => {
      const head = "  - product: nginx";
      return head + " ".repeat(n - head.length - "# c".length) + "# c";
    };
    const ok = `items:\n${pad(1000)}\n    version: 1.24.0\n`;
    expect(pad(1000).length).toBe(1000);
    expect(parseStackYaml(ok, 1000).items).toEqual([{ product: "nginx", version: "1.24.0" }]);
    const bad = `items:\n${pad(1001)}\n    version: 1.24.0\n`;
    expect(() => parseStackYaml(bad, 1000)).toThrow(new StackParseError("line 2 is over 1000 characters"));
  });

  it("the cap is a CRLF-safe line length (the \\r is not counted against the user)", () => {
    const line = "  - product: " + "n".repeat(1000 - "  - product: ".length);
    expect(line.length).toBe(1000);
    const text = `items:\r\n${line}\r\n    version: 1\r\n`;
    expect(parseStackYaml(text, 1000).items[0].product).toHaveLength(1000 - "  - product: ".length);
  });
});

describe("stack YAML reader: comment trim", () => {
  it("a space or a tab before # starts a comment; a # inside a value is kept", () => {
    const text = 'items:\n  - product: nginx # note\n    version: "1.2#3"\n  - product: redis\t# tab note\n    version: 7.2.5   \n';
    expect(parseStackYaml(text, 1000).items).toEqual([
      { product: "nginx", version: "1.2#3" },
      { product: "redis", version: "7.2.5" },
    ]);
  });

  it("a whole-line comment and an indented comment are skipped", () => {
    const text = "# head\nitems:\n  # inner\n  - product: nginx\n    version: 1.24.0\n";
    expect(parseStackYaml(text, 1000).items).toEqual([{ product: "nginx", version: "1.24.0" }]);
  });
});

const upload = (yml: string): FormData => {
  const form = new FormData();
  form.append("tocsin.stack.yml", new Blob([yml], { type: "application/yaml" }), "tocsin.stack.yml");
  return form;
};

describe("stack upload route: the cap comes from the settings row", () => {
  it("row set to 50: a 60-char line answers 400 and stores nothing; under the cap the file is read", async () => {
    const key = await seedKey();
    const list = await seedList(key.id);
    const line60 = "  - product: nginx" + " ".repeat(39) + "# c";
    expect(line60).toHaveLength(60);
    const body60 = `items:\n${line60}\n    version: 1.24.0\n`;
    const before = await env.DB.prepare("SELECT value FROM settings WHERE key = 'watchlists.stack_max_line_chars'").first<{ value: string }>();
    await env.DB.prepare("UPDATE settings SET value = '50' WHERE key = 'watchlists.stack_max_line_chars'").run();
    try {
      const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, form: upload(body60) });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("line 2 is over 50 characters");
      expect(await storedDeps(list)).toEqual([]);
    } finally {
      await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'watchlists.stack_max_line_chars'").bind(before?.value ?? "1000").run();
    }
    // Same text, row back at 1000: the line is read (the answer is not the cap refusal).
    const res = await call("POST", `/v1/watchlists/${list}/stack`, { token: key.token, form: upload(body60) });
    const answer = (await res.json()) as { error?: string };
    expect(answer.error ?? "").not.toMatch(/is over/);
  });
});
