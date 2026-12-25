import io
import re
import tokenize

C_LIKE = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".java", ".kt", ".swift", ".c", ".cpp", ".h", ".hpp", ".cs"}
PYTHON = {".py"}
WS = re.compile(r"\s+")


def _blank(chars: list[str], start: int, end: int) -> None:
    for i in range(start, min(end, len(chars))):
        if chars[i] != "\n":
            chars[i] = " "


def _strip_c_like(text: str, suffix: str = "") -> str:
    chars = list(text)
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if c == "/" and nxt == "/":
            end = text.find("\n", i)
            end = n if end < 0 else end
            _blank(chars, i, end)
            i = end
        elif c == "/" and nxt == "*":
            end = text.find("*/", i + 2)
            end = n if end < 0 else end + 2
            _blank(chars, i, end)
            i = end
        elif text.startswith('"""', i):
            end = text.find('"""', i + 3)
            if end < 0:
                _blank(chars, i + 3, n)
                i = n
            else:
                _blank(chars, i + 3, end)
                i = end + 3
        elif (c == "@" and nxt == '"') or (c in "$@" and nxt in "$@" and text[i + 2:i + 3] == '"' and c != nxt):
            interp = c == "$" or nxt == "$"
            j = text.index('"', i) + 1
            seg_start = j
            while j < n:
                if text[j] == '"' and text[j + 1:j + 2] == '"':
                    j += 2
                elif text[j] == '"':
                    _blank(chars, seg_start, j)
                    break
                elif interp and text[j] == "{":
                    if text[j + 1:j + 2] == "{":
                        j += 2
                        continue
                    _blank(chars, seg_start, j)
                    depth = 1
                    j += 1
                    while j < n and depth > 0:
                        if text[j] == "{":
                            depth += 1
                        elif text[j] == "}":
                            depth -= 1
                        j += 1
                    seg_start = j
                else:
                    j += 1
            else:
                _blank(chars, seg_start, n)
            i = j + 1
        elif c == "$" and nxt == '"':
            j = i + 2
            seg_start = j
            while j < n and text[j] != "\n":
                if text[j] == "\\":
                    j += 2
                elif text[j] == '"':
                    _blank(chars, seg_start, j)
                    break
                elif text[j] == "{":
                    if text[j + 1:j + 2] == "{":
                        j += 2
                        continue
                    _blank(chars, seg_start, j)
                    depth = 1
                    j += 1
                    while j < n and depth > 0:
                        if text[j] == "{":
                            depth += 1
                        elif text[j] == "}":
                            depth -= 1
                        j += 1
                    seg_start = j
                else:
                    j += 1
            else:
                _blank(chars, seg_start, j)
            i = j + 1
        elif c == "'" and suffix == ".rs" and (nxt.isalpha() or nxt == "_") and (i + 2 >= n or text[i + 2] != "'"):
            i += 1
        elif c in "\"'":
            j = i + 1
            while j < n and text[j] != c and text[j] != "\n":
                j += 2 if text[j] == "\\" else 1
            _blank(chars, i + 1, j)
            i = j + 1
        elif c == "`":
            j = i + 1
            seg_start = j
            while j < n and text[j] != "`":
                if text[j] == "\\":
                    j += 2
                elif text[j] == "$" and text[j + 1:j + 2] == "{":
                    _blank(chars, seg_start, j)
                    depth = 1
                    j += 2
                    while j < n and depth > 0:
                        if text[j] == "{":
                            depth += 1
                        elif text[j] == "}":
                            depth -= 1
                        j += 1
                    seg_start = j
                else:
                    j += 1
            _blank(chars, seg_start, j)
            i = j + 1
        else:
            i += 1
    return "".join(chars)


def _strip_python(text: str) -> str | None:
    lines = text.splitlines(keepends=True)
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))
    chars = list(text)
    blank_types = {tokenize.COMMENT, tokenize.STRING}
    for name in ("FSTRING_MIDDLE", "TSTRING_MIDDLE"):
        if hasattr(tokenize, name):
            blank_types.add(getattr(tokenize, name))
    try:
        for tok in tokenize.generate_tokens(io.StringIO(text).readline):
            if tok.type in blank_types:
                start = offsets[tok.start[0] - 1] + tok.start[1]
                end = offsets[tok.end[0] - 1] + tok.end[1]
                if tok.type == tokenize.STRING:
                    quote = re.match(r"[A-Za-z]*('''|\"\"\"|'|\")", tok.string)
                    pad = len(quote.group(0)) if quote else 0
                    tail = len(quote.group(1)) if quote else 0
                    _blank(chars, start + pad, end - tail)
                else:
                    _blank(chars, start, end)
    except (tokenize.TokenError, IndentationError, SyntaxError):
        return None
    return "".join(chars)


def strip_code(text: str, suffix: str) -> str | None:
    if suffix in PYTHON:
        return _strip_python(text)
    if suffix in C_LIKE:
        return _strip_c_like(text, suffix)
    return None


def _word(ch: str) -> bool:
    return ch.isalnum() or ch in "_$"


def joined_view(stripped: str) -> tuple[str, list[int]]:
    out: list[str] = []
    line_of: list[int] = []
    line = 1
    pending_ws_line = None
    for ch in stripped:
        if ch.isspace():
            if pending_ws_line is None:
                pending_ws_line = line
            if ch == "\n":
                line += 1
            continue
        if pending_ws_line is not None and out and _word(out[-1]) and _word(ch):
            out.append(" ")
            line_of.append(pending_ws_line)
        pending_ws_line = None
        out.append(ch)
        line_of.append(line)
    return "".join(out), line_of


def structural_hits(text: str, suffix: str, patterns: list[re.Pattern | str]) -> list[tuple[int, int, int, str]]:
    stripped = strip_code(text, suffix)
    if stripped is None:
        return []
    joined, line_of = joined_view(stripped)
    hits = []
    for idx, pattern in enumerate(patterns):
        regex = pattern if isinstance(pattern, re.Pattern) else re.compile(pattern)
        for m in regex.finditer(joined):
            if m.end() <= m.start():
                continue
            first = line_of[m.start()]
            last = line_of[m.end() - 1]
            hits.append((idx, first, last, joined[m.start():m.end()]))
    return hits
