"""Desktop checks for dialog motion and notification dismissal."""

import pytest

from test_console_ux_browser import BASE, chromium, desktop, playwright


def test_navigation_and_controls_respond_without_waiting_for_transitions(desktop):
    page = desktop
    page.emulate_media(reduced_motion="no-preference")
    page.goto(BASE + "/#/runs")
    page.locator("#view-runs").wait_for()

    # A synchronous URL update lets the next click see the new page even
    # when the browser has not had an opportunity to take a snapshot.
    assert page.locator('.nav-item[href="/#/trace"]').evaluate(
        "link => { link.click(); return location.hash; }"
    ) == "#/trace"
    page.locator("#trace-root").wait_for()
    page.locator('.nav-item[href="/#/runs"]').click()
    page.locator("#f-status").click()
    assert page.locator("#f-status-options").evaluate(
        "menu => menu.matches(':popover-open') && getComputedStyle(menu).animationName === 'none'"
    )
    page.keyboard.press("Escape")
    page.locator("#sidebar-toggle").click()
    assert page.locator(".console-shell > .app").evaluate(
        "grid => !grid.getAnimations().some(a => a.transitionProperty === 'grid-template-columns')"
    )
    page.locator("#shell-open-settings").click()
    page.locator("#sh-set[open]").wait_for()
    assert page.locator("#sh-set-close").evaluate("""button => {
        const dialog = button.closest('dialog');
        button.click();
        return !dialog.open && getComputedStyle(dialog).display === 'none';
    }""")


@pytest.mark.parametrize("reduced_motion", ["no-preference", "reduce"])
def test_advanced_dialog_preserves_focus_with_or_without_motion(desktop, reduced_motion):
    page = desktop
    page.emulate_media(reduced_motion=reduced_motion)
    page.goto(BASE + "/domain.html")
    panel = page.locator("#domain-advanced")
    opener = page.locator("#domain-advanced-button")
    playwright.expect(panel).to_be_hidden()

    opener.focus()
    opener.press("Enter")
    playwright.expect(panel.get_by_role("button", name="Close advanced settings")).to_be_visible()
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
    page.goto(BASE + "/plugins.html")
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
