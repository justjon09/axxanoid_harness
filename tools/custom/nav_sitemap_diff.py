#!/usr/bin/env python3
"""
Deterministic Desktop & Mobile Nav vs. Sitemap.xml Diff Helper (Python stdlib only).
Reads JSON from stdin: { "url": "...", "max_nav_pages": 50, "save_path": "..." }
Writes JSON to stdout: { "success": true|false, "output": "...", "error": "..." }
"""

import gzip
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import sys
from typing import Any, Dict, List, Optional, Set, Tuple
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

DESKTOP_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1"
)
MOBILE_HINTS = ("mobile", "drawer", "offcanvas", "off-canvas", "burger", "hamburger", "slideout", "mmenu", "nav-menu")


def _normalize_input_url(raw: str) -> str:
    url = raw.strip()
    if not re.match(r"^https?://", url, re.I):
        url = "https://" + url
    return url


def _candidate_urls(url: str) -> List[str]:
    out = [url]
    parsed = urllib.parse.urlparse(url)
    host = parsed.hostname or ""
    if host and not host.startswith("www."):
        out.append(parsed._replace(netloc=f"www.{parsed.netloc}").geturl())
    if parsed.scheme == "https":
        out.append(parsed._replace(scheme="http").geturl())
    return out


def _fetch_bytes(url: str, user_agent: str, timeout: int = 15) -> Tuple[Optional[str], Optional[bytes], Optional[str]]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": user_agent,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Encoding": "gzip, identity",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            if resp.headers.get("Content-Encoding", "").lower() == "gzip" or url.endswith(".gz"):
                try:
                    raw = gzip.decompress(raw)
                except Exception:
                    pass
            return resp.geturl(), raw, None
    except urllib.error.HTTPError as e:
        return None, None, f"HTTP {e.code} {e.reason}"
    except Exception as e:
        return None, None, str(e)


def _fetch_with_fallback(url: str, user_agent: str) -> Tuple[Optional[str], Optional[str], List[str]]:
    errors: List[str] = []
    for cand in _candidate_urls(url):
        final_url, raw, err = _fetch_bytes(cand, user_agent)
        if raw is not None and final_url:
            return final_url, raw.decode("utf-8", errors="replace"), errors
        errors.append(f"{cand} -> {err}")
    return None, None, errors


def _canonical_host(netloc: str) -> str:
    host = netloc.split(":")[0].lower()
    return host[4:] if host.startswith("www.") else host


def _normalize_internal_path(href: str, base_url: str, root_host: str) -> Optional[str]:
    href = (href or "").strip()
    if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
        return None
    abs_url = urllib.parse.urljoin(base_url, href)
    parsed = urllib.parse.urlparse(abs_url)
    if parsed.scheme not in ("http", "https"):
        return None
    if _canonical_host(parsed.netloc) != root_host:
        return None
    path = parsed.path or "/"
    if path != "/" and path.endswith("/"):
        path = path.rstrip("/")
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return path


class NavLinkExtractor(HTMLParser):
    def __init__(self, include_mobile_containers: bool = False):
        super().__init__()
        self.include_mobile = include_mobile_containers
        self.nav_depth = 0
        self.tag_stack: List[Tuple[str, bool]] = []
        self.nav_links: List[str] = []
        self.all_links: List[str] = []

    def _is_nav_container(self, tag: str, attrs_dict: Dict[str, str]) -> bool:
        if tag in ("nav", "header"):
            return True
        if attrs_dict.get("role", "").lower() == "navigation":
            return True
        if self.include_mobile:
            haystack = (attrs_dict.get("id", "") + " " + attrs_dict.get("class", "")).lower()
            if any(h in haystack for h in MOBILE_HINTS):
                return True
        return False

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        tag = tag.lower()
        attrs_dict = {k.lower(): (v or "") for k, v in attrs}
        entered_nav = self._is_nav_container(tag, attrs_dict)
        if entered_nav:
            self.nav_depth += 1
        self.tag_stack.append((tag, entered_nav))

        if tag == "a" and "href" in attrs_dict:
            href = attrs_dict["href"]
            self.all_links.append(href)
            if self.nav_depth > 0:
                self.nav_links.append(href)

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        for i in range(len(self.tag_stack) - 1, -1, -1):
            t, entered_nav = self.tag_stack[i]
            if t == tag:
                if entered_nav:
                    self.nav_depth = max(0, self.nav_depth - 1)
                del self.tag_stack[i]
                break


def _extract_nav_routes(html: str, base_url: str, root_host: str, include_mobile: bool, limit: int) -> Tuple[List[str], bool]:
    parser = NavLinkExtractor(include_mobile_containers=include_mobile)
    parser.feed(html)
    used_fallback = False
    raw_links = parser.nav_links
    if not raw_links:
        raw_links = parser.all_links
        used_fallback = True

    seen: Set[str] = set()
    routes: List[str] = []
    for href in raw_links:
        norm = _normalize_internal_path(href, base_url, root_host)
        if norm and norm not in seen:
            seen.add(norm)
            routes.append(norm)
            if len(routes) >= limit:
                break
    return routes, used_fallback


def _discover_sitemaps(origin: str) -> List[str]:
    candidates: List[str] = []
    # 1. Check robots.txt for Sitemap: directives
    _, robots_bytes, _ = _fetch_bytes(f"{origin}/robots.txt", DESKTOP_UA, timeout=10)
    if robots_bytes:
        for line in robots_bytes.decode("utf-8", errors="replace").splitlines():
            m = re.match(r"^\s*Sitemap:\s*(\S+)", line, re.I)
            if m:
                candidates.append(m.group(1).strip())
    # 2. Standard fallback locations
    for default_path in ("/sitemap.xml", "/sitemap_index.xml"):
        u = f"{origin}{default_path}"
        if u not in candidates:
            candidates.append(u)
    return candidates


def _parse_sitemap_xml(xml_bytes: bytes) -> Tuple[List[str], List[str]]:
    """Returns (page_urls, child_sitemap_urls)."""
    pages: List[str] = []
    children: List[str] = []
    try:
        root = ET.fromstring(xml_bytes)
    except Exception:
        return pages, children

    tag_name = root.tag.lower().split("}")[-1]
    if tag_name == "sitemapindex":
        for elem in root.iter():
            if elem.tag.lower().split("}")[-1] == "loc" and elem.text:
                children.append(elem.text.strip())
    else:
        for elem in root.iter():
            if elem.tag.lower().split("}")[-1] == "loc" and elem.text:
                pages.append(elem.text.strip())
    return pages, children


def _collect_sitemap_routes(origin: str, root_host: str) -> Tuple[List[str], List[str]]:
    sitemap_urls_found: List[str] = []
    routes_seen: Set[str] = set()
    routes: List[str] = []

    for sm_url in _discover_sitemaps(origin):
        final_u, raw, _ = _fetch_bytes(sm_url, DESKTOP_UA, timeout=15)
        if not raw:
            continue
        pages, children = _parse_sitemap_xml(raw)
        if not pages and not children:
            continue
        sitemap_urls_found.append(final_u or sm_url)

        for p in pages:
            norm = _normalize_internal_path(p, origin, root_host)
            if norm and norm not in routes_seen:
                routes_seen.add(norm)
                routes.append(norm)

        for child_url in children[:10]:
            c_final, c_raw, _ = _fetch_bytes(child_url, DESKTOP_UA, timeout=15)
            if not c_raw:
                continue
            sitemap_urls_found.append(c_final or child_url)
            c_pages, _ = _parse_sitemap_xml(c_raw)
            for p in c_pages:
                norm = _normalize_internal_path(p, origin, root_host)
                if norm and norm not in routes_seen:
                    routes_seen.add(norm)
                    routes.append(norm)
        break  # stop after first valid sitemap/index source

    return routes, sitemap_urls_found


def run_diff(raw_url: str, max_nav_pages: int = 50, save_path: str = "") -> Dict[str, Any]:
    target = _normalize_input_url(raw_url)
    desktop_url, desktop_html, desktop_errs = _fetch_with_fallback(target, DESKTOP_UA)
    if not desktop_html or not desktop_url:
        return {
            "success": False,
            "error": f"Could not fetch target site ({target}): {' | '.join(desktop_errs)}",
        }

    parsed_final = urllib.parse.urlparse(desktop_url)
    origin = f"{parsed_final.scheme}://{parsed_final.netloc}"
    root_host = _canonical_host(parsed_final.netloc)

    # Desktop nav pass
    desktop_nav, desktop_fallback = _extract_nav_routes(desktop_html, desktop_url, root_host, False, max_nav_pages)

    # Mobile nav pass (separate Mobile UA fetch + mobile drawer/offcanvas container matching)
    mobile_url, mobile_html, _ = _fetch_with_fallback(desktop_url, MOBILE_UA)
    if mobile_html and mobile_url:
        mobile_nav, mobile_fallback = _extract_nav_routes(mobile_html, mobile_url, root_host, True, max_nav_pages)
    else:
        mobile_nav, mobile_fallback = list(desktop_nav), desktop_fallback

    # Sitemap pass
    sitemap_routes, sitemap_sources = _collect_sitemap_routes(origin, root_host)

    desktop_set = set(desktop_nav)
    mobile_set = set(mobile_nav)
    sitemap_set = set(sitemap_routes)

    # Ordered union: desktop nav -> mobile-only nav -> sitemap-only (capped cleanly for readability)
    ordered_routes: List[str] = []
    seen_union: Set[str] = set()
    for r in desktop_nav + mobile_nav + sitemap_routes:
        if r not in seen_union:
            seen_union.add(r)
            ordered_routes.append(r)

    nav_union = desktop_set | mobile_set
    in_both = sorted(nav_union & sitemap_set)
    nav_only = sorted(nav_union - sitemap_set)
    sitemap_only = sorted(sitemap_set - nav_union)
    desktop_mobile_diff = sorted(desktop_set ^ mobile_set)

    lines: List[str] = [
        f"# Desktop & Mobile Nav vs. Sitemap Audit — {desktop_url}",
        "",
        "## Summary",
        f"- **Audited URL:** {desktop_url}",
        f"- **Sitemap Source(s):** {', '.join(sitemap_sources) if sitemap_sources else 'None found (checked robots.txt, /sitemap.xml, /sitemap_index.xml)'}",
        f"- **Desktop Nav Routes (cap {max_nav_pages}):** {len(desktop_nav)}" + (" *(no `<nav>`/`<header>` tag found; used page links)*" if desktop_fallback else ""),
        f"- **Mobile Nav Routes (cap {max_nav_pages}):** {len(mobile_nav)}" + (" *(no `<nav>`/`<header>` tag found; used page links)*" if mobile_fallback else ""),
        f"- **Sitemap Routes Found:** {len(sitemap_routes)}",
        f"- **In Both Nav & Sitemap:** {len(in_both)}",
        f"- **In Nav Only (Missing from Sitemap):** {len(nav_only)}",
        f"- **In Sitemap Only (Not in Nav):** {len(sitemap_only)}",
        f"- **Desktop vs. Mobile Nav Differences:** {len(desktop_mobile_diff)}",
        "",
        "## Route Comparison Table",
        "| Route | Desktop Nav | Mobile Nav | Sitemap | Status |",
        "|---|---|---|---|---|",
    ]

    max_rows = 120
    for r in ordered_routes[:max_rows]:
        in_d = r in desktop_set
        in_m = r in mobile_set
        in_s = r in sitemap_set
        if (in_d or in_m) and in_s:
            if in_d and in_m:
                status = "Match"
            elif in_d:
                status = "Match (Desktop Nav Only)"
            else:
                status = "Match (Mobile Nav Only)"
        elif (in_d or in_m) and not in_s:
            status = "Missing from Sitemap"
        else:
            status = "Sitemap Only (Not in Nav)"
        lines.append(
            f"| `{r}` | {'Yes' if in_d else 'No'} | {'Yes' if in_m else 'No'} | {'Yes' if in_s else 'No'} | {status} |"
        )

    if len(ordered_routes) > max_rows:
        lines.append(f"\n*Showing first {max_rows} of {len(ordered_routes)} total routes.*")

    report = "\n".join(lines)

    if save_path:
        p = Path(save_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(report + "\n", encoding="utf-8")
        report += f"\n\nSaved report to: {save_path}"

    return {"success": True, "output": report}


def main() -> None:
    try:
        data = json.loads(sys.stdin.read())
        res = run_diff(
            raw_url=str(data.get("url") or ""),
            max_nav_pages=int(data.get("max_nav_pages") or 50),
            save_path=str(data.get("save_path") or ""),
        )
    except Exception as exc:
        res = {"success": False, "error": str(exc)}
    sys.stdout.write(json.dumps(res))


if __name__ == "__main__":
    main()
