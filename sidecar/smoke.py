"""用真的模型檢查三件事（要先設 BGE_MODEL_DIR）：python smoke.py

1. 同一個詞，意思一樣的段落比意思不同的段落像（캡슐：VR 艙 vs 藥的膠囊）。
2. 詞表裡的自創詞（마신）被扣掉後，不會把它切出來的碎片（신）拿去查。
3. 查詢位置之後的段落不會被查到。
"""
import sys

from features import Featurizer
from memory import Memory


def main() -> int:
    memory = Memory(Featurizer())
    novel = memory.novel("smoke")
    novel.remember([
        {"key": "c1#0", "order": [0, 0], "source": "가상현실에 접속할 수 있는 캡슐."},
        {"key": "c1#1", "order": [0, 1], "source": "감기약 캡슐을 물과 함께 삼켰다."},
        {"key": "c1#2", "order": [0, 2], "source": "신은 인간을 사랑했다."},
        {"key": "c2#0", "order": [1, 0], "source": "캡슐 안에서 눈을 떴다. 게임이 시작됐다."},
    ])
    failures = []

    def check(name: str, ok: bool, detail) -> None:
        print(("通過" if ok else "失敗"), name, detail)
        if not ok:
            failures.append(name)

    # 1. 意思一樣的比較像
    words = {w["word"]: w["hits"] for w in novel.lookup(["캡슐은 지구와 게임 세계를 연결해 주는 장치다."], (1, 0), [])[0]}
    hits = words.get("캡슐", [])
    check("캡슐：VR 艙排在藥的膠囊前面", [h["key"] for h in hits] == ["c1#0", "c1#1"], hits)

    # 2. 詞表詞的碎片不查
    # Kiwi 的切法會看前後文：這一句（作品裡的原句）會把 마신 切成 마＋신
    line = "“마신 부활요! 그래도 RPG랑 딱 어울리지 않나요?”"
    without = {w["word"] for w in novel.lookup([line], (1, 0), [])[0]}
    with_exclude = {w["word"] for w in novel.lookup([line], (1, 0), ["마신"])[0]}
    check("沒有扣掉時，마신 會被切成 신 去查（這是要避免的情況）", "신" in without, sorted(without))
    check("扣掉 마신 之後不查 신", "신" not in with_exclude, sorted(with_exclude))

    # 3. 只查前文
    keys = [h["key"] for w in novel.lookup(["캡슐에 누웠다."], (1, 0), [])[0] for h in w["hits"]]
    check("第 2 章開頭查不到第 2 章自己的段落", "c2#0" not in keys and "c1#0" in keys, keys)
    later = [h["key"] for w in novel.lookup(["캡슐에 누웠다."], (1, 1), [])[0] for h in w["hits"]]
    check("往後一段就查得到 c2#0", "c2#0" in later, later)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
