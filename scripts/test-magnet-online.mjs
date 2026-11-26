import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { requestTorbox, createMetadataResolver } from '../src/magnet-online.mjs';
import { parseTorrent, MAX_TORRENT_BYTES } from '../src/magnet-metadata.mjs';
const info=Buffer.from('d6:lengthi7e4:name5:a.txt12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae');
const raw=Buffer.concat([Buffer.from('d4:info'),info,Buffer.from('e')]);
const hash=createHash('sha1').update(info).digest('hex');
const meta=parseTorrent(raw,hash);
function runner(body=raw, status='200', exit=0) {
  const calls=[];
  const run=(bin,args,options)=>{
    const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();
    child.kill=()=>{child.killed=true;return true;};
    calls.push({bin,args,options,child});
    child.stdin.on('finish',()=>queueMicrotask(()=>{child.stdout.write(body);child.stdout.write('\nBIGFISH_HTTP:'+status);child.emit('close',exit);}));
    return child;
  };
  return {run,calls};
}
test('fixed unauthenticated metadata request, no redirects/global proxy/cloud download', async()=>{
  const f=runner(),r=await requestTorbox(hash,{run:f.run});assert.equal(r.hash,hash);
  const {bin,args}=f.calls[0];assert.equal(bin,'/usr/bin/curl');
  assert.equal(args.at(-1),'https://api.torbox.app/v1/api/torrents/magnettofile');
  assert.equal(args[args.indexOf('--proxy')+1],'');assert.equal(args[args.indexOf('--max-redirs')+1],'0');
  assert.ok(!args.some(x=>/Authorization|createtorrent|insecure/.test(x)));
});
test('reject arbitrary hashes/proxy destinations without spawning',async()=>{
  const f=runner();await assert.rejects(requestTorbox('http://example.com',{run:f.run}));
  await assert.rejects(requestTorbox(hash,{run:f.run,proxy:'http://127.0.0.1:80'}));assert.equal(f.calls.length,0);
});
test('reject wrong infohash, HTML and oversized response',async()=>{
  await assert.rejects(requestTorbox('a'.repeat(40),{run:runner().run}));
  await assert.rejects(requestTorbox(hash,{run:runner(Buffer.from('<html>')).run}));
  await assert.rejects(requestTorbox(hash,{run:runner(Buffer.alloc(MAX_TORRENT_BYTES+33)).run}));
});
test('HTTP429 classified, redirects not followed',async()=>{
  await assert.rejects(requestTorbox(hash,{run:runner(Buffer.from('{}'),'429').run}),{code:'rate'});
  await assert.rejects(requestTorbox(hash,{run:runner(Buffer.from(''),'302').run}),{code:'http'});
});
test('cancel kills metadata process; pre-cancel never starts',async()=>{
  const controller=new AbortController(),f=runner();
  const p=requestTorbox(hash,{run:f.run,signal:controller.signal});controller.abort();
  await assert.rejects(p,{code:'aborted'});assert.equal(f.calls[0].child.killed,true);
  await assert.rejects(requestTorbox(hash,{run:f.run,signal:controller.signal}));assert.equal(f.calls.length,1);
});
test('one scoped proxy retry for network failures only',async()=>{
  const routes=[];const resolve=createMetadataResolver({request:async(h,o)=>{routes.push(o.proxy);if(!o.proxy)throw Object.assign(Error(),{code:'network'});return meta;}});
  assert.equal((await resolve(hash)).hash,hash);assert.deepEqual(routes,[null,'http://192.168.123.49:7890']);
});
test('invalid/HTTP responses never trigger repeated proxy requests',async()=>{
  for(const code of ['invalid','http','size']){let n=0;const resolve=createMetadataResolver({request:async()=>{n++;throw Object.assign(Error(),{code});}});assert.equal(await resolve(hash),null);assert.equal(n,1);}
});
test('429 cooldown and concurrency bound prevent request storms',async()=>{
  let clock=1000,n=0;const resolve=createMetadataResolver({now:()=>clock,request:async()=>{n++;throw Object.assign(Error(),{code:'rate'});}});
  await resolve(hash);await resolve(hash);assert.equal(n,1);clock+=300001;await resolve(hash);assert.equal(n,2);
  let release;const r=createMetadataResolver({request:()=>new Promise(a=>{release=a;})});const pending=r(hash);
  assert.equal(await r(hash),null);release(meta);await pending;
});
test('resolver revalidates provider results',async()=>{
  const resolve=createMetadataResolver({request:async()=>({...meta,buffer:Buffer.from('invalid')})});assert.equal(await resolve(hash),null);
});

test('bridge opt-in configuration survives config normalization',async()=>{
  const fs=await import('node:fs');const s=fs.readFileSync(new URL('../src/bridge.js',import.meta.url),'utf8');
  assert.match(s,/onlineMetadata:\s*file\.magnet\?\.onlineMetadata === true/);
  assert.match(s,/metadataResolver:cfg\.magnet\?\.onlineMetadata === true \? createMetadataResolver/);
  assert.match(s,/onlineMetadata:Boolean\(magnetService\?\.metadataResolver\)/);
});
