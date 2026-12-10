# Kairos Prompt 双层架构说明

本目录（`config/prompts/`）集中存放**研发态可热更新的基础 Prompt（相当于系统超参数）**；所有文件在每次请求或轮询时热加载，修改后立即对下一次调用生效，无需重新编译。

## Layer 1：基础 Prompt / 超参数（本目录 `config/prompts/*.md`）
- `inbox.md`：飞书收件箱批量整理 Event/Unit 的提示词
- `unit.md`：Event 变更后整单元重审提示词
- `ticket.md`：Worker 交付型任务（`delivery=ticket`）提示词
- `perception-image.md` / `perception-multi-image.md`：视觉 VLM 单帧/多帧客观描述基础提示词
- `voice-front.md`：ESP32 全双工语音前台（Omni Realtime）系统提示词，运行时与 `Playbook[action]` 叠加
- `proactive-router.md`：MemoProAgent 门控唤醒 DSH Router 时的候选仲裁模板
- `memo-extract.md`：MemoProAgent 长期记忆抽取器系统提示词（保留 `EXTRACT_MEMORY_JSON:` 前缀）
- `memo-gate.md`：MemoProAgent 介入判断门控（Gate）基础提示词（保留 `GATE_DECISION_JSON:` 前缀）
- `rsi-curator.md`：RSI 策展器（ACE Curator + SCOPE Synthesizer）元提示词（保留 `CURATOR_PATCH_JSON:` 前缀）
- `tools/*.md` / `tools/*.json`：注册给 Router 的 `kairos_*` 工具说明覆盖

## Layer 2：用户态 RSI 在线演进 Playbook（运行时独立目录）
- 真实用户个人偏好（`gate` / `agenda` / `arbitration` / `action` 4 槽位）保存在 `<dataDir>/memo-rsi/playbook/history.json`。
- 该文件支持版本化、冲突消解与一键回滚，运行时叠加在 Layer 1 之上，不会污染仓库 Git 状态。
