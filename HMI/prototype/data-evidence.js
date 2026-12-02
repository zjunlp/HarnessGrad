/* Linked observation rail. A single Tab stop reaches the current observation. */
window.DataEvidence = {
    rail(container, observations, onSelect) {
        const buttons = new Map();
        for (const { id, label, description, flagged } of observations) {
            const button = document.createElement("button");
            button.type = "button";
            button.dataset.observation = id;
            button.textContent = label;
            button.setAttribute("aria-label", description);
            button.title = description;
            if (flagged) button.classList.add("flagged");
            button.addEventListener("click", event => onSelect(id, event.shiftKey));
            container.append(button);
            buttons.set(id, button);
        }
        container.addEventListener("keydown", event => {
            const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
            if (!keys.includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
            const entries = [...buttons].filter(([, button]) => !button.hidden);
            const index = entries.findIndex(([, button]) => button === event.target);
            if (index < 0) return;
            event.preventDefault();
            const next = { Home: 0, End: entries.length - 1, ArrowLeft: Math.max(index - 1, 0),
                ArrowRight: Math.min(index + 1, entries.length - 1) }[event.key];
            const [id, button] = entries[next];
            onSelect(id, event.shiftKey);
            button.focus();
        });
        return {
            update(current, { hidden = [], excluded = [], range = [] } = {}) {
                for (const [id, button] of buttons) {
                    button.hidden = hidden.includes(id);
                    button.tabIndex = id === current && !button.hidden ? 0 : -1;
                    button.setAttribute("aria-pressed", String(range.length ? range.includes(id) : id === current));
                    button.classList.toggle("current", id === current);
                    button.classList.toggle("excluded", excluded.includes(id));
                }
            },
            focus(current) { buttons.get(current)?.focus(); }
        };
    }
};
