"""
Markdown to Atlassian Document Format (ADF) converter.

Converts common Markdown structures to ADF JSON for Jira Cloud API v3.
Jira Cloud comments use ADF (not Markdown, not wiki markup).

Supported conversions:
- Headings (# through ######)
- Bullet lists (- or * items, nested via indentation)
- Ordered lists (1. items)
- Code blocks (``` with optional language)
- Inline code (`code`)
- Bold (**text** or __text__)
- Italic (*text* or _text_)
- Strikethrough (~~text~~)
- Links ([text](url)), including nested inside bold/italic/strikethrough
- Bare URLs (auto-linked, e.g. a raw `https://...` with no [text](url) wrapper)
- Horizontal rules (--- or ***)
- Blockquotes (> text)
- Paragraphs (everything else)
- Checkboxes (- [ ] and - [x] rendered as list items with status prefix)
- Tables (GFM pipe tables, with a header row and --- separator)

Limitations:
- Table cell alignment (:---, ---:) is parsed but not applied — ADF has no cell-level align
- Images are not converted (passed as link text)
- Nested blockquotes are flattened
"""

import re
from typing import Any


def markdown_to_adf(markdown_text: str) -> dict:
    """
    Convert a Markdown string to Atlassian Document Format (ADF).

    Args:
        markdown_text: Markdown-formatted string

    Returns:
        ADF document dict ready to use as Jira comment body
    """
    lines = markdown_text.split('\n')
    doc_content = []
    i = 0

    while i < len(lines):
        line = lines[i]

        # Code block (fenced)
        if line.strip().startswith('```'):
            language = line.strip()[3:].strip() or None
            code_lines = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith('```'):
                code_lines.append(lines[i])
                i += 1
            i += 1  # skip closing ```
            node = {
                'type': 'codeBlock',
                'content': [{'type': 'text', 'text': '\n'.join(code_lines)}]
            }
            if language:
                node['attrs'] = {'language': language}
            doc_content.append(node)
            continue

        # Table (GFM pipe table: header row followed by a --- separator row)
        if _is_table_start(lines, i):
            table_node, i = _parse_table(lines, i)
            doc_content.append(table_node)
            continue

        # Horizontal rule
        if re.match(r'^(\s*[-*_]\s*){3,}$', line):
            doc_content.append({'type': 'rule'})
            i += 1
            continue

        # Heading
        heading_match = re.match(r'^(#{1,6})\s+(.+)$', line)
        if heading_match:
            level = len(heading_match.group(1))
            text = heading_match.group(2).strip()
            doc_content.append({
                'type': 'heading',
                'attrs': {'level': level},
                'content': _parse_inline(text)
            })
            i += 1
            continue

        # Blockquote
        if line.strip().startswith('>'):
            quote_lines = []
            while i < len(lines) and lines[i].strip().startswith('>'):
                # Strip the > prefix
                stripped = re.sub(r'^>\s?', '', lines[i])
                quote_lines.append(stripped)
                i += 1
            # Parse the blockquote content as paragraphs
            quote_content = _parse_block_content('\n'.join(quote_lines))
            doc_content.append({
                'type': 'blockquote',
                'content': quote_content
            })
            continue

        # Unordered list (- or * prefix, including checkboxes)
        if re.match(r'^(\s*)([-*])\s+', line):
            list_node, i = _parse_unordered_list(lines, i)
            doc_content.append(list_node)
            continue

        # Ordered list (1. prefix)
        if re.match(r'^(\s*)\d+\.\s+', line):
            list_node, i = _parse_ordered_list(lines, i)
            doc_content.append(list_node)
            continue

        # Empty line — skip
        if not line.strip():
            i += 1
            continue

        # Paragraph (collect consecutive non-empty, non-special lines)
        para_lines = []
        while i < len(lines):
            l = lines[i]
            if not l.strip():
                break
            if l.strip().startswith('```'):
                break
            if re.match(r'^#{1,6}\s+', l):
                break
            if re.match(r'^(\s*[-*])\s+', l):
                break
            if re.match(r'^(\s*)\d+\.\s+', l):
                break
            if l.strip().startswith('>'):
                break
            if re.match(r'^(\s*[-*_]\s*){3,}$', l):
                break
            if _is_table_start(lines, i):
                break
            para_lines.append(l)
            i += 1
        text = '\n'.join(para_lines)
        if text.strip():
            doc_content.append({
                'type': 'paragraph',
                'content': _parse_inline(text)
            })

    # Ensure we have at least one content node
    if not doc_content:
        doc_content.append({
            'type': 'paragraph',
            'content': [{'type': 'text', 'text': ''}]
        })

    return {
        'type': 'doc',
        'version': 1,
        'content': doc_content
    }


def _parse_block_content(text: str) -> list:
    """Parse text block into ADF paragraph nodes (for blockquote content)."""
    paragraphs = text.split('\n\n')
    result = []
    for para in paragraphs:
        para = para.strip()
        if para:
            result.append({
                'type': 'paragraph',
                'content': _parse_inline(para)
            })
    if not result:
        result.append({
            'type': 'paragraph',
            'content': [{'type': 'text', 'text': ''}]
        })
    return result


def _parse_unordered_list(lines: list, start: int) -> tuple:
    """Parse an unordered list starting at the given line index."""
    items = []
    base_indent = _get_indent(lines[start])
    i = start

    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1
            continue

        indent = _get_indent(line)
        match = re.match(r'^(\s*)([-*])\s+(.*)', line)
        if not match:
            break
        if indent < base_indent:
            break

        if indent > base_indent:
            # Nested list — recurse
            nested_node, i = _parse_unordered_list(lines, i)
            if items:
                items[-1]['content'].append(nested_node)
            continue

        item_text = match.group(3)

        # Handle checkboxes: - [ ] or - [x]
        checkbox_match = re.match(r'^\[([ xX])\]\s*(.*)', item_text)
        if checkbox_match:
            checked = checkbox_match.group(1).lower() == 'x'
            item_text = ('✅ ' if checked else '⬜ ') + checkbox_match.group(2)

        item_content = [{
            'type': 'paragraph',
            'content': _parse_inline(item_text)
        }]
        items.append({
            'type': 'listItem',
            'content': item_content
        })
        i += 1

    return {
        'type': 'bulletList',
        'content': items if items else [{'type': 'listItem', 'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': ''}]}]}]
    }, i


def _parse_ordered_list(lines: list, start: int) -> tuple:
    """Parse an ordered list starting at the given line index."""
    items = []
    base_indent = _get_indent(lines[start])
    i = start

    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1
            continue

        indent = _get_indent(line)
        match = re.match(r'^(\s*)\d+\.\s+(.*)', line)
        if not match:
            break
        if indent < base_indent:
            break

        if indent > base_indent:
            nested_node, i = _parse_ordered_list(lines, i)
            if items:
                items[-1]['content'].append(nested_node)
            continue

        item_text = match.group(2)
        item_content = [{
            'type': 'paragraph',
            'content': _parse_inline(item_text)
        }]
        items.append({
            'type': 'listItem',
            'content': item_content
        })
        i += 1

    return {
        'type': 'orderedList',
        'content': items if items else [{'type': 'listItem', 'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': ''}]}]}]
    }, i


def _get_indent(line: str) -> int:
    """Get the indentation level of a line."""
    return len(line) - len(line.lstrip())


# --- GFM pipe tables -------------------------------------------------------

def _split_table_row(line: str) -> list:
    """Split a pipe-table row into cell strings, honouring \\| escapes."""
    s = line.strip()
    if s.startswith('|'):
        s = s[1:]
    # Drop a single trailing pipe, but not an escaped one.
    if s.endswith('|') and not s.endswith('\\|'):
        s = s[:-1]
    cells = re.split(r'(?<!\\)\|', s)
    return [c.strip().replace('\\|', '|') for c in cells]


def _is_table_separator(line: str) -> bool:
    """True for rows like |---|:---:| that separate a table header from its body."""
    s = line.strip()
    if '|' not in s:
        return False
    parts = _split_table_row(s)
    if not parts:
        return False
    return all(re.fullmatch(r':?-{1,}:?', p) for p in parts if p != '') and any(parts)


def _is_table_start(lines: list, i: int) -> bool:
    """True when line i is a table header row and line i+1 is its separator."""
    if i + 1 >= len(lines):
        return False
    if '|' not in lines[i] or not lines[i].strip():
        return False
    if _is_table_separator(lines[i]):
        return False
    return _is_table_separator(lines[i + 1])


def _table_cell(text: str, is_header: bool) -> dict:
    """Build a single ADF tableHeader/tableCell node."""
    # ADF forbids empty text nodes, so an empty cell gets an empty paragraph.
    paragraph = {'type': 'paragraph', 'content': _parse_inline(text) if text else []}
    return {
        'type': 'tableHeader' if is_header else 'tableCell',
        'attrs': {},
        'content': [paragraph],
    }


def _table_row(cells: list, ncols: int, is_header: bool) -> dict:
    """Build an ADF tableRow, padding or truncating to ncols."""
    normalized = (cells + [''] * ncols)[:ncols]
    return {
        'type': 'tableRow',
        'content': [_table_cell(c, is_header) for c in normalized],
    }


def _parse_table(lines: list, start: int) -> tuple:
    """Parse a GFM pipe table starting at *start*. Returns (adf_node, next_index)."""
    header_cells = _split_table_row(lines[start])
    ncols = len(header_cells)
    content = [_table_row(header_cells, ncols, is_header=True)]

    i = start + 2  # skip the header row and the separator row
    while i < len(lines):
        line = lines[i]
        if not line.strip() or '|' not in line:
            break
        if _is_table_separator(line):
            i += 1
            continue
        content.append(_table_row(_split_table_row(line), ncols, is_header=False))
        i += 1

    node = {
        'type': 'table',
        'attrs': {'isNumberColumnEnabled': False, 'layout': 'default'},
        'content': content,
    }
    return node, i


_TRAILING_URL_PUNCT = '.,;:!?)]}\'"'


def _strip_trailing_url_punct(url: str) -> tuple:
    """Split a bare-URL match into (url, trailing_punctuation) — e.g. a URL immediately
    followed by a sentence-ending period or closing paren shouldn't pull that character
    into the link itself."""
    trailing = ''
    while url and url[-1] in _TRAILING_URL_PUNCT:
        trailing = url[-1] + trailing
        url = url[:-1]
    return url, trailing


def _apply_mark(nodes: list, mark: dict) -> list:
    """Add `mark` to every node's marks list, without duplicating a mark of the same type
    a node already carries (relevant once bold/italic/strike nest inside one another).

    Jira's ADF schema rejects a `code` mark combined with any other mark on the same text
    node (e.g. italic text wrapping inline code, as in "*see `foo` here*") — posting one
    produces a bare 400 INVALID_INPUT with no field-level detail. A `code`-marked node is
    therefore left untouched regardless of which outer mark is being applied."""
    for node in nodes:
        marks = node.get('marks', [])
        if any(m.get('type') == 'code' for m in marks):
            continue
        if not any(m.get('type') == mark['type'] for m in marks):
            node['marks'] = marks + [mark]
    return nodes


def _parse_inline(text: str) -> list:
    """
    Parse inline Markdown formatting into ADF inline nodes.

    Handles: bold, italic, strikethrough, inline code, links, bare URLs. Bold/italic/
    strikethrough recurse into their own inner text so nesting (e.g. an italic span
    wrapping a bold span) still produces both marks, rather than the inner markers being
    rendered as literal asterisks.
    """
    nodes = []
    # Pattern matches inline elements in order of precedence
    # Links, inline code, bold, italic, strikethrough, bare URLs
    pattern = re.compile(
        r'(\[([^\]]+)\]\(([^)]+)\))'   # [text](url)
        r'|(`[^`]+`)'                    # `inline code`
        r'|(\*\*[^*]+\*\*|__[^_]+__)'   # **bold** or __bold__
        r'|(\*[^*]+\*|_[^_]+_)'         # *italic* or _italic_
        r'|(~~[^~]+~~)'                  # ~~strikethrough~~
        r'|(https?://\S+)'               # bare URL — auto-linked
    )

    last_end = 0
    for match in pattern.finditer(text):
        # Add any plain text before this match
        if match.start() > last_end:
            plain = text[last_end:match.start()]
            if plain:
                nodes.append({'type': 'text', 'text': plain})

        if match.group(1):  # Link
            link_text = match.group(2)
            link_url = match.group(3)
            nodes.append({
                'type': 'text',
                'text': link_text,
                'marks': [{'type': 'link', 'attrs': {'href': link_url}}]
            })
        elif match.group(4):  # Inline code
            code_text = match.group(4)[1:-1]  # Strip backticks
            nodes.append({
                'type': 'text',
                'text': code_text,
                'marks': [{'type': 'code'}]
            })
        elif match.group(5):  # Bold
            bold_text = match.group(5)[2:-2]  # Strip ** or __
            nodes.extend(_apply_mark(_parse_inline(bold_text), {'type': 'strong'}))
        elif match.group(6):  # Italic
            italic_text = match.group(6)[1:-1]  # Strip * or _
            nodes.extend(_apply_mark(_parse_inline(italic_text), {'type': 'em'}))
        elif match.group(7):  # Strikethrough
            strike_text = match.group(7)[2:-2]  # Strip ~~
            nodes.extend(_apply_mark(_parse_inline(strike_text), {'type': 'strike'}))
        elif match.group(8):  # Bare URL
            url, trailing = _strip_trailing_url_punct(match.group(8))
            if url:
                nodes.append({
                    'type': 'text',
                    'text': url,
                    'marks': [{'type': 'link', 'attrs': {'href': url}}]
                })
            if trailing:
                nodes.append({'type': 'text', 'text': trailing})

        last_end = match.end()

    # Add remaining plain text
    if last_end < len(text):
        remaining = text[last_end:]
        if remaining:
            nodes.append({'type': 'text', 'text': remaining})

    # If nothing was parsed, return the raw text
    if not nodes:
        nodes.append({'type': 'text', 'text': text})

    return nodes
