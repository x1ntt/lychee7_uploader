# pychee7

基于 [x1ntt/pychee6](https://github.com/x1ntt/pychee6) 的 fc960f4 版本迁移到 Lychee 7。需要 Python 3.13 或更新版本。建议使用独立虚拟环境，安装包同时提供 pychee6 模块，避免与旧版同时安装。

## PowerShell 快速开始

```powershell
python -m pip install .
$env:LYCHEE_HOST = "http://127.0.0.1:8000/"
$env:LYCHEE_TOKEN = Read-Host "Lychee API token"
python -m pychee7.cli -h
python -m pychee6.cli ls
```

两个入口使用同一份代码。全局选项放在子命令前。可用 -H / --host、-t / --token，或 -u / --user 和 -p / --passwd。账号环境变量为 LYCHEE_USERNAME 和 LYCHEE_PASSWORD。-m / --max_thread 控制并发数，默认 5。-v / --verbose 输出调试信息。

## 命令

|命令|别名|参数和用途|
|---|---|---|
|list|ls|[相册]，列出相册和照片|
|list_album|la|[相册]，仅列出子相册|
|create_album|c_a|父相册 新名称|
|delete_album|del_a|相册，直接删除，包含子相册|
|conv|c_v|相册，路径与 ID 互转|
|upload_photo|u_p|相册 文件，根目录表示未分类|
|upload_album|u_a|父相册 本地目录 [--skip_exist_photo]，保留目录名并递归上传，可按照片标题跳过同名文件|
|download_album|d_a|相册 保存目录，下载根目录会创建 lychee_root|
|reg_context||注册文件右键菜单，需配置持久环境变量供菜单调用|
|unreg_context||移除右键菜单|

相册可以是 ID 或 / 开头的完整路径。根目录为 /。ID 以减号开头时使用 ls -- -xxxx。重名路径请改用 ID。

```powershell
python -m pychee7.cli c_a / 旅行
python -m pychee7.cli u_p /旅行 .\photo.jpg
python -m pychee7.cli -m 4 u_a /旅行 .\杭州 --skip_exist_photo
python -m pychee7.cli d_a /旅行 .\backup
python -m pychee7.cli conv /旅行/杭州
```

## Python

```python
import os
from pychee7 import LycheeClient

client = LycheeClient(os.environ["LYCHEE_HOST"])
client.login_by_token(os.environ["LYCHEE_TOKEN"])
print(client.get_albums())
client.download_album("/旅行", "backup")
client.wait_tasks()
client.threadpool_shutdown()
```

客户端保留用户查询、搜索、相册树、相册及照片管理等方法。get_album 合并详情和所有分页。star_photo 对应新版 highlight。copy_photo 将同一张照片加入目标相册。move_photo 和 delete_photo 可传 from_id 指定来源相册 ID 或路径，省略时扫描可用相册，遇到多来源会停止。删除指定相册中的照片可能仍保留其他相册中的关联。

可选元数据工具使用 python -m pip install ".[metadata]" 安装依赖，再执行 python -m pychee7.rm_title_des 输入路径 输出目录。输出目录为 - 时会直接修改原文件。

运行 python -m unittest 执行离线测试。
