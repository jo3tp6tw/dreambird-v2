"""前文記憶：記住已經翻過的段落（只有原文），查某一段裡的名詞在前文哪些段落出現過、哪幾次最像。

目的只有一個：讓翻譯能跟前文對照用詞。所以
- 只查「前文」（順序在查詢位置之前的段落）；一個詞在前文沒出現過就沒有結果，這是正常的。
- 這裡不保存任何譯文或譯法，只保存原文、名詞的位置和向量。譯文由呼叫的一方自己從檔案讀。

這個檔案不依賴模型：切詞和算向量由外面傳進來的 featurize 負責，測試時可以換成假的。
"""
from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass
from typing import Callable, Iterable

import numpy as np


@dataclass
class Noun:
    word: str
    start: int
    end: int
    vector: np.ndarray  # 已正規化（長度 1）


# 一段文字 → 這段裡的名詞（含位置和向量）。同一個詞出現多次就有多筆。
Featurize = Callable[[str], list[Noun]]


def text_hash(text: str) -> str:
    return hashlib.sha1(text.encode("utf8")).hexdigest()


def spans_of(text: str, words: Iterable[str]) -> list[tuple[int, int]]:
    """words 在 text 裡每一次出現的位置。"""
    spans = []
    for w in words:
        if not w:
            continue
        at = text.find(w)
        while at >= 0:
            spans.append((at, at + len(w)))
            at = text.find(w, at + len(w))
    return spans


def overlaps(noun: Noun, spans: list[tuple[int, int]]) -> bool:
    return any(noun.start < end and start < noun.end for start, end in spans)


class FeatureCache:
    """名詞和向量的快取：記憶體一份，磁碟一份（以原文的雜湊為檔名），重開不用重算。"""

    def __init__(self, featurize: Featurize, cache_dir: str | None = None):
        self.featurize = featurize
        self.cache_dir = cache_dir
        self.memory: dict[str, list[Noun]] = {}
        self.computed = 0  # 實際算了幾次（測試和紀錄用）
        if cache_dir:
            os.makedirs(cache_dir, exist_ok=True)

    def _path(self, key: str) -> str:
        return os.path.join(self.cache_dir, key[:2], f"{key}.npz")

    def get(self, text: str) -> list[Noun]:
        key = text_hash(text)
        if key in self.memory:
            return self.memory[key]
        nouns = self._load(key)
        if nouns is None:
            nouns = self.featurize(text)
            self.computed += 1
            self._save(key, nouns)
        self.memory[key] = nouns
        return nouns

    def _load(self, key: str) -> list[Noun] | None:
        if not self.cache_dir:
            return None
        path = self._path(key)
        if not os.path.exists(path):
            return None
        try:
            data = np.load(path, allow_pickle=False)
            meta = json.loads(str(data["meta"]))
            vectors = data["vectors"].astype(np.float32)
            return [Noun(m[0], m[1], m[2], vectors[i]) for i, m in enumerate(meta)]
        except Exception:
            return None  # 壞掉的快取當作沒有，重新算

    def _save(self, key: str, nouns: list[Noun]) -> None:
        if not self.cache_dir:
            return
        path = self._path(key)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        vectors = np.stack([n.vector for n in nouns]).astype(np.float16) if nouns else np.zeros((0, 1), dtype=np.float16)
        meta = json.dumps([[n.word, n.start, n.end] for n in nouns], ensure_ascii=False)
        tmp = f"{path}.{os.getpid()}.tmp.npz"
        np.savez(tmp, vectors=vectors, meta=np.array(meta))
        os.replace(tmp, path)


@dataclass
class Paragraph:
    key: str
    order: tuple[int, int]
    source: str


class NovelMemory:
    """一部作品已登記的段落。"""

    def __init__(self, features: FeatureCache):
        self.features = features
        self.paragraphs: dict[str, Paragraph] = {}

    def remember(self, items: list[dict]) -> dict:
        """登記段落：{key, order: [章, 段], source}。同一個 key 再登記就覆蓋。回傳這次新算了幾段。"""
        before = self.features.computed
        for item in items:
            order = (int(item["order"][0]), int(item["order"][1]))
            source = str(item["source"])
            self.paragraphs[str(item["key"])] = Paragraph(str(item["key"]), order, source)
            self.features.get(source)
        return {"received": len(items), "computed": self.features.computed - before, "total": len(self.paragraphs)}

    def lookup(self, sources: list[str], before: tuple[int, int], exclude_words: list[str], top: int = 3) -> list[list[dict]]:
        """
        每個查詢段落：這段裡每個名詞（同一個詞只看第一次出現），在前文（order < before）出現過的段落裡，
        挑詞向量最像的 top 段。exclude_words（詞表裡的人名、術語）在查詢段落和前文段落都按位置扣掉：
        跟它們重疊的名詞不查、也不算出現過。前文沒出現過的詞不列出。
        """
        # 前文裡每個詞的出現：詞 → [(段落, 名詞)]
        occurrences: dict[str, list[tuple[Paragraph, Noun]]] = {}
        for p in self.paragraphs.values():
            if p.order < before:
                for noun in self.features.get(p.source):
                    occurrences.setdefault(noun.word, []).append((p, noun))

        # 前文段落裡要扣掉的位置：只有真的被拿來比的段落才算，算過的留著
        past_spans: dict[str, list[tuple[int, int]]] = {}

        def excluded_in_past(p: Paragraph, noun: Noun) -> bool:
            if p.key not in past_spans:
                past_spans[p.key] = spans_of(p.source, exclude_words)
            return overlaps(noun, past_spans[p.key])

        results = []
        for source in sources:
            spans = spans_of(source, exclude_words)
            words, seen = [], set()
            for noun in self.features.get(source):
                if noun.word in seen or overlaps(noun, spans):
                    continue
                seen.add(noun.word)
                best: dict[str, tuple[float, Paragraph]] = {}  # 一個段落裡出現多次時取最像的那次
                for p, past_noun in occurrences.get(noun.word, []):
                    if excluded_in_past(p, past_noun):
                        continue
                    sim = float(past_noun.vector @ noun.vector)
                    if p.key not in best or sim > best[p.key][0]:
                        best[p.key] = (sim, p)
                if not best:
                    continue
                # 一樣像的時候取比較近的（順序比較後面的）
                ranked = sorted(best.values(), key=lambda x: (-x[0], [-x[1].order[0], -x[1].order[1]]))[:top]
                words.append({
                    "word": noun.word,
                    "start": noun.start,
                    "end": noun.end,
                    "hits": [{"key": p.key, "similarity": round(sim, 4)} for sim, p in ranked],
                })
            results.append(words)
        return results


class Memory:
    """所有作品的記憶，共用一份快取。"""

    def __init__(self, featurize: Featurize, cache_dir: str | None = None):
        self.features = FeatureCache(featurize, cache_dir)
        self.novels: dict[str, NovelMemory] = {}

    def novel(self, novel_id: str) -> NovelMemory:
        if novel_id not in self.novels:
            self.novels[novel_id] = NovelMemory(self.features)
        return self.novels[novel_id]
