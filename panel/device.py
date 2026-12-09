import re
import secrets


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
_DESKTOP_APP_VERSIONS = ("7.5.1", "7.5.0", "7.4.2", "7.4.1", "7.3.1", "7.2.0")
_IOS_APP_VERSIONS = ("13.5.0", "13.4.1", "13.4.0", "13.3.1", "13.2.0", "13.1.2")
_ANDROID_APP_VERSIONS = ("13.4.4", "13.4.2", "13.4.0", "13.3.1", "13.2.2", "13.1.0")

_WINDOWS_PROFILES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("ThinkPad X1 Carbon Gen 12", ("Windows 11",)),
    ("ThinkPad T14 Gen 5", ("Windows 11",)),
    ("Dell XPS 13 9340", ("Windows 11",)),
    ("Dell XPS 15 9530", ("Windows 11",)),
    ("Surface Laptop 6", ("Windows 11",)),
    ("Surface Pro 11", ("Windows 11",)),
    ("HP Spectre x360 14", ("Windows 11",)),
    ("HP EliteBook 840 G11", ("Windows 11",)),
    ("ASUS Zenbook 14 OLED", ("Windows 11",)),
    ("ASUS ROG Zephyrus G14", ("Windows 11",)),
    ("MSI Prestige 14 AI", ("Windows 11",)),
    ("ThinkPad X1 Carbon Gen 9", ("Windows 10", "Windows 11")),
    ("Dell XPS 13 9310", ("Windows 10", "Windows 11")),
    ("Surface Laptop 4", ("Windows 10", "Windows 11")),
    ("HP EliteBook 840 G8", ("Windows 10", "Windows 11")),
    ("Desktop PC", ("Windows 10", "Windows 11")),
)

_MACOS_MODELS = (
    'MacBook Pro 14"',
    'MacBook Pro 16"',
    'MacBook Air 13"',
    'MacBook Air 15"',
    'iMac 24"',
    "Mac mini",
    "Mac Studio",
)
_MACOS_VERSIONS = ("macOS 15.4", "macOS 15.3", "macOS 15.2", "macOS 15.1", "macOS 14.7", "macOS 14.6")

_IOS_PROFILES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("iPhone 16 Pro Max", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 18.1", "iOS 18.0")),
    ("iPhone 16 Pro", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 18.1", "iOS 18.0")),
    ("iPhone 16 Plus", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 18.1", "iOS 18.0")),
    ("iPhone 16", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 18.1", "iOS 18.0")),
    ("iPhone 15 Pro Max", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 18.1", "iOS 17.7", "iOS 17.6")),
    ("iPhone 15 Pro", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 18.1", "iOS 17.7", "iOS 17.6")),
    ("iPhone 15", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 18.1", "iOS 17.7", "iOS 17.6")),
    ("iPhone 14 Pro", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 17.7", "iOS 17.6", "iOS 17.5")),
    ("iPhone 14", ("iOS 18.4", "iOS 18.3", "iOS 18.2", "iOS 17.7", "iOS 17.6", "iOS 17.5")),
    ("iPhone 13 Pro", ("iOS 18.3", "iOS 18.2", "iOS 17.7", "iOS 17.6", "iOS 17.5")),
    ("iPhone 13", ("iOS 18.3", "iOS 18.2", "iOS 17.7", "iOS 17.6", "iOS 17.5")),
)

_ANDROID_PROFILES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("Samsung Galaxy S25 Ultra", ("Android 15",)),
    ("Samsung Galaxy S25", ("Android 15",)),
    ("Google Pixel 9 Pro", ("Android 15",)),
    ("Google Pixel 9", ("Android 15",)),
    ("Xiaomi 15", ("Android 15",)),
    ("OnePlus 13", ("Android 15",)),
    ("Samsung Galaxy S24 Ultra", ("Android 15", "Android 14")),
    ("Samsung Galaxy S24", ("Android 15", "Android 14")),
    ("Samsung Galaxy S23", ("Android 15", "Android 14")),
    ("Google Pixel 8 Pro", ("Android 15", "Android 14")),
    ("Google Pixel 8", ("Android 15", "Android 14")),
    ("Xiaomi 14", ("Android 15", "Android 14")),
    ("OnePlus 12", ("Android 15", "Android 14")),
)

_PLATFORMS = ("windows", "macos", "ios", "android")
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
    family = secrets.choice(_PLATFORMS)
    if family == "windows":
        model, versions = secrets.choice(_WINDOWS_PROFILES)
        system_version = secrets.choice(versions)
        app_version = secrets.choice(_DESKTOP_APP_VERSIONS)
        chrome = secrets.choice(_CHROME_VERSIONS)
        user_agent = (
            f"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            f"(KHTML, like Gecko) Chrome/{chrome}.0.0.0 Safari/537.36"
        )
    elif family == "macos":
        model = secrets.choice(_MACOS_MODELS)
        system_version = secrets.choice(_MACOS_VERSIONS)
        app_version = secrets.choice(_DESKTOP_APP_VERSIONS)
        chrome = secrets.choice(_CHROME_VERSIONS)
        user_agent = (
            f"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
            f"(KHTML, like Gecko) Chrome/{chrome}.0.0.0 Safari/537.36"
        )
    elif family == "ios":
        model, versions = secrets.choice(_IOS_PROFILES)
        system_version = secrets.choice(versions)
        app_version = secrets.choice(_IOS_APP_VERSIONS)
        version = system_version.removeprefix("iOS ")
        user_agent = (
            f"Mozilla/5.0 (iPhone; CPU iPhone OS {version.replace('.', '_')} like Mac OS X) "
            f"AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{version} Mobile/15E148 Safari/604.1"
        )
    else:
        model, versions = secrets.choice(_ANDROID_PROFILES)
        system_version = secrets.choice(versions)
        app_version = secrets.choice(_ANDROID_APP_VERSIONS)
        chrome = secrets.choice(_CHROME_VERSIONS)
        user_agent = (
            f"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 "
            f"(KHTML, like Gecko) Chrome/{chrome}.0.0.0 Mobile Safari/537.36"
        )
    return {
        "device_model": model,
        "system_version": system_version,
        "application_version": app_version,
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
