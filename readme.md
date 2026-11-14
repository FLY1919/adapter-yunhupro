# koishi-plugin-adapter-yunhupro 文档

## 本地开发

```bash
git clone https://github.com/FLY1919/adapter-yunhupro.git
cd adapter-yunhupro
git checkout docs
yarn install
yarn dev
yarn build
```

## 文档结构

- `/docs` - 文档源文件
- `/docs/.vitepress` - VitePress 配置
- `/docs/markdown` - 各个文档页面
- `/yunhu-official-api-monitor` - 云湖官方 API 文档每日监控、快照与变更报告

## 官方 API 文档监控

仓库通过 `main` 分支的
`.github/workflows/sync-yunhu-official-api.yml` 每天检查一次云湖官方 API 文档。
工作流检出 `docs` 分支，在 `yunhu-official-api-monitor/` 中完成抓取和比较；检测到更新时，
自动提交并推送到 `docs` 分支。
