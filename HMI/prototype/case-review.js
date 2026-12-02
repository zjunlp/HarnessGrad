/* The workbench owns domain state. The conversation client reads a copy at each turn. */
window.DomainSurfaces = (() => {
  function register({
    domain, getContext: readContext, focusEvidence: reveal,
    evidence = context => context.evidence,
    selection = context => context.selection,
    commands = []
  }) {
    const schema = readContext().schema;
    let previous = "";
    const getContext = () => structuredClone(readContext());

    function listEvidence(snapshot = getContext()) {
      if (!snapshot || snapshot.schema !== schema) return [];
      return evidence(snapshot);
    }

    function describeEvidence(id, snapshot = getContext()) {
      return listEvidence(snapshot).find(item => item.id === id) ?? null;
    }

    function getSelection(snapshot = getContext()) {
      return snapshot?.schema === schema ? describeEvidence(selection(snapshot), snapshot) : null;
    }

    function focusEvidence(id, snapshot = getContext()) {
      const source = describeEvidence(id, snapshot);
      return !!source && reveal(source.id, snapshot) === true;
    }

    function refresh() {
      const snapshot = getContext();
      const signature = JSON.stringify(snapshot);
      if (signature === previous) return;
      previous = signature;
      window.dispatchEvent(new CustomEvent("domain-context-change", {detail:snapshot}));
    }

    const surface = Object.freeze({
      domain, getContext, getSelection, listEvidence, describeEvidence, focusEvidence,
      commands:commands.map(command => ({
        name:command.name,
        description:command.description,
        run(args = "") {
          const input = Array.isArray(args) ? args.join(" ") : String(args);
          return command.run(input.trim());
        }
      }))
    });
    window.DomainSurface = surface;
    window.dispatchEvent(new CustomEvent("domain-surface-ready", {detail:surface}));
    refresh();
    return {refresh};
  }
  return {register};
})();
