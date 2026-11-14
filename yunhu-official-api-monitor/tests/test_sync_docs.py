# -*- coding: utf-8 -*-
"""云湖官方 API 文档监控脚本的离线单元测试：不访问网络。"""

from __future__ import annotations

import argparse
import datetime as dt
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import sync_docs as sd  # noqa: E402

SAMPLE = """# 开发须知 (/)

### 基础概念 [#基础概念]

机器人可以理解为一个虚拟用户。

### 消息流转示意 [#消息流转示意]

流程说明。

# 机器人发送消息 (/message-management/send-message)

## 请求参数 [#请求参数]

```json
{"recvId": "123", "text": "hi"}
```

| 参数 | 说明 |
| --- | --- |
| text | 文本 |
"""

NOW = dt.datetime(2026, 11, 9, 3, 10, 54, tzinfo=dt.timezone.utc)
BASE = "https://www.yhchat.com/document-v2"


class ParseTests(unittest.TestCase):
    def setUp(self) -> None:
        self.pages = sd.parse_pages(SAMPLE)

    def test_splits_pages_by_route_header(self) -> None:
        self.assertEqual(len(self.pages), 2)
        self.assertEqual(self.pages[0].path, "/")
        self.assertEqual(self.pages[0].title, "开发须知")
        self.assertEqual(self.pages[1].path, "/message-management/send-message")

    def test_subsection_headers_are_not_split(self) -> None:
        # "# 基础概念 [#基础概念]" 这类标题属于正文，不应被识别为新页面
        self.assertIn("基础概念", self.pages[0].body)
        self.assertIn("消息流转示意", self.pages[0].body)

    def test_content_keeps_code_fence_and_table(self) -> None:
        content = self.pages[1].content
        self.assertTrue(content.startswith("# 机器人发送消息\n"))
        self.assertIn('```json\n{"recvId": "123", "text": "hi"}\n```', content)
        self.assertIn("| 参数 | 说明 |", content)
        self.assertNotIn("(/message-management/send-message)", content)

    def test_content_ends_with_single_newline(self) -> None:
        for page in self.pages:
            self.assertTrue(page.content.endswith("\n"))
            self.assertFalse(page.content.endswith("\n\n"))

    def test_duplicate_route_keeps_first(self) -> None:
        raw = "# A (/a)\n\n正文一\n\n# B (/a)\n\n正文二\n"
        pages = sd.parse_pages(raw)
        self.assertEqual([p.title for p in pages], ["A"])
        self.assertIn("正文一", pages[0].body)


class SlugTests(unittest.TestCase):
    def test_root_becomes_index(self) -> None:
        self.assertEqual(sd.slug_for_path("/"), "index")
        self.assertEqual(sd.slug_for_path(""), "index")

    def test_nested_path(self) -> None:
        self.assertEqual(
            sd.slug_for_path("/group-management/group-tags/create-tag"),
            "group-management/group-tags/create-tag",
        )

    def test_unsafe_characters_are_replaced(self) -> None:
        self.assertEqual(sd.slug_for_path("/a b/c"), "a-b/c")

    def test_slug_never_escapes_snapshots_dir(self) -> None:
        self.assertEqual(sd.slug_for_path("/../x"), "x")


class ValidateTests(unittest.TestCase):
    def test_rejects_empty_pages(self) -> None:
        with self.assertRaises(sd.SyncError):
            sd.validate_pages([], "", allow_incomplete=False)

    def test_rejects_too_few_pages(self) -> None:
        pages = [sd.Page("A", "/a", "x")]
        with self.assertRaises(sd.SyncError):
            sd.validate_pages(pages, "", allow_incomplete=False)

    def test_requires_root_page(self) -> None:
        pages = [sd.Page(str(i), f"/p{i}", "x") for i in range(6)]
        with self.assertRaises(sd.SyncError):
            sd.validate_pages(pages, "", allow_incomplete=False)

    def test_incomplete_pages_fail_or_pass_with_flag(self) -> None:
        pages = [sd.Page("首页", "/", "x")] + [
            sd.Page(str(i), f"/p{i}", "x") for i in range(5)
        ]
        index_raw = "- [首页](/) \n- [新页面](/new-page)\n"
        with self.assertRaises(sd.SyncError):
            sd.validate_pages(pages, index_raw, allow_incomplete=False)
        sd.validate_pages(pages, index_raw, allow_incomplete=True)


class DiffTests(unittest.TestCase):
    def test_stats_count_changed_lines(self) -> None:
        diff = sd.make_diff("a", "line1\nline2\n", "line1\nline3\n")
        self.assertEqual((diff.added, diff.removed), (1, 1))
        self.assertIn("-line2", diff.text)
        self.assertIn("+line3", diff.text)

    def test_new_page_diff_has_all_added_lines(self) -> None:
        diff = sd.make_diff("new", "", "a\nb\nc\n")
        self.assertEqual(diff.added, 3)
        self.assertEqual(diff.removed, 0)

    def test_long_diff_is_truncated(self) -> None:
        old = "\n".join(f"line {i}" for i in range(400)) + "\n"
        new = old + "\n".join(f"extra {i}" for i in range(400)) + "\n"
        diff = sd.make_diff("big", old, new)
        self.assertTrue(diff.truncated)
        self.assertLessEqual(diff.text.count("\n"), sd.MAX_DIFF_LINES_PER_PAGE + 2)

    def test_fence_width_avoids_content_collision(self) -> None:
        self.assertEqual(sd.fence_width("普通文本"), 3)
        self.assertEqual(sd.fence_width("代码 ``` 结束"), 4)
        self.assertGreaterEqual(sd.fence_width("````"), 5)


class ReportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.pages = sd.parse_pages(SAMPLE)
        self.diffs = {
            "message-management/send-message": sd.make_diff(
                "message-management/send-message",
                self.pages[1].content,
                self.pages[1].content + "\n```\n新增内容\n```\n",
            )
        }

    def test_report_lists_counts_and_diff(self) -> None:
        report = sd.build_report(
            NOW,
            BASE,
            self.pages,
            added=[],
            removed=[],
            modified=["message-management/send-message"],
            diffs=self.diffs,
            initial=False,
        )
        self.assertIn("新增 0 · 修改 1 · 删除 0", report)
        self.assertIn("### `message-management/send-message.md`", report)
        self.assertIn("+新增内容", report)

    def test_report_fence_is_wide_enough_for_diff_content(self) -> None:
        report = sd.build_report(
            NOW,
            BASE,
            self.pages,
            added=[],
            removed=[],
            modified=["message-management/send-message"],
            diffs=self.diffs,
            initial=False,
        )
        # diff 里出现了 ```，外层围栏必须更长，否则 Markdown 会被截断
        self.assertIn("````diff", report)

    def test_initial_report_lists_pages_without_diff(self) -> None:
        report = sd.build_report(
            NOW,
            BASE,
            self.pages,
            added=[p.slug for p in self.pages],
            removed=[],
            modified=[],
            diffs={},
            initial=True,
        )
        self.assertIn("首次初始化", report)
        self.assertIn("| 开发须知 | `index.md` | `/` |", report)
        self.assertNotIn("```diff", report)


class CommitMessageTests(unittest.TestCase):
    def test_subject_and_body(self) -> None:
        message = sd.build_commit_message(
            NOW,
            added=[],
            removed=["old/page"],
            modified=["a/b"],
            diffs={"a/b": sd.PageDiff("a/b", "d", 2, 1, False)},
            report_rel="yunhu-official-api-monitor/changes/x.md",
            initial=False,
        )
        first_line = message.splitlines()[0]
        self.assertEqual(
            first_line,
            "docs(api): 同步云湖官方 API 文档 2026-11-09"
            "（新增 0 · 修改 1 · 删除 1）",
        )
        self.assertIn(
            "- 修改 `yunhu-official-api-monitor/snapshots/a/b.md`（+2 −1）",
            message,
        )
        self.assertIn(
            "- 删除 `yunhu-official-api-monitor/snapshots/old/page.md`",
            message,
        )
        self.assertIn("yunhu-official-api-monitor/changes/x.md", message)

    def test_initial_message(self) -> None:
        message = sd.build_commit_message(
            NOW,
            added=["a", "b"],
            removed=[],
            modified=[],
            diffs={},
            report_rel="yunhu-official-api-monitor/changes/x.md",
            initial=True,
        )
        self.assertTrue(
            message.startswith("docs(api): 初始化云湖官方 API 文档快照（2 个页面）")
        )

    def test_item_list_is_capped(self) -> None:
        message = sd.build_commit_message(
            NOW,
            added=[f"p{i}" for i in range(50)],
            removed=[],
            modified=[],
            diffs={},
            report_rel="yunhu-official-api-monitor/changes/x.md",
            initial=False,
        )
        self.assertIn("共 50 项", message)
        self.assertLessEqual(message.count("- 新增"), 30)


class ChangelogTests(unittest.TestCase):
    def test_entries_are_prepended_newest_first(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "CHANGELOG.md"
            sd.update_changelog(path, "## 第一次\n\n详情 A")
            sd.update_changelog(path, "## 第二次\n\n详情 B")
            text = path.read_text(encoding="utf-8")
            self.assertLess(text.index("## 第二次"), text.index("## 第一次"))
            self.assertIn(sd.CHANGELOG_MARKER, text)


class DocsIndexTests(unittest.TestCase):
    def test_index_links_every_page(self) -> None:
        pages = sd.parse_pages(SAMPLE)
        index = sd.build_docs_index(pages, BASE)
        self.assertIn("共 2 个页面", index)
        self.assertIn("[index.md](index.md)", index)
        self.assertIn("[message-management/send-message.md](message-management/send-message.md)", index)


class SyncTests(unittest.TestCase):
    def test_sync_writes_all_outputs_inside_monitor_directory(self) -> None:
        pages = ["# 首页 (/)\n\n首页正文\n"]
        index_links = ["- [首页](/) \n"]
        for number in range(1, 6):
            pages.append(f"# 页面 {number} (/page-{number})\n\n正文 {number}\n")
            index_links.append(f"- [页面 {number}](/page-{number})\n")
        raw_full = "\n".join(pages)
        raw_index = "".join(index_links)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            args = argparse.Namespace(
                base_url=BASE,
                retries=1,
                force=False,
                allow_incomplete=False,
                dry_run=False,
            )
            with mock.patch.object(
                sd, "fetch_text", side_effect=[raw_full, raw_index]
            ):
                self.assertEqual(sd.sync(args, root), 0)

            self.assertTrue((root / "snapshots" / "index.md").is_file())
            self.assertTrue((root / "snapshots" / "page-1.md").is_file())
            self.assertTrue((root / "meta" / "state.json").is_file())
            self.assertTrue((root / "meta" / "commit-message.txt").is_file())
            self.assertEqual(len(list((root / "changes").glob("*.md"))), 1)

            message = (root / "meta" / "commit-message.txt").read_text(
                encoding="utf-8"
            )
            self.assertIn(
                "yunhu-official-api-monitor/snapshots/page-1.md", message
            )


if __name__ == "__main__":
    unittest.main()
