"""切詞（Kiwi）和詞向量（BGE-m3-ko 第 18 層）。

- 名詞：Kiwi 的 NNG／NNP／SL；黏在一起的名詞（和數字）併成一個（가상+현실 → 가상현실、3+관왕 → 3관왕）。
- 詞向量：BGE 會同時看前後文，所以同一個詞在不同句子裡向量不同。取這個詞涵蓋的 token 在第 18 層的向量平均。
  第 18 層是實驗裡分辨「同一個詞是不是同一個意思」最好的一層。
- 位置用 Kiwi 給的字元位置，不是用字串搜尋，所以同一段裡出現兩次、或剛好是別的詞的一部分時不會算錯。
"""
from __future__ import annotations

import os

import numpy as np

from memory import Noun

LAYER = 18
NOUN_TAGS = {"NNG", "NNP", "SL"}
MAX_TOKENS = 512


def noun_spans(tokens, text: str) -> list[tuple[str, int, int]]:
    """Kiwi 的 token → 名詞（詞、開始、結束）。相鄰（中間沒有空白）的名詞和數字併成一個。"""
    groups, current = [], []
    for t in tokens:
        if t.tag in NOUN_TAGS or t.tag == "SN":
            if current and current[-1].start + current[-1].len == t.start:
                current.append(t)
            else:
                if current:
                    groups.append(current)
                current = [t]
        else:
            if current:
                groups.append(current)
            current = []
    if current:
        groups.append(current)

    spans = []
    for group in groups:
        if not any(t.tag in NOUN_TAGS for t in group):
            continue  # 只有數字不算
        start, end = group[0].start, group[-1].start + group[-1].len
        spans.append((text[start:end], start, end))
    return spans


class Featurizer:
    def __init__(self, model_dir: str | None = None, threads: int = 4, device: str | None = None):
        import torch
        from kiwipiepy import Kiwi
        from transformers import AutoModel, AutoTokenizer

        model_dir = model_dir or os.environ.get("BGE_MODEL_DIR")
        if not model_dir or not os.path.isdir(model_dir):
            raise RuntimeError(f"找不到 BGE 模型資料夾（BGE_MODEL_DIR）：{model_dir}")
        # 預設 cpu；設 BGE_DEVICE=cuda:1 可放到 GPU（例如和 LLM 分開卡）
        self.device = device or os.environ.get("BGE_DEVICE", "cpu")
        torch.set_num_threads(threads)  # 不要搶走翻譯模型的 CPU
        self.torch = torch
        self.kiwi = Kiwi()
        self.tokenizer = AutoTokenizer.from_pretrained(model_dir)
        self.model = AutoModel.from_pretrained(model_dir).eval().to(self.device)

    def __call__(self, text: str) -> list[Noun]:
        spans = noun_spans(self.kiwi.tokenize(text), text)
        if not spans:
            return []
        with self.torch.no_grad():
            enc = self.tokenizer(text, return_tensors="pt", return_offsets_mapping=True, truncation=True, max_length=MAX_TOKENS)
            offsets = enc.pop("offset_mapping")[0].tolist()
            enc = {k: v.to(self.device) for k, v in enc.items()}
            hidden = self.model(**enc, output_hidden_states=True).hidden_states[LAYER][0].float().cpu().numpy()
        nouns = []
        for word, start, end in spans:
            index = [i for i, (a, b) in enumerate(offsets) if b > a and a < end and b > start]
            if not index:
                continue  # 段落太長被截掉的部分沒有向量，不查
            vector = hidden[index].astype(np.float32).mean(0)
            norm = float(np.linalg.norm(vector))
            if norm == 0:
                continue
            nouns.append(Noun(word, start, end, vector / norm))
        return nouns
