const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');
const { NestFactory } = require('@nestjs/core');
const { GUARDS_METADATA, HTTP_CODE_METADATA } = require('@nestjs/common/constants');
const { createSchemaWriter, ref } = require('./type-schema.cjs');

// Isolate generation from deployment credentials. No HTTP server or storage
// connections are required to inspect the registered controllers.
process.env = { DATA_MODE: 'memory', FILE_MODE: 'memory', AUTH_MODE: 'none', AI_PROVIDER: 'mock' };
const { AppModule } = require('../../src/app.module');
const { ROLES_KEY } = require('../../src/modules/auth/roles.decorator');
const { RoutesService } = require('../../src/modules/admin-insights/routes.service');
const { version } = require('../../package.json');

const securitySchemes = {
  homeworkDevice: { type: 'http', scheme: 'bearer', description: '仅限已配对的家庭 Mac，凭证绑定单个孩子。' },
  bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
  session: { type: 'apiKey', in: 'cookie', name: 'acongm_access_token',
    description: '也接受 Supabase 会话 Cookie。' },
  guest: { type: 'apiKey', in: 'header', name: 'x-client-id' },
  serviceId: { type: 'apiKey', in: 'header', name: 'x-service-id' },
  serviceKey: { type: 'apiKey', in: 'header', name: 'x-service-key', description: '仅服务端使用。' },
};
const session = [{ bearer: [] }, { session: [] }];
const security = {
  HomeworkDeviceGuard: [{ homeworkDevice: [] }],
  public: [],
  AdminAccessGuard: session,
  SupabaseAuthGuard: session,
  OptionalAuthGuard: [{}, ...session],
  RolesGuard: session,
  AiCallerGuard: [...session, { guest: [] }, { serviceId: [], serviceKey: [] }],
};
const streams = {
  ChatController_streamMessage: 'ChatStreamEvent',
  ChatThreadsController_streamMessage: 'ThreadStreamEvent',
  AiV1Controller_stream: 'AiStreamEvent',
};
const json = (schema) => ({ 'application/json': { schema } });
const asOpenApiPath = (route) => route.path.replace(/:(\w+)/g, '{$1}');

function controllerTypes(program) {
  const handlers = new Map();
  for (const source of program.getSourceFiles().filter((s) => s.fileName.endsWith('.controller.ts'))) {
    for (const node of source.statements.filter(ts.isClassDeclaration)) {
      const controller = require(source.fileName)[node.name.text];
      for (const fn of node.members.filter(ts.isMethodDeclaration)) {
        if (!ts.getDecorators(fn)?.length) continue;
        handlers.set(node.name.text + '_' + fn.name.text, { controller, fn });
      }
    }
  }
  return handlers;
}

function readInput({ fn, schema, checker, schemas, id, guard }) {
  const parameters = [];
  let requestBody;
  for (const parameter of fn.parameters) {
    const decorator = ts.getDecorators(parameter)?.[0].expression;
    const kind = decorator?.expression.getText();
    const name = decorator?.arguments[0]?.text;
    const input = () => schema(checker.getTypeAtLocation(parameter));
    switch (kind) {
      case 'Req': case 'Res': break;
      case 'Param':
        parameters.push({ name, in: 'path', required: true, schema: input() });
        break;
      case 'Query': {
        if (name) {
          parameters.push({ name, in: 'query', required: id === 'OAuthController_callback', schema: input() });
        } else {
          const query = schemas[input().$ref.split('/').pop()];
          for (const [key, field] of Object.entries(query.properties)) {
            parameters.push({ name: key, in: 'query', required: query.required?.includes(key) ?? false, schema: field });
          }
        }
        break;
      }
      case 'Body':
        requestBody = { required: true, content: json(input()) };
        break;
      case 'UploadedFileDecorator':
        requestBody = { required: true, content: { 'multipart/form-data': { schema: {
          type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } },
        } } } };
        break;
      default: throw Error('Unknown parameter in ' + id + ': ' + kind);
    }
  }
  if (guard === 'AiCallerGuard') {
    parameters.push({ name: 'x-call-source', in: 'header', required: true,
      description: '来源需匹配服务端允许的前缀。', schema: { type: 'string' } });
  }
  if (id.startsWith('ChatThreadsController_') || id === 'OAuthController_claim') {
    parameters.push({ name: 'x-client-id', in: 'header', required: false,
      description: '匿名会话按客户端标识隔离。', schema: { type: 'string' } });
  }
  return { parameters, requestBody };
}

function readResponse({ id, status, schema, checker, fn }) {
  if (streams[id]) {
    return { 201: { description: 'SSE，data 为单个事件的 JSON。', content: {
      'text/event-stream': { schema: { type: 'string' }, 'x-event-schema': ref(streams[id]) },
    } } };
  }
  if (status === 204) return { 204: { description: '已删除，无响应正文。' } };
  if (id === 'OAuthController_start' || id === 'OAuthController_callback') {
    return { 302: { description: 'OAuth 跳转', headers: { Location: { schema: { type: 'string' } } } } };
  }
  if (id === 'UploadController_get') {
    return { 200: { description: '文件', content: { '*/*': { schema: { type: 'string', format: 'binary' } } } } };
  }
  const returnType = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn));
  return { [status]: { description: '成功', content: json(schema(checker.getAwaitedType(returnType))) } };
}

async function generate() {
  const config = ts.getParsedCommandLineOfConfigFile('tsconfig.json', {}, ts.sys);
  const wires = path.join(__dirname, 'response-types.ts');
  const program = ts.createProgram([...config.fileNames, wires], config.options);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) throw Error(ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: (name) => name, getCurrentDirectory: process.cwd, getNewLine: () => '\n',
  }));
  const checker = program.getTypeChecker();
  const schemas = {};
  const schema = createSchemaWriter(checker, schemas);
  for (const node of program.getSourceFile(wires).statements) {
    if (ts.isTypeAliasDeclaration(node) && Object.values(streams).includes(node.name.text)) {
      schemas[node.name.text] = schema(checker.getTypeAtLocation(node));
    }
    if (ts.isInterfaceDeclaration(node)) schema(checker.getTypeAtLocation(node));
  }

  const handlers = controllerTypes(program);
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false });
  const routes = app.get(RoutesService).listRoutes();
  await app.close();

  const paths = {};
  const seenHandlers = new Set();
  const ids = new Set();
  for (const route of routes) {
    const { controllerName, handlerName, method, group, groupLabel } = route;
    const key = controllerName + '_' + handlerName;
    const { controller, fn } = handlers.get(key);
    const handler = controller.prototype[handlerName];
    const id = route.path === '/v1/chat/completions' ? key + '_v1' : key;
    assert(!ids.has(id), 'Duplicate operationId: ' + id);
    ids.add(id);
    seenHandlers.add(key);
    const guards = [controller, handler].flatMap((target) => Reflect.getMetadata(GUARDS_METADATA, target) || []);
    const guard = guards[0]?.name || 'public';
    assert(guards.length <= 1 && Object.hasOwn(security, guard), 'Unmapped guards: ' + id);
    const roles = Reflect.getMetadata(ROLES_KEY, handler) || (guard === 'AdminAccessGuard' ? ['admin'] : []);
    const status = Reflect.getMetadata(HTTP_CODE_METADATA, handler) ?? (method === 'POST' ? 201 : 200);
    const url = asOpenApiPath(route);
    const entry = paths[url] ??= {};
    assert(!entry[method.toLowerCase()], 'Duplicate route: ' + method + ' ' + url);
    const input = readInput({ fn, schema, checker, schemas, id, guard });
    entry[method.toLowerCase()] = {
      operationId: id, tags: [group], summary: groupLabel + ' · ' + handlerName,
      'x-group-label': groupLabel, 'x-guard': guard, 'x-roles': roles,
      security: security[guard], ...input,
      responses: {
        ...readResponse({ id, status, schema, checker, fn }),
        default: { description: '请求失败', content: json(ref('HttpError')) },
      },
    };
  }
  assert.deepEqual(seenHandlers, new Set(handlers.keys()), 'Unregistered controller handler');
  const doc = { openapi: '3.1.0', info: { title: 'Acongm API', version },
    servers: [{ url: 'https://api.acongm.com' }], paths, components: { schemas, securitySchemes } };
  const file = path.resolve('contracts/openapi.json');
  const data = JSON.stringify(doc, null, 2) + '\n';
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(file, 'utf8') !== data) throw Error('OpenAPI drift. Run npm run api:generate');
  } else {
    fs.writeFileSync(file, data);
  }
  console.log('Verified ' + ids.size + ' operations on ' + Object.keys(paths).length + ' paths against RoutesService.');
}
generate().catch((error) => { console.error(error); process.exitCode = 1; });
