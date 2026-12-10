# Aliyun ECS CDT Keeper

一个只运行定时任务的 Cloudflare Worker：读取阿里云 CDT 当前周期公网出流量和指定 ECS 的状态，在低于阈值时启动已停止实例，在达到阈值时停止运行中的实例。适合希望用 Cloudflare Cron Trigger 代替另一台 Linux 主机和 crontab 的用户。

> 本项目管理阿里云 ECS，不在 Cloudflare 上运行代理服务。它不能阻止阿里云回收抢占式实例，也不能保证阿里云 API 或流量统计及时、可用。

## 功能与安全默认值

- 每 5 分钟运行一次，Cron 时间按 UTC 计算。
- 查询 CDT 账号级公网累计流量，并按中国内地 / 非中国内地额度分区统计。
- 查询用户指定的单台 ECS；默认只记录“应启动 / 应停止”的决策，不执行启停。
- 配置 ACTIONS_ENABLED=true 后才会调用 StartInstance 或 StopInstance。
- 停止模式默认 StopCharging，且 ForceStop=false，避免强制断电。
- 只有定时触发器会运行保活逻辑；HTTP 请求一律返回 404，没有公开的手动启停接口。
- API 查询失败、返回结构异常或实例状态未知时不执行实例操作。
- AccessKey 通过 Cloudflare Secrets 注入，日志不会打印 Secret 或完整 API 响应。

## 一键部署

发布到 GitHub 后，把下面按钮链接里的 OWNER 替换成仓库所有者，把 REPO 替换成仓库名：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/OWNER/aliyun-cdt-keeper)

部署入口会把公开 GitHub 仓库导入到你的 Cloudflare 账号。部署后先按下方步骤设置变量和 Secrets。这个仓库没有可供任何人共用的阿里云凭证；每位部署者都必须使用自己的 RAM AccessKey。

也可以在本地部署：

~~~sh
npm install
npx wrangler deploy
~~~

## 1. 准备阿里云 RAM AccessKey

创建专用 RAM 用户并生成 AccessKey。不要使用阿里云主账号 AccessKey。

建议使用自定义策略，至少授权：

~~~json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "ecs:DescribeInstances",
        "ecs:StartInstance",
        "ecs:StopInstance"
      ],
      "Resource": "acs:ecs:REGION:ACCOUNT_ID:instance/INSTANCE_ID"
    },
    {
      "Effect": "Allow",
      "Action": "cdt:ListCdtInternetTraffic",
      "Resource": "*"
    }
  ]
}
~~~

把 REGION、ACCOUNT_ID、INSTANCE_ID 换成自己的值。CDT 查询是账号级查询，通常需要 Resource 为 *；ECS 操作尽量限定到一台实例。若阿里云控制台提示缺少额外依赖权限，只补充报错所需的只读权限，不要直接改用主账号密钥。

## 2. 配置 Worker

在 Cloudflare 控制台打开刚部署的 Worker：

1. 进入 **Settings → Variables and Secrets**。
2. 添加以下两项，类型选择 **Secret**，不能选明文 Variable：
   - ALIYUN_ACCESS_KEY_ID
   - ALIYUN_ACCESS_KEY_SECRET
3. 添加或修改普通变量：
   - ALIYUN_REGION_ID：ECS 地域 ID，例如日本东京为 ap-northeast-1，香港为 cn-hongkong。
   - ALIYUN_ECS_INSTANCE_ID：要管理的单台实例 ID。
   - CDT_TRAFFIC_SCOPE：auto、mainland、overseas 或 all。
   - CDT_TRAFFIC_THRESHOLD_GB：AUTO 或正数。
   - ACTIONS_ENABLED：首次部署保持 false。
   - ECS_STOPPED_MODE：StopCharging 或 KeepCharging。
4. 保存并部署变量。

仓库默认 region 是 ap-northeast-1，实例 ID 是 CHANGE_ME，动作开关关闭。必须先填好地域和实例 ID。

### 流量分区与阈值

CDT 免费公网出流量额度按账号和地域范围累计，不是每台 ECS 各有一份。当前阿里云文档说明额度通常为中国内地 20 GB/月、非中国内地 200 GB/月，且需满足相应的计费与产品条件。账户中其他 ECS、EIP、共享带宽等资源也可能消耗同一分区的额度。

- auto：根据地域推断。cn- 开头且不是 cn-hongkong 的地域按 mainland，其余按 overseas。
- mainland：只合计中国内地地域流量。
- overseas：只合计非中国内地地域流量。
- all：合计 API 返回的所有流量。若账号同时使用内地和海外资源，不建议用 all 作为额度保护口径。
- AUTO：mainland 使用 18 GB，overseas 使用 180 GB。阈值低于常见 20 / 200 GB额度，为统计延迟和其他资源留出余量。也可填写自定义正数。

CDT 统计可能延迟。高速或突发流量可能在控制器看到用量前越过阈值；设置 180 GB 不是费用封顶保证。第一次使用前请在 CDT 控制台核对账号当前周期用量，并按自己的账单风险把阈值设得更低。

## 3. 先观察，再开启启停

1. 确保 ACTIONS_ENABLED=false。
2. 在 Cloudflare Worker 的 **Observability → Logs** 查看至少数次 Cron 执行。
3. 核对日志中的地域、实例 ID、流量分区、流量值、阈值、实例状态和期望状态。
4. 在阿里云控制台独立核对 CDT 用量和 ECS 状态。
5. 只有决策符合预期后，才将 ACTIONS_ENABLED 改为 true 并部署。

保持 false 时，Worker 只输出 dry-run 决策，不会启动或停止 ECS。设为 true 后：

- 用量低于阈值、实例为 Stopped：发送启动请求。
- 用量达到或高于阈值、实例为 Running：发送停止请求。
- 实例已经在目标状态：不操作。
- Starting、Stopping 或其他状态：不操作，下一轮再检查。

因此，实例若被你手动停止且用量仍低于阈值，开启动作后下一轮会自动启动。要永久停用自动启停，先把 ACTIONS_ENABLED 设为 false，或删除 Worker 的 Cron Trigger。

## 4. 定时任务

wrangler.toml 默认配置为每 5 分钟执行一次：*/5 * * * *。Cloudflare Cron 使用 UTC 时间。可在仓库的 wrangler.toml 修改计划，再重新部署。不要为了更快触发而设置每分钟多次运行；ECS 状态变更本身需要时间，阿里云 CDT 数据也不是实时账本。

Cloudflare Cron Trigger 变更可能需要数分钟传播。可在 Worker 的 Observability 日志确认计划任务已执行。

## 日志与故障排查

每轮日志以 JSON 输出，包含 runId，便于把一次执行的记录关联起来。常见情况：

| 日志 / 现象 | 检查方向 |
| --- | --- |
| Missing Cloudflare secrets | 是否创建了两个 Secret，并在保存后部署 |
| Invalid region / instance ID | 核对地域 ID 与实例 ID 是否属于同一地域 |
| CDT returned an unrecognized traffic row | API 返回字段结构变化或用量数据不完整；Worker 会停止本轮且不启停实例 |
| CDT API authorization error | 检查 RAM 用户是否有 cdt:ListCdtInternetTraffic |
| ECS API authorization error | 检查实例范围策略和 ecs:DescribeInstances / StartInstance / StopInstance 权限 |
| StartInstance rejected | 检查实例状态、欠费/安全锁定、抢占式实例库存和地域配额 |
| dry_run.action_not_sent | 这是预期行为；只有核实决策后才设置 ACTIONS_ENABLED=true |
| 没有 Cron 日志 | 检查 Worker 的 Cron Trigger 是否部署成功，等待触发器传播 |

不要把完整日志、AccessKey、Secret、SSH 密码或含凭证截图发到公开 Issue。

## 重要限制与费用说明

- Worker 只调用阿里云 OpenAPI，不会 SSH 登录服务器，不会检查 sing-box 服务，也不会自动修复系统。
- 抢占实例被平台回收或释放时，StartInstance 不能保证实例可恢复；规格库存不足、安全锁定、欠费或权限不足都会导致启动失败。
- 如果实例重启后公网 IP 会变化，需要自行使用 EIP 或配置 DNS 更新方案。本项目不管理 EIP、DNS、Telegram 通知或自动重建。
- 停机可能仍产生系统盘、EIP 或其他资源费用。StopCharging 也不代表账号所有资源都停止计费。
- CDT 流量监控和 API 调用存在延迟；本项目不保证零账单、零超额或服务可用性。
- 阿里云 RPC API 请求通过 HTTPS 使用 Signature Version 1.0 和 HMAC-SHA1 签名；AccessKey Secret 只用于本地签名，不会发送到阿里云 API URL。
- 自动启停会中断现有连接。请勿将其用于有状态关键业务。
- Cloudflare 免费/付费额度、Cron 配额和 Worker 执行限制会变化；部署前核对 Cloudflare 当前计划。

## 本地开发

本地使用 Wrangler 时，在项目根目录创建未跟踪的 .dev.vars 文件，按 .env.example 的变量名填写。不要提交该文件。

~~~sh
npm install
npx wrangler dev
~~~

调度处理函数在 Wrangler 本地环境中可通过 Cloudflare 的 scheduled 事件工具触发。首次只用 dry-run，不要用很低阈值去验证真实启停，避免产生预期外的服务器中断。

## 停止与卸载

最简单的暂停方式是将 ACTIONS_ENABLED 设为 false 并部署。完全停止定时任务，可删除 Worker 的 Cron Trigger；删除 Worker 后再到阿里云 RAM 控制台撤销该专用 RAM 用户的 AccessKey 或权限策略。确认不再需要实例前，不要把删除 ECS 当作停机方式。

## 许可证

MIT。使用者需自行核对阿里云与 Cloudflare 当前 API、权限、账单和服务条款。

## 参考资料与致谢

- 方案背景参考：[NodeSeek 阿里云 CDT 教程](https://www.nodeseek.com/post-572284-1)。本仓库重新编写 Worker 实现，增加了默认 dry-run、无公开控制接口和读取失败时不启停的保护。
- [Cloudflare Deploy to Cloudflare 按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
- [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
- [Cloudflare Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [阿里云 RPC API 签名机制](https://help.aliyun.com/zh/sdk/product-overview/rpc-mechanism)
- [阿里云 StartInstance API](https://help.aliyun.com/zh/ecs/developer-reference/api-ecs-2014-05-26-startinstance)
- [阿里云 CDT 公网流量额度和计费说明](https://help.aliyun.com/zh/cdt/internet-data-transfers/)

本项目为社区工具，与阿里云及 Cloudflare 无官方关联。Worker 会在 Cloudflare Observability 日志中记录实例 ID、地域、流量用量与状态；部署者应在自己的 Cloudflare 账号中查看和管理这些日志。
