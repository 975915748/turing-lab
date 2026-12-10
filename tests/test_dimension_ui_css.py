import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DIMENSION_CSS = ROOT / "static" / "dimension-ui.css"


def _rule_body(css: str, selector: str) -> str:
    match = re.search(
        rf"(?m)^{re.escape(selector)}(?=\s*[,{{])[^{{]*\{{([^{{}}]*)\}}",
        css,
    )
    assert match is not None, f"Missing CSS rule: {selector}"
    return match.group(1)


def _standalone_rule_body(css: str, selector: str) -> str:
    for opening in re.finditer(r"\{", css):
        header_start = max(
            css.rfind("}", 0, opening.start()),
            css.rfind("{", 0, opening.start()),
        ) + 1
        selector_list = css[header_start:opening.start()].strip()
        selector_list = re.sub(
            r"^(?:/\*.*?\*/\s*)+",
            "",
            selector_list,
            flags=re.S,
        ).strip()
        if selector_list != selector:
            continue

        closing = css.find("}", opening.end())
        assert closing != -1, f"Unclosed CSS rule: {selector}"
        return css[opening.end():closing]

    raise AssertionError(f"Missing standalone CSS rule: {selector}")


def test_standalone_rule_body_uses_the_complete_selector_list():
    css = """
.alpha,
.target {
  color: red;
}

.target {
  color: blue;
}
"""

    rule = _standalone_rule_body(css, ".target")
    assert "color: blue;" in rule
    assert "color: red;" not in rule


def test_danger_button_hover_keeps_theme_aware_foreground_and_background():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    selector = "button.danger:hover:not(:disabled)"
    rule = _rule_body(css, selector)

    assert "color: var(--buttontext);" in rule
    assert "background: var(--danger);" in rule
    assert "border-color: color-mix(in srgb, var(--danger) 55%, transparent);" in rule
    assert css.index(selector) > css.index("button:hover:not(:disabled)")


def test_selected_room_navigation_and_profile_hover_colors_stay_readable():
    css = DIMENSION_CSS.read_text(encoding="utf-8")

    room_selector = ".room-view-menu button.room-view-link.active:hover:not(:disabled)"
    room_rule = _rule_body(css, room_selector)
    assert "color: var(--buttontext);" in room_rule
    assert "background: var(--button);" in room_rule
    assert "border-color: var(--button);" in room_rule
    assert "box-shadow: none;" in room_rule
    assert css.index(room_selector) > css.index("button:hover:not(:disabled)")
    assert "color: var(--buttontext);" in _rule_body(css, room_selector + " span")

    profile_hover = ".profile-nav button.room-view-link:hover:not(:disabled)"
    hover_rule = _rule_body(css, profile_hover)
    assert "color: var(--dark);" in hover_rule
    assert "background: color-mix(in srgb, var(--cobalt) 8%, transparent);" in hover_rule
    assert "border-left-color: var(--cobalt);" in hover_rule
    assert "color: var(--muted);" in _rule_body(css, profile_hover + " span")

    profile_active = ".profile-nav button.room-view-link.active"
    active_rule = _rule_body(css, profile_active)
    assert "color: var(--dark);" in active_rule
    assert "background: color-mix(in srgb, var(--cobalt) 8%, transparent);" in active_rule
    assert "border-left-color: var(--cobalt);" in active_rule
    assert "color: var(--muted);" in _rule_body(css, profile_active + " span")

    assert css.index(profile_hover) > css.index("button:hover:not(:disabled)")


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
        for background in ("danger", "cobalt", "button"):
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


def test_only_explicitly_interactive_cards_lift_on_hover():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")
    base_card = _rule_body(css, ".card")
    hover_card = _rule_body(css, ".card.interactive:hover")
    focus_card = _rule_body(css, ".card:focus-within")

    assert "dimension-card-tilting" not in css
    assert "dimension-card-tilting" not in js
    assert "rotateX" not in css
    assert "rotateY" not in css
    assert "transform:" not in base_card
    assert ".card:hover" not in css
    assert ".card:focus-within" in css
    assert "transform: translateY(-2px);" in hover_card
    assert "inset 0 -2px 0" in hover_card
    assert "box-shadow:" in focus_card


def test_tool_sections_and_rows_do_not_inherit_card_decoration():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    section = _rule_body(css, ".section")
    row = _rule_body(css, ".row")

    assert "background: transparent;" in section
    assert "box-shadow: none;" in section
    assert "border-top: 1px solid var(--line);" in section
    assert "display: block;" in row
    assert "background: transparent;" in row
    assert "border-bottom: 1px solid var(--line2);" in row
    assert ".row.member-management-row" in css
    assert ".section:hover" not in css
    assert ".row:hover" not in css
    assert ".section h2::before" in css
    assert ".section h3::before" in css


def test_disclosure_hover_is_limited_to_its_summary():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    hover = _rule_body(css, "details.interactive > summary:hover")
    assert "background-color:" in hover
    assert "transform:" not in hover
    assert "details.interactive > summary:focus-visible" in css


def test_room_subview_drives_the_matching_geometry_node():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")

    assert "document.body.dataset.roomView = next.roomView;" in js
    assert "app.querySelector('#roomWorkspace')?.dataset.roomPage || 'round'" in js
    assert "prepare: 'match'" in js and "participants: 'admin'" in js
    assert "settings: 'admin'" in js
    assert "classList.toggle(" in js
    assert ".dimension-constellation .constellation-node.is-active" in css
    for view in ("match", "human-judges", "ai", "admin"):
        assert f'node-{view}' in js


def test_visual_animations_pause_when_hidden_and_reduce_motion_is_supported():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")

    assert 'body[data-page-hidden="true"] .dimension-scene *' in css
    assert "animation-play-state: paused !important;" in css
    assert "function syncPageVisibility()" in js
    assert "syncPageVisibility();" in js
    assert "document.addEventListener('visibilitychange', syncPageVisibility" in js
    assert "document.body.dataset.pageHidden = 'true';" in js
    assert "delete document.body.dataset.pageHidden;" in js
    assert "function resetPointerScene()" in js
    assert "@media (prefers-reduced-motion: reduce)" in css


def test_background_motion_uses_three_low_opacity_meteors_and_restrained_drift():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")

    assert js.count('class="dimension-meteor ') == 3
    assert "dimension-flight" not in js
    assert ".dimension-flight" not in css
    assert ".dimension-node" not in css
    assert "@keyframes dimension-meteor-a" in css
    assert "@keyframes dimension-meteor-b" in css
    assert "@keyframes dimension-meteor-c" in css
    assert "84% { opacity: .5; }" in css
    assert "dimension-blueprint-drift-a" in css
    assert "dimension-blueprint-drift-b" in css
    assert "dimension-guide-breathe" in css
    assert "dimension-active-node-pulse" in css
    assert "translate3d(16vw, -10vh, 0) rotate(152deg)" in css
    assert "translate3d(-70vw, 42vh, 0) rotate(152deg)" in css
    assert 'd="M520 338 Q790 36 1138 252 Q942 594 626 526"' not in js
    assert '<ellipse class="orbit-line" cx="830" cy="330" rx="310" ry="150"' in js



def test_atomic_model_replaces_the_disc_with_three_native_svg_orbits():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")

    assert "dimension-disc" not in css
    assert "dimension-disc" not in js
    assert "dimension-disc-breathe" not in css
    assert 'class="dimension-atom-anchor"' in js
    assert 'class="dimension-atom"' in js
    assert js.count("<animateMotion") == 3
    assert js.count('repeatCount="indefinite"') >= 6
    assert 'dur="8s"' in js
    assert 'dur="11s"' in js
    assert 'dur="14s"' in js
    assert js.count('class="atom-nucleus-core"') == 1
    assert "atom-nucleus-satellite" not in js
    assert "width: clamp(320px, 30vw, 420px);" in css
    assert "fill: var(--dimension-accent);" in _rule_body(css, ".dimension-atom .atom-nucleus-core")
    assert "stroke: var(--dimension-accent);" in _rule_body(css, ".dimension-atom .atom-orbit-path")
    assert "animation: dimension-atom-float 3.6s" in _rule_body(css, ".dimension-atom")
    assert "animation: dimension-nucleus-pulse 3.1s" in _rule_body(css, ".dimension-atom .atom-nucleus-core")
    assert "@keyframes dimension-atom-float" in css
    assert "@keyframes dimension-nucleus-pulse" in css


def test_atom_orbits_are_stable_and_parallax_uses_a_separate_outer_layer():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")

    anchor = _rule_body(css, ".dimension-atom-anchor")
    orbit = _rule_body(css, ".dimension-atom .atom-orbit-path")
    assert "transform: translate3d(var(--mx), var(--my), 0);" in anchor
    assert "stroke:" in orbit
    assert ".dimension-atom {" in css
    assert "pauseAnimations()" in js
    assert "unpauseAnimations()" in js
    assert "observer.disconnect()" in js
    assert "lifecycle.abort()" in js
    assert "destroy()" in js


def test_reduced_motion_keeps_a_static_atom_instead_of_hiding_the_scene():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    js = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")
    reduced = css[css.index("@media (prefers-reduced-motion: reduce) {"):]

    assert ".dimension-scene { display: none; }" not in reduced
    assert ".dimension-atom-anchor { opacity: .65; }" in reduced
    assert "reducedMotion.matches" in js
    assert "syncAtomMotion()" in js


def test_manager_room_navigation_is_left_of_the_main_workspace():
    css = (ROOT / "static" / "style.css").read_text(encoding="utf-8")

    assert ".room-page-layout.admin-room-layout" in css
    assert ".room-page-layout > #roomWorkspace" in css
    assert ".room-page-layout > .aside" in css
    assert ".room-auxiliary>summary" in css
    assert ".room-page-layout.participant-room-layout" in css
    assert '.room-menu-toggle[aria-expanded="false"] + #roomNavGroups' in css


def test_lobby_prioritizes_existing_matches_and_keeps_create_form_collapsible():
    app = (ROOT / "static" / "app.js").read_text(encoding="utf-8")
    community = (ROOT / "static" / "community.js").read_text(encoding="utf-8")

    assert 'id="lobbyMyMatches"' in app
    assert 'id="lobbyJoinSection"' in app
    assert 'id="joinRoomForm" data-form="join"' in app
    assert 'id="createRoomDetails"' in app
    assert "data-lobby-community-anchor" in app
    assert "[data-lobby-community-anchor]" in community
    assert "anchor.after(panels)" in community


def test_global_navigation_and_merged_personal_resources_are_present():
    app = (ROOT / "static" / "app.js").read_text(encoding="utf-8")
    index = (ROOT / "static" / "index.html").read_text(encoding="utf-8")
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    dimension = (ROOT / "static" / "dimension-ui.js").read_text(encoding="utf-8")

    assert 'id="globalNav"' in index
    assert 'id="globalLobby"' in index
    assert 'id="globalCurrentRoom"' in index
    assert 'id="globalProfile"' in index
    assert "function syncGlobalNavigation()" in app
    assert "function leaveCurrentRoom()" in app
    assert "if(section==='model-create')return 'models';" in app
    assert "if(['requests','search'].includes(section))return 'friends';" in app
    assert "data-action=\"toggle-model-create\"" in app
    assert "data-action=\"toggle-friend-search\"" in app
    assert "{label:'社交'" in app
    assert ".global-nav button" in css
    assert "#profileContent" in dimension


def test_font_default_moves_to_sixteen_without_overwriting_saved_preference():
    app = (ROOT / "static" / "app.js").read_text(encoding="utf-8")
    index = (ROOT / "static" / "index.html").read_text(encoding="utf-8")
    css = (ROOT / "static" / "style.css").read_text(encoding="utf-8")

    assert "localStorage.getItem('turing_font')||16" in app
    assert 'id="fontSize" type="range" min="12" max="22" value="16"' in index
    assert '<span id="fontValue">16</span>' in index
    assert "--font:16px;" in css



def test_footer_note_is_removed_and_layout_reclaims_its_space():
    index = (ROOT / "static" / "index.html").read_text(encoding="utf-8")
    style = (ROOT / "static" / "style.css").read_text(encoding="utf-8")
    css = DIMENSION_CSS.read_text(encoding="utf-8")

    assert '<footer class="footer">' not in index
    assert "OpenAI 兼容模型 API · 匿名裁判 · 全员提交后揭晓" not in index
    assert ".footer{" not in style
    assert ".footer {" not in css
    assert "min-height: calc(100vh - 92px);" in css
    assert "main#app { min-height: calc(100vh - 82px); padding: 22px 0; }" in css



def test_lobby_atom_is_shifted_toward_the_blueprint_orbit_center():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    lobby = _rule_body(css, 'body[data-view="lobby"] .dimension-atom-anchor')

    assert "top: clamp(4rem, 8vh, 6rem);" in lobby
    assert "right: max(150px, calc((100vw - 1400px) / 2 + 160px));" in lobby
    assert "width: clamp(340px, 32vw, 440px);" in lobby



def test_dark_theme_uses_warm_yellow_only_for_dimension_decorations():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    scene = _rule_body(css, ".dimension-scene")
    dark_scene = _rule_body(css, 'body[data-theme="dark"] .dimension-scene')

    assert "--dimension-accent: var(--cobalt);" in scene
    assert "color: var(--dimension-accent);" in scene
    assert "--dimension-accent: #f2b01e;" in dark_scene
    assert "color: var(--cobalt);" in _rule_body(css, ".hero-mark")
    assert "var(--dimension-accent)" in _rule_body(css, ".dimension-atom .atom-orbit-path")
    assert "var(--dimension-accent)" in _rule_body(css, ".dimension-atom .atom-electron")
    assert "var(--dimension-accent)" in _rule_body(css, ".dimension-atom .atom-nucleus-core")
    assert "var(--dimension-accent)" in _rule_body(css, ".dimension-meteor")
    assert "var(--dimension-accent)" in _standalone_rule_body(css, ".dimension-spiral-track")
    assert "var(--dimension-accent)" in _rule_body(css, ".dimension-constellation .constellation-node")



def test_dark_theme_uses_saturated_gold_for_nonsemantic_accents():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    dark = _rule_body(css, 'body[data-theme="dark"]')

    assert "--brand: #f2b01e;" in dark
    assert "--brand2: #f7c95c;" in dark
    assert "--button: #f2b01e;" in dark
    assert "--cobalt: #f2b01e;" in dark
    assert "--line-strong: rgba(242, 176, 30, .58);" in dark
    assert "--success: #95c6a9;" in dark



def test_community_question_bank_and_lists_use_section_rows():
    css = DIMENSION_CSS.read_text(encoding="utf-8")
    community = (ROOT / "static" / "community.js").read_text(encoding="utf-8")

    assert ".community-question-bank {" not in css
    assert '<div class="section community-question-bank">' in community
    assert '<article class="row community-question-item">' in community
    assert 'class="row"' in community
    assert 'data-community-action="question-fill"' in community
    assert 'data-community-action="invite-accept"' in community
