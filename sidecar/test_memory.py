"""不用模型的測試：python -m unittest test_memory（在 sidecar/ 裡執行）。

假的 featurize：以空白切詞，每個詞的向量由「詞＋它後面那個詞」決定，
所以同一個詞後面接的詞一樣時最像，用來模擬「看前後文」。
"""
import shutil
import tempfile
import unittest

import numpy as np

from memory import Memory, Noun, spans_of
from server import BadRequest, handle


def unit(seed: str) -> np.ndarray:
    rng = np.random.default_rng(abs(hash(seed)) % (2**32))
    v = rng.normal(size=16).astype(np.float32)
    return v / np.linalg.norm(v)


def fake_featurize(text: str) -> list[Noun]:
    nouns, at = [], 0
    words = text.split(" ")
    for i, w in enumerate(words):
        start = text.index(w, at)
        at = start + len(w)
        following = words[i + 1] if i + 1 < len(words) else ""
        v = unit(w) * 0.2 + unit(w + "|" + following)
        nouns.append(Noun(w, start, at, v / np.linalg.norm(v)))
    return nouns


def paragraph(key, order, source):
    return {"key": key, "order": list(order), "source": source}


class LookupTest(unittest.TestCase):
    def setUp(self):
        self.memory = Memory(fake_featurize)
        self.novel = self.memory.novel("n")
        self.novel.remember([
            paragraph("c1#0", (0, 0), "레벨 디자인 회의"),
            paragraph("c1#1", (0, 1), "레벨 경험치 상승"),
            paragraph("c1#2", (0, 2), "오늘 날씨"),
            paragraph("c2#0", (1, 0), "레벨 디자인 수정"),
        ])

    def words(self, source, before, exclude=(), top=3):
        return {w["word"]: [h["key"] for h in w["hits"]] for w in self.novel.lookup([source], before, list(exclude), top)[0]}

    def test_only_words_seen_before_are_listed(self):
        found = self.words("레벨 디자인 처음", (2, 0))
        self.assertIn("레벨", found)
        self.assertIn("디자인", found)
        self.assertNotIn("처음", found)  # 前文沒出現過：不列出，這是正常的

    def test_most_similar_context_first(self):
        found = self.words("레벨 디자인 처음", (2, 0))
        self.assertEqual(set(found["레벨"][:2]), {"c1#0", "c2#0"})  # 後面一樣接「디자인」的兩段最像
        self.assertEqual(found["레벨"][2], "c1#1")
        self.assertEqual(self.words("레벨 디자인 처음", (2, 0), top=1)["레벨"], ["c2#0"])  # 一樣像時取比較近的

    def test_only_paragraphs_before_the_position(self):
        self.assertEqual(self.words("레벨 디자인", (1, 0))["레벨"][0], "c1#0")  # c2#0 不是前文
        self.assertNotIn("c2#0", self.words("레벨 디자인", (1, 0))["레벨"])
        self.assertEqual(self.words("레벨 디자인", (0, 0)), {})  # 前面什麼都沒有

    def test_excluded_words_are_removed_only_from_the_query(self):
        # 查詢段落：跟詞表詞位置重疊的名詞不查
        self.assertNotIn("레벨", self.words("레벨 디자인", (2, 0), exclude=["레벨"]))
        # 前文段落不扣：「레벨 디자인」是詞表詞，前文裡它裡面的「레벨」仍然算出現過，可以當參考段
        found = self.words("레벨 경험치", (2, 0), exclude=["레벨 디자인"])
        self.assertIn("c1#0", found["레벨"])
        self.assertIn("c1#1", found["레벨"])

    def test_same_key_is_replaced(self):
        self.novel.remember([paragraph("c1#2", (0, 2), "레벨 경험치 하락")])
        self.assertEqual(len(self.novel.paragraphs), 4)
        self.assertIn("c1#2", self.words("레벨 경험치", (2, 0))["레벨"])

    def test_one_hit_per_paragraph(self):
        self.novel.remember([paragraph("c1#3", (0, 3), "레벨 디자인 레벨 경험치")])
        hits = self.words("레벨 디자인", (2, 0), top=10)["레벨"]
        self.assertEqual(len(hits), len(set(hits)))

    def test_spans_of(self):
        self.assertEqual(spans_of("가나 가나다", ["가나"]), [(0, 2), (3, 5)])
        self.assertEqual(spans_of("가나", ["", "없음"]), [])


class CacheTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_features_are_computed_once_and_survive_restart(self):
        first = Memory(fake_featurize, self.dir)
        report = first.novel("n").remember([paragraph("a", (0, 0), "레벨 디자인"), paragraph("b", (0, 1), "레벨 디자인")])
        self.assertEqual(report, {"received": 2, "computed": 1, "total": 2})  # 一樣的原文只算一次

        def must_not_run(_text):
            raise AssertionError("應該從磁碟快取讀")

        second = Memory(must_not_run, self.dir)
        second.novel("n").remember([paragraph("a", (0, 0), "레벨 디자인")])
        nouns = second.features.get("레벨 디자인")
        self.assertEqual([(n.word, n.start, n.end) for n in nouns], [("레벨", 0, 2), ("디자인", 3, 6)])
        self.assertAlmostEqual(float(np.linalg.norm(nouns[0].vector)), 1.0, places=2)

    def test_paragraph_without_nouns(self):
        memory = Memory(lambda _t: [], self.dir)
        memory.novel("n").remember([paragraph("a", (0, 0), "……")])
        self.assertEqual(Memory(lambda _t: [], self.dir).features.get("……"), [])


class RouteTest(unittest.TestCase):
    def setUp(self):
        self.memory = Memory(fake_featurize)

    def test_routes(self):
        self.assertEqual(handle(self.memory, "GET", "/health", {}), (200, {"status": "ok"}))
        status, body = handle(self.memory, "PUT", "/novels/n/paragraphs", {"paragraphs": [paragraph("a", (0, 0), "레벨 디자인")]})
        self.assertEqual((status, body["total"]), (200, 1))
        status, body = handle(self.memory, "POST", "/novels/n/lookup", {"sources": ["레벨 회의"], "before": [0, 1]})
        self.assertEqual(status, 200)
        self.assertEqual(body["results"][0][0]["word"], "레벨")
        self.assertEqual(body["results"][0][0]["hits"][0]["key"], "a")
        self.assertEqual(handle(self.memory, "GET", "/nope", {})[0], 404)

    def test_novels_do_not_share_paragraphs(self):
        handle(self.memory, "PUT", "/novels/n/paragraphs", {"paragraphs": [paragraph("a", (0, 0), "레벨 디자인")]})
        _, body = handle(self.memory, "POST", "/novels/other/lookup", {"sources": ["레벨"], "before": [9, 9]})
        self.assertEqual(body["results"], [[]])

    def test_bad_requests(self):
        for method, path, body in [
            ("PUT", "/novels/n/paragraphs", {}),
            ("PUT", "/novels/n/paragraphs", {"paragraphs": [{"key": "a", "source": "x", "order": [0]}]}),
            ("POST", "/novels/n/lookup", {"sources": "x", "before": [0, 0]}),
            ("POST", "/novels/n/lookup", {"sources": ["x"], "before": [0]}),
            ("POST", "/novels/n/lookup", {"sources": ["x"], "before": [0, 0], "top": 0}),
        ]:
            with self.assertRaises(BadRequest):
                handle(self.memory, method, path, body)


if __name__ == "__main__":
    unittest.main()
