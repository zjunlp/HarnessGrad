/* Read-only project and Git views, scoped by the session host to its workspace. */
window.ProjectPanel = (() => {
  function node(tag, name, value) {
    const el=document.createElement(tag);
    if(name) el.className=name;
    if(value!==undefined) el.textContent=value;
    return el;
  }
  function mount({files,changes,icon,insert}){
    let directory="", file="", selectedDiff="", selectedLine=null;
    const tokens={files:0,changes:0};
    const online=/^https?:$/.test(location.protocol);
    async function read(endpoint,path){
      const route="/api/project/"+endpoint+(path!==undefined?"?path="+encodeURIComponent(path):"");
      const res=await fetch(route,{cache:"no-store"});
      const data=await res.json();
      if(!res.ok) throw Error(data.error||"读取失败");
      return data;
    }
    function button(label,fn,kind="pv-btn"){
      const b=node("button",kind,label);b.type="button";b.onclick=fn;return b;
    }
    function frame(host,title,description,reset){
      const header=node("div","pv-head"), group=node("div");
      group.append(node("h2","",title),node("p","",description));
      header.append(group,button("刷新",reset));const area=node("div","pv-content");
      host.replaceChildren(header,area);return area;
    }
    function report(area,error){
      area.replaceChildren(node("p","pv-state",error));
    }
    function textView(area,value,isDiff){
      const pre=node("pre","pv-source");
      const list=document.createDocumentFragment();
      for(const [index,line] of String(value.text??"").split("\n").entries()){
        const row=node("span","pv-line");
        if(!isDiff && index+1===selectedLine)row.classList.add("selected");
        if(isDiff && line.startsWith("+") && !line.startsWith("+++"))row.classList.add("add");
        if(isDiff && line.startsWith("-") && !line.startsWith("---"))row.classList.add("remove");
        if(isDiff && line.startsWith("@@"))row.classList.add("hunk");
        const num=node("i","",String(index+1));num.setAttribute("aria-hidden","true");
        row.append(num,node("span","",line||" "));list.append(row);
      }
      pre.append(list);area.append(pre);
      if(value.truncated)area.append(node("small","pv-limit","预览已截断。"));
    }
    async function loadFiles(){
      const token=++tokens.files;
      const area=frame(files,"项目文件","浏览当前会话工作目录，点击文件查看正文。",loadFiles);
      if(!online){report(area,"从本机服务打开工作空间后，这里会显示项目文件。");return;}
      const crumbs=node("nav","studio-crumbs");crumbs.setAttribute("aria-label","文件位置");
      const go=next=>{directory=next;file="";selectedLine=null;loadFiles();};
      crumbs.append(button("工作目录",()=>go(""),"pv-crumb"));
      const segments=directory.split("/").filter(Boolean);
      segments.forEach((name,i)=>crumbs.append(node("span","","/"),button(name,()=>go(segments.slice(0,i+1).join("/")),"pv-crumb")));
      if(file) crumbs.append(node("span","","/"),node("b","",file.split("/").at(-1)));
      area.append(crumbs);
      try{
        if(file){
          const result=await read("file",file);
          if(tokens.files!==token)return;
          const bar=node("div","pv-file-head");bar.append(node("strong","",file.split("/").at(-1)),button("在对话中引用",()=>insert("项目文件："+file+"\n")));
          area.append(bar);textView(area,result,false);
          area.querySelector(".pv-line.selected")?.scrollIntoView({block:"center"});
        }else{
          const result=await read("tree",directory);
          if(tokens.files!==token)return;
          const list=node("div","pv-list");area.append(list);
          for(const item of result.entries){
            const b=button("",()=>{
              if(item.type==="directory")go(item.path);
              else{file=item.path;loadFiles();}
            },"pv-row");
            b.innerHTML=icon(item.type==="directory"?"folder":"file");b.append(node("span","",item.name));
            list.append(b);
          }
          if(!result.entries.length)list.append(node("p","pv-state","当前目录没有可预览的文件。"));
          if(result.truncated)area.append(node("p","pv-limit","目录条目较多，只显示前一部分。"));
        }
      }catch(err){if(tokens.files===token)area.append(node("p","pv-state",err.message));return false;}
      return true;
    }
    async function loadChanges(){
      const token=++tokens.changes;
      const area=frame(changes,"Git 变更","查看当前工作目录中暂存和未暂存的修改。",loadChanges);
      if(!online){report(area,"从本机服务打开工作空间后，可以在这里查看 Git 差异。");return;}
      try{
        const result=await read("changes");
        if(tokens.changes!==token)return;
        const meta=node("div","pv-file-head");
        meta.append(node("strong","",result.branch||"当前工作目录"),node("span","",result.entries.length+" 项变更"));
        area.append(meta);
        if(!result.entries.some(entry=>entry.path===selectedDiff))selectedDiff="";
        if(selectedDiff){
          const path=selectedDiff, detail=await read("diff",path);
          if(tokens.changes!==token)return;
          const actions=node("div","pv-file-head");
          actions.append(button("全部变更",()=>{selectedDiff="";loadChanges();}),node("b","",path),button("在对话中引用",()=>insert("请查看 "+path+" 的 Git 差异。\n")));
          area.append(actions);textView(area,detail,true);return;
        }
        const list=node("div","pv-list");
        for(const item of result.entries){
          const b=button("",()=>{selectedDiff=item.path;loadChanges();},"pv-row");
          b.append(node("code","pv-git-state",item.status.trim()),node("span","",item.path));list.append(b);
        }
        if(!result.entries.length)list.append(node("p","pv-state",result.branch?"工作区干净，目前没有文件变更。":"当前工作目录没有可显示的 Git 变更。"));
        area.append(list);
        if(result.truncated)area.append(node("small","pv-limit","变更列表已截断。"));
      }catch(err){if(tokens.changes===token)area.append(node("p","pv-state",err.message));}
    }
    return {
      open(view){if(view==="files")loadFiles();else if(view==="changes")loadChanges();},
      async openFile(path,line){
        if(!online || typeof path!=="string" || !path || path.startsWith("/") || /[\\\x00-\x1f]/.test(path) ||
            path.split("/").some(part=>part===".." || !part)) return false;
        file=path;directory=path.includes("/")?path.slice(0,path.lastIndexOf("/")):"";
        selectedLine=Number.isSafeInteger(line) && line>0?line:null;
        return loadFiles();
      }
    };
  }
  return {mount};
})();
