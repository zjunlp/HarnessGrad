"""Desktop checks for dialog motion and notification dismissal."""

import pytest

from test_console_plugins_browser import STANDALONE_LIBRARY
from test_console_ux_browser import BASE, chromium, desktop, playwright


@pytest.mark.parametrize("reduced_motion", ["no-preference", "reduce"])
def test_customization_settings_dialog_preserves_focus_with_or_without_motion(desktop, reduced_motion):
    page = desktop
    page.emulate_media(reduced_motion=reduced_motion)
    page.goto(BASE + "/domain.html")
    panel = page.locator("#customization-settings")
    opener = page.locator("#customization-environment-trigger")
    playwright.expect(panel).to_be_hidden()

    opener.focus()
    opener.press("Enter")
    playwright.expect(panel.get_by_role("button", name="Close", exact=True)).to_be_visible()
    assert panel.evaluate("element => element.matches(':modal') && element.contains(document.activeElement)")
    durations = panel.evaluate("element => getComputedStyle(element).transitionDuration.split(',').map(parseFloat)")
    if reduced_motion == "reduce":
        assert all(duration == 0 for duration in durations)
    else:
        assert any(duration > 0 for duration in durations)

    page.keyboard.press("Escape")
    playwright.expect(panel).to_be_hidden()
    playwright.expect(opener).to_be_focused()


@pytest.mark.parametrize("reduced_motion", ["no-preference", "reduce"])
def test_notification_dismissal_respects_motion_preference(desktop, reduced_motion):
    page = desktop
    page.emulate_media(reduced_motion=reduced_motion)
    page.goto(BASE + STANDALONE_LIBRARY)
    page.get_by_role("button", name="View details for ocean-notes", exact=True).click()
    drawer = page.get_by_role("dialog", name="ocean-notes", exact=True)
    drawer.get_by_role("button", name="Copy plugin reference").click()
    playwright.expect(page.get_by_text("Copied to clipboard", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    playwright.expect(drawer).to_be_hidden()

    page.evaluate("""() => {
        window.consoleToastTransition = false;
        document.addEventListener('transitionrun', event => {
            if (event.target.matches('.feedback-toast-slot[data-leaving="true"]') && event.propertyName === 'opacity') {
                window.consoleToastTransition = true;
            }
        });
    }""")
    page.get_by_role("button", name="Dismiss notification").click()
    playwright.expect(page.locator(".feedback-toast-slot")).to_have_count(0)
    assert page.evaluate("window.consoleToastTransition") == (reduced_motion == "no-preference")
