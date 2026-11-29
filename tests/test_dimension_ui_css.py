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



def test_static_grain_texture_is_cached_and_does_not_use_runtime_filters():
    grain = ROOT / "static" / "dimension-grain.svg"
    content = grain.read_text(encoding="utf-8")

    assert len(content.encode("utf-8")) < 20_000
    assert "<svg" in content
    assert "<circle" in content
    assert "<filter" not in content
    assert "feTurbulence" not in content


def test_grain_overlay_is_non_interactive_and_has_a_dark_theme_variant():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    light = _rule_body(css, "body::before")
    dark = _rule_body(css, 'body[data-theme="dark"]::before')

    assert "dimension-grain.svg" in light
    assert "background-repeat: repeat;" in light
    assert "pointer-events: none;" in light
    assert "mix-blend-mode: multiply;" in light
    assert "mix-blend-mode: screen;" in dark
    assert "filter: invert(1);" in dark

    card = _rule_body(css, ".card")
    assert "dimension-grain.svg" in card
    assert "background-blend-mode: soft-light;" in card


def test_card_tilt_only_promotes_the_card_under_the_pointer():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    base_card = _rule_body(css, ".card")
    tilted_card = _rule_body(css, ".card.dimension-card-tilting")

    assert "will-change" not in base_card
    assert "transform: none;" in base_card
    assert "will-change: transform;" in tilted_card


def test_room_subview_drives_the_matching_geometry_node():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")

    assert "document.body.dataset.roomView = next.roomView;" in js
    assert "activeRoomNav?.dataset.view || 'match'" in js
    assert "classList.toggle(" in js
    assert ".dimension-constellation .constellation-node.is-active" in css
    for view in ("match", "human-judges", "ai-judges", "admin"):
        assert f'node-{view}' in js


def test_visual_animations_pause_when_hidden_and_reduce_motion_is_supported():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")

    assert 'body[data-page-hidden="true"] .dimension-scene *' in css
    assert "animation-play-state: paused !important;" in css
    assert "document.addEventListener('visibilitychange'" in js
    assert "cancelAnimationFrame(frame)" in js
    assert "@media (prefers-reduced-motion: reduce)" in css


def test_disc_breathing_uses_translation_instead_of_layout_properties():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    start = css.index("@keyframes dimension-disc-breathe")
    end = css.index("\n}", start)
    rule = css[start:end]

    assert "translate:" in rule
    assert "margin-top:" not in rule
    assert "@keyframes dimension-flight-float" not in css
