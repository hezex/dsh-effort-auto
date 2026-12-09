# dsh-effort-auto

为 DeepSeek Harness 中第三方 `llm-pi-ai` Provider 的模型补齐**推理等级**（推理强度）。
插件完成一次对齐后，原生模型菜单会为这些模型显示“推理等级”一行（与 DeepSeek
自家模型相同），请求会带上用户选中的档位。

插件不新增页面或按钮。它通过设置服务把 `reasoningEfforts` 写进现有的
`llm-pi-ai` Provider 配置——这正是适配器和模型菜单已经读取的字段。

## 安装

从 GitHub 安装：

```powershell
npx --yes -p @deepseek-ai/dsh dsh plugin --profile web add github:hezex/dsh-effort-auto
```

profile 名称不是 `web` 时替换即可。本地源码目录可通过 **插件 → 添加插件**
选择包目录安装。

## 档位如何确定

对 `llm-pi-ai.providers.*.models` 中的每个手工模型：

1. **手工文件（权威）。** 在 `~/.dsh/effort-levels.json` 中显式点名的模型完全
   按文件执行，即使之前已经写入过 `reasoningEfforts`。Provider 配置里显式的
   `reasoningEfforts: false` 仍然优先。
2. **官方模型目录。** models.dev、其次 OpenRouter 提供该模型公开的推理档位；
   结果缓存在本地，见 [自动模型目录](#自动模型目录)。
3. **适配器元数据。** 目录不认识该模型时，复制同一 Provider 下最接近的同族模型
   档位（`claude-fable-5-1` → `claude-fable-5-2`、`gpt-6-astra` →
   `gpt-6.2-astra`）。在 Anthropic Messages 路由上，如果同族模型提供
   `xhigh`/`max`，还会写入 `compat.forceAdaptiveThinking: true`。
4. **模型系列默认值。** 没有同族模型时：Claude → low/medium/high；GPT-6 →
   low/medium/high/xhigh/max；GPT-5 与 o 系列 → minimal/low/medium/high；
   Gemini → minimal/low/medium/high；DeepSeek → low/high/max。
5. **`"*"` 兜底。** 手工文件里的 Provider 级 `"*"` 只补齐仍没有档位的模型，
   不会覆盖已有声明。

已经公开档位、且没有被手工文件点名的模型不会被改动。目录明确标记为非推理的
模型不会出现推理行。无法推断的模型不会出现推理等级行，直到手工文件指定。

## 配置

插件行由 bundle patch 插入。所有选项都可省略：

```yaml
- id: effort-auto
  name: dsh-effort-auto
  config:
    autoFetch: true        # 官方目录抓取 + 本地缓存
    cacheTtlHours: 24      # 缓存过期后在后台刷新
    fetchTimeoutMs: 10000  # 每个目录源的超时
    autoDetect: true       # 同族模型档位
    inferFamilies: true    # 模型系列默认值
    autoCompat: true       # Claude 同族模型的自适应思考兼容开关
    write: true            # false = 只在状态文件中记录计划，不写入
    levelsFile: 'C:\Users\you\.dsh\effort-levels.json'
    statusFile: 'C:\Users\you\.dsh\effort-levels-status.json'
    cacheFile: 'C:\Users\you\.dsh\effort-levels-cache.json'
```

`levelsFile` 默认是 `<DSH 主目录>/effort-levels.json`，`statusFile` 默认是
`<DSH 主目录>/effort-levels-status.json`，`cacheFile` 默认是
`<DSH 主目录>/effort-levels-cache.json`。要改路径就编辑 profile 的
`cordis.patch.yml` 中这一行。只改某一项、其余沿用 bundle 默认值时，在 profile
patch 里加一行同名覆盖：

```yaml
- id: effort-auto
  config:
    write: false
```

补齐的档位在运行中的应用里直接生效，无需重启。

## 自动模型目录

`autoFetch` 默认开启，插件会读取：

- [models.dev/api.json](https://models.dev/api.json) — `reasoning_options` 的
  effort 档位，覆盖数千个 Provider/模型条目；
- [OpenRouter 模型列表](https://openrouter.ai/api/v1/models) —
  `reasoning.supported_efforts`，作为第二来源。

解析后的目录缓存在 `cacheFile`，之后启动不需要网络。缓存超过
`cacheTtlHours` 时先使用旧缓存并在后台刷新；刷新失败时保留旧缓存，错误写入
状态文件的 `catalog` 字段。设为 `autoFetch: false` 可完全离线，此时忽略缓存。

同一模型 id 下，具体 Provider 的目录条目优先于其他 Provider 条目，因此通过
`openai/gpt-6.2-astra` 之类的网关路由也能拿到模型真实档位。插件不会发送任何
API 密钥或请求内容。

## 手工档位文件

JSON 格式，按 Provider 和模型 id 分组。档位声明可以是一个档位 id 数组，也可以
是“档位 → 实际发送值”的对象：

```json
{
  "anthropic": {
    "claude-fable-5-2": ["low", "medium", "high", "max"],
    "some-haiku": { "levels": { "low": "low", "high": "high" } }
  },
  "my-gateway": {
    "gpt-5.6-terra": {
      "levels": { "low": "low", "medium": "medium", "high": "high" },
      "compat": { "forceAdaptiveThinking": true }
    },
    "*": ["low", "medium", "high"]
  }
}
```

- 可用档位：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。
- `off` 的值必须是 `null`；其他档位的值必须是非空字符串。
- `"*"` 设置该 Provider 所有模型的兜底档位。
- `"compat"` 会作为模型的 `compat` 写入；`"compat": false` 表示该模型不追加
  自适应思考兼容开关。
- 也接受 `{ "providers": { ... } }` 包一层的写法。
- 文件改动后插件会自动重新读取，无需重启。
- 文件中显式点名的模型具有权威性：即使模型已经由之前的运行写入
  `reasoningEfforts`，也会按文件更新（Provider 配置里显式的
  `reasoningEfforts: false` 仍然优先）。`"*"` 兜底只用于还没有档位的模型。
- 文件存在但无法读取或解析时，插件不会写入任何内容，并把错误记录到状态文件。
  修好文件后下一次运行会继续；不会静默回退到自动推断。

对自适应思考的 Claude 模型，插件提供 `low`、`medium`、`high`、`xhigh`、`max`；
不提供 `Off` 和 `Minimal`，因为这些档位对应“省略思考字段”或会被端点拒绝的值。

档位最终写入 profile 配置中的
`llm-pi-ai.providers.<provider>.models[].reasoningEfforts`。之后原生
**设置 → 模型**页面会显示同一字段，后续修改在页面里完成即可。

## 验证与排查

- 打开模型菜单（或 **/model**）。补齐后的模型会显示“推理等级”及档位；选择后
  发送一次请求即可验证。
- 查看 `<DSH 主目录>/effort-levels-status.json` 了解上次运行：`applied` 是本次
  写入的模型及来源，`lastApplied` 是最近一次成功写入（跨多次运行保留），
  `advertised` 是适配器当前公开的档位，`errors` 是失败原因。
- 如果 Provider 对某个档位返回 HTTP 400，在 **设置 → 模型** 中删掉该档位，或修正
  手工文件。插件只声明菜单可以提供的档位，是否接受由 Provider 决定。
- 撤销单个模型：在 **设置 → 模型** 中清空它的推理等级。彻底停止补齐：把
  `write` 设为 `false`（插件仍加载，但不再写入）。

## 限制

- 只处理带手工 `models` 列表的 `llm-pi-ai` 路由；直接提供整个已安装目录的路由
  本来就由 pi-ai 提供档位。
- 自动同族匹配只在同一 Provider 内进行；只声明了一个未知模型的 Provider 依赖
  系列默认值或手工文件。
- Provider 的 `/models` 接口不会报告推理档位，因此插件无法从端点自动发现档位。
- 在 Anthropic Messages 路由上，如果 Claude 同族模型提供了 `xhigh`/`max`，插件
  会同时写入 `compat.forceAdaptiveThinking: true`。如果网关不接受自适应思考，
  在插件行设置 `autoCompat: false` 关闭该行为；手工文件也可为单个模型写
  `"compat": false`。推断出的档位只是尽力而为：网关拒绝某个档位时返回 HTTP 400，
  请在设置 → 模型或手工文件中调整。
