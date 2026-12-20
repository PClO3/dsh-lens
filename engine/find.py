"""dsh-cu-lens · OCR 文本归一化与「按名字找文字」。

PROTOCOL §B find.py 的契约：
    normalize(s)                                  -> str
    search(lines, query, near=None, limit=10)     -> [{"text","x","y","w","h","score","words"}, ...]

归一化（抗 OCR 噪声的三板斧）：
  * NFC（把组合字符归一）
  * 全角 → 半角（U+FF01..U+FF5E 平移 0xFEE0，U+3000 → 空格）
  * 去掉**所有**空白（含 \\u3000 / \\xa0 / 制表 / 零宽字符）+ lower()

匹配（词级拼框）：
  1. 先把 OCR 行的 words 按归一化文本拼成一条字符串，记录每个 word 的字符区间；
  2. query 在这条串里做子串扫描（找全部出现位置）；
  3. 命中的字符区间 → 取所有覆盖到的 word 框的**并集**（比整行框更贴文字）；
  4. score 按命中位置（整行 / 前缀 / 后缀 / 中间）+ 词边界质量给分；
  5. 子串匹配不到时再用「去标点」的宽松串兜底（分数打折），抗 OCR 把标点认错；
  6. ``near=(x, y)`` 时按到命中框中心的距离衰减加权，多命中时近者优先。

坐标系：lines 的 x/y/w/h 是**源图物理像素**（OCR 契约），命中框沿用同一坐标系。
"""

from __future__ import annotations

import unicodedata

# 零宽/不可见字符（OCR 偶尔会吐出来）
_INVISIBLE = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u2060\u00ad\ufeff"), None)

# CJK 标点（不在 U+FF01..U+FF5E 全角区里）单独折叠，保证「，。！？」与「,.!?」等价
_CJK_PUNCT = {
    0x3002: ".",   # 。
    0x3001: ",",   # 、
    0xFF64: ",",   # ､
    0xFF61: ".",   # ｡
}

# 宽松匹配时忽略的标点（ASCII + 中英文常用）
_PUNCT = set(",.;:!?'\"`~@#$%^&*()[]{}<>/\\|_-+=·•…—–‘’“”「」『』【】《》〈〉、。，；：！？")


def _fold_width(s: str) -> str:
    """全角 ASCII（U+FF01..U+FF5E）与全角空格 → 半角。"""
    out = []
    for ch in s:
        code = ord(ch)
        if code == 0x3000:                       # 全角空格
            out.append(" ")
        elif 0xFF01 <= code <= 0xFF5E:           # ！ .. ～ → ! .. ~
            out.append(chr(code - 0xFEE0))
        elif code == 0xFFE5:                     # 全角 yen
            out.append("¥")
        elif code in _CJK_PUNCT:                 # 。、､｡
            out.append(_CJK_PUNCT[code])
        else:
            out.append(ch)
    return "".join(out)


def normalize(s) -> str:
    """去掉所有空白、转小写、全角转半角、NFC 归一。空值返回 ""。"""
    if s is None:
        return ""
    text = str(s)
    text = unicodedata.normalize("NFC", text)
    text = text.translate(_INVISIBLE)
    text = _fold_width(text)
    text = text.lower()
    # str.split() 会吃掉全部 Unicode 空白（含 \u3000 / \xa0）
    return "".join(text.split())


def _loose(s) -> str:
    """宽松归一：在 normalize 基础上去掉标点（抗 OCR 标点错误）。"""
    return "".join(ch for ch in normalize(s) if ch not in _PUNCT)


def _is_word_char(ch: str) -> bool:
    return ch.isalnum() or "\u4e00" <= ch <= "\u9fff"


def _word_spans(words: list[dict]) -> tuple[str, list[tuple[int, int, dict]]]:
    """把一行 words 拼成归一化串，返回 (串, [(起点, 终点, word), ...])。"""
    parts: list[str] = []
    spans: list[tuple[int, int, dict]] = []
    pos = 0
    for w in words:
        text = normalize(w.get("text"))
        if not text:
            continue
        parts.append(text)
        spans.append((pos, pos + len(text), w))
        pos += len(text)
    return "".join(parts), spans


def _union_box(rects: list[dict]) -> dict:
    x0 = min(r["x"] for r in rects)
    y0 = min(r["y"] for r in rects)
    x1 = max(r["x"] + r["w"] for r in rects)
    y1 = max(r["y"] + r["h"] for r in rects)
    return {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}


def _box_of(line: dict, words: list[dict] | None) -> dict:
    """命中框：有覆盖词就取词框并集，否则退回整行框。"""
    if words:
        return _union_box(words)
    return {"x": float(line.get("x", 0) or 0), "y": float(line.get("y", 0) or 0),
            "w": float(line.get("w", 0) or 0), "h": float(line.get("h", 0) or 0)}


def _positions(haystack: str, needle: str) -> list[int]:
    """needle 在 haystack 中所有出现位置（含重叠）。"""
    if not needle or not haystack:
        return []
    out = []
    start = haystack.find(needle)
    while start >= 0:
        out.append(start)
        start = haystack.find(needle, start + 1)
    return out


def _match_line(line: dict, query: str, query_loose: str) -> list[dict]:
    """单行内的全部命中（未加权），返回候选 dict 列表。"""
    text = normalize(line.get("text"))
    words = line.get("words") or []
    concat, spans = _word_spans(words) if words else ("", [])
    if not concat:
        concat, spans = text, []

    hits: list[dict] = []
    for start in _positions(concat, query):
        end = start + len(query)
        covered = [w for (s, e, w) in spans if s < end and start < e]
        box = _box_of(line, covered)
        whole = (start == 0 and end == len(concat))
        if whole:
            score = 1.0
        elif start == 0 or end == len(concat):
            score = 0.92
        else:
            score = 0.85
        # 英文 query 落在单词中间（如 art ⊂ start）要打折
        if query.isascii() and query.isalpha() and covered:
            left_ok = start == 0 or not _is_word_char(concat[start - 1]) or \
                (spans and any(s == start for (s, e, w) in spans))
            right_ok = end == len(concat) or not _is_word_char(concat[end]) or \
                (spans and any(e == end for (s, e, w) in spans))
            if not (left_ok and right_ok):
                score *= 0.85
        hits.append({"text": line.get("text", ""), "score": score, "box": box,
                     "words": covered, "match": concat[start:end]})

    if not hits and query_loose:
        # 宽松兜底：去标点后仍找不到就换宽松串
        loose_concat = _loose(line.get("text"))
        for start in _positions(loose_concat, query_loose):
            end = start + len(query_loose)
            box = _box_of(line, None)
            score = 0.62
            if start == 0 and end == len(loose_concat):
                score = 0.70
            hits.append({"text": line.get("text", ""), "score": score, "box": box,
                         "words": [], "match": loose_concat[start:end]})
    return hits


def search(lines, query, near=None, limit: int = 10, min_score: float = 0.0) -> list[dict]:
    """在 OCR 行里按名字找文字。

    参数：
      lines  : OCR 行列表，每行 {text, x, y, w, h, words?:[{text,x,y,w,h}]}
      query  : 要匹配的文字（任意空白/全半角/大小写差异都能对上）
      near   : 可选 (x, y)，与命中的距离越近分越高
      limit  : 最多返回条数（<=0 不限）
      min_score: 分数下限（默认 0，不丢）
    返回：按 score 降序（同分按距离、出现顺序）的命中列表。
    """
    query_norm = normalize(query)
    if not query_norm or not lines:
        return []
    query_loose = _loose(query)
    near_x = near_y = None
    if near is not None:
        try:
            near_x, near_y = float(near[0]), float(near[1])
        except (TypeError, ValueError, IndexError):
            near_x = near_y = None

    results: list[dict] = []
    for idx, line in enumerate(lines):
        if not isinstance(line, dict):
            continue
        for hit in _match_line(line, query_norm, query_loose):
            box = hit["box"]
            score = hit["score"]
            dist = None
            if near_x is not None:
                cx = box["x"] + box["w"] / 2.0
                cy = box["y"] + box["h"] / 2.0
                dist = ((cx - near_x) ** 2 + (cy - near_y) ** 2) ** 0.5
                score = score / (1.0 + dist / 600.0)
            if score < min_score:
                continue
            results.append({
                "text": hit["text"],
                "match": hit["match"],
                "x": box["x"], "y": box["y"], "w": box["w"], "h": box["h"],
                "score": round(score, 3),
                "words": hit["words"],
                "line": idx + 1,
                "dist": None if dist is None else round(dist, 1),
            })

    results.sort(key=lambda r: (-r["score"], r["dist"] if r["dist"] is not None else 0.0,
                                r["line"]))
    if limit and limit > 0:
        results = results[: int(limit)]
    return results


def best(lines, query, near=None, min_score: float = 0.0):
    """最像的一个命中；没有返回 None。"""
    hits = search(lines, query, near=near, limit=1, min_score=min_score)
    return hits[0] if hits else None


__all__ = ["normalize", "search", "best"]
