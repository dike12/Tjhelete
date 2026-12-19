from __future__ import annotations

import re

_WHITESPACE_RE = re.compile(r"\s+")

# Leading payment processor prefixes (order matters: longer/more specific first)
_LEADING_PREFIX_RES = [
    re.compile(r"^AMZN\s+MKTP\s+"),
    re.compile(r"^PAYPAL\s*\*\s*"),
    re.compile(r"^UBER\s*\*\s*"),
    re.compile(r"^SQ\s*\*\s*"),
    re.compile(r"^TST\s*\*\s*"),
    re.compile(r"^DD\s*\*\s*"),
    re.compile(r"^SP\s+"),
]

# Trailing Canadian location tokens and store numbers
_TRAILING_TOKEN_RES = [
    re.compile(r"\s+NORTH\s+YORK\s+ON(?:\s+CA)?$"),
    re.compile(r"\s+MISSISSAUGA\s+ON(?:\s+CA)?$"),
    re.compile(r"\s+TORONTO\s+ON(?:\s+CA)?$"),
    re.compile(r"\s+ON\s+CA$"),
    re.compile(r"\s+CANADA$"),
    re.compile(r"\s+NORTH\s+YORK$"),
    re.compile(r"\s+MISSISSAUGA$"),
    re.compile(r"\s+TORONTO$"),
    re.compile(r"\s+#\d+$"),
]


def clean_merchant_raw(raw: str) -> str:
    """Trim, uppercase, and collapse internal whitespace."""
    return _WHITESPACE_RE.sub(" ", raw.strip()).upper()


def normalize_merchant(raw: str) -> str:
    """Normalize merchant descriptors for deterministic matching."""
    cleaned = clean_merchant_raw(raw)
    text = cleaned

    # Strip leading processor prefixes repeatedly
    changed = True
    while changed:
        changed = False
        for pattern in _LEADING_PREFIX_RES:
            updated = pattern.sub("", text, count=1).strip()
            if updated != text:
                text = updated
                changed = True

    # Strip trailing city/province tokens and #1234 store numbers repeatedly
    changed = True
    while changed:
        changed = False
        for pattern in _TRAILING_TOKEN_RES:
            updated = pattern.sub("", text, count=1).strip()
            if updated != text:
                text = updated
                changed = True

    text = _WHITESPACE_RE.sub(" ", text).strip()
    return text if text else cleaned


def jaro_winkler(s1: str, s2: str, prefix_scale: float = 0.1) -> float:
    """Compute Jaro-Winkler similarity in [0.0, 1.0]."""
    if s1 == s2:
        return 1.0
    len1, len2 = len(s1), len(s2)
    if len1 == 0 or len2 == 0:
        return 0.0

    match_distance = max(max(len1, len2) // 2 - 1, 0)
    s1_matches = [False] * len1
    s2_matches = [False] * len2

    matches = 0
    for i in range(len1):
        start = max(0, i - match_distance)
        end = min(i + match_distance + 1, len2)
        for j in range(start, end):
            if s2_matches[j]:
                continue
            if s1[i] != s2[j]:
                continue
            s1_matches[i] = True
            s2_matches[j] = True
            matches += 1
            break

    if matches == 0:
        return 0.0

    k = 0
    transpositions = 0
    for i in range(len1):
        if not s1_matches[i]:
            continue
        while not s2_matches[k]:
            k += 1
        if s1[i] != s2[k]:
            transpositions += 1
        k += 1

    jaro = (
        (matches / len1)
        + (matches / len2)
        + ((matches - transpositions / 2.0) / matches)
    ) / 3.0

    prefix_len = 0
    for c1, c2 in zip(s1, s2):
        if c1 == c2 and prefix_len < 4:
            prefix_len += 1
        else:
            break

    return jaro + prefix_len * prefix_scale * (1.0 - jaro)


def token_jaccard(s1: str, s2: str) -> float:
    """Compute token Jaccard similarity in [0.0, 1.0]."""
    tokens1 = set(re.findall(r"[A-Z0-9]+", s1.upper()))
    tokens2 = set(re.findall(r"[A-Z0-9]+", s2.upper()))
    if not tokens1 and not tokens2:
        return 1.0
    if not tokens1 or not tokens2:
        return 0.0
    return len(tokens1 & tokens2) / len(tokens1 | tokens2)


def merchant_similarity(a: str, b: str) -> float:
    """Return max(jaro_winkler, token_jaccard) on normalized merchant names."""
    norm_a = normalize_merchant(a)
    norm_b = normalize_merchant(b)
    return max(jaro_winkler(norm_a, norm_b), token_jaccard(norm_a, norm_b))


def cards_match(card_a: str | None, card_b: str | None) -> bool:
    """Return True if two 4- or 5-digit card suffixes represent the same card."""
    if not card_a or not card_b:
        return False
    a = card_a.strip()
    b = card_b.strip()
    if a == b:
        return True
    if len(a) != len(b) and {len(a), len(b)} == {4, 5}:
        return a.endswith(b) or b.endswith(a)
    return False
