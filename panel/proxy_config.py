"""Parse node share links into restricted proxy configurations."""

import base64
import binascii
from copy import deepcopy
import ipaddress
import json
import re
import tomllib
import uuid
from urllib.parse import parse_qs, unquote, urlsplit

import yaml


ALLOWED_FIELDS = {
    "socks": {"version", "username", "password", "network", "udp_over_tcp"},
    "http": {"username", "password", "path", "headers", "tls"},
    "shadowsocks": {"method", "password", "plugin", "plugin_opts", "network", "udp_over_tcp", "multiplex"},
    "vmess": {"uuid", "security", "alter_id", "global_padding", "authenticated_length", "network", "tls",
              "packet_encoding", "transport", "multiplex"},
    "vless": {"uuid", "flow", "network", "tls", "packet_encoding", "transport", "multiplex"},
    "vless-xhttp": {"uuid", "flow", "encryption", "security", "security_settings", "xhttp", "finalmask"},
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
XHTTP_EXTRA_FIELDS = {
    "headers", "xPaddingBytes", "xPaddingObfsMode", "xPaddingKey", "xPaddingHeader", "xPaddingPlacement", "xPaddingMethod",
    "uplinkHTTPMethod", "sessionIDPlacement", "sessionIDKey", "sessionIDTable", "sessionIDLength",
    "seqPlacement", "seqKey", "uplinkDataPlacement", "uplinkDataKey", "uplinkChunkSize",
    "noGRPCHeader", "noSSEHeader", "scMaxEachPostBytes", "scMinPostsIntervalMs", "scMaxBufferedPosts",
    "scStreamUpServerSecs", "serverMaxHeaderBytes", "xmux", "h2Params", "downloadSettings",
}
XHTTP_XMUX_FIELDS = {
    "maxConcurrency", "maxConnections", "cMaxReuseTimes", "hMaxRequestTimes", "hMaxReusableSecs", "hKeepAlivePeriod",
}
XHTTP_SECURITY_FIELDS = {
    "none": set(),
    "tls": {"serverName", "fingerprint", "alpn", "pinnedPeerCertSha256", "verifyPeerCertByName", "echConfigList"},
    "reality": {"serverName", "fingerprint", "password", "shortId", "spiderX", "mldsa65Verify"},
}
XRAY_PROTOCOLS = {"http", "socks", "shadowsocks", "vless", "vmess", "trojan", "hysteria", "wireguard", "masque"}
XRAY_NON_PROXY_PROTOCOLS = {"block", "blackhole", "direct", "freedom", "dns", "loopback"}
XRAY_SOCKOPT_FIELDS = {
    "domainStrategy", "tcpFastOpen", "tcpKeepAliveInterval", "tcpKeepAliveIdle", "tcpUserTimeout",
    "tcpMptcp", "tcpNoDelay", "happyEyeballs", "tcpCongestion", "v6only", "penetrate",
}
XRAY_LOCAL_OPTIONS = {
    "masterkeylog", "certificatefile", "keyfile", "echsockopt", "dialerproxy", "sendthrough",
    "proxysettings", "reverse", "script", "scriptfile",
}
XRAY_TRANSFER_TYPES = {
    "tcp": "raw", "raw": "raw", "ws": "ws", "websocket": "ws", "grpc": "grpc",
    "kcp": "kcp", "mkcp": "kcp", "httpupgrade": "httpupgrade", "xhttp": "xhttp", "splithttp": "xhttp",
}
JSON_OR_COMMENT = re.compile(r'("(?:[^"\\]|\\.)*")|//[^\r\n]*|/\*[\s\S]*?\*/')
TOML_PROFILE = re.compile(r"(?m)^\s*(?:\[\[?outbounds\b|protocol\s*=|\[settings(?:\.|\]))")
YAML_PROFILE = re.compile(r"(?m)^\s*(?:---[ \t]*$|(?:-\s*)?(?:outbounds|endpoints|protocol|proxies)\s*:)")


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
    if isinstance(data, dict) and "protocol" in data:
        return validate_native_xray(data)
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
    if kind in {"vmess", "vless", "vless-xhttp", "tuic"}:
        try:
            data["uuid"] = str(uuid.UUID(data.get("uuid", "")))
        except (TypeError, ValueError, AttributeError):
            raise InvalidNode("节点凭据格式无效") from None
    if kind in {"trojan", "shadowsocks", "hysteria2", "anytls"} and not data.get("password"):
        raise InvalidNode("节点缺少认证凭据")
    if kind == "vless-xhttp":
        validate_xhttp(data)
    return data


def validate_xhttp(node: dict) -> None:
    settings = node.get("xhttp")
    checked_fields(settings, {"host", "path", "mode", "extra"}, "XHTTP")
    validate_xray_options(settings)
    if settings.get("mode", "auto") not in {"auto", "packet-up", "stream-up", "stream-one"}:
        raise InvalidNode("不支持该 XHTTP 传输模式")
    if "extra" in settings:
        extra = settings["extra"]
        checked_fields(extra, XHTTP_EXTRA_FIELDS, "XHTTP extra")
        if "xmux" in extra:
            checked_fields(extra["xmux"], XHTTP_XMUX_FIELDS, "XHTTP xmux")
        if extra.get("downloadSettings") is not None and settings.get("mode") == "stream-one":
            raise InvalidNode("XHTTP 独立下载端点需要使用 auto、packet-up 或 stream-up 模式")
    security = node.get("security", "none")
    if security not in XHTTP_SECURITY_FIELDS:
        raise InvalidNode("不支持该 XHTTP 传输安全模式")
    options = node.get("security_settings", {})
    checked_fields(options, XHTTP_SECURITY_FIELDS[security], "XHTTP 传输安全")
    if security == "reality" and not options.get("password"):
        raise InvalidNode("Reality 节点缺少公钥")
    if "finalmask" in node:
        validate_finalmask(node["finalmask"])


def validate_xray_options(value) -> None:
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            for key, option in item.items():
                field = key.lower()
                if option and (field in XRAY_LOCAL_OPTIONS or FORBIDDEN_KEYS.search(field)):
                    raise InvalidNode("节点配置需使用内嵌参数，不能引用本地文件、脚本或其他出站")
                if field == "sockopt" and option is not None:
                    checked_fields(option, XRAY_SOCKOPT_FIELDS, "Xray 套接字选项")
                if field == "downloadsettings" and option is not None:
                    if not isinstance(option, dict) or option.get("method", option.get("network")) not in {"xhttp", "splithttp"}:
                        raise InvalidNode("独立下载端点需要指定 XHTTP 传输")
                    address(option.get("address"))
                    port_number(option.get("port"))
                if field == "xdrivesettings" and isinstance(option, dict) and any(
                    name.lower() == "service" and value == "local" for name, value in option.items()
                ):
                    raise InvalidNode("节点池仅接受 XDrive 远程服务")
                pending.append(option)
        elif isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, str) and item.startswith(("ext:", "ext-ip:")):
            raise InvalidNode("节点配置需使用内嵌参数")


def validate_finalmask(mask: dict) -> None:
    checked_fields(mask, {"tcp", "udp", "quicParams"}, "finalmask")
    for network in ("tcp", "udp"):
        items = mask.get(network, [])
        if not isinstance(items, list):
            raise InvalidNode("finalmask 的 TCP 和 UDP 配置应为列表")
        for item in items:
            checked_fields(item, {"type", "settings"}, "finalmask")
            if not isinstance(item.get("type"), str) or not isinstance(item.get("settings", {}), dict):
                raise InvalidNode("finalmask 类型或设置格式无效")
    if "quicParams" in mask and not isinstance(mask["quicParams"], dict):
        raise InvalidNode("finalmask 的 QUIC 参数应为对象")
    validate_xray_options(mask)


def validate_xray_stream(stream: dict) -> None:
    if not isinstance(stream, dict):
        raise InvalidNode("Xray 传输设置应为对象")
    validate_xray_options(stream)
    if "finalmask" in stream:
        validate_finalmask(stream["finalmask"])


def parse_json_option(value: str, label: str):
    try:
        return json.loads(value)
    except (ValueError, RecursionError):
        raise InvalidNode(f"{label} 参数须为 JSON 对象") from None


def parse_xhttp(args: dict, host: str) -> dict:
    wire = {"host": args.get("host", ""), "path": args.get("path") or "/", "mode": args.get("mode") or "auto"}
    if args.get("extra"):
        extra = parse_json_option(args["extra"], "XHTTP extra")
        if extra is not None:
            wire["extra"] = extra

    security, options = xray_security(args, host)
    result = {"type": "vless-xhttp", "xhttp": wire, "security": security, "security_settings": options,
              "flow": args.get("flow", ""), "encryption": args.get("encryption") or "none"}
    if args.get("fm"):
        result["finalmask"] = parse_json_option(args["fm"], "finalmask")
    return result


def xray_security(args: dict, host: str, default: str = "none") -> tuple[str, dict]:
    security = args.get("security") or default
    if security not in XHTTP_SECURITY_FIELDS:
        raise InvalidNode("不支持该 Xray 传输安全模式")
    options = {}
    if security in {"tls", "reality"}:
        options.update(serverName=args.get("sni") or host, fingerprint=args.get("fp") or "chrome")
    if security == "tls":
        if args.get("allowInsecure", "").lower() in {"1", "true"} or args.get("insecure", "").lower() in {"1", "true"}:
            raise InvalidNode("Xray TLS 需要可验证的证书或证书指纹")
        tls_keys = {"pcs": "pinnedPeerCertSha256", "vcn": "verifyPeerCertByName", "ech": "echConfigList"}
        options.update({field: args[key] for key, field in tls_keys.items() if args.get(key)})
        if args.get("alpn"):
            options["alpn"] = args["alpn"].split(",")
    if security == "reality":
        options.update(password=args.get("pbk"), shortId=args.get("sid", ""), spiderX=args.get("spx", ""))
        if args.get("pqv"):
            options["mldsa65Verify"] = args["pqv"]
    return security, options


def xray_endpoint_settings(outbound: dict) -> dict:
    settings = outbound["settings"]
    kind = outbound["protocol"]
    if kind == "wireguard":
        peers = settings.get("peers")
        if not isinstance(peers, list) or not peers or not all(isinstance(peer, dict) for peer in peers):
            raise InvalidNode("WireGuard 节点需配置对端")
        return peers[0]
    if "address" not in settings:
        endpoints = settings.get("vnext" if kind in {"vmess", "vless"} else "servers")
        if not isinstance(endpoints, list) or not endpoints or not all(isinstance(server, dict) for server in endpoints):
            raise InvalidNode("Xray 节点缺少服务器地址")
        return endpoints[0]
    return settings


def xray_endpoint(outbound: dict) -> tuple[str, int]:
    endpoint = xray_endpoint_settings(outbound)
    if outbound["protocol"] == "wireguard":
        value = endpoint.get("endpoint")
        if not isinstance(value, str):
            raise InvalidNode("WireGuard 对端需填写地址和端口")
        url = urlsplit(f"//{value}")
        if url.path or url.query or url.fragment or url.username is not None:
            raise InvalidNode("WireGuard 对端地址格式无效")
        return address(url.hostname), port_number(url.port)
    return address(endpoint.get("address")), port_number(endpoint.get("port"))


def validate_native_xray(data: dict) -> dict:
    protocol = data.get("protocol")
    if protocol not in XRAY_PROTOCOLS:
        raise InvalidNode("该 Xray 协议无法作为独立代理节点")
    checked_fields(data, {"tag", "protocol", "settings", "streamSettings", "mux", "targetStrategy",
                          "sendThrough", "proxySettings"}, "Xray 出站")
    if not isinstance(data.get("settings"), dict):
        raise InvalidNode("Xray 节点缺少出站设置")
    validate_xray_options(data)
    stream = data.get("streamSettings", {})
    validate_xray_stream(stream)
    outbound = {key: value for key, value in data.items() if key not in {"tag", "sendThrough", "proxySettings"}}
    xray_endpoint(outbound)
    if protocol == "wireguard":
        outbound["settings"] = {**outbound["settings"], "noKernelTun": True}
    json.dumps(outbound, allow_nan=False)
    transport_type = stream.get("method", stream.get("network"))
    kind = "vless-xhttp" if protocol == "vless" and transport_type in {"xhttp", "splithttp"} else protocol
    return {"type": f"xray-{kind}", "outbound": outbound}


def xray_share_node(kind: str, host: str, port: int, user: str, args: dict) -> dict:
    mode = args.get("type") or "raw"
    network = XRAY_TRANSFER_TYPES.get(mode.lower())
    if network is None:
        raise InvalidNode("该传输方式请使用 Xray JSON 导入")
    security, options = xray_security(args, host, "tls" if kind == "trojan" else "none")
    wire = {"network": network, "security": security}
    if security != "none":
        wire[f"{security}Settings"] = options
    if network == "xhttp":
        config = parse_xhttp(args, host)
        validate_xhttp(config)
        wire["xhttpSettings"] = config["xhttp"]
    elif network in {"ws", "httpupgrade"}:
        wire[f"{network}Settings"] = {"host": args.get("host", ""), "path": args.get("path") or "/"}
    elif network == "grpc":
        wire["grpcSettings"] = {"serviceName": args.get("serviceName") or args.get("path", ""),
                                "authority": args.get("authority", ""), "multiMode": args.get("mode") == "multi"}
    elif network == "kcp":
        wire["kcpSettings"] = {key: int(args[key]) for key in ("mtu", "tti") if args.get(key)}
    elif args.get("headerType") not in {None, "", "none"}:
        raise InvalidNode("该 TCP 传输配置请使用 Xray JSON 导入")
    if args.get("fm"):
        wire["finalmask"] = parse_json_option(args["fm"], "finalmask")
    settings = {"address": host, "port": port}
    if kind == "vless":
        settings.update(id=user, encryption=args.get("encryption") or "none", flow=args.get("flow", ""))
    elif kind == "vmess":
        settings.update(id=user, security=args.get("encryption") or "auto")
    elif kind == "trojan":
        settings["password"] = user
    return validate_native_xray({"protocol": kind, "settings": settings, "streamSettings": wire})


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
        raise InvalidNode("请粘贴节点分享链接或 Xray、sing-box 出站配置")
    scheme = scheme.lower()
    if scheme == "vmess" and "@" not in rest.split("?", 1)[0].split("#", 1)[0]:
        vm = json.loads(decode(rest.split("#", 1)[0]))
        host = address(vm.get("add"))
        config = {"type": "vmess", "server": host, "server_port": port_number(vm.get("port")),
                  "uuid": vm.get("id"), "security": vm.get("scy") or "auto", "alter_id": int(vm.get("aid") or 0)}
        if vm.get("net") in {"xhttp", "splithttp"}:
            args = {**vm, "type": vm["net"], "security": vm.get("tls"), "encryption": config["security"]}
            node = xray_share_node(scheme, host, config["server_port"], config["uuid"], args)
            return vm.get("ps") or host, node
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
    if kind not in {"vless", "vmess", "trojan", "socks", "http", "hysteria", "hysteria2", "tuic", "anytls", "ssh", "naive"}:
        raise InvalidNode("无法识别此分享协议，可导入 Xray 或 sing-box 原生出站配置")
    host = address(url.hostname)
    default_port = 1080 if kind == "socks" else 22 if kind == "ssh" else 80 if scheme == "http" else 443
    config = {"type": kind, "server": host, "server_port": port_number(url.port if url.port is not None else default_port)}
    user = unquote(url.username or "")
    password = unquote(url.password or "")
    if kind in {"vless", "tuic"}:
        config["uuid"] = user
    wire_type = args.get("type", "").lower()
    if kind == "vless" and wire_type in {"xhttp", "splithttp"}:
        config.update(parse_xhttp(args, host))
        return unquote(url.fragment) or host, validate_outbound(config)
    xray_transport = (wire_type in {"xhttp", "splithttp", "kcp", "mkcp"} or
                      (wire_type == "grpc" and args.get("mode") in {"multi", "guna"}))
    xray_options = any(args.get(key) for key in ("fm", "pcs", "vcn", "ech", "pqv", "spx"))
    encrypted_vless = kind == "vless" and args.get("encryption") not in {None, "", "none"}
    if kind == "vmess" or (kind in {"vless", "trojan"} and (xray_transport or xray_options or encrypted_vless)):
        credential = f"{user}:{password}" if kind == "trojan" and password else user
        return unquote(url.fragment) or host, xray_share_node(kind, host, config["server_port"], credential, args)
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
    if "outbound" in config:
        return xray_endpoint(config["outbound"])
    if config["type"] == "wireguard":
        peer = config["peers"][0]
        return peer["address"], peer["port"]
    return config["server"], config["server_port"]


def replace_node_endpoint(config: dict, host: str, port: int) -> dict:
    if "outbound" in config:
        outbound = deepcopy(config["outbound"])
        endpoint = xray_endpoint_settings(outbound)
        if outbound["protocol"] == "wireguard":
            authority = f"[{host}]" if ":" in host else host
            endpoint["endpoint"] = f"{authority}:{port}"
        else:
            endpoint.update(address=host, port=port)
        return validate_native_xray(outbound)
    if config["type"] == "wireguard":
        return validate_outbound({**config, "peers": [{**config["peers"][0], "address": host, "port": port}]})
    return validate_outbound({**config, "server": host, "server_port": port})


def structured_profiles(text: str):
    if TOML_PROFILE.search(text):
        return tomllib.loads(text)
    if text.startswith(("{", "[", "//", "/*")):
        json_text = JSON_OR_COMMENT.sub(lambda match: match[1] or " ", text)
        return json.loads(json_text)
    if YAML_PROFILE.search(text):
        if any(isinstance(token, yaml.tokens.AliasToken) for token in yaml.scan(text)):
            raise InvalidNode("YAML 节点配置需展开别名引用")
        return yaml.safe_load(text)
    return None


def import_nodes(text: str) -> tuple[list[tuple[str, dict]], list[dict]]:
    text = text.strip().removeprefix("\ufeff").strip()
    try:
        data = structured_profiles(text)
        if data is None and "://" not in text:
            text = decode("".join(text.split())).strip()
            data = structured_profiles(text)
        if data is not None:
            if isinstance(data, dict) and ("outbounds" in data or "endpoints" in data):
                entries = [*data.get("outbounds", []), *data.get("endpoints", [])]
                entries = [entry for entry in entries if not isinstance(entry, dict)
                           or not isinstance(entry.get("protocol"), str)
                           or entry["protocol"] not in XRAY_NON_PROXY_PROTOCOLS]
            else:
                entries = data if isinstance(data, list) else [data]
        else:
            entries = [line.strip() for line in text.splitlines() if line.strip()]
    except InvalidNode:
        raise
    except (ValueError, TypeError, UnicodeError, binascii.Error, RecursionError, yaml.YAMLError):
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
        except (ValueError, TypeError, UnicodeError, AttributeError, OverflowError, binascii.Error, RecursionError):
            errors.append({"line": index, "message": "分享链接或节点参数格式无效"})
    return nodes, errors
