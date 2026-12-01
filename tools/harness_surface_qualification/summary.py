"""Summarize qualification evidence without exposing credentials or native homes."""
from __future__ import annotations
import argparse,hashlib,json
from pathlib import Path

def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def summarize(root):
 attempts=[];by_harness={};retired={};retired_path=root/'historical-harnesses.json';historical_reasons=json.loads(retired_path.read_bytes()) if retired_path.is_file() else {}
 catalog=json.loads((Path(__file__).resolve().parents[2]/'base_harness/launchable.json').read_bytes());launchable=set(catalog['harnesses'])
 for path in sorted(root.glob('*/attempt.json')):
  x=json.loads(path.read_bytes());name=x.get('harness','unknown');planfile=path.parent/'plan.json';plan=json.loads(planfile.read_bytes()) if planfile.is_file() else {}
  canonical=name
  for manifest in (Path(x.get('source',''))/'harness.json',path.parent/'source/harness.json',path.parent/'candidate/harness.json'):
   if manifest.is_file():
    canonical=json.loads(manifest.read_bytes()).get('name',name);break
  if canonical not in launchable:retired[name]=historical_reasons.get(name,'Not in current launchable Harness catalog; receipts and cost remain historical')
  checks=[]
  for phase,key in [('baseline','baseline_checks'),('candidate','native_checks'),('relocated','relocation_checks')]:
   for row in x.get(key,[]):
    p=Path(row.get('receipt',''))
    checks.append({'phase':phase,'id':row.get('id'),'surfaces':row.get('surfaces',[]),'receipt':str(p),'sha256':sha(p) if p.is_file() else None,'effect_status':{k:v.get('status') for k,v in row.get('result',{}).get('surfaces',{}).items()}})
  supplemental=path.parent/'transport-supplement/verified.json';supp=None
  if supplemental.is_file():
   value=json.loads(supplemental.read_bytes());supp={'path':str(supplemental),'sha256':sha(supplemental),'status':value.get('status'),'candidate_source_sha256':value.get('candidate_source_sha256'),'admitted_source_sha256':value.get('admitted_source_sha256')}
  review_path=path.parent/'verification-review.json';review=json.loads(review_path.read_bytes()) if review_path.is_file() else None
  independent=path.parent/'independent-review/verified.json';independent_record=json.loads(independent.read_bytes()) if independent.is_file() else None
  effective_status=x.get('status')
  if review and review.get('status') in ('verifier_drift','gate_pattern_false_negative'):effective_status='passed' if independent_record and independent_record.get('status')=='verified' else 'verification_incomplete'
  supplements=[]
  for directory in ('sandbox-review','final-adapter-review'):
   proof=path.parent/directory/'verified.json'
   if proof.is_file():
    value=json.loads(proof.read_bytes());supplements.append({'kind':directory,'path':str(proof),'sha256':sha(proof),'status':value.get('status'),'surfaces':value.get('surfaces')})
  qualified=(independent_record.get('surfaces') if independent_record else [s.get('id') for s in plan.get('surfaces',[])]) if effective_status=='passed' else []
  item={'attempt':path.parent.name,'harness':name,'canonical_harness':canonical,'status':effective_status,'original_recorded_status':x.get('status'),'verification_review':review,'independent_review':{'path':str(independent),'sha256':sha(independent),'surfaces':independent_record.get('surfaces'),'status':independent_record.get('status')} if independent_record else None,'attempt_receipt':str(path),'attempt_sha256':sha(path),'requested_surfaces':[s.get('id') for s in plan.get('surfaces',[])],'qualified_surfaces':qualified,'supplementary_reviews':supplements,'unsupported':plan.get('unsupported',[]),'meta':x.get('meta'),'meta_exit_code':x.get('meta_exit_code'),'paid_meta_execution_started':x.get('paid_meta_execution_started'),'usage':x.get('usage'),'cost_usd':x.get('cost_usd'),'error':x.get('error'),'checks':checks,'promotion_transport':x.get('promotion_transport'),'transport_supplement':supp}
  attempts.append(item);by_harness.setdefault(name,[]).append(item)
 totals={'input':0,'output':0,'cache_read':0,'calls':0};unknown=[]
 for x in attempts:
  usage=x.get('usage')
  if usage:
   for k in totals:totals[k]+=usage.get('lower_bounds',{}).get(k,0)
  if x.get('paid_meta_execution_started') is not False and (not usage or not usage.get('complete')):unknown.append(x['attempt'])
 return {'schema':'harnessgrad.surface-qualification-summary.v1','scope':'real paid DSH Meta edits; deterministic local native Task controls, not benchmark scores','historical_only':retired,'harnesses':{h:{'status':'historical_only' if h in retired else 'passed' if any(x['status']=='passed' and (x.get('promotion_transport') or x.get('transport_supplement',{}) or x.get('independent_review')) for x in rows) else 'running' if any(x['status'] in ('preparing','editing','checking') for x in rows) else 'failed','qualified_surfaces':sorted({surface for x in rows if x['status']=='passed' for surface in x['qualified_surfaces']}),'successful_attempts':[x['attempt'] for x in rows if x['status']=='passed'],'attempts':[x['attempt'] for x in rows]} for h,rows in by_harness.items()},'usage_lower_bounds':totals,'usage_incomplete_attempts':unknown,'total_billed_tokens':None,'cost_usd':None,'attempts':attempts}
def main():
 p=argparse.ArgumentParser();p.add_argument('root',type=Path);p.add_argument('--output',type=Path);a=p.parse_args();result=summarize(a.root)
 text=json.dumps(result,indent=2)
 if a.output:a.output.write_text(text+'\n')
 else:print(text)
if __name__=='__main__':main()
