import asyncio
import json
import os
import secrets
import socket
import signal
import time
from dataclasses import dataclass, field
from pathlib import Path

from aiohttp import WSMsgType, web
from telemetry import read_sample, register_peer


LIMITS_FILE = Path("/www/wwwroot/desktop-speed/s/limits.json")
BLOCK = os.urandom(64 * 1024)
SOCKET = "/run/bt-desktop-speed/stream.sock"
MiB = 1048576


@dataclass
class Run:
    owner: str
    size: int
    count: int
    down_claimed: int = 0
    up_received: int = 0
    created: float = field(default_factory=time.monotonic)
    live: int = 0
    last_used: float = field(default_factory=time.monotonic)
    ending: bool = False
    max_seconds: int = 240
    max_upload_bytes: int = 8 * MiB
    transfers: dict = field(default_factory=dict)
    ports: dict = field(default_factory=dict)


runs = {}
active_requests = 0
last_activity = time.monotonic()


@web.middleware
async def track_activity(request, handler):
    global active_requests, last_activity
    active_requests += 1
    try:
        return await handler(request)
    finally:
        active_requests -= 1
        last_activity = time.monotonic()


@web.middleware
async def same_origin(request, handler):
    if not request.headers.get("X-Speed-Client"):
        raise web.HTTPForbidden()
    if request.path != "/measure/status" and request.headers.get("Origin") != request.headers.get("X-Speed-Origin"):
        raise web.HTTPForbidden()
    return await handler(request)


async def create_run(request):
    now = time.monotonic()
    for key, run in list(runs.items()):
        if not run.live and now - run.last_used > 45:
            runs.pop(key, None)
    owner = request.headers["X-Speed-Client"]
    if len(runs) >= 8 or sum(r.owner == owner for r in runs.values()) >= 2:
        raise web.HTTPTooManyRequests(text="已有测试正在运行，请稍后再试")
    try:
        data = await request.json()
        size, count = data["bytes"], data["count"]
    except (ValueError, KeyError, TypeError):
        raise web.HTTPBadRequest()
    if type(count) is not int or type(size) is not int or count < 1 or size < 1024:
        raise web.HTTPBadRequest()
    try:
        limits = json.loads(LIMITS_FILE.read_text(encoding="utf-8-sig"))
        mib = limits["max_mib_per_direction"]
        if type(mib) is not int or not 1 <= mib <= (2**53 - 1) // 1048576:
            raise ValueError("invalid limit")
    except (OSError, ValueError, KeyError, TypeError):
        raise web.HTTPServiceUnavailable(text="测速流量上限配置无效")
    max_bytes = mib * 1048576
    if size > max_bytes:
        return web.json_response({"max_bytes": max_bytes}, status=413)
    token = secrets.token_urlsafe(20)
    requested_time = data.get("duration", 120)
    if (count > limits.get("max_workers", 5) or type(requested_time) is not int
                 or not 1 <= requested_time <= limits.get("max_duration_seconds", 240)):
        raise web.HTTPBadRequest(text="Worker count or duration exceeds the current server policy")
    runs[token] = Run(owner, size, count, max_seconds=requested_time,
                      max_upload_bytes=limits.get("max_upload_chunk_mib", 8) * MiB)
    return web.json_response({"token": token}, headers={"Cache-Control": "no-store"})


async def end_run(request):
    token = (await request.text()).strip()
    run = runs.get(token)
    if run and run.owner == request.headers["X-Speed-Client"]:
        run.ending = True
        if run.live:
            for task in tuple(run.transfers.values()):
                task.cancel()
        else:
            runs.pop(token, None)
    return web.Response(status=204)


async def http_chunk(request):
    token = request.headers.get("X-Speed-Run", "")
    run = runs.get(token)
    if (not run or run.ending or run.owner != request.headers["X-Speed-Client"]
            or time.monotonic() - run.created > run.max_seconds * 2 + 30):
        raise web.HTTPForbidden()
    try:
        size = int(request.headers["X-Speed-Bytes"])
        lane = int(request.headers["X-Speed-Lane"])
    except (KeyError, ValueError):
        raise web.HTTPBadRequest()
    down = request.path == "/measure/down"
    if (not 1 <= lane <= run.count or not 1 <= size <= run.size
            or (not down and (request.content_length != size or size > run.max_upload_bytes))):
        raise web.HTTPBadRequest()
    required = request.headers.get("X-Speed-Require")
    if required not in (None, "", "auto", request.headers.get("X-Speed-Transport")):
        raise web.HTTPMisdirectedRequest(text="Requested HTTP protocol was not negotiated")
    register_peer(run, request)
    # A retry can reach the Unix proxy before its predecessor sees the browser
    # disconnect. Replace that lane's request so an obsolete copy cannot block it.
    previous = run.transfers.get(lane)
    if previous:
        previous.cancel()
        await asyncio.gather(previous, return_exceptions=True)
    if lane in run.transfers or run.ending:
        raise web.HTTPConflict()
    # One extra budget allows interrupted chunks to be retried. Each direction
    # is independently bounded even when an authenticated client disconnects.
    field = "down_claimed" if down else "up_received"
    claimed = getattr(run, field)
    if claimed + size > 2 * run.size:
        raise web.HTTPConflict(text="Transfer budget exceeded")
    setattr(run, field, claimed + size)
    run.live += 1
    current = asyncio.current_task()
    run.transfers[lane] = current
    remaining = size
    try:
        async with asyncio.timeout(run.max_seconds + 5):
            if not down:
                received = 0
                async for chunk in request.content.iter_chunked(len(BLOCK)):
                    received += len(chunk)
                    remaining -= len(chunk)
                if received != size:
                    raise web.HTTPBadRequest()
                return web.json_response({"bytes": received})
            response = web.StreamResponse(headers={"Content-Type": "application/octet-stream",
                                                   "Content-Length": str(size)})
            await response.prepare(request)
            while remaining:
                amount = min(remaining, len(BLOCK))
                await response.write(BLOCK[:amount])
                remaining -= amount
            await response.write_eof()
            return response
    except (TimeoutError, ConnectionError):
        if request.transport:
            request.transport.close()
        raise
    finally:
        setattr(run,field,max(0,getattr(run,field)-remaining))
        if run.transfers.get(lane) is current:
            run.transfers.pop(lane)
        run.live -= 1
        run.last_used = time.monotonic()
        if run.ending and not run.live:
            runs.pop(token, None)


async def latency_socket(request):
    ws = web.WebSocketResponse(compress=False, max_msg_size=128)
    await ws.prepare(request)
    sent_status = False
    last_sample = 0
    try:
        while True:
            message = await ws.receive(timeout=15)
            if message.type != WSMsgType.TEXT:
                break
            if message.data.isdecimal():
                await ws.send_str(message.data)
            elif message.data == "status" and not sent_status:
                await ws.send_json(status_readings())
                sent_status = True
            elif message.data.startswith("sample:") and time.monotonic() - last_sample >= 1:
                last_sample = time.monotonic()
                owner = request.headers["X-Speed-Client"]
                token = message.data[7:]
                run = runs.get(token)
                if token and (not run or run.owner != owner or run.ending):
                    break
                await ws.send_json(await asyncio.to_thread(read_sample, owner, dict(run.ports) if run else {}))
            else:
                break
    except (TimeoutError, ConnectionError):
        pass
    finally:
        await ws.close()
    return ws


async def transfer_socket(request):
    token = request.query.get("run", "")
    run = runs.get(token)
    if (not run or run.ending or run.owner != request.headers["X-Speed-Client"]
            or time.monotonic() - run.created > run.max_seconds * 2 + 30):
        raise web.HTTPForbidden()
    try:
        lane = int(request.query.get("lane", ""))
    except ValueError:
        raise web.HTTPBadRequest()
    if not 1 <= lane <= run.count:
        raise web.HTTPBadRequest()
    previous = run.transfers.get(lane)
    if previous:
        previous.cancel()
        await asyncio.gather(previous, return_exceptions=True)
    if lane in run.transfers or run.ending:
        raise web.HTTPConflict()
    # A download can keep the writer busy for longer than a heartbeat. aiohttp
    # processes pongs in receive(), which resumes after the block is sent.
    ws = web.WebSocketResponse(compress=False, max_msg_size=MiB + 1)
    await ws.prepare(request)
    current = asyncio.current_task()
    run.transfers[lane] = current
    run.live += 1
    register_peer(run, request)
    try:
        async with asyncio.timeout(run.max_seconds*2 + 30):
            await ws.send_str(json.dumps({"ready": request.headers.get("X-Speed-Connection"),
                                          "protocol": request.headers.get("X-Speed-Transport")}))
            while not run.ending:
                message = await ws.receive(timeout=45)
                if message.type != WSMsgType.TEXT:
                    break
                command, _, size = message.data.partition(":")
                if command not in ("down", "up") or not size.isdecimal():
                    break
                remaining = int(size)
                if not 1 <= remaining <= run.size or (command == "up" and remaining > run.max_upload_bytes):
                    break
                field = "down_claimed" if command == "down" else "up_received"
                claimed = getattr(run, field)
                if claimed + remaining > 2*run.size:
                    break
                setattr(run, field, claimed + remaining)
                try:
                    while remaining:
                        if command == "down":
                            amount = min(remaining, len(BLOCK))
                            await ws.send_bytes(BLOCK[:amount])
                        else:
                            message = await ws.receive(timeout=45)
                            if message.type != WSMsgType.BINARY or not 1 <= len(message.data) <= remaining:
                                raise ValueError("Invalid upload frame")
                            amount = len(message.data)
                        remaining -= amount
                    await ws.send_str("done")
                finally:
                    setattr(run, field, max(0, getattr(run, field)-remaining))
                    run.last_used = time.monotonic()
    except (TimeoutError, ConnectionError, ValueError):
        pass
    finally:
        if run.transfers.get(lane) is current:
            run.transfers.pop(lane)
        run.live -= 1
        if run.ending and not run.live:
            runs.pop(token, None)
        await ws.close()
    return ws


def outgoing_counters():
    tcp = next((line.split()[1:] for line in reversed(Path("/proc/net/snmp").read_text().splitlines())
                if line.startswith("Tcp:")), ())
    names = next(line.split()[1:] for line in Path("/proc/net/snmp").read_text().splitlines()
                 if line.startswith("Tcp:"))
    data = dict(zip(names, map(int, tcp)))
    return {key: data[key] for key in ("OutSegs", "RetransSegs")}


def status_readings():
    memory = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())
    return {
        "kernel": os.uname().release, "tcp": Path("/proc/sys/net/ipv4/tcp_congestion_control").read_text().strip(),
        "cores": os.cpu_count(), "load1": os.getloadavg()[0],
        "memory_total_mib": int(memory["MemTotal"].split()[0]) // 1024,
        "memory_available_mib": int(memory["MemAvailable"].split()[0]) // 1024,
        "active_tests": sum(run.live > 0 for run in runs.values()),
        "tcp_counters": outgoing_counters(),
    }


async def status(request):
    if request.query.get("view") == "monitor":
        owner = request.headers["X-Speed-Client"]
        token = request.headers.get("X-Speed-Run", "")
        run = runs.get(token)
        if token and (not run or run.owner != owner or run.ending):
            raise web.HTTPForbidden()
        sample = await asyncio.to_thread(read_sample, owner, dict(run.ports) if run else {})
        return web.json_response(sample, headers={"Cache-Control": "no-store"})
    return web.json_response(status_readings(),headers={"Cache-Control": "no-store"})


async def stop_when_idle():
    while True:
        await asyncio.sleep(3)
        if not active_requests and time.monotonic() - last_activity >= 45:
            os.kill(os.getpid(), signal.SIGTERM)
            return


async def idle_lifecycle(app):
    task = asyncio.create_task(stop_when_idle())
    yield
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)


app = web.Application(middlewares=[track_activity, same_origin], client_max_size=2048)
app.add_routes([web.post("/measure/run", create_run), web.post("/measure/end", end_run),
                web.post("/measure/down", http_chunk), web.post("/measure/up", http_chunk),
                web.get("/measure/ws", transfer_socket), web.get("/measure/latency", latency_socket),
                web.get("/measure/status", status)])
if __name__ == "__main__":
    if os.environ.get("LISTEN_PID") == str(os.getpid()) and os.environ.get("LISTEN_FDS") == "1":
        inherited = socket.socket(fileno=3)
        app.cleanup_ctx.append(idle_lifecycle)
        web.run_app(app, sock=inherited, access_log=None, print=None, handler_cancellation=True)
    else:
        web.run_app(app, path=SOCKET, access_log=None, print=None, handler_cancellation=True)
