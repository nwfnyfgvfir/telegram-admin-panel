import logging
import os
import sys
from pathlib import Path
from ipaddress import IPv4Address
from copy import deepcopy

import uvicorn
from uvicorn.config import LOGGING_CONFIG


class FailedRequestFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        # Uvicorn's HTTP access record ends with the response status code.
        args = record.args
        if isinstance(args, tuple) and len(args) == 5 and isinstance(args[-1], int):
            return args[-1] >= 400
        return True


def logging_config(full_access: bool) -> dict:
    config = deepcopy(LOGGING_CONFIG)
    if not full_access:
        config["filters"] = {"failed_requests": {"()": FailedRequestFilter}}
        config["handlers"]["access"]["filters"] = ["failed_requests"]
    return config


def trusted_gateway():
    if os.environ.get("PANEL_HOST_PROXY") != "1":
        return None
    for line in Path("/proc/net/route").read_text().splitlines()[1:]:
        fields = line.split()
        if fields[1] == "00000000" and fields[2] != "00000000":
            return str(IPv4Address(bytes.fromhex(fields[2])[::-1]))
    raise RuntimeError("Cannot determine the Docker host gateway")


if __name__ == "__main__":
    target, port = sys.argv[1:]
    gateway = trusted_gateway()
    uvicorn.run(target, host="0.0.0.0", port=int(port), proxy_headers=bool(gateway), forwarded_allow_ips=gateway,
                log_config=logging_config(full_access=os.environ.get("PANEL_ACCESS_LOGS") == "1"))
