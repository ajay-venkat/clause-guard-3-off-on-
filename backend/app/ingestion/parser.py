from __future__ import annotations

import io
import re
from collections import Counter
from typing import Literal

from app.models import PageSpan, ParsedDocument


class ScannedPDFError(ValueError):
    """Raised when a PDF contains little or no extractable text (OCR required)."""


class MalformedDocumentError(ValueError):
    """Raised when an uploaded PDF, DOCX, or TXT file cannot be safely parsed."""


def _dehyphenate(text: str) -> str:
    """Rejoin words hyphenated across line breaks while preserving true compound hyphens."""
    return re.sub(r"([A-Za-z])-\s*\n\s*([a-z])", r"\1\2", text)


def _strip_repeated_headers_footers(pages: list[str]) -> tuple[list[str], list[str]]:
    """Strip exact short lines repeated on >= 60% of pages (minimum 3 pages)."""
    if len(pages) < 3:
        return pages, []

    line_counts: Counter[str] = Counter()
    for page in pages:
        unique_lines = {ln.strip() for ln in page.splitlines() if 0 < len(ln.strip()) <= 90}
        for ln in unique_lines:
            line_counts[ln] += 1

    threshold = max(2, int(len(pages) * 0.6))
    repeated = {ln for ln, count in line_counts.items() if count >= threshold}
    if not repeated:
        return pages, []

    cleaned_pages: list[str] = []
    for page in pages:
        kept = [ln for ln in page.splitlines() if ln.strip() not in repeated]
        cleaned_pages.append("\n".join(kept))

    warnings = [f"Stripped {len(repeated)} repeated header/footer line(s) across {len(pages)} pages."]
    return cleaned_pages, warnings


def _build_page_spans(raw_pages: list[str], source_format: Literal["pdf", "docx", "txt", "md"], warnings: list[str]) -> ParsedDocument:
    cleaned_pages: list[str] = []
    for page in raw_pages:
        norm = page.replace("\r\n", "\n").replace("\r", "\n")
        norm = _dehyphenate(norm)
        norm = re.sub(r"[ \t]+", " ", norm)
        norm = re.sub(r"\n{3,}", "\n\n", norm).strip()
        cleaned_pages.append(norm)

    cleaned_pages, hf_warnings = _strip_repeated_headers_footers(cleaned_pages)
    warnings.extend(hf_warnings)

    spans: list[PageSpan] = []
    cursor = 0
    full_parts: list[str] = []
    for idx, page_text in enumerate(cleaned_pages, start=1):
        start = cursor
        end = start + len(page_text)
        spans.append(PageSpan(page_number=idx, start_char=start, end_char=end, text=page_text))
        full_parts.append(page_text)
        cursor = end + 2  # "\n\n" separator

    full_text = "\n\n".join(full_parts)
    words = [w for w in re.split(r"\s+", full_text) if w]
    return ParsedDocument(
        text=full_text,
        pages=spans,
        source_format=source_format,
        warnings=warnings,
        char_count=len(full_text),
        word_count=len(words),
    )


def parse_pdf_bytes(data: bytes) -> ParsedDocument:
    """Parse text-based PDFs via PyMuPDF and reject scanned/image-only PDFs."""
    try:
        import fitz  # PyMuPDF
    except ImportError as exc:
        raise MalformedDocumentError("PyMuPDF (pymupdf) is not installed.") from exc

    try:
        doc = fitz.open(stream=data, filetype="pdf")
    except Exception as exc:
        raise MalformedDocumentError(f"Malformed or encrypted PDF: {exc}") from exc

    try:
        if doc.page_count == 0:
            raise MalformedDocumentError("PDF contains zero pages.")

        raw_pages: list[str] = []
        image_pages = 0
        for page in doc:
            txt = page.get_text("text") or ""
            raw_pages.append(txt)
            if len(re.sub(r"\s+", "", txt)) < 25 and page.get_images(full=True):
                image_pages += 1

        combined_non_ws = re.sub(r"\s+", "", "".join(raw_pages))
        avg_chars_per_page = len(combined_non_ws) / max(1, doc.page_count)
        if len(combined_non_ws) < 40 or (image_pages / max(1, doc.page_count) >= 0.7 and avg_chars_per_page < 50):
            raise ScannedPDFError(
                "Scanned PDF detected: insufficient extractable text layer. "
                "ClauseGuard offline mode requires non-scanned, text-based PDFs."
            )

        warnings: list[str] = []
        if image_pages > 0:
            warnings.append(f"{image_pages} page(s) appeared image-heavy and may contain unextracted text.")
        return _build_page_spans(raw_pages, "pdf", warnings)
    finally:
        doc.close()


def parse_docx_bytes(data: bytes) -> ParsedDocument:
    """Parse DOCX files preserving paragraph boundaries."""
    try:
        from docx import Document
    except ImportError as exc:
        raise MalformedDocumentError("python-docx is not installed.") from exc

    try:
        doc = Document(io.BytesIO(data))
    except Exception as exc:
        raise MalformedDocumentError(f"Malformed DOCX file: {exc}") from exc

    paragraphs = [p.text.strip() for p in doc.paragraphs if p.text.strip()]
    joined = "\n\n".join(paragraphs)
    if len(joined) < 30:
        raise MalformedDocumentError("DOCX file contains insufficient readable text.")
    return _build_page_spans([joined], "docx", [])


def parse_text_bytes(data: bytes, source_format: Literal["txt", "md"] = "txt") -> ParsedDocument:
    """Parse UTF-8 plain text or Markdown contracts."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        text = data.decode("latin-1", errors="replace")

    if len(text.strip()) < 30:
        raise MalformedDocumentError("Uploaded text file is too short to review.")
    pages = text.split("\f") if "\f" in text else [text]
    return _build_page_spans(pages, source_format, [])


def parse_contract_file(file_name: str, data: bytes) -> ParsedDocument:
    """Dispatch document parser based on file extension."""
    if not data:
        raise MalformedDocumentError("Uploaded file is empty.")

    lower = file_name.lower()
    if lower.endswith(".pdf"):
        return parse_pdf_bytes(data)
    if lower.endswith(".docx"):
        return parse_docx_bytes(data)
    if lower.endswith(".md"):
        return parse_text_bytes(data, "md")
    if lower.endswith(".txt"):
        return parse_text_bytes(data, "txt")
    raise MalformedDocumentError("Unsupported file format. Accepted formats: PDF, DOCX, TXT, MD.")
