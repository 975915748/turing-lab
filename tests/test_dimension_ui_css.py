import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DIMENSION_CSS = ROOT / "static" / "dimension-ui.css"


def _rule_body(css: str, selector: str) -> str:
    match = re.search(
        rf"(?m)^{re.escape(selector)}\s*\{{([^{{}}]*)\}}",
        css,
    )
    assert match is not None, f"Missing CSS rule: {selector}"
    return match.group(1)


def test_danger_button_hover_keeps_theme_aware_foreground_and_background():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    selector = "button.danger:hover:not(:disabled)"
    rule = _rule_body(css, selector)

    assert "color: var(--buttontext);" in rule
    assert "background: var(--danger);" in rule
    assert "border-color: color-mix(in srgb, var(--danger) 55%, transparent);" in rule
    assert css.index(selector) > css.index("button:hover:not(:disabled)")


def test_selected_room_navigation_hover_keeps_selected_colors():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    selector = ".room-view-menu button.room-view-link.active:hover:not(:disabled)"
    rule = _rule_body(css, selector)

    assert "color: var(--buttontext);" in rule
    assert "background: var(--cobalt);" in rule
    assert "border-color: var(--cobalt);" in rule
    assert "box-shadow: none;" in rule
    assert css.index(selector) > css.index("button:hover:not(:disabled)")

    child_rule = _rule_body(
        css,
        ".room-view-menu button.room-view-link.active:hover:not(:disabled) span",
    )
    assert "color: var(--buttontext);" in child_rule
