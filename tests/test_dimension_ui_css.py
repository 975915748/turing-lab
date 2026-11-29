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


def _theme_tokens(css: str, theme: str) -> dict[str, str]:
    theme_rule = _rule_body(css, f'body[data-theme="{theme}"]')
    tokens = dict(
        re.findall(r"--([\w-]+):\s*(#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?);", theme_rule)
    )
    return {
        name: "#" + "".join(channel * 2 for channel in value[1:])
        if len(value) == 4
        else value
        for name, value in tokens.items()
    }


def _luminance(hex_color: str) -> float:
    channels = [
        int(hex_color[index:index + 2], 16) / 255
        for index in (1, 3, 5)
    ]
    linear = [
        channel / 12.92
        if channel <= 0.04045
        else ((channel + 0.055) / 1.055) ** 2.4
        for channel in channels
    ]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def _contrast_ratio(foreground: str, background: str) -> float:
    lighter, darker = sorted(
        (_luminance(foreground), _luminance(background)),
        reverse=True,
    )
    return (lighter + 0.05) / (darker + 0.05)


def test_filled_control_hover_colors_meet_wcag_aa_in_both_themes():
    css = DIMENSION_CSS.read_text(encoding="utf-8")

    for theme in ("light", "dark"):
        tokens = _theme_tokens(css, theme)
        for background in ("danger", "cobalt"):
            ratio = _contrast_ratio(tokens["buttontext"], tokens[background])
            assert ratio >= 4.5, (
                f"{theme} theme has insufficient contrast for {background}: "
                f"{ratio:.2f}:1"
            )
