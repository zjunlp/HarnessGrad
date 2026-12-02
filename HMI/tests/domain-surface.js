/* Browser contract for the live domain tools. Uses real workbench state and local commands. */
window.addEventListener("load", () => {
  let checks = 0;
  const assert = (test, message) => { if (!test) throw Error(message); checks++; };
  try {
    const surface = window.DomainSurface;
    const ctx = () => surface.getContext();
    const original = ctx();
    const initial = surface.getSelection(original);
    const command = (name, args = "") => surface.commands.find(item => item.name === name).run(args);
    let eventContext;
    window.addEventListener("domain-context-change", event => { eventContext = event.detail; });
    assert(initial && surface.describeEvidence(initial.id).label === initial.label, "stable selected evidence");
    assert(surface.listEvidence(original).some(e => e.id === initial.id), "evidence list");
    assert(!surface.focusEvidence("missing") && !surface.describeEvidence(initial.id, {schema:"other"}), "unknown references");
    const rev = original.revision;
    original.revision = 9999;
    assert(ctx().revision === rev, "context is detached");
    original.revision = rev;
    assert(!document.querySelector("#handoff, #agent-review, #provider"), "old single-turn handoffs are gone");
    if (surface.domain === "ocean") {
      command("layer", "125 SA");
      assert(surface.getSelection().id === "GSW-QC@125:SA", "select real sample");
      command("exclude");
      assert(ctx().computedGradients.SA.length === 3 && ctx().computedGradients.CT.length === 5, "exclude local gradients");
      command("restore");
      assert(ctx().computedGradients.SA.length === 5, "restore gradients");
      command("compare", "off");
      assert(!ctx().referenceComparison, "reference overlay changed");
      document.querySelector('[data-value=reference]').click();
      assert(surface.focusEvidence(initial.id, original) && ctx().profile.id === original.profile.id, "restore historical cast");
    } else if (surface.domain === "logic") {
      command("row", "01");
      command("premise", "+H3");
      assert(ctx().result.counterexamples === 0 && surface.describeEvidence(initial.id, original).counterexample, "historical witness preserved");
      command("premise", "-H3");
      assert(ctx().result.counterexamples === 1, "removing premise restores witness");
      document.querySelector('[data-exercise=chain]').click();
      assert(surface.focusEvidence(initial.id, original) && ctx().exercise === "reverse", "cross-exercise citation");
    } else if (surface.domain === "science") {
      command("exposure", "F06"); command("exclude");
      assert(ctx().excluded.join() === "F06" && !surface.getSelection().adopted, "frame exclusion");
      command("exclude"); const excludedRevision = ctx().revision;
      command("exclude"); assert(ctx().revision === excludedRevision, "repeated exclusion is idempotent");
      command("restore"); assert(!ctx().excluded.length, "frame readopted");
      assert(surface.focusEvidence("ART-SUMMARY", original) && ctx().selection === "ART-SUMMARY", "artifact citation");
    } else if (surface.domain === "embodied") {
      const plan = original.plan.id;
      command("block", "D5"); command("replan"); command("frame", "3");
      assert(ctx().preview.step === 3 && ctx().plan.actions.length === 14 && !ctx().totalExecuted, "replan and preview");
      assert(!surface.focusEvidence(plan, original), "old plan cannot be refocused");
      command("step"); assert(!ctx().totalExecuted, "requires plan confirmation");
      command("confirm"); command("step");
      assert(ctx().totalExecuted === 1 && ctx().receipts[0].step === 1, "confirmed simulation action");
    }
    assert(eventContext?.schema === original.schema, "domain state change notification");
    dump("SURFACE-RESULT " + JSON.stringify({ok:true,domain:surface.domain,checks,width:innerWidth}) + "\n");
  } catch (error) {
    dump("SURFACE-RESULT " + JSON.stringify({ok:false,checks,error:String(error),stack:error.stack}) + "\n");
  }
});
