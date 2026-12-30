# Memo-RSI 提示词部署

随 Kairos 仓库运行时，服务从项目的 `config/prompts/` 读取 `memo-extract.md`、`memo-gate.md` 和 `rsi-curator.md`。这三份文件分别控制记忆抽取、介入判断和策略更新。每次调用时重新读取，修改后无需重启。

单独打包服务时，把这三个文件复制到与 `config.py` 同级的 `prompts/` 子目录，或将 `MEMO_RSI_PROMPTS_DIR` 指向包含这三个文件的目录。路径按服务文件所在位置解析，与启动工作目录无关。

如果设置了 `MEMO_RSI_PROMPTS_DIR`，可只覆盖其中一部分。某个覆盖文件缺失、为空或无法按 UTF-8 读取时，服务会按文件名依次尝试项目默认目录和服务目录内的 `prompts/`。没有有效模板时，对应调用会报告缺失的文件名。
