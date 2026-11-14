#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""云湖官方 API 文档监控脚本。

数据来源：云湖开放平台文档站（Fumadocs）自动生成的 llms.txt / llms-full.txt。

- llms.txt        站点目录（页面清单与一句话简介）
- llms-full.txt   全部页面的 Markdown 正文，按 "# 标题 (/路由)" 分段

脚本把 llms-full.txt 拆分成单个 Markdown 文件写入 snapshots/，与磁盘上的旧版本逐页对比，
生成 changes/<时间戳>.md（人可读的变更报告，含 unified diff）、更新 CHANGELOG.md，
并写出 meta/commit-message.txt 供 GitHub Actions 直接作为提交信息使用。

只依赖 Python 标准库，可在本地或 GitHub Actions 中运行。
"""

from __future__ import annotations

import argparse
import datetime as _dt
import difflib
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

DEFAULT_BASE_URL = "https://www.yhchat.com/document-v2"
USER_AGENT = (
    "adapter-yunhupro-official-api-monitor/1.0 "
    "(+https://github.com/FLY1919/adapter-yunhupro)"
)
MONITOR_DIR_NAME = "yunhu-official-api-monitor"
SNAPSHOTS_DIR_NAME = "snapshots"
CHANGES_DIR_NAME = "changes"
SNAPSHOT_PREFIX = f"{MONITOR_DIR_NAME}/{SNAPSHOTS_DIR_NAME}"
REPORT_PREFIX = f"{MONITOR_DIR_NAME}/{CHANGES_DIR_NAME}"
SCRIPT_PATH = f"{MONITOR_DIR_NAME}/sync_docs.py"
PAGE_HEADER_RE = re.compile(r"^# (?P<title>.+?) \((?P<path>/[^)]*)\)[ \t]*$", re.M)
INDEX_LINK_RE = re.compile(r"\[[^\]]+\]\((?P<path>/[^)]*)\)")
CHANGELOG_MARKER = "<!-- entries -->"
SAFE_SEGMENT_RE = re.compile(r"[^A-Za-z0-9._-]+")

MAX_DIFF_LINES_PER_PAGE = 250
MAX_TOTAL_DIFF_LINES = 2500
MAX_CHANGELOG_ENTRIES = 120
MAX_SUMMARY_ITEMS = 50


class SyncError(RuntimeError):
    """抓取或数据校验失败。"""


@dataclass
class Page:
    title: str
    path: str
    body: str

    @property
    def slug(self) -> str:
        return slug_for_path(self.path)

    @property
    def content(self) -> str:
        body = self.body.strip("\n")
        text = f"# {self.title}\n"
        if body:
            text += f"\n{body}\n"
        return text


@dataclass
class PageDiff:
    slug: str
    text: str
    added: int
    removed: int
    truncated: bool


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------


def configure_streams() -> None:
    """让输出在 GBK 终端 / 重定向文件 / Linux CI 下都不会因字符集报错。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass


def log(message: str) -> None:
    # U+2212 在 Windows GBK 控制台无法编码，日志里统一降级为 ASCII 减号
    print(message.replace("\u2212", "-"), flush=True)


def slug_for_path(path: str) -> str:
    """把文档路由转成安全的文件名（不含扩展名）。"""
    value = path.strip()
    if value in ("", "/"):
        return "index"
    parts: list[str] = []
    for segment in value.strip("/").split("/"):
        segment = SAFE_SEGMENT_RE.sub("-", segment).strip("-.")
        if segment and segment not in (".", ".."):
            parts.append(segment)
    return "/".join(parts) or "index"


def normalize_text(text: str) -> str:
    return text.replace("\r\n", "\n")


def fetch_text(url: str, retries: int = 3, timeout: int = 40) -> str:
    """抓取文本，带指数退避重试；失败时抛出 SyncError。"""
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/plain,text/markdown;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        request = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                if response.status != 200:
                    raise SyncError(f"HTTP {response.status}")
                return response.read().decode("utf-8")
        except Exception as exc:  # noqa: BLE001 - 需要兜住所有网络异常
            last_error = exc
            if attempt < retries:
                wait = 2 ** attempt
                log(f"抓取失败（第 {attempt}/{retries} 次）：{exc}，{wait}s 后重试")
                time.sleep(wait)
    raise SyncError(f"无法获取 {url}：{last_error}")


def read_text(path: Path) -> str:
    try:
        return normalize_text(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return ""


def write_bytes(path: Path, text: str) -> None:
    """统一以 UTF-8 + LF 写入，避免 Windows 换行符污染 diff。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(normalize_text(text).encode("utf-8"))


def read_state(path: Path) -> dict:
    raw = read_text(path)
    if not raw.strip():
        return {}
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return {}


# ---------------------------------------------------------------------------
# 解析
# ---------------------------------------------------------------------------


def parse_pages(raw: str) -> list[Page]:
    """按 "# 标题 (/路由)" 分段解析 llms-full.txt。"""
    matches = list(PAGE_HEADER_RE.finditer(raw))
    pages: list[Page] = []
    seen: set[str] = set()
    for index, match in enumerate(matches):
        start = match.end()
        end = matches[index + 1].start() if index + 1 < len(matches) else len(raw)
        path = match.group("path").strip()
        if path in seen:
            continue
        seen.add(path)
        pages.append(
            Page(title=match.group("title").strip(), path=path, body=raw[start:end])
        )
    return pages


def parse_index_paths(raw: str) -> list[str]:
    if not raw.strip():
        return []
    return [m.group("path") for m in INDEX_LINK_RE.finditer(raw)]


def validate_pages(pages: list[Page], index_raw: str, allow_incomplete: bool) -> None:
    if not pages:
        raise SyncError("llms-full.txt 解析结果为空，站点结构可能已变化")
    if len(pages) < 5:
        raise SyncError(f"页面数量异常（仅 {len(pages)} 页），拒绝写入以免误删")
    if not any(page.path == "/" for page in pages):
        raise SyncError("未找到站点首页（路由 /），解析规则可能已失效")

    index_paths = parse_index_paths(index_raw)
    if not index_paths:
        return
    page_paths = {page.path for page in pages}
    missing = sorted(set(index_paths) - page_paths)
    extra = sorted(page_paths - set(index_paths))
    if extra:
        log(f"提示：以下页面未出现在 llms.txt 目录中：{'、'.join(extra)}")
    if missing and not allow_incomplete:
        raise SyncError(
            "llms.txt 中的页面未出现在 llms-full.txt 中："
            + "、".join(missing)
            + "（如确认无误，可用 --allow-incomplete 跳过此校验）"
        )


def collect_existing(snapshots_dir: Path) -> dict[str, str]:
    """读取 snapshots/ 下已有的镜像文件，返回 slug -> 文本。"""
    result: dict[str, str] = {}
    if not snapshots_dir.is_dir():
        return result
    for file in sorted(snapshots_dir.rglob("*.md")):
        relative = file.relative_to(snapshots_dir).as_posix()
        if relative == "README.md":
            continue
        result[relative[:-3]] = read_text(file)
    return result


# ---------------------------------------------------------------------------
# 差异与报告
# ---------------------------------------------------------------------------


def make_diff(slug: str, old: str, new: str) -> PageDiff:
    old_lines = normalize_text(old).splitlines()
    new_lines = normalize_text(new).splitlines()
    lines = list(
        difflib.unified_diff(
            old_lines,
            new_lines,
            fromfile=f"a/{SNAPSHOT_PREFIX}/{slug}.md",
            tofile=f"b/{SNAPSHOT_PREFIX}/{slug}.md",
            lineterm="",
            n=3,
        )
    )
    added = sum(1 for line in lines if line.startswith("+") and not line.startswith("+++"))
    removed = sum(1 for line in lines if line.startswith("-") and not line.startswith("---"))
    truncated = len(lines) > MAX_DIFF_LINES_PER_PAGE
    if truncated:
        lines = lines[:MAX_DIFF_LINES_PER_PAGE]
        lines.append(f"...（diff 已截断，完整内容见 {SNAPSHOT_PREFIX}/{slug}.md）")
    return PageDiff(slug=slug, text="\n".join(lines), added=added, removed=removed, truncated=truncated)


def fence_width(text: str) -> int:
    """返回一段文本里最长反引号串的长度，用于生成不被内容破坏的代码围栏。"""
    longest = 0
    for match in re.finditer(r"`+", text):
        longest = max(longest, len(match.group(0)))
    return max(3, longest + 1)


def fenced(text: str, language: str = "diff") -> str:
    width = fence_width(text)
    fence = "`" * width
    return f"{fence}{language}\n{text}\n{fence}"


def build_report(
    now: _dt.datetime,
    base_url: str,
    pages: list[Page],
    added: list[str],
    removed: list[str],
    modified: list[str],
    diffs: dict[str, PageDiff],
    initial: bool,
) -> str:
    out: list[str] = []
    total = len(added) + len(removed) + len(modified)
    if initial:
        out.append(f"# 云湖官方 API 文档：首次初始化（{now:%Y-%m-%d %H:%M} UTC）")
    else:
        out.append(f"# 云湖官方 API 文档更新（{now:%Y-%m-%d %H:%M} UTC）")
    out.append("")
    out.append(f"- 来源：<{base_url}>")
    out.append(f"- 变更：新增 {len(added)} · 修改 {len(modified)} · 删除 {len(removed)}（共 {total}）")
    out.append(f"- 页面总数：{len(pages)}")
    out.append("")

    if initial:
        out.append("## 已写入的页面")
        out.append("")
        out.append("| 页面 | 文件 | 路由 |")
        out.append("| --- | --- | --- |")
        for page in sorted(pages, key=lambda p: p.path):
            title = page.title.replace("|", "\\|")
            out.append(f"| {title} | `{page.slug}.md` | `{page.path}` |")
        out.append("")
        out.append(
            f"> 首次同步不展示 diff，后续每次更新都会在 `{REPORT_PREFIX}/` 中记录改动内容。"
        )
        return "\n".join(out) + "\n"

    budget = MAX_TOTAL_DIFF_LINES

    def add_section(title: str, slugs: list[str], show_diff: bool) -> None:
        nonlocal budget
        if not slugs:
            return
        out.append(f"## {title}")
        out.append("")
        for slug in slugs:
            diff = diffs.get(slug)
            if diff is None:
                out.append(f"- `{slug}.md`")
                continue
            out.append(f"### `{slug}.md`（+{diff.added} −{diff.removed}）")
            out.append("")
            if not show_diff or not diff.text:
                out.append("（内容无差异）")
                out.append("")
                continue
            if budget <= 0:
                out.append("（本次变更过多，已省略 diff，请直接查看文件差异）")
                out.append("")
                continue
            out.append(fenced(diff.text))
            out.append("")
            budget -= max(1, diff.text.count("\n") + 1)

    add_section(f"新增页面（{len(added)}）", added, show_diff=True)
    add_section(f"修改页面（{len(modified)}）", modified, show_diff=True)
    add_section(f"删除页面（{len(removed)}）", removed, show_diff=False)
    return "\n".join(out) + "\n"


def build_commit_message(
    now: _dt.datetime,
    added: list[str],
    removed: list[str],
    modified: list[str],
    diffs: dict[str, PageDiff],
    report_rel: str,
    initial: bool,
) -> str:
    if initial:
        subject = f"docs(api): 初始化云湖官方 API 文档快照（{len(added)} 个页面）"
    else:
        subject = (
            f"docs(api): 同步云湖官方 API 文档 {now:%Y-%m-%d}"
            f"（新增 {len(added)} · 修改 {len(modified)} · 删除 {len(removed)}）"
        )
    lines = [subject, ""]
    items: list[str] = []
    for slug in added:
        items.append(f"- 新增 `{SNAPSHOT_PREFIX}/{slug}.md`")
    for slug in modified:
        diff = diffs.get(slug)
        stats = f"（+{diff.added} −{diff.removed}）" if diff else ""
        items.append(f"- 修改 `{SNAPSHOT_PREFIX}/{slug}.md`{stats}")
    for slug in removed:
        items.append(f"- 删除 `{SNAPSHOT_PREFIX}/{slug}.md`")
    lines.extend(items[:30])
    if len(items) > 30:
        lines.append(f"- ……共 {len(items)} 项，完整清单见变更报告")
    lines.append("")
    if report_rel:
        lines.append(f"变更详情：{report_rel}")
    return "\n".join(lines).rstrip() + "\n"


def build_docs_index(pages: list[Page], base_url: str) -> str:
    lines = [
        "# 云湖官方 API 文档快照",
        "",
        f"> 本目录由 `{SCRIPT_PATH}` 自动生成，内容镜像自 <{base_url}>。",
        "> 请勿手工编辑；如需修正文档，请到上游文档站反馈。",
        "",
        f"共 {len(pages)} 个页面。",
        "",
        "| 页面 | 文件 | 路由 |",
        "| --- | --- | --- |",
    ]
    for page in sorted(pages, key=lambda p: p.path):
        title = page.title.replace("|", "\\|")
        lines.append(
            f"| {title} | [{page.slug}.md]({page.slug}.md) | `{page.path}` |"
        )
    return "\n".join(lines) + "\n"


def update_changelog(path: Path, entry: str) -> None:
    header = (
        "# 云湖官方 API 文档更新日志\n\n"
        f"> 本文件由 `{SCRIPT_PATH}` 自动维护，请勿手工编辑。\n\n"
    )
    existing = read_text(path)
    body = ""
    if existing:
        marker_at = existing.find(CHANGELOG_MARKER)
        body = existing[marker_at + len(CHANGELOG_MARKER):] if marker_at >= 0 else existing
    entries = [part.strip() for part in re.split(r"\n(?=## )", body.strip()) if part.strip()]
    entries.insert(0, entry.strip())
    entries = entries[:MAX_CHANGELOG_ENTRIES]
    write_bytes(path, header + CHANGELOG_MARKER + "\n\n" + "\n\n".join(entries) + "\n")


# ---------------------------------------------------------------------------
# GitHub Actions 集成
# ---------------------------------------------------------------------------


def set_github_output(**values: object) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if not path:
        return
    with open(path, "a", encoding="utf-8", newline="\n") as handle:
        for key, value in values.items():
            handle.write(f"{key}={value}\n")


def append_step_summary(markdown: str) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    with open(path, "a", encoding="utf-8", newline="\n") as handle:
        handle.write(markdown + "\n")


def write_summary(
    now: _dt.datetime,
    added: list[str],
    removed: list[str],
    modified: list[str],
    diffs: dict[str, PageDiff],
    report_rel: str,
    pages_total: int,
) -> None:
    changed = len(added) + len(removed) + len(modified)
    lines = [
        "## 云湖文档同步",
        "",
        f"- 时间（UTC）：{now:%Y-%m-%d %H:%M}",
        f"- 变更：新增 {len(added)} · 修改 {len(modified)} · 删除 {len(removed)}",
        f"- 页面总数：{pages_total}",
    ]
    if report_rel:
        lines.append(f"- 变更报告：`{report_rel}`")
    items: list[str] = []
    for slug in added:
        items.append(f"- 新增 `{slug}.md`")
    for slug in modified:
        diff = diffs.get(slug)
        stats = f"（+{diff.added} −{diff.removed}）" if diff else ""
        items.append(f"- 修改 `{slug}.md`{stats}")
    for slug in removed:
        items.append(f"- 删除 `{slug}.md`")
    if items:
        lines.extend(["", "### 变更页面", ""])
        lines.extend(items[:MAX_SUMMARY_ITEMS])
        if len(items) > MAX_SUMMARY_ITEMS:
            lines.append(f"- ……共 {len(items)} 项")
    append_step_summary("\n".join(lines))

    log("")
    log(f"变更：新增 {len(added)} · 修改 {len(modified)} · 删除 {len(removed)}")
    for line in items[:MAX_SUMMARY_ITEMS]:
        log(line)


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def finish(changed: bool, pages_changed: int, report_rel: str | None) -> None:
    set_github_output(
        changed="true" if changed else "false",
        pages_changed=str(pages_changed),
        report=report_rel or "",
    )


def sync(args: argparse.Namespace, root: Path) -> int:
    base_url = args.base_url.rstrip("/")
    snapshots_dir = root / SNAPSHOTS_DIR_NAME
    meta_dir = root / "meta"
    changes_dir = root / CHANGES_DIR_NAME
    state_path = meta_dir / "state.json"
    changelog_path = root / "CHANGELOG.md"
    commit_message_path = meta_dir / "commit-message.txt"

    log(f"抓取 {base_url}/llms-full.txt …")
    raw_full = fetch_text(f"{base_url}/llms-full.txt", args.retries)
    raw_index = ""
    try:
        raw_index = fetch_text(f"{base_url}/llms.txt", 1)
    except SyncError as exc:
        log(f"警告：llms.txt 获取失败（{exc}），跳过目录一致性校验")

    pages = parse_pages(raw_full)
    validate_pages(pages, raw_index, args.allow_incomplete)
    log(f"解析到 {len(pages)} 个页面。")

    digest = hashlib.sha256(normalize_text(raw_full).encode("utf-8")).hexdigest()
    state = read_state(state_path)
    existing = collect_existing(snapshots_dir)
    state_pages = int(state.get("pages") or 0)
    complete = len(existing) >= state_pages and (snapshots_dir / "README.md").is_file()
    if not args.force and state.get("llms_full_sha256") == digest and complete:
        log("远端内容与上次同步完全一致（哈希匹配），无需更新。")
        finish(False, 0, None)
        return 0

    new_texts = {page.slug: page.content for page in pages}
    added = sorted(set(new_texts) - set(existing))
    removed = sorted(set(existing) - set(new_texts))
    modified = sorted(
        slug
        for slug in new_texts
        if slug in existing and existing[slug] != new_texts[slug]
    )
    index_text = raw_index if raw_index.endswith("\n") or not raw_index else raw_index + "\n"
    old_index = read_text(meta_dir / "llms.txt")
    meta_changed = bool(raw_index) and old_index.rstrip("\n") != index_text.rstrip("\n")

    if not (added or removed or modified or meta_changed):
        log("没有检测到内容变化。")
        finish(False, 0, None)
        return 0

    now = _dt.datetime.now(_dt.timezone.utc)
    initial = not existing
    diffs = {
        slug: make_diff(slug, existing.get(slug, ""), new_texts[slug])
        for slug in added + modified
    }

    report_name = f"{now:%Y-%m-%dT%H%M%SZ}.md"
    report_path = changes_dir / report_name
    suffix = 2
    while report_path.exists():
        report_path = changes_dir / f"{now:%Y-%m-%dT%H%M%SZ}-{suffix}.md"
        suffix += 1
    report_rel = f"{CHANGES_DIR_NAME}/{report_path.name}"
    report_repo_path = f"{MONITOR_DIR_NAME}/{report_rel}"

    report_text = build_report(
        now, base_url, pages, added, removed, modified, diffs, initial
    )
    commit_message = build_commit_message(
        now, added, removed, modified, diffs, report_repo_path, initial
    )

    if args.dry_run:
        log("")
        log("（--dry-run，未写入任何文件）")
        write_summary(
            now, added, removed, modified, diffs, report_repo_path, len(pages)
        )
        finish(True, len(added) + len(removed) + len(modified), report_repo_path)
        return 0

    for slug in added + modified:
        write_bytes(snapshots_dir / f"{slug}.md", new_texts[slug])
    for slug in removed:
        target = snapshots_dir / f"{slug}.md"
        if target.exists():
            target.unlink()
    write_bytes(snapshots_dir / "README.md", build_docs_index(pages, base_url))
    if raw_index:
        write_bytes(meta_dir / "llms.txt", index_text)
    write_bytes(changes_dir / report_path.name, report_text)
    write_bytes(commit_message_path, commit_message)

    changelog_entry = "\n".join(
        [
            f"## {now:%Y-%m-%d %H:%M} UTC · 新增 {len(added)} / 修改 {len(modified)} / 删除 {len(removed)}",
            "",
            f"详情见 [{report_rel}]({report_rel})。",
        ]
    )
    update_changelog(changelog_path, changelog_entry)

    # 状态文件最后写：即使后续步骤出错，下一轮仍会重新检测，不会漏掉更新
    write_bytes(
        state_path,
        json.dumps(
            {
                "source": base_url,
                "synced_at_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "pages": len(pages),
                "llms_full_sha256": digest,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
    )

    try:
        write_summary(
            now, added, removed, modified, diffs, report_repo_path, len(pages)
        )
    except Exception as exc:  # noqa: BLE001 - 摘要只是附加信息，不应影响同步结果
        log(f"警告：写入 Actions 摘要失败：{exc}")
    log(f"已写入变更报告：{report_repo_path}")
    finish(True, len(added) + len(removed) + len(modified), report_repo_path)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="监控云湖官方 API 文档并写入快照")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="文档站根地址")
    parser.add_argument(
        "--repo-root", default=None, help="监控目录，默认为脚本所在目录"
    )
    parser.add_argument("--retries", type=int, default=3, help="网络失败重试次数")
    parser.add_argument("--force", action="store_true", help="忽略哈希缓存，强制重新解析")
    parser.add_argument(
        "--allow-incomplete",
        action="store_true",
        help="llms.txt 与 llms-full.txt 页面不一致时仍然继续",
    )
    parser.add_argument("--dry-run", action="store_true", help="只输出将发生的变更，不写文件")
    args = parser.parse_args(argv)

    configure_streams()
    root = (
        Path(args.repo_root).resolve()
        if args.repo_root
        else Path(__file__).resolve().parent
    )
    try:
        return sync(args, root)
    except SyncError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
