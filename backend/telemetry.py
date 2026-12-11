"""Small, on-demand Linux samples. Only TCP sockets registered to this run are returned."""
import ipaddress
import json
import re
import subprocess
import time
from pathlib import Path


def register_peer(run, request):
    port = request.headers.get("X-Speed-Peer-Port", "")
    if request.headers.get("X-Speed-Transport") != "h3" and port.isdecimal():
        if len(run.ports) < 2048 and 0 < int(port) <= 65535:
            run.ports.setdefault(int(port), len(run.ports) + 1)


def tcp_rows(owner, ports):
    address = str(ipaddress.ip_address(owner))
    result = subprocess.run(
        ["ss", "-HOnit", "state", "established", "sport", "=", ":443", "and", "dst", address],
        capture_output=True, text=True, timeout=0.8, check=True)
    rows = []
    for line in result.stdout.splitlines():
        cols = line.split(None, 4)
        if len(cols) < 5:
            continue
        port = cols[3].rsplit(":", 1)[-1]
        if not port.isdecimal() or int(port) not in ports:
            continue
        fields = dict(re.findall(r"(?:^|\s)(\w+):([\d.]+)", cols[4]))
        row = {"id": ports[int(port)]}
        # ss suppresses a zero snd_wnd. Seeing rcv_wnd confirms that this
        # snapshot decoded the TCP_INFO fields through snd_wnd.
        if "rcv_wnd" in fields and "snd_wnd" not in fields:
            row["snd_wnd"] = 0
        for name in ("cwnd", "mss", "snd_wnd", "rtt", "bytes_sent", "bytes_retrans",
                     "busy", "rwnd_limited", "sndbuf_limited"):
            if name in fields:
                row[name] = float(fields[name])
        rows.append(row)
    return rows


def read_sample(owner, ports):
    cpu = [int(n) for n in Path("/proc/stat").read_text().splitlines()[0].split()[1:9]]
    mem = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())
    net = next((line.split(":", 1)[1].split() for line in Path("/proc/net/dev").read_text().splitlines()
                if line.partition(":")[0].strip() == "eth0"), None)
    soft = Path("/proc/net/softnet_stat").read_text().splitlines()
    sample = dict(clock=time.monotonic(), cpu_total=sum(cpu), cpu_idle=cpu[3]+cpu[4],
                  softirq=cpu[6], steal=cpu[7], mem_mib=int(mem["MemAvailable"].split()[0]) / 1024,
                  mem_total_mib=int(mem["MemTotal"].split()[0]) / 1024,
                  backlog_drops=sum(int(line.split()[1], 16) for line in soft), sockets=[])
    if net:
        sample.update(rx=int(net[0]), tx=int(net[8]), rx_drop=int(net[3]), tx_drop=int(net[11]))
        try:
            queues = json.loads(subprocess.run(["tc", "-s", "-j", "qdisc", "show", "dev", "eth0"],
                text=True, capture_output=True, check=True, timeout=0.5).stdout)
            root = next((q for q in queues if q.get("root") and "backlog" in q), {})
            if "drops" in root:
                sample.update(queue_bytes=root["backlog"], queue_drops=root["drops"])
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    snmp = Path("/proc/net/snmp").read_text().splitlines()
    lines = [line.split()[1:] for line in snmp if line.startswith("Tcp:")]
    tcp = dict(zip(*lines))
    sample.update(out_segs=int(tcp["OutSegs"]), retrans_segs=int(tcp["RetransSegs"]))
    ext = dict(zip(*(line.split()[1:] for line in Path("/proc/net/netstat").read_text().splitlines()
                     if line.startswith("TcpExt:"))))
    if "TCPTimeouts" in ext:
        sample["timeouts"] = int(ext["TCPTimeouts"])
    udp = dict(zip(*(line.split()[1:] for line in snmp if line.startswith("Udp:"))))
    for name in ("RcvbufErrors", "SndbufErrors"):
        if name in udp:
            sample[name] = int(udp[name])
    udp6 = Path("/proc/net/snmp6")
    if udp6.exists():
        six = dict(line.split() for line in udp6.read_text().splitlines())
        for name in ("RcvbufErrors", "SndbufErrors"):
            if name in sample:
                sample[name] += int(six.get("Udp6"+name, 0))
    if ports:
        try:
            sample["sockets"] = tcp_rows(owner, ports)
        except (ValueError, OSError, subprocess.SubprocessError):
            sample["socket_error"] = True
    return sample
