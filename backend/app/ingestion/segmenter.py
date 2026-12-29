from __future__ import annotations

import re
from typing import Optional

from app.models import ChunkNode, ClauseLevel, ClauseNode, ParsedDocument

ARTICLE_RE = re.compile(r"^\s*(ARTICLE\s+[IVXLCDM\d]+)(?:\s*[-—:.]\s*(.*))?$", re.IGNORECASE)
SECTION_RE = re.compile(r"^\s*(?:SECTION|SEC\.)\s+(\d+(?:\.\d+)*)(?:\s*[-—:.]\s*(.*))?$", re.IGNORECASE)
NUM_CLAUSE_RE = re.compile(r"^\s*(\d+\.\d+(?:\.\d+)*(?:\([a-z0-9ivx]+\))?)\s+(.+)$")
SUB_ALPHA_RE = re.compile(r"^\s*\(([a-z]|[ivx]{1,4})\)\s+(.+)$", re.IGNORECASE)
ALL_CAPS_RE = re.compile(r"^([A-Z][A-Z0-9\s,&/\-()]{3,72})$")
CROSS_REF_RE = re.compile(r"\b((?:Article\s+[IVXLCDM\d]+)|(?:Section\s+\d+(?:\.\d+)*))\b", re.IGNORECASE)


_EMBED_TOKENIZER = None


def _get_embedding_tokenizer():
    global _EMBED_TOKENIZER
    if _EMBED_TOKENIZER is not None:
        return _EMBED_TOKENIZER
    try:
        from transformers import AutoTokenizer
        from app.config import settings

        _EMBED_TOKENIZER = AutoTokenizer.from_pretrained(settings.embedding_model_name, local_files_only=True)
    except Exception:
        _EMBED_TOKENIZER = False
    return _EMBED_TOKENIZER


def estimate_tokens(text: str) -> int:
    """Count tokens using the embedding model's tokenizer when cached, else conservative estimate."""
    tok = _get_embedding_tokenizer()
    if tok:
        return max(1, len(tok.encode(text, add_special_tokens=False)))
    return max(1, int(len(text.split()) * 1.35))


def extract_cross_refs(text: str) -> list[str]:
    seen: set[str] = set()
    refs: list[str] = []
    for match in CROSS_REF_RE.finditer(text):
        normalized = re.sub(r"\s+", " ", match.group(1)).strip()
        key = normalized.lower()
        if key not in seen:
            seen.add(key)
            refs.append(normalized)
    return refs


def _page_range_for_span(doc: ParsedDocument, start: int, end: int) -> tuple[int, int]:
    first_page = doc.pages[0].page_number if doc.pages else 1
    last_page = first_page
    matched = False
    for page in doc.pages:
        if page.end_char >= start and page.start_char <= end:
            if not matched:
                first_page = page.page_number
                matched = True
            last_page = page.page_number
    return (first_page, last_page)


def _split_sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z(])", text.strip())
    return [p for p in parts if p.strip()]


def _allocate_unique_id(base_id: str, used: set[str]) -> str:
    candidate = base_id
    suffix = 2
    while candidate in used:
        candidate = f"{base_id}-{suffix}"
        suffix += 1
    used.add(candidate)
    return candidate


def _classify_heading(line: str) -> Optional[tuple[str, ClauseLevel, str]]:
    stripped = line.strip()
    if not stripped or len(stripped) > 160:
        return None

    m = ARTICLE_RE.match(stripped)
    if m:
        num = m.group(1).upper().replace("ARTICLE ", "")
        title = (m.group(2) or m.group(1)).strip()
        return (f"ART-{num}", "article", title)

    m = SECTION_RE.match(stripped)
    if m:
        num = m.group(1)
        title = (m.group(2) or f"Section {num}").strip()
        return (f"SEC-{num}", "section", title)

    m = NUM_CLAUSE_RE.match(stripped)
    if m and len(stripped) < 120:
        num = m.group(1)
        title = m.group(2).strip()[:90]
        level: ClauseLevel = "subclause" if "(" in num else "clause"
        return (f"CL-{num}", level, title)

    m = SUB_ALPHA_RE.match(stripped)
    if m and len(stripped) < 120:
        label = m.group(1)
        title = m.group(2).strip()[:80]
        return (f"SUB-{label}", "subclause", title)

    m = ALL_CAPS_RE.match(stripped)
    if m and len(stripped.split()) <= 8 and not stripped.endswith("."):
        slug = re.sub(r"[^A-Z0-9]+", "-", stripped).strip("-")[:24]
        if slug:
            return (f"HDG-{slug}", "section", stripped.title())

    return None


def _split_long_block(
    clause_id: str,
    parent_id: Optional[str],
    level: ClauseLevel,
    heading: str,
    section_path: str,
    text: str,
    start_char: int,
    doc: ParsedDocument,
    max_tokens: int,
) -> tuple[list[ClauseNode], list[str]]:
    tokens = estimate_tokens(text)
    if tokens <= max_tokens:
        end_char = start_char + len(text)
        return (
            [
                ClauseNode(
                    clause_id=clause_id,
                    parent_id=parent_id,
                    level=level,
                    heading=heading,
                    text=text,
                    section_path=section_path,
                    page_range=_page_range_for_span(doc, start_char, end_char),
                    char_span=(start_char, end_char),
                    token_count=tokens,
                    cross_refs=extract_cross_refs(text),
                )
            ],
            [],
        )

    sentences = _split_sentences(text)
    if len(sentences) <= 1:
        end_char = start_char + len(text)
        return (
            [
                ClauseNode(
                    clause_id=f"{clause_id}#1",
                    parent_id=parent_id,
                    level=level,
                    heading=heading,
                    text=text,
                    section_path=section_path,
                    page_range=_page_range_for_span(doc, start_char, end_char),
                    char_span=(start_char, end_char),
                    token_count=tokens,
                    part_index=1,
                    total_parts=1,
                    cross_refs=extract_cross_refs(text),
                )
            ],
            [f"Clause {clause_id} exceeded {max_tokens} tokens as a single sentence."],
        )

    parts: list[str] = []
    cur: list[str] = []
    cur_tokens = 0
    for s in sentences:
        st = estimate_tokens(s)
        if cur and cur_tokens + st > max_tokens:
            parts.append(" ".join(cur))
            cur = [s]
            cur_tokens = st
        else:
            cur.append(s)
            cur_tokens += st
    if cur:
        parts.append(" ".join(cur))

    nodes: list[ClauseNode] = []
    cursor = start_char
    total = len(parts)
    for idx, part_text in enumerate(parts, start=1):
        found = doc.text.find(part_text[:40], cursor)
        p_start = found if found != -1 else cursor
        p_end = min(len(doc.text), p_start + len(part_text))
        cursor = p_end
        nodes.append(
            ClauseNode(
                clause_id=f"{clause_id}#{idx}",
                parent_id=parent_id,
                level=level,
                heading=f"{heading} (Part {idx}/{total})",
                text=part_text,
                section_path=section_path,
                page_range=_page_range_for_span(doc, p_start, p_end),
                char_span=(p_start, p_end),
                token_count=estimate_tokens(part_text),
                part_index=idx,
                total_parts=total,
                cross_refs=extract_cross_refs(part_text),
            )
        )
    return nodes, [f"Split oversized clause {clause_id} ({tokens} tokens) into {total} parts at sentence boundaries."]


def segment_contract(doc: ParsedDocument, max_tokens: int = 450) -> tuple[list[ClauseNode], list[str], int]:
    """Segment a ParsedDocument into a best-effort hierarchical clause tree with fallback windows."""
    warnings: list[str] = list(doc.warnings)
    text = doc.text
    lines = text.splitlines(keepends=True)

    raw_blocks: list[tuple[str, ClauseLevel, str, int, list[str]]] = []
    used_ids: set[str] = set()
    offset = 0

    current_id: Optional[str] = None
    current_level: ClauseLevel = "section"
    current_heading = "Preamble"
    current_start = 0
    current_lines: list[str] = []

    for line in lines:
        classified = _classify_heading(line)
        if classified is not None:
            if current_id is not None and "".join(current_lines).strip():
                raw_blocks.append((current_id, current_level, current_heading, current_start, current_lines))
            elif current_id is None and "".join(current_lines).strip():
                raw_blocks.append(("PREAMBLE", "section", "Preamble", 0, current_lines))
            base_id, lvl, heading = classified
            current_id = _allocate_unique_id(base_id, used_ids)
            current_level = lvl
            current_heading = heading
            current_start = offset
            current_lines = [line]
        else:
            current_lines.append(line)
        offset += len(line)

    if current_id is not None and "".join(current_lines).strip():
        raw_blocks.append((current_id, current_level, current_heading, current_start, current_lines))
    elif current_id is None and "".join(current_lines).strip():
        raw_blocks.append(("PREAMBLE", "section", "Preamble", 0, current_lines))

    # Fallback to sentence windows if document has no structured headings
    only_preamble = len(raw_blocks) == 0 or (len(raw_blocks) == 1 and raw_blocks[0][0] == "PREAMBLE")
    if only_preamble and len(text) > 900:
        warnings.append("No hierarchical headings detected; using sentence-window fallback segmentation.")
        sentences = _split_sentences(text)
        nodes: list[ClauseNode] = []
        buf: list[str] = []
        buf_tok = 0
        win_idx = 1
        cursor = 0
        for s in sentences:
            st = estimate_tokens(s)
            if buf and buf_tok + st > min(max_tokens, 350):
                chunk_text = " ".join(buf)
                start = text.find(chunk_text[:30], cursor)
                s_idx = start if start != -1 else cursor
                e_idx = min(len(text), s_idx + len(chunk_text))
                cursor = e_idx
                nodes.append(
                    ClauseNode(
                        clause_id=f"WIN-{win_idx}",
                        parent_id=None,
                        level="window",
                        heading=f"Window {win_idx}",
                        text=chunk_text,
                        section_path=f"Window {win_idx}",
                        page_range=_page_range_for_span(doc, s_idx, e_idx),
                        char_span=(s_idx, e_idx),
                        token_count=buf_tok,
                        cross_refs=extract_cross_refs(chunk_text),
                        fallback_warning="Sentence-window fallback",
                    )
                )
                win_idx += 1
                buf = [s]
                buf_tok = st
            else:
                buf.append(s)
                buf_tok += st
        if buf:
            chunk_text = " ".join(buf)
            s_idx = max(0, text.find(chunk_text[:30], cursor))
            e_idx = min(len(text), s_idx + len(chunk_text))
            nodes.append(
                ClauseNode(
                    clause_id=f"WIN-{win_idx}",
                    parent_id=None,
                    level="window",
                    heading=f"Window {win_idx}",
                    text=chunk_text,
                    section_path=f"Window {win_idx}",
                    page_range=_page_range_for_span(doc, s_idx, e_idx),
                    char_span=(s_idx, e_idx),
                    token_count=buf_tok,
                    cross_refs=extract_cross_refs(chunk_text),
                    fallback_warning="Sentence-window fallback",
                )
            )
        return nodes, warnings, 1

    # Assign parent relationships using level stack
    rank: dict[ClauseLevel, int] = {"article": 1, "section": 2, "clause": 3, "subclause": 4, "window": 1}
    stack: list[tuple[int, str, str]] = []
    clauses: list[ClauseNode] = []
    by_id: dict[str, ClauseNode] = {}
    max_depth = 1

    for cid, lvl, heading, start_char, block_lines in raw_blocks:
        body = "".join(block_lines).strip()
        lvl_rank = rank[lvl]
        while stack and stack[-1][0] >= lvl_rank:
            stack.pop()
        parent_id = stack[-1][1] if stack else None
        section_path = " > ".join([entry[2] for entry in stack] + [heading])
        depth = len(stack) + 1
        max_depth = max(max_depth, depth)

        split_nodes, split_warns = _split_long_block(
            cid, parent_id, lvl, heading, section_path, body, start_char, doc, max_tokens
        )
        warnings.extend(split_warns)

        for node in split_nodes:
            clauses.append(node)
            by_id[node.clause_id] = node
            if parent_id and parent_id in by_id:
                by_id[parent_id].children_ids.append(node.clause_id)

        if split_nodes:
            stack.append((lvl_rank, split_nodes[0].clause_id, heading))

    return clauses, warnings, max_depth


def segment_fixed_chunks(doc: ParsedDocument, chunk_tokens: int = 480, overlap_tokens: int = 64) -> list[ChunkNode]:
    """Fixed-token baseline splitter capped strictly inside the 512-token embedding window."""
    words = doc.text.split()
    if not words:
        return []

    effective_max = min(chunk_tokens, 496)
    words_per_chunk = max(40, int(effective_max / 1.35))
    overlap_words = max(0, int(overlap_tokens / 1.35))
    step = max(20, words_per_chunk - overlap_words)

    chunks: list[ChunkNode] = []
    cursor = 0
    idx = 0
    chunk_num = 1
    while idx < len(words):
        end_idx = min(len(words), idx + words_per_chunk)
        window = words[idx:end_idx]
        chunk_text = " ".join(window)
        while len(window) > 20 and estimate_tokens(chunk_text) > 512:
            end_idx -= 10
            window = words[idx:end_idx]
            chunk_text = " ".join(window)
        start = doc.text.find(window[0], cursor)
        s_idx = start if start != -1 else cursor
        e_idx = min(len(doc.text), s_idx + len(chunk_text))
        cursor = max(cursor, s_idx + max(1, len(chunk_text) // 2))
        chunks.append(
            ChunkNode(
                chunk_id=f"CHK-{chunk_num}",
                text=chunk_text,
                page_range=_page_range_for_span(doc, s_idx, e_idx),
                char_span=(s_idx, e_idx),
                token_count=estimate_tokens(chunk_text),
                heading=f"Chunk {chunk_num}",
            )
        )
        chunk_num += 1
        if end_idx >= len(words):
            break
        idx += step
    return chunks
