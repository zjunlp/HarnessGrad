/* Finite propositional entailment. The same expression trees are included in the Codex snapshot. */
const LogicModel = (() => {
  const implies=(p,q)=>["implies",p,q], neg=p=>["not",p];
  const cases={
    reverse:{
      title:"从观测反推条件", atoms:["P","Q"], meanings:{P:"条件成立",Q:"观测出现"},
      premises:[
        {id:"H1",expr:implies("P","Q"),label:"条件成立必然出现观测"},
        {id:"H2",expr:"Q",label:"这次确实出现了观测"},
        {id:"H3",expr:implies("Q","P"),label:"补充观测到条件的逆向保证"},
        {id:"H4",expr:neg("Q"),label:"假设这次没有出现观测"}
      ],defaults:["H1","H2"],goal:"P"
    },
    chain:{
      title:"两段蕴涵能否连起来",atoms:["P","Q","R"],meanings:{P:"起点条件",Q:"中间条件",R:"终点条件"},
      premises:[
        {id:"H1",expr:implies("P","Q"),label:"起点条件推出中间条件"},
        {id:"H2",expr:implies("Q","R"),label:"中间条件推出终点条件"},
        {id:"H3",expr:"P",label:"额外指定起点为真"}
      ],defaults:["H1","H2"],goal:implies("P","R")
    }
  };
  function show(expr) {
    if(typeof expr==="string")return expr;
    if(expr[0]==="not")return "¬"+(Array.isArray(expr[1])?"("+show(expr[1])+")":show(expr[1]));
    return [expr[1],expr[2]].map(x=>Array.isArray(x)?"("+show(x)+")":show(x)).join(" → ");
  }
  function evaluate(expr, values) {
    if(typeof expr==="string")return values[expr];
    if(expr[0]==="not")return !evaluate(expr[1],values);
    return !evaluate(expr[1],values)||evaluate(expr[2],values);
  }
  const rowId=(key,bits)=>"LOG:"+key+":ROW:"+bits;
  function analyze(key, enabled) {
    const ex=cases[key], active=ex.premises.filter(h=>enabled.includes(h.id));
    const rows=Array.from({length:2**ex.atoms.length},(_,i)=>{
      const bits=i.toString(2).padStart(ex.atoms.length,"0");
      const values=Object.fromEntries(ex.atoms.map((a,j)=>[a,bits[j]==="1"]));
      const on=active.every(h=>evaluate(h.expr,values));
      const goal=evaluate(ex.goal,values);
      return {id:rowId(key,bits),bits,values,admitted:on,goal,counterexample:on&&!goal};
    });
    const witnesses=rows.filter(r=>r.counterexample), admitted=rows.filter(r=>r.admitted);
    const verdict=witnesses.length?"invalid":admitted.length?"valid":"inconsistent";
    return {rows,witnesses,admitted,verdict};
  }
  function snapshot(key, enabled, bits, revision) {
    const ex=cases[key], result=analyze(key,enabled);
    const selected=rowId(key,bits);
    return {
      schema:"logic-review/v1",revision,selection:selected,exercise:key,atoms:ex.atoms,
      premises:ex.premises.map(h=>({id:h.id,expr:h.expr,active:enabled.includes(h.id)})),conclusion:ex.goal,
      evidence:result.rows.map(row=>({id:row.id,label:ex.atoms.map(a=>a+"="+Number(row.values[a])).join("，"),
        values:row.values,allPremisesTrue:row.admitted,conclusionTrue:row.goal,counterexample:row.counterexample})),
      result:{verdict:result.verdict,total:result.rows.length,admitted:result.admitted.length,counterexamples:result.witnesses.length}
    };
  }
  return {cases,show,evaluate,analyze,snapshot,rowId};
})();
if(typeof module!=="undefined")module.exports=LogicModel;
