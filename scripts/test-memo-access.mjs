import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import {memoAddressed} from '../src/memo-access.mjs';
import {MemoStore,parseMemo} from '../src/memo-store.mjs';
import {contextCommand} from '../src/context-memo.mjs';
const text='你记住一单浮亏超过你的本金';
const event=(segments=[{type:'text',data:{text}}])=>({message_type:'group',group_id:1,user_id:2,self_id:9,message_id:10,message:segments});
const at=(qq)=>({type:'at',data:{qq}});
test('screenshot ordinary chat parses like a command but no longer authorizes a group write',()=>{
 const memo=new MemoStore(':memory:');try{const ctx=memo.context('group:1','2','3',true),cmd=parseMemo(text);assert.equal(cmd.action,'save');
  const e=event();if(cmd&&memoAddressed('group',e,9))memo.write(ctx,'source',cmd.action,cmd);
  assert.equal(memo.read(ctx,'list',{}).total,0);
 }finally{memo.close();}
});
test('real top-level at bot permits the same command and persists exactly once',()=>{
 const memo=new MemoStore(':memory:');try{const ctx=memo.context('group:1','2','3',true),cmd=parseMemo(text),e=event([at(9),{type:'text',data:{text}}]);
  assert.equal(memoAddressed('group',e,9),true);memo.write(ctx,'source',cmd.action,cmd);assert.equal(memo.read(ctx,'list',{}).total,1);assert.equal(memo.write(ctx,'source',cmd.action,cmd).replayed,true);
 }finally{memo.close();}
});
test('typed at/CQ, other member, all, quote/forward references and privilege hints are not bot mentions',()=>{
 for(const segments of [[{type:'text',data:{text:'@大肥鱼 记住会议安排'}}],[{type:'text',data:{text:'[CQ:at,qq=9] 记住会议安排'}}],[at(8)],[at('all')],[{type:'reply',data:{id:1,message:[at(9)]}}],[{type:'forward',data:{content:[{message:[at(9)]}]}}]])assert.equal(memoAddressed('group',event(segments),9),false);
 assert.equal(memoAddressed('group',{...event(),user_id:3,isOwner:true},9),false);
});
test('owner private behavior is preserved, with original private ACL still enforced',()=>{
 assert.equal(memoAddressed('private',{message_type:'private',message:[]},9),true);
 const memo=new MemoStore(':memory:');try{assert.ok(memo.context('private:3','3','3',true));assert.throws(()=>memo.context('private:2','2','3',true));}finally{memo.close();}
 assert.equal(memoAddressed('unknown',event([at(9)]),9),false);
});
test('收录 and every direct memo operation share the same addressing requirement',()=>{
 assert.equal(contextCommand('收录').extract,true);assert.equal(memoAddressed('group',event(),9),false);
 for(const text of ['记一下明天开会','补记一下 11月2日：读书','备忘 列表','备忘 查看 M-1','备忘 修改 M-1 新正文','备忘 删除 M-1','备忘 确认删除 M-1','备忘 导出'])assert.ok(parseMemo(text),text);
});
test('both production routing branches use shared guard and ordinary messages remain in normal flow',()=>{
 const s=fs.readFileSync(new URL('../src/bridge.js',import.meta.url),'utf8');
 assert.match(s,/if\(request && memoAddressed\(kind,event,selfUserId\)\)/);
 assert.match(s,/if \(cfg.memo\?\.enabled === true && memoCommand && memoAddressed\(kind,event,selfUserId\)\)/);
 assert.ok(s.includes("import { memoAddressed } from './memo-access.mjs'"));
});

// Exercise the actual bridge handler with real memo persistence and fake QQ/DSH peers.
async function inboundFixture(run,contextEnabled=false){
 const {bridgeHarness}=await import('./audit-bridge-harness.mjs');
 const {memoReply}=await import('../src/memo-store.mjs');
 const {ContextMemoService}=await import('../src/context-memo.mjs');
 const stores=[];
 const h=await bridgeHarness({config:{memo:{enabled:true,contextEnabled}},globals:{
  MemoStore:class extends MemoStore{constructor(file){super(file);stores.push(this);}},parseMemo,memoReply,memoAddressed,contextCommand,ContextMemoService,
  extractDeepseek:async messages=>({lines:[{text:'读书进度80%',evidence:[{id:messages[0].messageId,quote:'读书进度80%'}]}],trade:false,entryProvided:false,ambiguous:false})
 }});
 try{h.setMode('reserved2');h.setSelfIdentity('fixture-bot',10002);await run(h,stores[0]);}
 finally{for(const store of stores)store.close();await h.close();}
}
const incoming=(text,id,mention=false)=>({message_type:'group',group_id:456,user_id:999,self_id:10002,message_id:id,time:Math.floor(Date.now()/1000),sender:{card:'fixture-member'},message:[...(mention?[at(10002)]:[]),{type:'text',data:{text}}]});
test('actual bridge ignores unmentioned screenshot message and persists real-mentioned command',async()=>{
 await inboundFixture(async(h,memo)=>{
  const ctx=memo.context('group:456','999','123',true);
  await h.handleIncoming('group',456,incoming(text,100),h.cfg);
  assert.equal(memo.read(ctx,'list',{}).total,0);assert.ok(h.getSocialV2State('group:456').recentMessages.some(m=>m.messageId==='100'));
  await h.handleIncoming('group',456,incoming(text,101,true),h.cfg);
  assert.equal(memo.read(ctx,'list',{}).total,1);
 });
});
test('actual bridge applies same at gate to 收录 context and direct save',async()=>{
 await inboundFixture(async(h,memo)=>{
  const ctx=memo.context('group:456','999','123',true);
  await h.handleIncoming('group',456,incoming('读书进度80%',200),h.cfg);
  await h.handleIncoming('group',456,incoming('收录',201),h.cfg);
  assert.equal(memo.read(ctx,'list',{}).total,0);
  await h.handleIncoming('group',456,incoming('收录',202,true),h.cfg);
  assert.equal(memo.read(ctx,'list',{}).total,1);assert.equal(memo.read(ctx,'list',{}).items[0].content,'读书进度80%');
 },true);
});
