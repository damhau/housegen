"""A furnished scene without its interior (#118): the exterior's modules as they are, less what they take
from the interior's. Done on the syntax tree, with no model: the builder keeps the interior in modules
of its own, which src/scene.js calls. A scene that mixes the two is refused rather than guessed at."""

from __future__ import annotations

import posixpath
import re
from collections.abc import Iterator

import tree_sitter_javascript
from tree_sitter import Language, Node, Parser

from housegen.core.exceptions import ConflictError
from housegen.projects.style import STYLE_FILE

ENTRY = "src/scene.js"
_KIT = frozenset({"housekit/interior", "housekit/furnish", "housekit/finishes"})
_INTERIOR_NAME = re.compile(r"^(?:interior|furni)", re.I)
_PARSER = Parser(Language(tree_sitter_javascript.language()))
_ELEMENTS = frozenset({"object", "array"})
_STATEMENTS = frozenset(
    {"expression_statement", "for_in_statement", "for_statement", "if_statement", "while_statement"}
)


class MixedSceneError(ConflictError):
    def __init__(self, file: str, node: Node | None = None) -> None:
        while node and node.parent and node.type not in (*_STATEMENTS, "return_statement"):
            node = node.parent
        at = f"{file} ({' '.join(_text(node).split())[:80]})" if node and node.parent else file
        super().__init__(
            f"the inside and the outside of this house are built together in {at}, so the interior cannot "
            "be cleared on its own. Ask for it in the conversation, or restore the last version before "
            "the interior."
        )


def _walk(node: Node) -> Iterator[Node]:
    yield node
    for child in node.children:
        yield from _walk(child)


def _text(node: Node | None) -> str:
    return (node.text or b"").decode("utf-8") if node else ""


def _imports(root: Node, file: str) -> list[tuple[Node, str, set[str]]]:
    """(statement, module, the names it brings) of a module's imports; a project's module as its path."""
    out = []
    for node in root.children:
        source = node.child_by_field_name("source")
        if node.type not in ("import_statement", "export_statement") or source is None:
            continue
        name = _text(source)[1:-1]
        if name.startswith("."):
            name = posixpath.normpath(posixpath.join(posixpath.dirname(file), name))
        bound: set[str] = set()
        clause = next((c for c in node.children if c.type == "import_clause"), None)
        for n in _walk(clause) if clause else ():
            if n.type == "import_specifier":
                bound.add(_text(n.child_by_field_name("alias") or n.child_by_field_name("name")))
            elif n.type == "identifier" and n.parent and n.parent.type != "import_specifier":
                bound.add(_text(n))
        out.append((node, name, bound))
    return out


def _uses(root: Node, names: set[str]) -> Node | None:
    """The first use of one of `names` outside the import statements."""
    for top in root.children:
        if top.type == "import_statement":
            continue
        for n in _walk(top):
            if n.type in ("identifier", "shorthand_property_identifier") and _text(n) in names:
                return n
    return None


def _callee(statement: Node) -> str | None:
    """The plain function a statement calls: `buildSite` in `await buildSite(ctx, rooms)`."""
    node = statement.named_children[0] if statement.named_children else None
    while node is not None and node.type in ("await_expression", "parenthesized_expression"):
        node = node.named_children[0]
    if node is None or node.type != "call_expression":
        return None
    f = node.child_by_field_name("function")
    return _text(f) if f and f.type == "identifier" else None


def _cut(source: bytes, node: Node) -> bytes:
    start, end = node.start_byte, node.end_byte
    parent = node.parent
    if parent and parent.type in _ELEMENTS:
        after = node.next_sibling
        before = node.prev_sibling
        if after and after.type == ",":
            end = after.end_byte
        elif before and before.type == ",":
            start = before.start_byte
        return source[:start] + source[end:]
    if parent and parent.type not in ("program", "statement_block"):
        return source[:start] + b"{}" + source[end:]  # the body of an `if` without braces
    line = source.rfind(b"\n", 0, start) + 1
    if not source[line:start].strip() and source[end : end + 1] in (b"\n", b"\r", b""):
        start, end = line, min(len(source), source.find(b"\n", end) + 1 or len(source))
    return source[:start] + source[end:]


def _without(source: bytes, names: set[str], file: str) -> bytes:
    """A module less every statement, list entry and constant that takes one of `names`."""
    names = set(names)
    while True:
        root = _PARSER.parse(source).root_node
        node = _uses(root, names)
        if node is None:
            return source
        use = node
        while node.parent and node.parent.type not in _ELEMENTS and node.type not in _STATEMENTS:
            if node.type == "variable_declarator":
                break
            if node.type in ("return_statement", "function_declaration", "export_statement"):
                raise MixedSceneError(file, use)
            node = node.parent
        if node.type == "variable_declarator" and node.parent:
            value = node.child_by_field_name("value")
            called = _callee_of(value)
            if called and called not in names:
                raise MixedSceneError(file, use)
            target = node.child_by_field_name("name")
            names |= {
                _text(n)
                for n in (_walk(target) if target else ())
                if n.type in ("identifier", "shorthand_property_identifier_pattern")
            }
            if len([c for c in node.parent.named_children if c.type == node.type]) > 1:
                raise MixedSceneError(file, use)
            node = node.parent
            if node.parent and node.parent.type == "export_statement":
                node = node.parent
        elif node.type == "expression_statement":
            called = _callee(node)
            if called and called not in names:
                raise MixedSceneError(file, use)
        elif node.parent is None:
            raise MixedSceneError(file, use)
        source = _cut(source, node)


def _callee_of(value: Node | None) -> str | None:
    while value is not None and value.type in ("await_expression", "parenthesized_expression"):
        value = value.named_children[0]
    f = value.child_by_field_name("function") if value and value.type == "call_expression" else None
    return _text(f) if f and f.type == "identifier" else None


def cleared(files: dict[str, str]) -> dict[str, str]:
    """The scene's modules (path from the scene folder → source) without the interior."""
    trees = {f: _PARSER.parse(s.encode("utf-8")).root_node for f, s in files.items()}
    imports = {f: _imports(root, f) for f, root in trees.items()}
    inside = {
        f
        for f, found in imports.items()
        if f != ENTRY
        and (
            _INTERIOR_NAME.match(posixpath.basename(f))
            or any(module in _KIT for _, module, _ in found)
        )
    }
    out: dict[str, str] = {}
    todo = [ENTRY]
    while todo:
        file = todo.pop()
        if file in out or file not in files:
            continue
        source = files[file].encode("utf-8")
        gone = [(n, m, b) for n, m, b in imports[file] if m in inside or m in _KIT]
        if any(n.type == "export_statement" for n, _, _ in gone):
            raise MixedSceneError(file, gone[0][0])
        for node, _, _ in reversed(gone):
            source = _cut(source, node)
        names = {name for _, _, bound in gone for name in bound}
        if names:
            source = _without(source, names, file)
        if _PARSER.parse(source).root_node.has_error or b"housekit/interior" in source:
            raise MixedSceneError(file)
        out[file] = source.decode("utf-8")
        todo += [m for _, m, _ in imports[file] if m not in inside and m not in _KIT]
    out.pop(STYLE_FILE, None)
    return out
