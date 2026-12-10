import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LlmError } from "../../ports/llm";
import { type SelectArgs, type Verifier, VerifierError } from "../../ports/verifier";
import { createFakeModel } from "../../testing/fake-model";
import { withBestOf } from "./best-of";

const schema = z.object({ names: z.array(z.string()) });
const input = { system: "S", messages: [{ role: "user" as const, content: "Q" }], output: { type: "json" as const, schema } };
const names = (...list: string[]) => JSON.stringify({ names: list });
const badFormat = () => new LlmError("不是 JSON", "schema_validation", "fake");

function setup(replies: (string | Error)[], index: number | Error = 0) {
  const asked: SelectArgs[] = [];
  const verifier: Verifier = {
    async select(args) {
      asked.push(args);
      if (index instanceof Error) throw index;
      return { index, scores: args.candidates.map((_, i) => (i === index ? 1 : 0)) };
    },
  };
  const inner = createFakeModel(replies);
  return { asked, inner, model: withBestOf(inner, { verifier, criterion: "C" }) };
}

describe("withBestOf", () => {
  it("問三次，採用 verifier 選的那一份，用量加總", async () => {
    const { asked, inner, model } = setup([names("a"), names("b"), names("c")], 1);
    const result = await model.generate(input);
    expect(result.object).toEqual({ names: ["b"] });
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 3 });
    expect(inner.calls).toHaveLength(3);
    expect(asked[0]?.problem).toBe("S\n\nQ");
    expect(Object.values(asked[0]?.criteria ?? {})).toEqual(["C"]);
    expect(asked[0]?.candidates).toHaveLength(3);
  });

  it("內容一樣、只是順序不同，不用問 verifier", async () => {
    const { asked, model } = setup([names("a", "b"), names("b", "a"), names("a", "b")]);
    expect((await model.generate(input)).object).toEqual({ names: ["a", "b"] });
    expect(asked).toHaveLength(0);
  });

  it("格式不對的淘汰；三份都不對才失敗", async () => {
    const one = setup([badFormat(), names("b"), names("c")], 1);
    expect((await one.model.generate(input)).object).toEqual({ names: ["c"] });
    await expect(setup([badFormat()]).model.generate(input)).rejects.toThrow("不是 JSON");
  });

  it("連線或 verifier 出錯就失敗", async () => {
    await expect(setup([names("a"), new LlmError("斷線", "network", "fake")]).model.generate(input)).rejects.toThrow("斷線");
    await expect(setup([names("a"), names("b")], new VerifierError("壞了", "failed")).model.generate(input)).rejects.toThrow("壞了");
  });
});
