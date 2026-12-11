import contextlib, fcntl, hashlib, hmac, json, math, os, re, socket, subprocess, tempfile, time, tomllib
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from schema import FIELDS
from linux_controls import STATE,SYSFILE,NICFILE,apply_system,system_live,system_saved

CFG=Path("/etc/skyline-speeder/speeder.toml")
JOURNAL=STATE/"pending.json"
BACKUP=STATE/"previous.json"
KEY=Path("/etc/speed-tuning/admin.key")
ORIGIN=os.environ.get("SPEED_PUBLIC_ORIGIN")
GROUPS=("module","redundancy","rack_rto","retransmit_dscp")
MODULES=["early-loss","adaptive-cwnd","loss-classifier","pacing"]
class Conflict(Exception):pass
def run(args,timeout=25):
    p=subprocess.run(args,text=True,capture_output=True,timeout=timeout)
    if p.returncode:
        try: msg=json.loads(p.stdout)["message"]
        except (ValueError,KeyError,TypeError):msg=p.stderr or p.stdout
        raise ValueError((msg or "命令执行失败").strip()[:450])
    return p.stdout
def ctl(cmd,*args):
    r=json.loads(run(["/usr/local/bin/ssctl","--json",cmd,*args]))
    if not r["ok"]:raise ValueError(r.get("message","Skyline 拒绝修改"))
    return r
def atomic(path,data,mode=0o600):
    fd,name=tempfile.mkstemp(dir=path.parent,prefix=".speed-edit-")
    try:
        with os.fdopen(fd,"w",encoding="utf-8") as f:
            os.fchmod(f.fileno(),mode);f.write(data);f.flush();os.fsync(f.fileno())
        os.replace(name,path)
        d=os.open(path.parent,os.O_DIRECTORY)
        try:os.fsync(d)
        finally:os.close(d)
    finally:Path(name).unlink(missing_ok=True)
def filetext(path):
    return path.read_text() if path.exists() else None
def restorefile(path,value,mode):
    if value is None:path.unlink(missing_ok=True)
    else:atomic(path,value,mode)
def state():
    raw=CFG.read_text()
    cfg=tomllib.loads(raw)
    s=ctl("status")["status"]
    saved={};live={};oslive,limits=system_live();overrides=system_saved()
    for k,f in FIELDS.items():
        sec,n,g=f["section"],f["name"],f["apply"]
        if g=="system":
            saved[k]=overrides.get(k);live[k]=oslive[k];continue
        if g=="module":v=s["module_tuning"][n]
        elif g in GROUPS:v=s[g]["config"][n]
        elif sec=="rack_tuning":v=s[sec]["live"][n]
        elif sec=="guard":v=s[sec][n]
        else:v=s["modules" if n=="enabled_modules" else n]
        live[k]=v
        default=s.get(g,{}).get("declared",{}).get(n) if g in GROUPS and g!="module" else None
        if sec=="redundancy":default={"enabled":True,"first_kib":64,"delay_ms":10}[n]
        saved[k]=(cfg[sec] if sec in cfg else {} if sec else cfg).get(n,default)
    cc=Path("/proc/sys/net/ipv4/tcp_available_congestion_control").read_text().split()
    rev=hashlib.sha256(json.dumps([raw,live,saved,s["enabled"]],sort_keys=True).encode()).hexdigest()
    return dict(revision=rev,fields=FIELDS,live=live,saved=saved,limits=limits,algorithms=[c for c in cc if c!="skyline_cc"],modules=MODULES,kernel=s["capabilities"]["kernel_release"],hook=s["capabilities"]["rack_reo_hook"],enabled=s["enabled"],rto_stats=s["rack_rto"]["stats"],time=int(time.time()))
def normalize(k,v,st):
    f=FIELDS[k];kind=f["kind"]
    if kind=="bool" and type(v) is bool:return v
    if kind=="optional" and v is None:return None
    if kind in ("int","bit","optional") and type(v) is int and 0<=v<=4294967295:
        if kind=="bit" and v>1:raise ValueError("开关只接受 0 或 1")
        if k=="nic.mtu" and not st["limits"]["min_mtu"]<=v<=st["limits"]["max_mtu"]:raise ValueError("MTU 超出网卡范围")
        if k in ("nic.ring_rx","nic.ring_tx") and not 1<=v<=st["limits"][f["name"]]:raise ValueError("环形缓冲超出网卡范围")
        if k.endswith(".tcp_mtu_probing") and v>2:raise ValueError("MTU 探测模式为 0–2")
        return v
    if kind=="float" and type(v) in (int,float) and math.isfinite(v) and 0<=v<=4294967:return float(v)
    if kind=="triple" and type(v) is list and len(v)==3 and all(type(x) is int and 0<x<=2147483647 for x in v) and v==sorted(v):return v
    if kind=="cc" and v in st["algorithms"]:return v
    if kind=="modules" and type(v) is list and all(x in MODULES for x in v) and len(set(v))==len(v):return [x for x in MODULES if x in v]
    raise ValueError(k+" 的类型、数值或范围无效")
def edit_toml(raw,changes):
    lines=raw.splitlines(True);expected=tomllib.loads(raw)
    for k,v in changes.items():
        f=FIELDS[k];sec,n=f["section"],f["name"];target=expected.setdefault(sec,{}) if sec else expected
        if v is None:target.pop(n,None)
        else:target[n]=v
        section="";last=None;found=False
        for i,line in enumerate(lines):
            header=re.match(r"^\s*\[([\w-]+)\]\s*(?:#.*)?$",line)
            if header:section=header[1]
            if section!=sec:continue
            last=i+1
            m=re.match(r"^(\s*"+re.escape(n)+r"\s*=\s*)([^#\n]*?)(\s*(?:#.*)?)$",line.rstrip("\n"))
            if m:
                lines[i]="" if v is None else m[1]+json.dumps(v)+m[3]+"\n";found=True;break
        if not found and v is not None:
            if last is None:
                if sec:lines.extend(["\n","["+sec+"]\n"]);last=len(lines)
                else:last=0
            lines.insert(last,n+" = "+json.dumps(v)+"\n")
    new="".join(lines)
    if tomllib.loads(new)!=expected:raise ValueError("配置核对失败，请检查 TOML 格式")
    return new
def hot(g,values):
    status=ctl("status")["status"]
    current=status["module_tuning"] if g=="module" else status[g]["config"]
    if all(current[f["name"]]==values[k] for k,f in FIELDS.items() if f["apply"]==g):return
    if g=="retransmit_dscp" and not values["retransmit_dscp.enabled"]:
        ctl("set-retransmit-dscp","--disable")
        return
    args=[]
    for k,f in FIELDS.items():
        if f["apply"]!=g:continue
        n=f["name"].replace("_","-");v=values[k]
        if type(v) is bool:
            if not v:args.append("--disable-"+n.removesuffix("-enabled") if g=="module" else "--disable")
        else:args.extend(["--"+n,str(v)])
    ctl({"module":"set-module-config","redundancy":"set-redundancy","rack_rto":"set-rack-rto","retransmit_dscp":"set-retransmit-dscp"}[g],*args)
def restart():
    run(["systemctl","restart","skyline-speederd.service"],100)
    run(["systemctl","start","skyline-speeder-enable.service"],100)
    if not ctl("status")["status"]["enabled"]:raise ValueError("Skyline 重载后未启用")
def rollback(j):
    restorefile(CFG,j["config"],0o644)
    restorefile(SYSFILE,j["sysfile"],0o644)
    restorefile(NICFILE,j["nicfile"],0o600)
    if j["restart"]:
        now=state()
        if not now["enabled"] or any(now["live"][k]!=j["live"][k] for k,f in FIELDS.items() if f["apply"]=="restart"):restart()
    for g in j["groups"]:hot(g,j["live"])
    for k in reversed(j["system"]):
        if system_live()[0][k]!=j["live"][k]:apply_system(k,j["live"][k])
    for k in j.get("rack_restore",[]):
        run(["sysctl","-q","-w","net.ipv4."+FIELDS[k]["name"]+"="+str(j["live"][k])])
    JOURNAL.unlink(missing_ok=True)
def update(body):
    st=state()
    if body.get("revision")!=st["revision"]:raise Conflict("服务器值已变更。请重新载入，再提交本次修改。")
    changes=body.get("changes")
    if type(changes) is not dict or not changes or not changes.keys()<=FIELDS.keys():raise ValueError("修改项为空或含未知字段")
    changes={k:normalize(k,v,st) for k,v in changes.items()}
    if not st["enabled"]:raise ValueError("当前 Skyline 已停止，暂不能应用配置")
    systems={k:v for k,v in changes.items() if FIELDS[k]["apply"]=="system"}
    sky={k:v for k,v in changes.items() if k not in systems}
    target={**st["live"],**changes}
    if ("guard.tcp_wmem_max" in changes or "linux.net.ipv4.tcp_wmem" in changes) and target["guard.tcp_wmem_max"] and target["guard.tcp_wmem_max"]!=target["linux.net.ipv4.tcp_wmem"][2] and ("linux.net.ipv4.tcp_wmem" in changes or st["saved"]["linux.net.ipv4.tcp_wmem"] is not None):raise ValueError("发送缓冲最大值与守护值冲突，请一起设为相同数值")
    raw=CFG.read_text();new=edit_toml(raw,sky)
    with tempfile.TemporaryDirectory() as scratch:
        path=Path(scratch)/"validate.toml"
        validation,count=re.subn(r'(?m)^events_path\s*=.*$',"events_path = "+json.dumps(scratch+"/events.jsonl"),new)
        if count!=1:raise ValueError("无法隔离配置校验的事件日志")
        path.write_text(validation)
        run(["/usr/local/sbin/skyline-speederd","--config",str(path),"--validate-only"])
    reload=any(FIELDS[k]["apply"]=="restart" for k in sky)
    if any(k.startswith("retransmit_dscp.") for k in sky) and not target["retransmit_dscp.enabled"] and target["retransmit_dscp.dscp_value"]!=0:
        reload=True
    groups=[g for g in GROUPS if reload or any(FIELDS[k]["apply"]==g for k in sky)]
    j=dict(config=raw,sysfile=filetext(SYSFILE),nicfile=filetext(NICFILE),groups=groups,restart=reload,system=list(dict.fromkeys([*systems,*(["linux.net.ipv4.tcp_wmem"] if "guard.tcp_wmem_max" in changes else [])])),live=st["live"],rack_restore=[k for k in sky if k.startswith("rack_tuning.") and st["saved"][k] is None])
    if state()["revision"]!=st["revision"]:raise Conflict("保存前服务器配置已变化，请重新载入")
    atomic(JOURNAL,json.dumps(j))
    try:
        if sky:atomic(CFG,new,0o644)
        if reload:restart()
        for g in groups:hot(g,target)
        for k,v in systems.items():apply_system(k,v)
        if systems:
            saved={**system_saved(),**systems}
            if any(k.startswith("linux.") for k in systems):
                text="# Managed by speed tuning\n"
                for k,v in sorted(saved.items()):
                    if k.startswith("linux."):text+=FIELDS[k]["name"]+" = "+(" ".join(map(str,v)) if isinstance(v,list) else str(v))+"\n"
                atomic(SYSFILE,text,0o644)
            if any(k.startswith("nic.") for k in systems):atomic(NICFILE,json.dumps({k:v for k,v in saved.items() if k.startswith("nic.")}))
        after=state()
        for k,v in changes.items():
            if after["saved"][k]!=v or (v is not None and after["live"][k]!=v):raise ValueError(k+" 运行值或已保存值与提交值不一致")
        atomic(BACKUP,json.dumps(j));JOURNAL.unlink()
        return after
    except Exception:
        rollback(j);raise

class Request(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def reply(self,code,data):
        payload=json.dumps(data,ensure_ascii=False,allow_nan=False).encode()
        self.send_response(code);self.send_header("Content-Type","application/json; charset=utf-8")
        self.send_header("Cache-Control","no-store");self.send_header("Content-Length",str(len(payload)));self.end_headers();self.wfile.write(payload)
    def handle_api(self,write):
        compact = not write and self.path=="/settings-api/skyline?view=monitor"
        multi = self.path == "/settings-api/skyline?view=multicopy"
        from urllib.parse import urlsplit, parse_qs
        parsed = urlsplit(self.path)
        try: query = parse_qs(parsed.query, max_num_fields=4)
        except ValueError: return self.reply(400,{"error":"查询字段过多"})
        history = not write and parsed.path == "/settings-api/skyline" and query.get("view") == ["joint-history"]
        peer = write and self.path == "/settings-api/skyline?view=joint-peer"
        if not peer and not history and not multi and not compact and self.path!="/settings-api/skyline":return self.reply(404,{"error":"未知接口"})
        try:
            if write:
                if not ORIGIN or self.headers.get("Origin")!=ORIGIN or not hmac.compare_digest(self.headers.get("X-Tuning-Key","").encode(),KEY.read_bytes().strip()):
                    return self.reply(403,{"error":"需要本站管理密钥才能修改"})
                size=int(self.headers.get("Content-Length","0"))
                if self.headers.get_content_type()!="application/json" or not 0<size<=16384:raise ValueError("请求格式无效")
                body=json.loads(self.rfile.read(size));assert isinstance(body,dict)
            if multi or history or peer:
                from fullstream import request
                status, result = request(body if write else None, {k:query[k][0] for k in ('before','search','config_revision') if k in query} if history else None, peer=peer)
                return self.reply(status, result)
            with (STATE/"lock").open("a+") as lock:
                fcntl.flock(lock,fcntl.LOCK_EX)
                if JOURNAL.exists():rollback(json.loads(JOURNAL.read_text()))
                data=update(body) if write else state()
            self.reply(200,{k:data[k] for k in ("revision","live","kernel","hook","time")} if compact else data)
        except Conflict as e:self.reply(409,{"error":str(e)})
        except (ValueError,TypeError,AssertionError) as e:self.reply(400,{"error":str(e) or "输入格式无效"})
        except Exception as e:self.reply(503,{"error":"读取或应用失败："+str(e)[:300]})
    def do_GET(self):self.handle_api(False)
    def do_POST(self):self.handle_api(True)
if __name__=="__main__":
    with socket.socket(fileno=0) as sock:
        sock.settimeout(15);Request(sock,("local",0),None)
