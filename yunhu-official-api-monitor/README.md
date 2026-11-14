# 云湖官方 API 文档监控

该目录独立于适配器文档目录 `docs/`，用于每天检查云湖官方开发文档是否发生变化。

## 工作方式

1. 从 `https://www.yhchat.com/document-v2/llms-full.txt` 获取完整文档。
2. 从 `https://www.yhchat.com/document-v2/llms.txt` 获取页面目录并校验完整性。
3. 按官方路由拆分页面，与 `snapshots/` 中的上一版逐页比较。
4. 检测到新增、修改或删除时，更新快照、变更报告和日志。
5. GitHub Actions 仅在检测到变化时创建提交并推送到 `docs` 分支。

## 目录结构

```text
yunhu-official-api-monitor/
├── .gitignore
├── CHANGELOG.md
├── README.md
├── sync_docs.py
├── changes/             # 每次更新的 diff 报告
├── meta/
│   ├── commit-message.txt
│   ├── llms.txt
│   └── state.json
├── snapshots/           # 官方 API 文档快照
└── tests/
    └── test_sync_docs.py
```

## 本地运行

```bash
python yunhu-official-api-monitor/sync_docs.py --dry-run
python yunhu-official-api-monitor/sync_docs.py
python -m unittest discover -s yunhu-official-api-monitor/tests -v
```

`--dry-run` 只输出变更，不写文件。正常运行时如果内容没有变化，脚本也会直接退出，不会产生提交。

## 调度

定时工作流位于默认分支 `main` 的
`.github/workflows/sync-yunhu-official-api.yml`。GitHub 只会自动执行默认分支上的
`schedule` 工作流，因此任务在 `main` 触发后会检出 `docs` 分支，并在该分支运行本目录的脚本。

默认时间为每天 UTC 01:17，即北京时间 09:17。也可以在 Actions 页面手动运行，并选择是否忽略哈希缓存。
