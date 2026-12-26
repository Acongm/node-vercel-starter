# Acongm HTTP 接口契约

`openapi.json` 记录当前 Nest 后端的 OpenAPI 3.1 契约。生成器在独立进程中使用内存存储和模拟 AI，读取已注册的 `RoutesService` 清单、控制器、TypeScript 推断的响应类型与 DTO 校验元数据。生成过程不启动 HTTP 服务，不访问线上后台或数据库。部署仍使用原有路由，管理端通过受保护的 `GET /api/admin/routes` 获取运行时清单。

## 修改和验证

在后端根目录运行以下命令。只校验时跳过生成，CI 会拒绝未同步的契约。

```sh
npm run api:generate
npm run api:check
npm run build
npm run test:contract
```

`test:contract` 在本地启动编译后的 Vercel handler，使用临时管理员账号校验每条路由、分组和鉴权，并验证摘要入参、响应与错误结构。新增或删除接口时，同步审核测试中的操作数和权限计数。涉及登录、RLS 和持久化的改动还要通过隔离 Supabase 集成测试。

## 同步到 SDK

先将上面的 JSON 作为版本化输入交给 Chat 仓库。在 `packages/agent-session-sdk` 执行以下命令，替换示例路径。

```sh
node scripts/generate-api.mjs --schema /path/to/backend/contracts/openapi.json
node scripts/generate-api.mjs --check --schema /path/to/backend/contracts/openapi.json
npm run api:check
npm run types:check
```

SDK 使用 `openapi-typescript` 生成 `paths`、`operations` 和 `components`，同时生成 `apiOperations` 清单与 `createApiClient`。默认从包内快照生成，安装和构建无需后端在线。跨仓库交付前用显式 `--schema` 比对，避免只校验旧快照。只提交生成器和完整生成结果，不直接编辑生成文件。

- `request` 返回原始 Response，适合 SSE、文件、跳转、204 和需业务层处理的错误。`json` 面向 JSON 成功响应，非成功状态的 `ApiResponseError.response` 保留原始响应。
- 三条流式接口均返回 HTTP 201。事件以 `text/event-stream` 传输，每帧 JSON 的类型见 `x-event-schema`。服务开始推流后的错误也可能通过事件返回。
- 新增使用 `@Res()` 的处理器时，在 `scripts/openapi/generate.cjs` 中声明其实际响应。流事件类型由 `scripts/openapi/response-types.ts` 引用服务的返回类型。DTO 与 TypeScript 类型仅能表达部分业务约束，仍需由后端实际校验权限、配额、游标组合和内容。
- `x-guard`、`x-roles` 是接口说明，权限始终由服务端执行。AI 请求须带允许的 `x-call-source`，并满足用户、游客或服务身份之一。服务密钥仅由服务端提供。清单及生成代码只记录字段和协议，不包含部署凭据。
- `POST /api/ai/summary` 在本契约中是 Nest 服务端接口，要求 `content`。Portal 的同名 BFF 只接收 `path`，负责查找正文和缓存，调用方需要区分目标站点。
