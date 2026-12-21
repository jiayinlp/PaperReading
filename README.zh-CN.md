# PaperReading

[English](README.md) · 简体中文

PaperReading 是运行在本机的个人论文库，支持从链接收录 PDF、划线批注、论文对话和相关工作调研。PDF、卡片、总结和会话默认保存在项目下的 `.paperreading/` 中。

## 启动

在项目目录运行以下命令。启动后打开 [本地论文库](http://127.0.0.1:4317/)。

```sh
npm ci --omit=optional
npm start
```

- 需要 Node.js 22.13 或更新版本。
- macOS 优先用 PDFKit 提取文字，需要 Xcode Command Line Tools。可用 `xcode-select --install` 安装。其他系统或无法使用 PDFKit 时，用 Poppler 的 `pdftotext` 和 `pdfinfo`。

## 界面语言

PaperReading 首次打开时根据浏览器语言选择界面。可在侧栏底部切换 **English** 或 **简体中文**，应用会记住你的选择。新提交的总结和归纳使用提交时的语言，定时调研使用保存定时时的语言。已有的论文原文和模型结果仍可原样阅读。

## 配置模型

把 `.env.example` 复制为 `.env`，用 `PAPERREADING_PROVIDER` 选择模型来源，然后重启服务。总结、归纳和对话可以分别在界面中选择该来源提供的模型。

| 来源 | 配置 |
| --- | --- |
| `codex`（默认） | 使用 ChatGPT 桌面自带的 Codex CLI，或从 `PATH` 查找 `codex`。可用 `CODEX_BIN` 指定路径。先运行 `codex login`。模型、思考强度和 Fast 从 Codex App Server 同步。 |
| `claude` | 安装支持 `--safe-mode` 的 Claude Code CLI 并运行 `claude auth login`。可用 `CLAUDE_BIN` 指定路径，`PAPERREADING_MODELS` 可填 `sonnet,opus` 或模型完整编号。默认模型为 `sonnet`。 |
| `openai` | 使用 OpenAI 或兼容 Chat Completions 的服务。设置 `PAPERREADING_MODELS`，按需要填写 `PAPERREADING_API_BASE_URL` 和 `PAPERREADING_API_KEY`。默认地址为 `https://api.openai.com/v1`。 |
| `anthropic` | 使用 Claude Messages API。设置 `PAPERREADING_MODELS` 和密钥。默认地址为 `https://api.anthropic.com/v1`。 |

API 地址填到 `/v1` 或服务提供的对应前缀。官方地址也接受环境中的 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY`。使用本地兼容服务时，可以填写它的地址和模型编号，密钥按该服务的要求配置。

```dotenv
PAPERREADING_PROVIDER=openai
PAPERREADING_API_BASE_URL=http://127.0.0.1:11434/v1
PAPERREADING_MODELS=your-local-model
```

`PAPERREADING_MODELS` 接受逗号分隔的模型编号。要设置显示名、思考强度或 Fast，可改用 JSON 数组。第一个模型是默认模型。为服务实际支持的模型配置对应档位。

```dotenv
PAPERREADING_MODELS='[{"id":"your-model-id","name":"我的模型","efforts":["low","medium","high"],"defaultEffort":"medium","fastTier":"priority"}]'
```

Fast 可用于 Codex 同步到的支持模型。其他来源可为支持 Fast 的模型设置 `"fastTier":"fast"`，OpenAI 兼容 API 也可以使用 `"fastTier":"priority"`。实际档位由所选模型和账户支持情况决定。总结和对话会把所需的论文文字和问题发送给所选模型来源。

[Codex App Server](https://developers.openai.com/codex/app-server/) · [Claude Code CLI](https://code.claude.com/docs/en/cli-reference) · [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) · [Claude Messages](https://platform.claude.com/docs/en/api/messages) · [Claude Fast](https://code.claude.com/docs/en/fast-mode)

## 使用

1. 点击 **收录论文**，粘贴 ACL Anthology、PMLR、ICLR、COLM、NeurIPS、OpenReview、arXiv、期刊出版页、DOI 或公开 PDF 直链。每行可以贴一条。应用会下载可公开获取的 PDF，也可按标题和作者寻找公开预印本。已知来源或相同 PDF 会复用原条目。新来源的 PDF 内容不同但标题相同，会独立收录并提示核对。作者与单位尽量从出版元数据和 PDF 首页提取，缺项可在论文卡片中补录。
2. 从侧栏创建目录和子目录。勾选论文即可批量复制或移动。复制后的目录条目共用 PDF、卡片、总结和论文会话。从具体目录移动会改变当前目录的归档，从 **全部论文** 移动会替换该论文的目录归档。
3. 用 **今日**、**本周**、**本月** 或 **选日期** 查看收录记录。周从周一开始，默认时区是 `Asia/Shanghai`。
4. 从论文卡片或批量选择栏发起总结生成，可以选择模型、思考强度和 Fast。等待生成时，可以用 **队列速度** 在标准与 Fast 之间切换。已总结的论文直接复用缓存。单篇的 **重新生成** 需要明确确认，成功后才替换当前总结。
5. 阅读 PDF 时打开 **论文对话**。可以新建、切换、重载、重命名会话，或从一条已完成回复创建分支。发送时可独立选择对话模型、思考强度和 Fast。对话历史与总结均会保存，重新打开时可以查看。
6. 在 **PDF 原文** 中选中文字，用选区工具条添加划线、保存批注，或引用到右侧对话。可连续添加多处选区，每条引用分别附批注，再一起发送。引用页码可返回原文选区，已有划线和批注从阅读工具栏打开。
7. 在论文列表右上角打开 **卡片浏览**，沿用当前目录和筛选，每次看一篇。已有总结时默认展示科学问题和解决思路，也可以切换到原文摘要。可以左滑选 **不喜欢**、右滑选 **喜欢**，或用卡片下方的按钮。跳过的论文可以在本轮重看。**喜欢** 和 **不喜欢** 列表支持改选和取消选择。
8. 在侧栏打开 **总结看板**，查看已提交、排队、运行、完成和失败的任务。可以重试失败任务，或为已完成的任务填写评语后重跑。每次提交保留一条尝试记录。成功后更新卡片或归纳中的当前结果。
9. 在论文列表选中 2 至 80 篇，点击 **归纳选中论文**，填写想比较的问题。默认的 **摘要初筛** 只发送标题和摘要，按相关性给出建议与理由。长摘要会标出节选，缺摘要的论文留给你判断。**快速归纳** 可以直接用摘要和已有总结生成草稿，二者都缺失时取前两个有文字的 PDF 页。
   - 在初筛名单中勾选至少两篇有 PDF 文本的论文，点击 **配置精读**。可以单独设置模型、思考强度和 Fast。确认前不会精读。未选论文仍保留在库里。
   - 初筛调用一次模型。精读对每篇未缓存的论文调用一次，再调用一次生成综述。每篇最多读取约 36,000 个字符，长文优先选取与问题、方法、实验和局限相关的段落。相同论文、重点和语言的精读笔记会复用，重试也会保留已完成的笔记。重新运行综述会使用已有笔记。
   - 点击精读归纳中的引用编号查看原句和页码，再点页码打开 PDF。程序会检查引用编号，并在对应页的提取文本中查找原句。请结合上下文判断结论是否成立。旧稿缺少有效引用时仍可阅读，复制功能会停用。
10. 从侧栏打开 **每日调研**，在 **今日配置** 选择总结模型、思考强度和生成速度，可填写主题和收录上限，完成后点 **启动调研**。PaperReading 从 OpenAlex 和 arXiv 检索公开论文，参考喜欢、不喜欢和库里的主题排序，按标题与 DOI、arXiv 编号去重。新论文归入 **每日调研** 目录并自动总结。点 **调研记录** 中的日期可回看当次配置、收录结果和总结状态，也可恢复暂停或失败的调研。

单篇总结、批量归纳和论文对话默认共享两个生成名额。有空位时优先处理排队的对话。模型服务报告过载或限流后，队列延后启动并以单路继续，直到应用重启。扫描件可以补录摘要，或换成已 OCR 的 PDF 来提供文字资料。

## 每日定时调研

在 **每日调研 → 每日定时 → 配置定时** 设置启动时间、主题、收录上限，以及总结模型、思考强度和速度，点击 **保存并开启**。时间按论文库时区解释，从下一个设定时刻起生效。可以随时编辑或暂停。

任务由 PaperReading 服务触发，浏览器可以关闭。如果服务在设定时间离线，当天恢复运行后会补跑。手动和定时共用每天一次的调研记录。如果当天已经提交过，下一次定时调研顺延到次日。运行中的调研可以从记录查看，换用模型来源后可以编辑保存的定时配置。

## 本地配置

| 环境变量 | 用途 |
| --- | --- |
| `PAPERREADING_PORT` | 本机 HTTP 端口，默认 `4317` |
| `PAPERREADING_DATA` | 数据目录，默认项目下的 `.paperreading/` |
| `PAPERREADING_TIMEZONE` | 收录日期统计时区，默认 `Asia/Shanghai` |
| `PAPERREADING_GENERATION_CONCURRENCY` | 总结和对话共用的并发上限，默认 `2`，设为 `1` 时串行 |
| `OPENALEX_API_KEY` | 可选，用于提高 OpenAlex 检索额度。 [OpenAlex 认证文档](https://help.openalex.org/api/authentication/) |

备份时先退出应用，再备份数据目录。应用库保存已完成的对话和结果。Codex 原生线程可用时会继续使用，API 和 Claude Code 会从本地缓存加载最近对话。切换来源后，可在当前模型下继续已保存的会话。需要重试原设置的排队任务时，可以切回原模型来源。

## 开发与许可

`npm test` 使用临时论文库和模拟模型测试导入、队列、缓存、会话分支和调研。源码采用 [MIT 许可](LICENSE)。发布时使用源码及 `.env.example`，真实密钥放在本机 `.env`，个人论文和缓存留在数据目录。
