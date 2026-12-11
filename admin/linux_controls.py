"""Read and apply only explicitly supported network controls."""
import json
from pathlib import Path
import re
import subprocess
from schema import FIELDS
STATE=Path("/var/lib/speed-tuning")
SYSFILE=Path("/etc/sysctl.d/99-zz-speed-tuning.conf")
NICFILE=STATE/"nic.json"
FEATURES={"tso":"tcp-segmentation-offload","gso":"generic-segmentation-offload","gro":"generic-receive-offload"}
def command(*args):
    result=subprocess.run(list(args),capture_output=True,text=True,timeout=15)
    if result.returncode:raise ValueError((result.stderr or result.stdout or "内核拒绝设置")[:450].strip())
    return result.stdout
def system_live():
    link=json.loads(command("ip","-j","-d","link","show","dev","eth0"))[0]
    rings=json.loads(command("ethtool","--json","-g","eth0"))[0]
    coal=json.loads(command("ethtool","--json","-c","eth0"))[0]
    flags=command("ethtool","-k","eth0")
    values={}
    for k,f in FIELDS.items():
        n=f["name"]
        if f["section"]=="linux":
            nums=list(map(int,Path("/proc/sys",n.replace(".","/")).read_text().split()))
            values[k]=nums if f["kind"]=="triple" else nums[0]
        elif f["section"]=="nic":
            if n in FEATURES:
                values[k]=re.search(r"^"+FEATURES[n]+r": (on|off)",flags,re.M)[1]=="on"
            elif n.startswith("ring_"):values[k]=rings[n[5:]]
            elif n in coal:values[k]=coal[n]
            else:values[k]=link[n]
    return values,{"min_mtu":max(1280,link["min_mtu"]),"max_mtu":link["max_mtu"],"ring_rx":rings["rx-max"],"ring_tx":rings["tx-max"]}
def system_saved():
    values=json.loads(NICFILE.read_text()) if NICFILE.exists() else {}
    if SYSFILE.exists():
        for line in SYSFILE.read_text().splitlines():
            if "=" not in line or line.lstrip().startswith("#"):continue
            name,raw=line.split("=",1); k="linux."+name.strip()
            if k in FIELDS:
                nums=list(map(int,raw.split()));values[k]=nums if FIELDS[k]["kind"]=="triple" else nums[0]
    return values
def apply_system(k,v):
    f=FIELDS[k];n=f["name"]
    if f["section"]=="linux":
        val=" ".join(map(str,v)) if isinstance(v,list) else str(v)
        command("sysctl","-q","-w",n+"="+val)
    elif f["section"]=="nic":
        if n in FEATURES:command("ethtool","-K","eth0",n,"on" if v else "off")
        elif n.startswith("ring_"):command("ethtool","-G","eth0",n[5:],str(v))
        elif n in ("adaptive-rx","rx-usecs","rx-frames","tx-usecs","tx-frames"):
            command("ethtool","-C","eth0",n,("on" if v else "off") if type(v) is bool else str(v))
        else:command("ip","link","set","dev","eth0","txqueuelen" if n=="txqlen" else n,str(v))
    else:raise ValueError("未知内核字段")
def boot():
    saved=system_saved()
    for k,v in saved.items():
        apply_system(k,v)
if __name__=="__main__":boot()
