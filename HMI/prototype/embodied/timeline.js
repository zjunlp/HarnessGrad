/* Controlled preview timeline. The host owns its clock, actions, and evidence. */
window.SpatialTimeline = (() => {
    let instances = 0;

    function mount(root, {onSeek, onTogglePlay, title = "动作时间线", idPrefix = "timeline-" + ++instances + "-"}) {
        const doc = root.ownerDocument;
        root.classList.add("spatial-timeline");
        root.innerHTML = '<div class="stl-head"><h2></h2><div class="stl-actions"><button type="button" aria-pressed="false">播放预演</button><output></output></div></div>' +
            '<div class="stl-stages" role="group" aria-label="跳到计划阶段"></div>' +
            '<input class="stl-frame" type="range" min="0" step="1" aria-label="预演帧">' +
            '<div class="stl-state"><span class="stl-tag">预演</span><span class="stl-description"></span></div>';
        const part = (selector, name) => {
            const element = root.querySelector(selector);
            element.id = idPrefix + name;
            return element;
        };
        const heading = part("h2", "timeline-title");
        const play = part(".stl-actions button", "preview-play");
        const label = part("output", "frame-label");
        const stagesNode = part(".stl-stages", "stages");
        const slider = part(".stl-frame", "frame");
        const caption = part(".stl-description", "frame-desc");
        heading.textContent = title;
        root.setAttribute("aria-labelledby", heading.id);
        label.setAttribute("for", slider.id);
        let stageKey;

        stagesNode.addEventListener("click", event => {
            const button = event.target.closest("button[data-frame]");
            if (button && !button.disabled) onSeek(Number(button.dataset.frame));
        });
        slider.addEventListener("input", () => { if (!slider.disabled) onSeek(Number(slider.value)); });
        play.addEventListener("click", () => { if (!play.disabled) onTogglePlay(); });

        function drawStages(stages) {
            const signature = JSON.stringify(stages);
            if (stageKey === signature) return;
            stageKey = signature;
            const buttons = stages.map(({step, label, detail = ""}) => {
                const button = doc.createElement("button");
                button.type = "button";
                button.dataset.frame = step;
                button.setAttribute("aria-label", label + " " + detail + "，预演第 " + step + " 步");
                const marker = doc.createElement("i");
                marker.setAttribute("aria-hidden", "true");
                const name = doc.createElement("span");
                name.textContent = label;
                const note = doc.createElement("small");
                note.textContent = detail;
                button.append(marker, name, note);
                return button;
            });
            stagesNode.replaceChildren(...buttons);
        }

        function update({total, frame, stages = [], playing = false, locked = false, description = ""}) {
            drawStages(stages);
            const disabled = total <= 0 || locked;
            const value = Math.min(Math.max(0, frame), total);
            slider.max = total;
            slider.value = value;
            slider.disabled = disabled;
            slider.setAttribute("aria-valuetext", value + " / " + total + "　" + description);
            label.textContent = total > 0 ? value + " / " + total : "—";
            caption.textContent = description;
            play.disabled = disabled;
            play.setAttribute("aria-pressed", playing);
            play.textContent = playing ? "暂停预演" : "播放预演";
            const nodes = Array.from(stagesNode.children);
            const current = nodes.filter(n => Number(n.dataset.frame) <= value).at(-1);
            for (const button of nodes) {
                button.disabled = disabled;
                button.setAttribute("aria-current", button === current ? "step" : "false");
                button.classList.toggle("past", Number(button.dataset.frame) < value);
            }
        }
        update({total:0, frame:0});
        return {update};
    }
    return {mount};
})();
