const assert = require('node:assert/strict');
const test = require('node:test');
const { privatePackFor } = require('../../dist/src/modules/edu/private-pack');
const owner = '11111111-1111-4111-8111-111111111111';
const member = '22222222-2222-4222-8222-222222222222';
const edition = 'a'.repeat(64);
const manifest = { edition, size: 3, parts: [2, 1] };
function mock({ files = {}, isPublic = false, absent = false } = {}) {
  const calls = [];
  const storage = { getBucket: async () => absent ? {error:{statusCode:'404'}} : { data:{public:isPublic} }, from: () => ({
    download: async path => { calls.push(path); return files[path] ? {data:new Blob([JSON.stringify(files[path])])} : {error:{status:400,statusCode:'404'}}; },
    createSignedUrls: async (paths, ttl) => { calls.push({paths,ttl}); return { data:paths.map(path=>({path,signedUrl:'https://example.test/'+path})) }; }
  }) };
  return { db:{storage}, calls };
}
test('未配置 bucket 时不影响登录用户，不签发其他账户资源', async () => {
  const a = mock({absent:true}); assert.equal(await privatePackFor(a.db,[other()]),null);
  const b = mock({files:{[owner+'/default.json']:manifest}}); assert.equal(await privatePackFor(b.db,[member]),null); assert.deepEqual(b.calls,[member+'/default.json']);
});
function other(){return '33333333-3333-4333-8333-333333333333'}
test('已验证的家庭成员可使用家庭所有者包，签名仅指向授权分块',async()=>{
  const a = mock({files:{[owner+'/default.json']:manifest}});
  const pack=await privatePackFor(a.db,[member,owner]);
  assert.equal(pack.edition,edition); assert.equal(pack.size,3); assert.deepEqual(pack.parts.map(p=>p.size),[2,1]);
  assert.deepEqual(a.calls.at(-1),{paths:[owner+'/'+edition+'/part-000',owner+'/'+edition+'/part-001'],ttl:900});
});
test('拒绝公开 bucket 与无效清单',async()=>{
  await assert.rejects(privatePackFor(mock({isPublic:true}).db,[owner]),/暂时不可用/);
  await assert.rejects(privatePackFor(mock({files:{[owner+'/default.json']:{...manifest,size:5}}}).db,[owner]),/暂时不可用/);
});

test('真实服务仅使用请求身份与已验证家庭所有者，访客拒绝',async()=>{
  require('reflect-metadata');
  const {EduService}=require('../../dist/src/modules/edu/edu.service');
  const {createHash}=require('node:crypto');
  const m=mock({files:{[owner+'/default.json']:manifest}});
  let actualScope=null;
  const service=new EduService({create:()=>({rpc:async name=>{assert.equal(name,'edu_scope');return {data:actualScope}}})},{supabase:{url:'mock',serviceRoleKey:'mock'}});
  const family='55555555-5555-4555-8555-555555555555';
  const query={select(field){assert.equal(field,'user_id');return this},eq(col,value){assert.ok(col==='family_id'?value===family:col==='owner'&&value===true);return this},maybeSingle:async()=>({data:{user_id:owner}})};
  service.store={...m.db,from(table){assert.equal(table,'edu_members');return query}};
  const req=id=>({auth:{tier:'user',userId:id,sessionId:'test'}});
  await assert.rejects(service.defaultPack({auth:{tier:'anonymous'}}));
  assert.equal((await service.defaultPack(req(member))).pack,null);
  assert.equal((await service.defaultPack(req(owner))).pack.edition,edition);
  actualScope={familyId:family,owner:false,childId:null};
  const p=await service.defaultPack(req(member));
  assert.equal(p.scope,createHash('sha256').update('edu:v1:'+member).digest('hex'));assert.equal(p.pack.edition,edition);
});
