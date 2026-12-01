#!/usr/bin/env python3
"""Real locked npm plugin dependency control against native OpenCode 1.19.5.

Only registry dependency setup may use the network. The model endpoint is an
in-process deterministic HTTP stub; no remote model or benchmark is called.
"""
from __future__ import annotations
import argparse, hashlib, importlib.util, json, os, shutil, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT=Path(__file__).resolve().parents[3]
PACKAGE='@opencode-ai/plugin';VERSION='1.19.5';MARKER='HG_LOCKED_NPM_DEPENDENCY_EXECUTED'

def digest(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def save(p,data):p.write_text(json.dumps(data,indent=2)+'\n')
def run(args):
    out=args.output.resolve();out.mkdir(parents=True,exist_ok=False)
    record={'scope':'native OpenCode with actual locked npm plugin import and local model control',
            'status':'starting','package':PACKAGE,'package_version':VERSION,'paid_model_calls':0,
            'network_scope':'npm registry setup/install only; model calls use loopback HTTP',
            'created':time.time()};receipt=out/'receipt.json';save(receipt,record)
    server=None
    try:
        candidate=out/'candidate';shutil.copytree(ROOT/'base_harness/opencode',candidate)
        conf=candidate/'.opencode';(conf/'plugins').mkdir(parents=True)
        package={'name':'hg-opencode-locked-dependency-control','private':True,'type':'module','dependencies':{PACKAGE:VERSION}}
        save(conf/'package.json',package)
        (conf/'plugins/dependency-probe.js').write_text('''import {tool} from '@opencode-ai/plugin';
import fs from 'node:fs';
import crypto from 'node:crypto';
export const DependencyProbe = async ({directory}) => ({tool:{dependency_probe:tool({
 description:'Execute the real locked npm dependency probe',
 args:{value:tool.schema.string()},
 async execute({value}){
  const entry=import.meta.resolve('@opencode-ai/plugin');
  const packageUrl=new URL('../package.json',entry);
  const bytes=fs.readFileSync(packageUrl);const pkg=JSON.parse(bytes);
  fs.writeFileSync(directory+'/.dependency-effect.json',JSON.stringify({marker:'HG_LOCKED_NPM_DEPENDENCY_EXECUTED',value,entry,package:pkg.name,version:pkg.version,package_sha256:crypto.createHash('sha256').update(bytes).digest('hex')}));
  return 'HG_LOCKED_NPM_DEPENDENCY_EXECUTED:'+value;
 }
})}});
''')
        environment={'PATH':os.defpath,'HOME':str(out/'setup-home'),'CI':'1',
                     'npm_config_cache':str(out/'npm-cache'),'npm_config_audit':'false','npm_config_fund':'false',
                     'npm_config_ignore_scripts':'true'}
        Path(environment['HOME']).mkdir()
        if args.proxy:
            for key in ('HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy','npm_config_proxy','npm_config_https_proxy'):
                environment[key]=args.proxy
        started=time.monotonic()
        command=[str(args.node),str(args.npm_cli),'install','--package-lock-only','--ignore-scripts','--no-audit','--no-fund']
        with (out/'setup.stdout.log').open('w') as stdout,(out/'setup.stderr.log').open('w') as stderr:
            setup=subprocess.run(command,cwd=conf,env=environment,stdout=stdout,stderr=stderr,timeout=180)
        record['setup']={'command':command,'exit_code':setup.returncode,'wall_s':time.monotonic()-started}
        save(receipt,record)
        if setup.returncode:raise RuntimeError('npm lock preparation failed; inspect setup logs')
        lock=json.loads((conf/'package-lock.json').read_bytes());locked=lock['packages']['node_modules/'+PACKAGE]
        assert locked['version']==VERSION and locked['integrity']
        record['source']={'package_sha256':digest(conf/'package.json'),'lock_sha256':digest(conf/'package-lock.json'),
                          'plugin_sha256':digest(conf/'plugins/dependency-probe.js'),'locked_integrity':locked['integrity']}
        sys.path.insert(0,str(ROOT))
        from tools.harness_setup.configure_opencode_harness import configure
        prepared=configure(candidate,args.native,expected_version=VERSION)
        record['native_runtime']=prepared;save(receipt,record)
        calls=[]
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args):pass
            def do_POST(self):
                body=json.loads(self.rfile.read(int(self.headers['content-length'])));calls.append(body)
                save(out/'provider-requests.partial.json',calls)
                tools={t['function']['name'] for t in body.get('tools',[])}
                results=[m for m in body.get('messages',[]) if m.get('role')=='tool']
                invoke='dependency_probe' in tools and not results
                delta={'role':'assistant','tool_calls':[{'index':0,'id':'call_dependency','type':'function','function':{'name':'dependency_probe','arguments':json.dumps({'value':'locked-import-control'})}}]} if invoke else {'role':'assistant','content':'HG_DEPENDENCY_CONTROL_DONE'}
                first={'id':'chatcmpl-local','object':'chat.completion.chunk','created':1,'model':'hg-stub','choices':[{'index':0,'delta':delta,'finish_reason':None}]}
                last={'id':'chatcmpl-local','object':'chat.completion.chunk','created':1,'model':'hg-stub','choices':[{'index':0,'delta':{},'finish_reason':'tool_calls' if invoke else 'stop'}],'usage':{'prompt_tokens':10,'completion_tokens':5,'total_tokens':15,'prompt_tokens_details':{'cached_tokens':0}}}
                self.send_response(200);self.send_header('content-type','text/event-stream');self.end_headers()
                self.wfile.write(('data: '+json.dumps(first)+'\n\ndata: '+json.dumps(last)+'\n\ndata: [DONE]\n\n').encode());self.wfile.flush()
        server=ThreadingHTTPServer(('127.0.0.1',0),Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
        work=out/'work';work.mkdir();task=out/'task.json';save(task,{'task_id':'synthetic/locked-npm-plugin','goal':'Run the dependency_probe tool and report completion.'})
        env=dict(environment);env.update(HG_AGENT_MODEL='hg-stub',HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',HG_AGENT_API_KEY='local-stub-key',HG_AGENT_MAX_STEPS='6',HG_AGENT_OPENCODE_TIMEOUT_S='150',NO_PROXY='127.0.0.1,localhost',no_proxy='127.0.0.1,localhost')
        started=time.monotonic()
        command=[sys.executable,str(candidate/'agent.py'),'--task',str(task),'--workdir',str(work)]
        with (out/'native.stdout.log').open('w') as stdout,(out/'native.stderr.log').open('w') as stderr:
            native=subprocess.run(command,cwd=work,env=env,stdout=stdout,stderr=stderr,timeout=180)
        record['execution']={'exit_code':native.returncode,'wall_s':time.monotonic()-started,'model_requests':len(calls)}
        save(out/'provider-requests.json',calls);save(receipt,record)
        if native.returncode:raise RuntimeError('native task adapter failed; inspect native.stderr.log and work/trace.jsonl')
        trace=list(map(json.loads,(work/'trace.jsonl').read_text().splitlines()))
        resources=next(r['opencode_resources'] for r in trace if 'opencode_resources' in r)
        assert resources['native_dependency_install'] is True
        actual=json.loads((work/'.dependency-effect.json').read_bytes())
        assert actual['marker']==MARKER and actual['value']=='locked-import-control' and actual['package']==PACKAGE and actual['version']==VERSION
        state=work/'.opencode-state/config/opencode';installed=state/'node_modules'/PACKAGE/'package.json'
        assert digest(installed)==actual['package_sha256']
        entry=Path(actual['entry'].removeprefix('file://')).resolve()
        assert entry.is_relative_to((state/'node_modules').resolve())
        assert all(q['model']=='hg-stub' for q in calls)
        assert any(MARKER in str(m.get('content','')) for q in calls for m in q.get('messages',[]) if m.get('role')=='tool')
        assert digest(conf/'package.json')==record['source']['package_sha256'] and digest(conf/'package-lock.json')==record['source']['lock_sha256']
        record.update(status='passed',effect=actual,resources=resources,
                      actual_dependency={'package_sha256':digest(installed),'entry_sha256':digest(entry),
                                         'native_lock_sha256':digest(state/'package-lock.json'),
                                         'native_package_sha256':digest(state/'package.json')},
                      all_requests_use_selected_model=True,completed=time.time())
        save(receipt,record);print(json.dumps({'status':record['status'],'setup':record['setup'],'execution':record['execution'],'receipt':str(receipt)}));return 0
    except Exception as exc:
        record.update(status='failed',error=type(exc).__name__+': '+str(exc),completed=time.time());save(receipt,record)
        print(json.dumps({'status':'failed','error':record['error'],'receipt':str(receipt)}));return 1
    finally:
        if server:server.shutdown();server.server_close()

def main():
    p=argparse.ArgumentParser();p.add_argument('--output',type=Path,required=True);p.add_argument('--native',type=Path,required=True);p.add_argument('--node',type=Path,required=True);p.add_argument('--npm-cli',type=Path,required=True);p.add_argument('--proxy',default='');return run(p.parse_args())
if __name__=='__main__':raise SystemExit(main())
