"""Playwright interactions for the Console's ARIA comboboxes."""

OPTION_VALUES = """selector => {
    const popupId = document.querySelector(selector)?.getAttribute('aria-controls');
    if (!popupId) return [];
    const menu = document.getElementById(popupId);
    return [...(menu?.querySelectorAll('[role=option]') ?? [])].map(option => option.dataset.value);
}"""


def dropdown_popup(trigger, *, timeout=None):
    popup_id = trigger.get_attribute("aria-controls", timeout=timeout)
    assert popup_id, f"{trigger} should control a dropdown"
    selector = trigger.page.evaluate("id => '#' + CSS.escape(id)", popup_id)
    return trigger.page.locator(selector)


def dropdown_option(trigger, value, *, timeout=None):
    escaped = trigger.page.evaluate("value => CSS.escape(value)", str(value))
    return dropdown_popup(trigger, timeout=timeout).locator(f'[role="option"][data-value="{escaped}"]')


def choose_option(trigger, value, *, timeout=None):
    if trigger.get_attribute("aria-expanded", timeout=timeout) != "true":
        trigger.click(timeout=timeout)
    dropdown_option(trigger, value, timeout=timeout).click(timeout=timeout)
