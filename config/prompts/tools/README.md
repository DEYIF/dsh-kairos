# Kairos 工具说明覆盖

每个工具可以有两个文件：

- `<tool>.md`：替换工具的主 description（模型看到的“什么时候用这个工具”）。
- `<tool>.json`：覆盖已知的顶层参数 description，例如 `{ "dueAt": "新的说明" }`。

缺文件、空文件、无效 JSON 都会回退到代码内置说明。参数名、类型、枚举仍由代码 schema 决定，不能在 JSON 里新增参数；这里只影响模型判断，不是权限边界。

支持的覆盖文件：

- kairos_fact_record.md / .json
- kairos_fact_list.md / .json
- kairos_fact_cancel.md / .json
- kairos_fact_update.md / .json
- kairos_event_upsert.md / .json
- kairos_event_list.md / .json
- kairos_unit_rebuild.md / .json
- kairos_unit_cancel.md / .json
- kairos_device_say.md / .json
- kairos_device_sense.md / .json
- kairos_device_observe.md / .json
- kairos_device_listen.md / .json
- kairos_observation_list.md / .json
- kairos_observation_get.md / .json
