"""Parse node share links into a restricted sing-box configuration."""

import base64
import binascii
import ipaddress
import json
import re
import uuid
from urllib.parse import parse_qs, unquote, urlsplit


ALLOWED_FIELDS = {
    "socks": {"version", "username", "password", "network", "udp_over_tcp"},
    "http": {"username", "password", "path", "headers", "tls"},
    "shadowsocks": {"method", "password", "plugin", "plugin_opts", "network", "udp_over_tcp", "multiplex"},
    "vmess": {"uuid", "security", "alter_id", "global_padding", "authenticated_length", "network", "tls",
              "packet_encoding", "transport", "multiplex"},
    "vless": {"uuid", "flow", "network", "tls", "packet_encoding", "transport", "multiplex"},
    "trojan": {"password", "network", "tls", "transport", "multiplex"},
    "hysteria": {"server_ports", "hop_interval", "up_mbps", "down_mbps", "auth", "auth_str", "obfs", "network", "tls"},
    "hysteria2": {"server_ports", "hop_interval", "up_mbps", "down_mbps", "obfs", "password", "network", "tls"},
    "tuic": {"uuid", "password", "congestion_control", "udp_relay_mode", "udp_over_stream", "zero_rtt_handshake",
             "heartbeat", "network", "tls"},
    "anytls": {"password", "idle_session_check_interval", "idle_session_timeout", "min_idle_session", "tls"},
    "snell": {"version", "psk", "userkey", "reuse", "network", "obfs_mode", "obfs_host", "mode"},
    "ssh": {"user", "password", "private_key", "private_key_passphrase", "host_key", "host_key_algorithms", "client_version"},
    "naive": {"username", "password", "insecure_concurrency", "extra_headers", "udp_over_tcp", "tls", "quic", "quic_congestion_control"},
    "wireguard": {"address", "private_key", "peers", "mtu", "workers"},
}
NESTED_FIELDS = {
    "tls": {"enabled", "server_name", "insecure", "alpn", "min_version", "max_version", "cipher_suites",
            "certificate", "certificate_public_key_sha256", "utls", "reality", "ech", "disable_sni"},
    "utls": {"enabled", "fingerprint"},
    "reality": {"enabled", "public_key", "short_id"},
    "ech": {"enabled", "config"},
    "transport": {"type", "host", "path", "method", "headers", "idle_timeout", "ping_timeout",
                  "max_early_data", "early_data_header_name", "service_name", "permit_without_stream"},
    "multiplex": {"enabled", "protocol", "max_connections", "min_streams", "max_streams", "padding", "brutal"},
    "brutal": {"enabled", "up_mbps", "down_mbps"},
    "obfs": {"type", "password"},
    "udp_over_tcp": {"enabled", "version"},
    "peer": {"address", "port", "public_key", "pre_shared_key", "allowed_ips", "persistent_keepalive_interval", "reserved"},
}
FORBIDDEN_KEYS = re.compile(r"(_path|_file|_url)$")


class InvalidNode(ValueError):
    pass


def decode(value: str) -> str:
    return base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True).decode()


def address(value: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 253:
        raise InvalidNode("节点地址无效")
    try:
        parsed = ipaddress.ip_address(value)
        if getattr(parsed, "scope_id", None):
            raise InvalidNode("节点 IP 地址无效")
        return str(parsed)
    except ValueError:
        host = value.rstrip(".").encode("idna").decode("ascii")
        if not host or any(not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label) for label in host.split(".")):
            raise InvalidNode("节点域名无效") from None
        return host.lower()


def port_number(value) -> int:
    if isinstance(value, bool):
        raise InvalidNode("节点端口无效")
    try:
        number = int(str(value))
    except (TypeError, ValueError):
        raise InvalidNode("节点端口无效") from None
    if not 1 <= number <= 65535:
        raise InvalidNode("节点端口无效")
    return number


def checked_fields(data: dict, allowed: set[str], label: str) -> None:
    if not isinstance(data, dict) or any(key not in allowed for key in data):
        raise InvalidNode(f"{label}包含当前不支持的配置字段")


def reject_file_references(value) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            if FORBIDDEN_KEYS.search(key) and key != "path":
                raise InvalidNode("节点配置只接受内嵌参数")
            reject_file_references(item)
    elif isinstance(value, list):
        for item in value:
            reject_file_references(item)


def validate_outbound(data: dict) -> dict:
    if not isinstance(data, dict) or data.get("type") not in ALLOWED_FIELDS:
        raise InvalidNode("当前内核不支持该协议")
    kind = data["type"]
    data = {key: value for key, value in data.items() if key != "tag"}
    checked_fields(data, ALLOWED_FIELDS[kind] | {"type", "server", "server_port"}, "节点")
    if kind == "wireguard":
        peers = data.get("peers")
        if not isinstance(peers, list) or len(peers) != 1 or not data.get("address") or not data.get("private_key"):
            raise InvalidNode("WireGuard 节点需要地址、私钥和一个对端")
        peer = peers[0]
        checked_fields(peer, NESTED_FIELDS["peer"], "WireGuard 对端")
        data["peers"] = [{**peer, "address": address(peer.get("address")), "port": port_number(peer.get("port"))}]
    else:
        data["server"] = address(data.get("server"))
        data["server_port"] = port_number(data.get("server_port"))
    for key, allowed in NESTED_FIELDS.items():
        if key in data and isinstance(data[key], dict):
            checked_fields(data[key], allowed, key)
    for key in ("utls", "reality", "ech"):
        if isinstance(data.get("tls"), dict) and key in data["tls"]:
            checked_fields(data["tls"][key], NESTED_FIELDS[key], key)
    if isinstance(data.get("multiplex"), dict) and "brutal" in data["multiplex"]:
        checked_fields(data["multiplex"]["brutal"], NESTED_FIELDS["brutal"], "brutal")
    if kind == "shadowsocks" and data.get("plugin") not in {None, "", "obfs-local", "v2ray-plugin"}:
        raise InvalidNode("不支持该 Shadowsocks 插件")
    reject_file_references(data)
    if kind in {"vmess", "vless", "tuic"}:
        try:
            data["uuid"] = str(uuid.UUID(data.get("uuid", "")))
        except (TypeError, ValueError, AttributeError):
            raise InvalidNode("节点凭据格式无效") from None
    if kind in {"trojan", "shadowsocks", "hysteria2", "anytls"} and not data.get("password"):
        raise InvalidNode("节点缺少认证凭据")
    return data


def transport(kind: str, args: dict) -> dict:
    if kind in {"", "tcp", "raw", "none"}:
        if args.get("headerType") not in {None, "", "none"}:
            raise InvalidNode("当前内核不支持该 TCP 伪装格式")
        return {}
    path = args.get("path") or "/"
    host = args.get("host", "")
    if kind in {"ws", "websocket"}:
        query_path, _, options = path.partition("?")
        result = {"type": "ws", "path": query_path, "headers": {"Host": host} if host else {}}
        early = parse_qs(options).get("ed", [""])[0]
        if early.isdecimal():
            result.update(max_early_data=int(early), early_data_header_name="Sec-WebSocket-Protocol")
        return result
    if kind == "grpc":
        if args.get("mode") == "multi":
            raise InvalidNode("当前内核不支持 gRPC multi 模式")
        return {"type": "grpc", "service_name": args.get("serviceName") or args.get("path", "")}
    if kind in {"h2", "http"}:
        return {"type": "http", "host": [name for name in host.split(",") if name], "path": path}
    if kind in {"httpupgrade", "upgrade"}:
        return {"type": "httpupgrade", "host": host, "path": path}
    if kind == "quic":
        return {"type": "quic"}
    raise InvalidNode("当前内核不支持该传输方式")


def tls_settings(mode: str, args: dict, host: str, default: bool = False) -> dict:
    if args.get("pinSHA256"):
        raise InvalidNode("当前内核不支持分享链接中的证书指纹校验")
    if mode in {"", "none"} and not default:
        return {}
    if mode not in {"", "none", "tls", "reality"}:
        raise InvalidNode("不支持该 TLS 模式")
    tls = {"enabled": True, "server_name": args.get("sni") or args.get("peer") or host}
    if args.get("allowInsecure") == "1" or args.get("insecure") in {"1", "true"}:
        tls["insecure"] = True
    if args.get("alpn"):
        tls["alpn"] = args["alpn"].split(",")
    if args.get("fp"):
        tls["utls"] = {"enabled": True, "fingerprint": args["fp"]}
    if mode == "reality":
        if not args.get("pbk"):
            raise InvalidNode("Reality 节点缺少公钥")
        tls.setdefault("utls", {"enabled": True, "fingerprint": "chrome"})
        tls["reality"] = {"enabled": True, "public_key": args["pbk"], "short_id": args.get("sid", "")}
    return tls


def parse_link(text: str) -> tuple[str, dict]:
    scheme, delimiter, rest = text.partition("://")
    if not delimiter:
        raise InvalidNode("请粘贴节点分享链接或 sing-box JSON")
    scheme = scheme.lower()
    if scheme == "vmess":
        vm = json.loads(decode(rest.split("#", 1)[0]))
        host = address(vm.get("add"))
        config = {"type": "vmess", "server": host, "server_port": port_number(vm.get("port")),
                  "uuid": vm.get("id"), "security": vm.get("scy") or "auto", "alter_id": int(vm.get("aid") or 0)}
        wire = transport(vm.get("net") or "tcp", {**vm, "headerType": vm.get("type")})
        tls = tls_settings(vm.get("tls") or "", vm, host)
        if wire:
            config["transport"] = wire
        if tls:
            config["tls"] = tls
        return vm.get("ps") or host, validate_outbound(config)
    if scheme == "ss":
        raw, mark, fragment = rest.partition("#")
        endpoint, _, query = raw.partition("?")
        if "@" in endpoint:
            encoded, server = endpoint.rsplit("@", 1)
            auth = unquote(encoded)
            auth = auth if ":" in auth else decode(auth)
        else:
            auth, server = decode(unquote(endpoint)).rsplit("@", 1)
        method, separator, password = auth.partition(":")
        if not separator:
            raise InvalidNode("Shadowsocks 凭据格式无效")
        target = urlsplit(f"ss://{server}")
        config = {"type": "shadowsocks", "server": target.hostname, "server_port": target.port,
                  "method": method, "password": password}
        if plugin := parse_qs(query).get("plugin"):
            name, _, options = plugin[0].partition(";")
            config.update(plugin={"simple-obfs": "obfs-local", "obfs": "obfs-local"}.get(name, name), plugin_opts=options)
        return unquote(fragment) if mark else target.hostname, validate_outbound(config)

    url = urlsplit(text)
    args = {key: values[-1] for key, values in parse_qs(url.query, keep_blank_values=True).items()}
    kind = {"socks5": "socks", "socks5h": "socks", "https": "http", "hy2": "hysteria2",
            "naive+https": "naive", "naive+quic": "naive"}.get(scheme, scheme)
    if kind not in {"vless", "trojan", "socks", "http", "hysteria", "hysteria2", "tuic", "anytls", "ssh", "naive"}:
        raise InvalidNode("无法识别此分享协议，可尝试导入其 sing-box 出站配置")
    host = address(url.hostname)
    default_port = 1080 if kind == "socks" else 22 if kind == "ssh" else 80 if scheme == "http" else 443
    config = {"type": kind, "server": host, "server_port": port_number(url.port if url.port is not None else default_port)}
    user = unquote(url.username or "")
    password = unquote(url.password or "")
    if kind in {"vless", "tuic"}:
        config["uuid"] = user
    if kind == "vless":
        if args.get("encryption") not in {None, "", "none"}:
            raise InvalidNode("当前内核不支持该 VLESS 加密方式")
        if args.get("flow"):
            config["flow"] = args["flow"]
    if kind in {"trojan", "hysteria2", "anytls"}:
        config["password"] = f"{user}:{password}" if password else user
    if kind in {"socks", "http", "tuic", "naive", "ssh"}:
        if user and kind != "tuic":
            config["user" if kind == "ssh" else "username"] = user
        if password:
            config["password"] = password
    if kind == "hysteria":
        config["auth_str"] = args.get("auth") or user
        for field, key in (("upmbps", "up_mbps"), ("downmbps", "down_mbps")):
            if args.get(field):
                config[key] = int(args[field])
        if args.get("protocol") not in {None, "", "udp"}:
            raise InvalidNode("当前内核只支持 Hysteria UDP 节点")
        if args.get("obfsParam"):
            config["obfs"] = args["obfsParam"]
    if kind == "hysteria2":
        if args.get("obfs"):
            config["obfs"] = {"type": args["obfs"], "password": args.get("obfs-password", "")}
        if args.get("mport"):
            config["server_ports"] = [item.replace("-", ":") for item in args["mport"].split(",")]
    if kind == "tuic":
        for key in ("congestion_control", "udp_relay_mode"):
            if args.get(key):
                config[key] = args[key]
    if scheme == "naive+quic":
        config["quic"] = True
    if kind in {"vless", "trojan"}:
        if wire := transport(args.get("type", "tcp"), args):
            config["transport"] = wire
    if kind == "http" and url.path not in {"", "/"}:
        config["path"] = unquote(url.path)
    if "tls" in ALLOWED_FIELDS[kind]:
        enabled = kind in {"trojan", "hysteria", "hysteria2", "tuic", "anytls", "naive"} or scheme == "https"
        if tls := tls_settings(args.get("security", ""), args, host, enabled):
            config["tls"] = tls
    return unquote(url.fragment) or host, validate_outbound(config)


def node_endpoint(config: dict) -> tuple[str, int]:
    if config["type"] == "wireguard":
        peer = config["peers"][0]
        return peer["address"], peer["port"]
    return config["server"], config["server_port"]


def import_nodes(text: str) -> tuple[list[tuple[str, dict]], list[dict]]:
    text = text.strip()
    try:
        if "://" not in text and not text.startswith(("{", "[")):
            text = decode("".join(text.split())).strip()
        if text.startswith(("{", "[")):
            data = json.loads(text)
            if isinstance(data, dict) and ("outbounds" in data or "endpoints" in data):
                entries = [*data.get("outbounds", []), *data.get("endpoints", [])]
            else:
                entries = data if isinstance(data, list) else [data]
        else:
            entries = [line.strip() for line in text.splitlines() if line.strip()]
    except (ValueError, TypeError, UnicodeError, binascii.Error):
        raise InvalidNode("导入内容格式无效") from None
    if not 1 <= len(entries) <= 100:
        raise InvalidNode("每次可导入 1 至 100 个节点")
    nodes, errors = [], []
    for index, entry in enumerate(entries, 1):
        try:
            if isinstance(entry, str):
                name, config = parse_link(entry)
            else:
                config = validate_outbound(entry)
                name = entry.get("tag") or node_endpoint(config)[0]
            if not isinstance(name, str):
                raise InvalidNode("节点名称无效")
            name = " ".join(name.split())[:90] or node_endpoint(config)[0]
            nodes.append((name, config))
        except InvalidNode as error:
            errors.append({"line": index, "message": str(error)})
        except (ValueError, TypeError, UnicodeError, AttributeError, OverflowError, binascii.Error):
            errors.append({"line": index, "message": "分享链接或节点参数格式无效"})
    return nodes, errors
