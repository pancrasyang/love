# V5.0 旅行足迹验收与回滚

基线为生产部署 `dpl_GtWMFwUYwp6eArcYzbH5qpgpcCAc`，对应 `main` 提交 `645df7a`。Vercel Functions 配置东京 `hnd1`，照片继续使用现有私有 `love-photos` 桶。旅行入口为 `/travel`，沿用现有双账号会话和首页视觉样式。

## 地图及数据来源

- 地图使用 ECharts 6.1.0 的 Geo 组件和 Canvas 渲染器。Vercel 构建将组件、许可证、NOTICE 和 GeoJSON 一并输出为同源静态资源。首页只有导航入口。底图随旅行页加载，坐标库随首次搜索加载。运行时地图 API 请求数为零。
- 底图取自 Natural Earth 5.1.2 的 1:110m 物理陆地数据，源文件 SHA-256 为 `9e0729ee253ca7d7a5c4ae9395fb1902264c5377c52e224d13dd85010e2835d9`。许可为公有领域。导入保留原始几何，仅更换内部图层名称。地图采用浅色陆地轮廓和城市点，不显示行政边界、主权色块或地图国名。[陆地图层](https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/) · [使用条款](https://www.naturalearthdata.com/about/terms-of-use/) · [固定版本源文件](https://github.com/nvkelso/natural-earth-vector/blob/v5.1.2/geojson/ne_110m_land.geojson)
- 坐标库派生自 GeoNames 的 `cities15000` 和 `admin1CodesASCII`，分别记录 SHA-256 `5603948370fac70d775f116301f5eae1d83c1e67ad4b43e98db77b7e2a55d2bb` 和 `2e4867f5397acb056ea26377601b57af37cb4c81399770225018e9e439e91ad3`。共收录 7,062 个地点，保留 WGS84 经纬度、行政区及可用的中英文名和别名。导入脚本筛选主要城市、整理名称并将坐标保留五位小数。页面提供来源和 CC BY 4.0 标识。[GeoNames 数据说明](https://download.geonames.org/export/dump/readme.txt) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- 本次验收范围为现有登录后私有页面。开放给公众前，应根据最终展示范围和样式核对地图表示规则及审图适用性。当前示意底图未取得审图号。[地图管理条例](https://xzfg.moj.gov.cn/front/law/detail?LawID=421) · [公开地图内容表示规范](https://www.fmprc.gov.cn/web/wjb_673085/zzjg_673183/bjhysws_674671/bhflfg/dtdmxgfl/202303/P020230313585504979937.pdf)

## 数据及权限

- `travel_cities`、`travel_albums`、`travel_photos` 分别存放城市、日期分组和照片。城市目录 ID、规范化城市名称以及日期分组的唯一约束由数据库强制执行。无日期的照片共用一个分组。历史地点记录保留原有归属。
- 两位站点成员均可浏览、增加城市和上传。内容由各自作者管理。删除包含对方内容的城市或日期分组会被拒绝。删除带照片的记录时显示受影响的照片数量并要求确认。
- 照片路径由数据库按作者、照片 ID 和格式生成。批量上传同时运行两个文件任务，按作者、相册和 SHA-256 指纹复用记录。异常时在「存储与上传记录」继续归档或清理。删除先标记状态，再删除原图与缩略图，最后移除记录。缩略图生成复用 V4.1 的租约、重试与缓存机制。
- 旅行相册分页每次 36 张。地图和城市卡片只请求可用封面缩略图。原图继续使用同源整图代理。存储用量按实际对象大小统计日常与旅行原图、缩略图和其他文件。照片桶现有用量达到 800 MB 时提示，Supabase 的计费统计可在项目后台查看。[Free 套餐](https://supabase.com/pricing)

## 验收结果

| 环境 | 核验项目 | 结果 |
| --- | --- | --- |
| 本地自动化 | `npm test`、`npm run check`、`node scripts/build.mjs` | 97 项测试通过，静态构建与原有信件校验通过 |
| 隔离 Supabase `ndyinydnpzpriwelaggp` | 迁移使用现有私有桶及 V4.1 策略，合成 1,000 张照片覆盖多日期分组 | 28 页覆盖 1,000 个唯一 ID，统计与实际记录一致。合成样本已回滚 |
| 隔离 Supabase | 伴侣读取、缺失会话拒绝、匿名表权限、对象大小、原有记录 | 权限断言通过，原图 100 字节、缩略图 20 字节的合成用量正确，2 条隔离日常记录仍可读 |
| 隔离 Supabase | 安全顾问 | 无旅行模块相关告警 |
| Chromium 合成 API，1360 × 920 | 地图缩放、拖动、聚合和复位，相册定位及分页，搜索去重，两张上传及故障补偿，封面和退出 | 通过。注入一次归档错误后单独重试，两张最终归档，仅上传两次原图 |
| Chromium 合成 API，390 × 844 | 移动布局、触摸打开照片和左右滑动 | 通过，无水平溢出 |
| Chromium 合成 API | 首页资源隔离和缓存暖刷新 | 首页无旅行资源请求。旅行页暖刷新发出 1 次批量元数据请求，0 次照片正文请求 |

浏览器测试使用隔离演示数据验证了交互和请求序列。隔离真实 Storage 的登录后上传、删除和真机网络耗时仍需在配置好测试凭据的 Vercel 预览中验收。以上为当时的预发布测试记录。V5.0 后续已通过 [PR #13](https://github.com/pancrasyang/love/pull/13) 合并并发布，生产提交为 `dc6dd87`。后续版本请查阅 [V5.1 说明](v51-release.md)。

## 预览与发布

1. 给开发分支的 Vercel Preview 配置隔离 Supabase `ndyinydnpzpriwelaggp` 的身份设置、私有照片密钥及 `LOVE_STORAGE_PREVIEW_WRITES=isolated`。使用现有隔离项目和私有 `love-photos` 桶。本次旅行 SQL 已在隔离项目应用。[迁移脚本](../supabase/proposals/travel-v5.sql)
2. 用隔离账号验收两端：添加和去重、批量上传、首次预览、后台 WebP、重新加载缓存、移动或删除照片。确认对方只能读取，直接 Storage 地址、非成员和已退出会话都无法下载。检查每日照片仍按 V4.1 读取，并核对执行区域 `hnd1`。
3. 获得发布确认后，保存当前生产部署与数据库备份，确认生产项目 `oemwxlvdpowjxhipcqil` 的 V4.1 策略和私有桶，再应用旅行 SQL 并部署经审核的 PR 提交。核对正式域名、两位账号、日常照片和旅行页。任何生产测试数据需单独获得授权。

## 生产回滚

将正式域名回滚到东京 V4.1 部署 `dpl_GtWMFwUYwp6eArcYzbH5qpgpcCAc`，然后复测登录、日常历史照片、原图、缩略图和退出权限。数据库迁移新增独立旅行表，并保留日常及历史地点的原 Storage 策略分支。回滚应用时保留旅行表和照片，便于修复后恢复。已有美国东部 V4 仍作为 V4.1 发布记录中的备用回滚方案。[V4.1 生产部署](https://vercel.com/pengpengkk-s-projects1/love/GtWMFwUYwp6eArcYzbH5qpgpcCAc) · [V4.1 回滚说明](photo-v41-release.md)
