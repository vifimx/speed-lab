"""Relay a bounded request to the optional local Skyline policy controller."""
import json
import socket


def request(body=None, history=None, peer=False):
    msg = {"op": "state"} if body is None else {"op": "apply", "values": body.get("values"), "revision": body.get("revision")}
    if peer:
        msg = dict(op='peer', address=body.get('address'))
    if history is not None:
        msg = dict(op='history', before=history.get('before'), search=history.get('search',''), config_revision=history.get('config_revision'))
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(20)
        client.connect("/run/skyline-fullstream.sock")
        client.sendall(json.dumps(msg).encode() + b"\n")
        with client.makefile("rb") as stream:
            data = json.loads(stream.readline(262145))
    return data["status"], data["data"]
