/**
 * OpenAPI 文档回归（S3 Task 3）：
 * - 生成幂等：同一进程连构建两次，JSON 必须逐字节一致（防时间戳/无序 Map 抖动）
 * - 结构完整：JSON 可解析；每个 operation 至少声明一个带 description 的 response
 * - $ref 全部可解析（无悬空引用）
 * - 2xx JSON 成功响应统一信封 { success:true, data, timestamp }，下载响应使用二进制流
 * - S1 onboarding 契约：setup/skip-setup 为 201，setup-status 为 GET
 *
 * 纯内存校验，不写仓库文件、不依赖数据库。
 */
import { describe, it, expect } from 'vitest';
import { buildOpenApiDocument } from './build-document.js';

type Doc = Record<string, unknown>;

/** 遍历文档收集所有 $ref */
function collectRefs(node: unknown, refs: Set<string> = new Set()): Set<string> {
  if (!node || typeof node !== 'object') return refs;
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, refs);
    return refs;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === 'string') refs.add(obj.$ref);
  for (const value of Object.values(obj)) collectRefs(value, refs);
  return refs;
}

function resolveRef(doc: Doc, ref: string): unknown {
  const parts = ref
    .replace(/^#\//, '')
    .split('/')
    .map((p) => p.replace(/~1/g, '/'));
  let cur: unknown = doc;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      return undefined;
    }
  }
  return cur;
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

function eachOperation(
  doc: Doc,
  cb: (args: { path: string; method: string; operation: Doc }) => void,
) {
  for (const [path, pathItem] of Object.entries(doc.paths as Record<string, Doc>)) {
    for (const method of HTTP_METHODS) {
      if (pathItem[method]) cb({ path, method, operation: pathItem[method] as Doc });
    }
  }
}

describe('OpenAPI 文档构造', () => {
  it('产物是可 JSON 解析的 OpenAPI 3.0 文档', () => {
    const doc = buildOpenApiDocument() as unknown as Doc;
    expect(doc.openapi).toBe('3.0.0');
    expect((doc.info as Doc).title).toBeTruthy();
    // JSON 往返无损：序列化→解析→再序列化逐字节一致（同时验证可解析性）
    const roundtrip = JSON.parse(JSON.stringify(doc)) as Doc;
    expect(JSON.stringify(roundtrip)).toBe(JSON.stringify(doc));
    expect(Object.keys(doc.paths as Record<string, unknown>).length).toBeGreaterThan(40);
  });

  it('幂等：连构建两次输出逐字节一致（无时间戳/无序抖动）', () => {
    const first = JSON.stringify(buildOpenApiDocument(), null, 2);
    const second = JSON.stringify(buildOpenApiDocument(), null, 2);
    expect(second).toBe(first);
  });

  it('每个 operation 都声明至少一个 response，且每个 response 有 description', () => {
    const doc = buildOpenApiDocument() as unknown as Doc;
    let count = 0;
    eachOperation(doc, ({ path, method, operation }) => {
      const responses = operation.responses as Doc;
      const keys = Object.keys(responses);
      expect(keys.length, `${method.toUpperCase()} ${path} 无 responses`).toBeGreaterThan(0);
      for (const [status, raw] of Object.entries(responses)) {
        // 429/401 等公共错误复用 components/responses 中的 $ref
        const ref = (raw as Doc)?.$ref as string | undefined;
        const resp = ref ? (resolveRef(doc, ref) as Doc) : (raw as Doc);
        const description = resp?.description;
        expect(typeof description, `${method.toUpperCase()} ${path} ${status} 缺 description`).toBe(
          'string',
        );
      }
      count += 1;
    });
    // 与 Express 路由覆盖测试保持一致，含插件 disable。
    expect(count).toBe(107);
  });

  it('所有 $ref 均可在文档内解析（无悬空引用）', () => {
    const doc = buildOpenApiDocument() as unknown as Doc;
    const dangling = [...collectRefs(doc)].filter((ref) => resolveRef(doc, ref) === undefined);
    expect(dangling).toEqual([]);
  });

  it('插件启停声明成功、管理员权限和缺失插件响应', () => {
    const doc = buildOpenApiDocument() as unknown as Doc;
    for (const action of ['enable', 'disable']) {
      const operation = ((doc.paths as Record<string, Doc>)[`/api/plugins/{id}/${action}`] as Doc).post as Doc;
      const responses = operation.responses as Doc;
      expect(responses['200']).toBeTruthy();
      expect(responses['403']).toBeTruthy();
      expect(responses['404']).toBeTruthy();
      expect(responses['501']).toBeUndefined();
    }
  });

  it('2xx 响应按端点使用 JSON success 信封或二进制流', () => {
    const doc = buildOpenApiDocument() as unknown as Doc;
    const binaryOperations = new Set([
      'get /api/downloads/{id}/download',
      'get /api/files/{id}/download',
      'post /api/public/shares/{token}/download',
    ]);
    eachOperation(doc, ({ path, method, operation }) => {
      for (const status of Object.keys(operation.responses as Doc)) {
        if (!status.startsWith('2')) continue;
        const response = (operation.responses as Doc)[status] as Doc;
        if (binaryOperations.has(`${method} ${path}`)) {
          const binary = ((response.content as Doc)?.['application/octet-stream'] as Doc)?.schema as Doc;
          expect(binary, `${method.toUpperCase()} ${path} ${status}`).toMatchObject({ type: 'string', format: 'binary' });
          continue;
        }
        const schema = ((response.content as Doc | undefined)?.['application/json'] as Doc | undefined)
          ?.schema as Doc | undefined;
        // JSON 2xx 均为内联信封对象（不使用 $ref）
        expect(schema?.type, `${method.toUpperCase()} ${path} ${status}`).toBe('object');
        const properties = schema?.properties as Doc | undefined;
        const success = properties?.success as Doc | undefined;
        const enumValues = success?.enum as unknown[] | undefined;
        expect(success?.const ?? enumValues?.[0]).toBe(true);
        expect(properties?.data).toBeTruthy();
        expect((properties?.timestamp as Doc | undefined)?.format).toBe('date-time');
      }
    });
  });

  it('S1 onboarding 端点契约：setup-status 为 GET 布尔；setup/skip-setup 为 POST 201', () => {
    const doc = buildOpenApiDocument() as unknown as Doc;
    const paths = doc.paths as Record<string, Doc>;
    const statusOp = paths['/api/auth/setup-status'];
    expect((statusOp as Doc).get).toBeTruthy();
    expect((statusOp as Doc).post).toBeUndefined();

    const setup = (paths['/api/auth/setup'] as Doc).post as Doc;
    expect((setup.responses as Doc)['201']).toBeTruthy();
    expect((setup.responses as Doc)['200']).toBeUndefined();
    expect((setup.responses as Doc)['409']).toBeTruthy();

    const skip = (paths['/api/auth/skip-setup'] as Doc).post as Doc;
    expect((skip.responses as Doc)['201']).toBeTruthy();
    expect((skip.responses as Doc)['200']).toBeUndefined();
    expect((skip.responses as Doc)['409']).toBeTruthy();
  });

  it('packages/shared 对外 schema 均已注册为组件（含 onboarding + 信封）', () => {
    const doc = buildOpenApiDocument() as unknown as Doc;
    const required = [
      // 实体
      'User', 'Download', 'Upload', 'File', 'Share', 'Schedule', 'ScheduleLog', 'Activity',
      // auth DTO
      'UserCreate', 'Login', 'UserUpdate', 'ChangePassword', 'DeleteAccount',
      // download/file/share/schedule DTO
      'DownloadCreate', 'DownloadUpdate',
      'FileCreateFolder', 'FileRename', 'FileMove',
      'ShareCreate', 'ShareUpdate',
      'ScheduleCreate', 'ScheduleUpdate',
      // onboarding
      'OnboardingStep2', 'OnboardingStep3', 'OnboardingStatus',
      'OnboardingSetupResult', 'OnboardingSkipResult',
      // storage / settings
      'StorageListing', 'DownloadSettings',
      // gm（S3 Task 4 B-lite）
      'GmLogin', 'GmResetPassword', 'GmUserUpdate', 'GmPrincipal', 'GmAuthResult',
      'GmDashboard', 'GmUserList', 'GmDownloadItem', 'GmDownloadList',
      'GmCancelResult', 'GmUploadItem', 'NullData',
      // 信封
      'ApiSuccess', 'ApiError',
    ];
    const schemas = ((doc.components as Doc).schemas as Record<string, Doc>);
    for (const name of required) {
      expect(schemas[name], `缺少组件 ${name}`).toBeTruthy();
    }
  });

  it('鉴权端点声明 bearerAuth；公开端点不声明', () => {
    const doc = buildOpenApiDocument() as unknown as Doc;
    for (const publicPath of [
      '/api/auth/login',
      '/api/auth/register',
      '/api/auth/setup',
      '/api/auth/setup-status',
      '/api/auth/skip-setup',
      '/api/gm/auth/login',
      '/api/health',
    ]) {
      const op = Object.values((doc.paths as Record<string, Doc>)[publicPath] as Record<string, Doc>)[0] as Doc;
      expect(op.security ?? [], `${publicPath} 不应要求鉴权`).toEqual([]);
    }
    const profile = ((doc.paths as Record<string, Doc>)['/api/auth/profile'] as Doc).get as Doc;
    expect(profile.security).toEqual([{ bearerAuth: [] }]);
    // S3 Task 4：GM 受保护路由（除登录外）必须挂 bearerAuth
    for (const [path, ops] of Object.entries(doc.paths as Record<string, Doc>)) {
      if (!path.startsWith('/api/gm/') || path === '/api/gm/auth/login') continue;
      for (const method of ['get', 'post', 'patch'] as const) {
        const op = (ops as Doc)[method] as Doc | undefined;
        if (op) expect(op.security, `${method.toUpperCase()} ${path} 缺 bearerAuth`).toEqual([{ bearerAuth: [] }]);
      }
    }
  });
});
