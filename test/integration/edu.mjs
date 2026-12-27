// Run only on an isolated local stack with the education migration installed.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
require('ts-node/register/transpile-only')
const { NestFactory }=require('@nestjs/core')
const { Module }=require('@nestjs/common')
const { AppConfigModule }=require('../../src/config/app-config.module')
const { EduModule }=require('../../src/modules/edu/edu.module')
const { configureApp }=require('../../src/runtime/configure-app')
const { SUPABASE_URL:url,SUPABASE_PUBLISHABLE_KEY:key,SUPABASE_SERVICE_ROLE_KEY:secret }=process.env
assert.ok(['localhost','127.0.0.1'].includes(new URL(url).hostname)&&key&&secret,'Isolated Supabase required')
class TestModule {}
Module({imports:[AppConfigModule,EduModule]})(TestModule)
const app=await NestFactory.create(TestModule,{logger:false,abortOnError:false})
configureApp(app)
await app.listen(0,'127.0.0.1')
const base=await app.getUrl()
const clientOpts={auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}}
const system=createClient(url,secret,clientOpts)
async function user(roles=[]){
  const email='edu-'+randomUUID()+'@example.test',password=randomUUID()
  const created=await system.auth.admin.createUser({email,password,email_confirm:true,app_metadata:{roles}})
  assert.ifError(created.error)
  const client=createClient(url,key,clientOpts)
  const login=await client.auth.signInWithPassword({email,password})
  assert.ifError(login.error)
  const headers={Authorization:'Bearer '+login.data.session.access_token,'Content-Type':'application/json'}
  const request=async(path,data,expect=data?201:200)=>{
    const res=await fetch(base+'/api/edu/'+path,{method:data?'POST':'GET',headers,body:data?JSON.stringify(data):undefined})
    const result=await res.json()
    assert.equal(res.status,expect,path+' '+JSON.stringify(result).slice(0,180))
    return result
  }
  return {client,request}
}
try{
  const a=await user(), b=await user(), c=await user(), editor=await user(['edu_editor']), reviewer=await user(['edu_reviewer'])
  const parent=a.request, member=b.request
  const security=await a.client.from('edu_questions').select('*')
  assert.ok(security.error)
  await parent('catalog',null,403)
  const catalog=await editor.request('catalog')
  assert.ok(catalog.books[0].lessons.length>40)
  const {id,version,status,...question}=catalog.questions.find(q=>q.type==='group'&&q.lessonId==='u3-2')
  const draft=await editor.request('catalog/questions',{question:{...question,prompt:'分一分 '+randomUUID()}})
  const link={id:draft.id,version:draft.version}
  await editor.request('catalog/questions',{question:{...question,options:['A','A']}},400)
  const review=await editor.request('catalog/review',{...link,action:'submit'})
  assert.equal(review.status,'review')
  await editor.request('catalog/review',{...link,action:'publish',version:review.version},403)
  const released=await reviewer.request('catalog/review',{...link,action:'publish',version:review.version})
  assert.equal(released.status,'published')
  const paper=await reviewer.request('catalog/papers',{title:'第三单元',questionIds:[released.id,catalog.questions.find(q=>q.type==='manual'&&q.lessonId==='u3-2').id]})
  assert.equal((await parent('family')).mode,'unregistered')
  const pin='047923'
  await parent('family/membership',{action:'create',name:'甲',pin})
  const invite=await parent('family/membership',{action:'invite'})
  const join={action:'join',name:'乙',code:invite.inviteCode,pin}
  await member('family/membership',join)
  await c.request('family/membership',join,400)
  await c.request('family/membership',{action:'create',name:'丙',pin})
  const child=await member('family/children',{name:'小一'})
  const other=await member('family/children',{name:'小二'})
  const assign={id:randomUUID(),childId:child.id,paperId:paper.id}
  await c.request('family/assign',assign,404)
  const run=await member('family/assign',assign)
  await parent('family/membership',{action:'learn',child:child.id})
  await parent('family/membership',{action:'learn',child:other.id},403)
  await parent('family/children',{name:'不可新增'},403)
  const test=await parent('family')
  assert.equal(test.mode,'child')
  assert.equal(test.child.id,child.id)
  assert.ok(!('answer' in test.assignments[0].questions[0]))
  assert.equal(test.assignments[0].questions[0].explanation,undefined)
  const patch={id:run.id,answers:[question.answer,'按形状、颜色分别分类。'],revision:1,cursor:1,submit:false}
  await parent('family/runs',patch)
  await parent('family/runs',patch,409)
  const submit={...patch,revision:2,submit:true}
  const result=await parent('family/runs',submit)
  assert.deepEqual(result.results,['correct','pending'])
  assert.equal((await parent('family/runs',submit)).revision,result.revision)
  await parent('family/runs',{...patch,revision:result.revision},409)
  const reviewAnswer={id:run.id,revision:result.revision,index:1,correct:true}
  await parent('family/mark',reviewAnswer,403)
  assert.equal((await member('family/mark',reviewAnswer)).phase,'submitted')
  await parent('family/membership',{action:'unlock',pin:'000000'},400)
  await parent('family/membership',{action:'unlock',pin})
  const family=await parent('family')
  assert.equal(family.children.length,2)
  const record={childId:child.id,sourceId:randomUUID(),kind:'attempt',payload:{lesson:'u3-2'},revision:0}
  await parent('family/progress',record)
  await parent('family/progress',record)
  await parent('family/progress',{...record,payload:{lesson:'u3-1'}},409)
  assert.equal((await member('family/progress/'+child.id)).length,1)
  assert.equal((await c.request('family/progress/'+child.id)).length,0)
  const removed=family.members.find(m=>!m.owner)
  await parent('family/members/'+removed.id+'/remove',{})
  assert.equal((await member('family')).mode,'unregistered')
  console.log('Edu isolated HTTP checks passed: role separation, invitation, child lock, CAS, grading, progress, removal.')
} finally{await app.close()}
