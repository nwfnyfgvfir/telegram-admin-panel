import platform
import re
import secrets

from panel import __version__


DEFAULT_SYSTEM_LANGUAGE = "zh-hans"
DEFAULT_BROWSER_LOCALE = "zh-CN"

TDLIB_DEVICE_FIELDS = (
    "device_model",
    "system_version",
    "application_version",
    "system_language_code",
)
DEVICE_FIELDS = (
    *TDLIB_DEVICE_FIELDS,
    "user_agent",
    "browser_locale",
)

_FIELD_LIMITS = {
    "device_model": 120,
    "system_version": 80,
    "application_version": 40,
    "system_language_code": 32,
    "user_agent": 400,
    "browser_locale": 32,
}

_CHROME_VERSIONS = (131, 132, 133, 134, 135, 136)
_IOS_BROWSER_VERSIONS = ("17.5", "17.6", "17.7", "18.0", "18.1", "18.2", "18.3", "18.4")
_BROWSER_PLATFORMS = ("windows", "macos", "ios", "android")
_LOCALE_RE = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")
_CHROME_UA_RE = re.compile(r"Chrome/(\d+)\.0\.0\.0")


def _clean_text(value: object, field: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"Invalid {field}")
    cleaned = value.strip()
    limit = _FIELD_LIMITS[field]
    if not cleaned or len(cleaned) > limit or any(not ch.isprintable() for ch in cleaned):
        raise ValueError(f"Invalid {field}")
    return cleaned


def validate_tdlib_device(data: dict) -> dict[str, str]:
    if not isinstance(data, dict):
        raise ValueError("Invalid device parameters")
    result = {field: _clean_text(data.get(field), field) for field in TDLIB_DEVICE_FIELDS}
    if not _LOCALE_RE.fullmatch(result["system_language_code"]):
        raise ValueError("Invalid system_language_code")
    return result


def validate_browser_device(user_agent: object, locale: object) -> tuple[str, str]:
    ua = _clean_text(user_agent, "user_agent")
    loc = _clean_text(locale, "browser_locale")
    if not _LOCALE_RE.fullmatch(loc):
        raise ValueError("Invalid browser_locale")
    return ua, loc


def validate_device_profile(data: dict) -> dict[str, str]:
    tdlib = validate_tdlib_device(data)
    ua, loc = validate_browser_device(data.get("user_agent"), data.get("browser_locale"))
    return {**tdlib, "user_agent": ua, "browser_locale": loc}


def tdlib_device(profile: dict[str, str]) -> dict[str, str]:
    return validate_tdlib_device(profile)


def browser_device(profile: dict[str, str]) -> dict[str, str]:
    ua, loc = validate_browser_device(profile.get("user_agent"), profile.get("browser_locale"))
    return {"user_agent": ua, "locale": loc}


def generate_device_profile() -> dict[str, str]:
    family = secrets.choice(_BROWSER_PLATFORMS)
    if family == "ios":
        version = secrets.choice(_IOS_BROWSER_VERSIONS)
        user_agent = (
            f"Mozilla/5.0 (iPhone; CPU iPhone OS {version.replace('.', '_')} like Mac OS X) "
            f"AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{version} Mobile/15E148 Safari/604.1"
        )
    else:
        browser_system = {
            "windows": "Windows NT 10.0; Win64; x64",
            "macos": "Macintosh; Intel Mac OS X 10_15_7",
            "android": "Linux; Android 10; K",
        }[family]
        chrome = secrets.choice(_CHROME_VERSIONS)
        mobile = " Mobile" if family == "android" else ""
        user_agent = (
            f"Mozilla/5.0 ({browser_system}) AppleWebKit/537.36 "
            f"(KHTML, like Gecko) Chrome/{chrome}.0.0.0{mobile} Safari/537.36"
        )

    system = platform.system()
    release = platform.release()
    if system == "Darwin":
        system, release = "macOS", platform.mac_ver()[0] or release
    return {
        "device_model": "Telegram Admin Panel",
        "system_version": f"{system} {release}".strip(),
        "application_version": __version__,
        "system_language_code": DEFAULT_SYSTEM_LANGUAGE,
        "user_agent": user_agent,
        "browser_locale": DEFAULT_BROWSER_LOCALE,
    }


def browser_emulation(user_agent: str, locale: str) -> dict:
    ua, loc = validate_browser_device(user_agent, locale)
    primary = loc.split("-", 1)[0]
    accept_language = f"{loc},{primary};q=0.9" if primary != loc else loc
    params: dict = {"userAgent": ua, "acceptLanguage": accept_language}
    chrome = _CHROME_UA_RE.search(ua)
    brands = None
    full_versions = None
    if chrome:
        major = chrome[1]
        brands = [
            {"brand": "Chromium", "version": major},
            {"brand": "Google Chrome", "version": major},
            {"brand": "Not:A-Brand", "version": "24"},
        ]
        full_versions = [
            {"brand": "Chromium", "version": f"{major}.0.0.0"},
            {"brand": "Google Chrome", "version": f"{major}.0.0.0"},
            {"brand": "Not:A-Brand", "version": "24.0.0.0"},
        ]
    if "Windows NT" in ua:
        params["platform"] = "Win32"
        if brands:
            params["userAgentMetadata"] = {
                "brands": brands, "fullVersionList": full_versions,
                "platform": "Windows", "platformVersion": "15.0.0",
                "architecture": "x86", "bitness": "64", "model": "", "mobile": False,
            }
    elif "Macintosh" in ua:
        params["platform"] = "MacIntel"
        if brands:
            params["userAgentMetadata"] = {
                "brands": brands, "fullVersionList": full_versions,
                "platform": "macOS", "platformVersion": "15.3.0",
                "architecture": "arm", "bitness": "64", "model": "", "mobile": False,
            }
    elif "Android" in ua:
        params["platform"] = "Linux armv8l"
        if brands:
            params["userAgentMetadata"] = {
                "brands": brands, "fullVersionList": full_versions,
                "platform": "Android", "platformVersion": "15.0.0",
                "architecture": "", "bitness": "", "model": "", "mobile": True,
            }
    elif "iPhone" in ua:
        params["platform"] = "iPhone"
    return params
