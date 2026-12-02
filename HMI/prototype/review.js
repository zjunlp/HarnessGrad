const VARIABLES = { CT: { name: "保守温度", unit: "°C" }, SA: { name: "绝对盐度", unit: "g/kg" } };
const storeKey = "harnessgrad-ocean-reviews-v1";
const view = { cast: "perturbed", pressure: 250, variable: "SA", window: 1000, chart: "profile", intervalEnd: null };

function emptyReview() { return { revision: 0, decisions: {}, history: [] }; }
let stored = {};
try {
    stored = JSON.parse(localStorage.getItem(storeKey) || "{}") || {};
}
catch (_) { }
const reviews = {};
for (const key of Object.keys(CASTS)) {
    const rec = stored[key];
    reviews[key] = rec && Number.isSafeInteger(rec.revision) && rec.decisions && Array.isArray(rec.history) ? rec : emptyReview();
}

function cast() { return CASTS[view.cast]; }

function review() { return reviews[view.cast]; }

function keyFor(p, v) { return p + "-" + v; }

function decision(p, v) { return review().decisions[keyFor(p, v)] || { adopted: true, note: "" }; }

function visiblePressures() { return cast().pressures.filter(p => p <= view.window); }

function decide(delta, label) {
    const entry = { ...decision(view.pressure, view.variable), ...delta };
    const current = review();
    current.revision++;
    current.decisions[keyFor(view.pressure, view.variable)] = entry;
    current.history.push({ revision: current.revision, pressureDbar: view.pressure, variable: view.variable, action: label,
        note: entry.note, time: new Date().toISOString() });
    if (current.history.length > 120)
        current.history.shift();
    try {
        localStorage.setItem(storeKey, JSON.stringify(reviews));
        return true;
    }
    catch (_) {
        return false;
    }
}

function gradients(v) {
    const source = cast(), results = [];
    for (let i = 1; i < source.pressures.length; i++) {
        const lo = source.pressures[i - 1], hi = source.pressures[i];
        if (hi > view.window || !decision(lo, v).adopted || !decision(hi, v).adopted)
            continue;
        results.push({ fromDbar: lo, toDbar: hi, value: (source[v][i] - source[v][i - 1]) / (hi - lo) });
    }
    return results;
}

function evidence() {
    const source = cast(), current = review();
    const decisions = [];
    for (const p of source.pressures)
        for (const variable of ["CT", "SA"]) {
            const d = decision(p, variable);
            if (!d.adopted || d.note)
                decisions.push({ pressureDbar: p, variable, adopted: d.adopted, note: d.note });
        }
    const end = view.intervalEnd;
    const index = source.pressures.indexOf(end);
    const selectedIntervalDbar = index > 0 && end <= view.window ? [source.pressures[index - 1], end] : null;
    return {
        schema: "ocean-profile-review/v1", profile: { id: source.id, name: source.name, source: source.source,
            dataKind: "published GSW toolbox teaching example" }, revision: current.revision,
        variable: view.variable, pressureWindowDbar: [0, view.window], selectedPressureDbar: view.pressure, selectedIntervalDbar,
        units: { pressureDbar: "dbar", CT: "°C", SA: "g/kg", CTGradient: "°C/dbar", SAGradient: "(g/kg)/dbar" },
        samples: source.pressures.map((pressureDbar, i) => ({ pressureDbar, CT: source.CT[i], SA: source.SA[i],
            evidenceIds: { CT: source.id + "@" + pressureDbar + ":CT", SA: source.id + "@" + pressureDbar + ":SA" } })),
        decisions, otherValuesAdoptedByDefault: true, reviewNote: decision(view.pressure, view.variable).note,
        computedGradients: { CT: gradients("CT"), SA: gradients("SA") }
    };
}
