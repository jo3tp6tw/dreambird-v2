"""同一章用不同参数各翻一次，比较结果。不改翻译流程，只换参数。

    python scripts/batch-params.py            依序跑所有组（中断后再执行会接着跑）
    python scripts/batch-params.py --check    只确认每一组都能启动，不叫模型
    python scripts/batch-params.py --report   只重新产生比较表

所有组用同一份词表和视角（从 BASE 复制），只有翻译不同。结果在 data/param-test/：
summary.md（数字）、compare.md（逐段对照）、<组名>.txt（完整译文）。
"""
import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
POLY = ROOT.parent / "poly-strata"
PROTO = ROOT.parent / "rsi-dreambird" / "proto"
BASE, OUT = ROOT / "data" / "novels-qwen4", ROOT / "data" / "param-test"
NOVEL, CHAPTER, PORT = "novel-1", "1", 3100
BASE_NAME = "loop-t1.0-verifier"
WRITING = ("translate-text", "revise", "translate-title")    # 会写出译文的步骤：只改它们的参数

# (组名, loop, temperature, verifier, 思考强度)。快的先跑；同样的 loop 排在一起，少重启模型
VARIANTS = [
    ("loop-t1.0", True, 1.0, False, "high"),
    ("loop-t0.7", True, 0.7, False, "high"),
    ("loop-t0.3", True, 0.3, False, "high"),
    ("loop-t0", True, 0, False, "high"),
    ("loop-t0.7-xhigh", True, 0.7, False, "xhigh"),
    ("noloop-t1.0", False, 1.0, False, "high"),
    ("noloop-t0.7", False, 0.7, False, "high"),
    ("noloop-t0.3", False, 0.3, False, "high"),
    ("noloop-t0.7-verifier", False, 0.7, True, "high"),
    ("loop-t0.7-verifier", True, 0.7, True, "high"),
    ("loop-t0.3-verifier", True, 0.3, True, "high"),
]


def log(text):
    line = f"{time.strftime('%m-%d %H:%M:%S')} {text}"
    print(line, flush=True)
    with open(OUT / "run.log", "a", encoding="utf-8") as f:
        f.write(line + "\n")


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def write(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def request(url, method="GET", key=None, timeout=None):
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    with urllib.request.urlopen(urllib.request.Request(url, method=method, headers=headers), timeout=timeout) as r:
        return json.loads(r.read())


def up(url, key=None):
    try:
        request(url, key=key, timeout=5)
        return True
    except (OSError, ValueError):
        return False


def wait_up(name, url, key=None, seconds=300):
    end = time.time() + seconds
    while not up(url, key):
        if time.time() > end:
            raise RuntimeError(f"{name} 没有启动：{url}")
        time.sleep(2)


# ---------- 服务 ----------

def api_key():
    return read(POLY / "qwen4" / "loop.json")["api_key"]


def running_loop():
    """8080 上的模型有没有开 loop；没在跑是 None。"""
    out = subprocess.run(["powershell", "-NoProfile", "-Command",
                          "Get-CimInstance Win32_Process -Filter \"Name='strata-poly.exe'\" | Select -Expand CommandLine"],
                         capture_output=True, text=True).stdout.strip()
    return ("--loop-adapter" in out) if out else None


def use_model(loop):
    url = "http://127.0.0.1:8080/v1/models"
    if running_loop() is not loop or not up(url, api_key()):
        poly = str(POLY / "poly.cmd")
        log(f"启动模型：{'loop' if loop else 'noloop'}")
        subprocess.run(["cmd", "/c", poly, "stop"], stdout=subprocess.DEVNULL)
        time.sleep(5)
        subprocess.run(["cmd", "/c", poly, "start", "loop" if loop else "noloop"], stdout=subprocess.DEVNULL)
        wait_up("PolyStrata", url, api_key())
    if running_loop() is not loop:
        raise RuntimeError("模型的 loop 设定跟要测的不一样")


def spawn(args, log_name, **env):
    f = open(OUT / log_name, "ab")
    return subprocess.Popen([str(a) for a in args], cwd=ROOT, stdout=f, stderr=subprocess.STDOUT,
                            env={**os.environ, "PYTHONUTF8": "1", **env})


def start_helpers():
    """向量和 verifier 服务：已经开着就沿用。"""
    if not up("http://127.0.0.1:3320/health"):
        spawn([PROTO / ".venv/Scripts/python.exe", "sidecar/server.py", "--port", "3320", "--cache", "data/novels-qwen4-memory"],
              "memory.log", BGE_MODEL_DIR=str(PROTO / "models/bge-m3-ko"), BGE_DEVICE="cpu")
    if not up("http://127.0.0.1:3330/health"):
        spawn([POLY / "verifier/.venv/Scripts/python.exe", POLY / "verifier/serve_verify.py"], "verifier.log")
    wait_up("向量服务", "http://127.0.0.1:3320/health")
    wait_up("verifier", "http://127.0.0.1:3330/health")


class Dreambird:
    def __init__(self, name, verifier):
        env = {"LLM_PROVIDER": "polystrata", "POLYSTRATA_MODEL": "qwen4-35b-a3b-ud-q4_k_xl", "POLYSTRATA_API_KEY": api_key(),
               "PROFILES_FILE": str(OUT / name / "profiles.json"), "WORD_MEMORY_URL": "http://127.0.0.1:3320",
               "NOVELS_DIR": str(novels_dir(name)), "PORT": str(PORT)}
        if verifier:
            env["VERIFIER_URL"] = "http://127.0.0.1:3330"
        self.process = spawn(["node", "--import", "tsx", "src/main.ts"], "dreambird.log", **env)

    def __enter__(self):
        try:
            wait_up("dreambird", f"http://127.0.0.1:{PORT}/health", seconds=60)
            if self.process.poll() is not None:
                raise RuntimeError("dreambird 启动失败，看 dreambird.log")
        except BaseException:
            self.process.kill()
            raise
        return f"http://127.0.0.1:{PORT}/novels/{NOVEL}/chapters/{CHAPTER}"

    def __exit__(self, *_):
        self.process.kill()
        self.process.wait()


# ---------- 每一组 ----------

def novels_dir(name):
    return BASE if name == BASE_NAME else OUT / name / "novels"


def analysis(name):
    path = novels_dir(name) / NOVEL / "analysis" / f"{CHAPTER}.json"
    return read(path) if path.exists() else {}


def finished(name):
    return "title" in analysis(name)


def prepare(name, temperature, effort):
    """复制原文、词表、视角；写这一组的参数。已经准备过就不动进度。"""
    (OUT / name).mkdir(parents=True, exist_ok=True)
    profiles = read(ROOT / "config" / "profiles.qwen4.json")
    for step in WRITING:
        profiles[step] = {**profiles[step], "temperature": temperature, "reasoning": {"effort": effort}}
    write(OUT / name / "profiles.json", profiles)
    target = novels_dir(name) / NOVEL
    if (target / "analysis" / f"{CHAPTER}.json").exists():
        return
    source = BASE / NOVEL
    (target / "analysis").mkdir(parents=True, exist_ok=True)
    shutil.copytree(source / "chapters", target / "chapters", dirs_exist_ok=True)
    for f in ("novel.json", "glossary.json"):
        shutil.copy2(source / f, target / f)
    write(target / "analysis" / f"{CHAPTER}.json", {k: v for k, v in read(source / "analysis" / f"{CHAPTER}.json").items()
                                                     if k not in ("translate", "title")})


def run(name, loop, temperature, verifier, effort):
    prepare(name, temperature, effort)
    use_model(loop)
    start_helpers()
    times = OUT / name / "seconds.json"
    with Dreambird(name, verifier) as url:
        for attempt in range(1, 4):                    # 失败就从断掉的小块接着跑
            started = time.time()
            error = None
            try:
                request(f"{url}/translate", "POST")
            except urllib.error.HTTPError as e:
                error = e.read().decode("utf-8", "replace")[:400]
            except OSError as e:
                error = str(e)
            write(times, (read(times) if times.exists() else []) + [round(time.time() - started)])
            if error is None:
                return
            log(f"{name} 第 {attempt} 次失败：{error}")
            use_model(loop)
    raise RuntimeError("试了 3 次都没跑完")


def wait_for_base():
    """第一次那轮（BASE）还在跑就等它；它用同一个模型，不能同时跑。"""
    result = ROOT / "data" / "qwen4-ch1-translate.json"
    if not finished(BASE_NAME):
        log("等现在这次跑完")
    while not finished(BASE_NAME) and not (result.exists() and result.stat().st_size > 0):
        time.sleep(20)
    time.sleep(10)
    log("现在这次跑完了" if finished(BASE_NAME) else f"现在这次没跑完：{result.read_text(encoding='utf-8')[:400]}")


# ---------- 比较 ----------

def not_traditional(text):
    """Big5 没有的汉字：几乎都是简体字。"""
    out = []
    for c in text:
        if "一" <= c <= "鿿":
            try:
                c.encode("cp950")
            except UnicodeEncodeError:
                out.append(c)
    return out


def report():
    source = read(BASE / NOVEL / "chapters" / "001.json")
    rows, texts = [], {}
    for name in [BASE_NAME] + [v[0] for v in VARIANTS]:
        if not finished(name):
            continue
        a = analysis(name)
        lines = {line["index"]: line["text"] for line in a["translate"]["lines"]}
        lines.update({line["index"]: line["text"] for line in a["title"]["lines"]})
        texts[name] = lines
        (OUT / f"{name}.txt").write_text("\n\n".join(t for _, t in sorted(lines.items())), encoding="utf-8")
        simplified = {i: not_traditional(t) for i, t in lines.items()}
        english = {i: [w for w in re.findall(r"[A-Za-z]{2,}", t) if w.lower() not in json.dumps(source[i], ensure_ascii=False).lower()]
                   for i, t in lines.items()}
        korean = {i: re.findall(r"[가-힯]+", t) for i, t in lines.items()}
        bad = [i for i in lines if simplified[i] or english[i] or korean[i]]
        f = OUT / name / "seconds.json"
        minutes = f"{sum(read(f)) / 60:.0f}" if f.exists() else "-"
        rows.append(f"| {name} | {minutes} | {len(bad)} / {len(lines)} | {sum(map(len, simplified.values()))} | "
                    f"{sum(map(len, english.values()))} | {sum(map(len, korean.values()))} |")
    (OUT / "summary.md").write_text("| 组 | 分钟 | 混字的段落 | 简体字数 | 英文词数 | 韩文词数 |\n|---|---|---|---|---|---|\n"
                                    + "\n".join(rows) + "\n", encoding="utf-8")
    parts = []
    for i, item in enumerate(source):
        original = item.get("paragraph") or item.get("title")
        if original and any(i in t for t in texts.values()):
            parts.append(f"### [{i}] {original}\n\n" + "\n".join(f"- **{n}**：{t.get(i, '')}" for n, t in texts.items()))
    (OUT / "compare.md").write_text("\n\n".join(parts) + "\n", encoding="utf-8")


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    if "--report" in sys.argv:
        return report()
    if "--check" in sys.argv:
        start_helpers()
        for name, _loop, temperature, verifier, effort in VARIANTS:
            prepare(name, temperature, effort)
            with Dreambird(name, verifier) as url:
                print(name, json.dumps(request(f"{url}/stages"), ensure_ascii=False)[:600], flush=True)
        return
    ctypes.windll.kernel32.SetThreadExecutionState(0x80000001)      # 跑的时候不让电脑睡眠
    wait_for_base()
    for variant in VARIANTS:
        name = variant[0]
        if finished(name):
            continue
        log(f"开始 {name}")
        try:
            run(*variant)
            log(f"完成 {name}")
        except Exception as e:                                       # 一组坏了不影响其他组
            log(f"跳过 {name}：{type(e).__name__}: {e}")
        try:
            report()
        except Exception as e:
            log(f"比较表没有产生（可以之后用 --report 重做）：{type(e).__name__}: {e}")
    report()
    log("全部结束")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
