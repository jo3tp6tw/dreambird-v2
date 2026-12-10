import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createHttpVerifier } from "./http";

const args = { problem: "P", note: "N", criteria: { q: "D" }, candidates: ["甲", "乙"] };
const answering = (body: string, status = 200) => createHttpVerifier({ baseUrl: "http://v/", fetch: (async () => new Response(body, { status })) as typeof fetch });

describe("verifier（HTTP）", () => {
  it("送出任務、標準、候選；回應前面的空白（保持連線用）不影響", async () => {
    let sent: unknown;
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        sent = { url: req.url, body: JSON.parse(raw) };
        res.write("  ");
        setTimeout(() => res.end('{"index":1,"scores":[0.4,0.6]}'), 20);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const verifier = createHttpVerifier({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      expect(await verifier.select({ ...args, signal: new AbortController().signal })).toEqual({ index: 1, scores: [0.4, 0.6] });
      expect(sent).toEqual({ url: "/select", body: args });
    } finally {
      server.close();
    }
  });

  it("服務回報失敗、非 200、格式不對、編號超出範圍都丟錯", async () => {
    await expect(answering('  {"error":"no readable scores"}').select(args)).rejects.toMatchObject({ kind: "failed", message: expect.stringContaining("no readable scores") });
    await expect(answering("{}", 400).select(args)).rejects.toMatchObject({ kind: "failed" });
    await expect(answering("<html>").select(args)).rejects.toMatchObject({ kind: "invalid-response" });
    await expect(answering('{"index":2,"scores":[0.4,0.6]}').select(args)).rejects.toMatchObject({ kind: "invalid-response" });
    await expect(answering('{"index":0,"scores":[0.4]}').select(args)).rejects.toMatchObject({ kind: "invalid-response" });
  });

  it("連不上與取消分得開", async () => {
    const down = createHttpVerifier({ baseUrl: "http://v", fetch: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch });
    await expect(down.select(args)).rejects.toMatchObject({ kind: "unavailable" });
    await expect(down.select({ ...args, signal: AbortSignal.abort() })).rejects.toMatchObject({ kind: "aborted" });
  });
});
