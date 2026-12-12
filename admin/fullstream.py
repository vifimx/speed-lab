"""Relay a bounded request to the optional local Skyline policy controller."""
import json
import socket


def request(body=None, routes=False):
    msg = {"op": "state"} if body is None else {"op": "apply", "values": body.get("values"), "revision": body.get("revision")}
    if routes:
        msg = {"op": "route-state"} if body is None else {**body, "op": "route-preview" if body.get("preview") is True else "route-apply"}
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(40)
        client.connect("/run/skyline-fullstream.sock")
        client.sendall(json.dumps(msg).encode() + b"\n")
        with client.makefile("rb") as stream:
            data = json.loads(stream.readline(524289))
    return data["status"], data["data"]
