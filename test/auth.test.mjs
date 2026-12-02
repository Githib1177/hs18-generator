import test from 'node:test';import assert from 'node:assert/strict';import {createAuthHandler} from '../api/wallet-auth.js';import {isAuthorized} from '../api/_wallet-auth.js';
import {createHmac} from 'node:crypto';
import {createReservationsHandler} from '../api/reservations.js';

test('opening the generator and using a protected query renew a valid browser session for 400 days', async t=>{
 const original=process.env.HILLSIDE_WALLET_SESSION_SECRET;
 t.after(()=>{if(original===undefined)delete process.env.HILLSIDE_WALLET_SESSION_SECRET;else process.env.HILLSIDE_WALLET_SESSION_SECRET=original;});
 const secret='rolling-session-fixture', day=86400000;
 process.env.HILLSIDE_WALLET_SESSION_SECRET=secret;
 let now=Date.UTC(2026,11,2);
 t.mock.method(Date,'now',()=>now);
 const oldExpiry=now+day;
 const signature=createHmac('sha256',secret).update('hillside-wallet-session:'+oldExpiry).digest('base64url');
 const oldCookie='hillside_wallet_session='+oldExpiry+'.'+signature;
 const auth=createAuthHandler({fetcher:()=>assert.fail('Renewal must not call password login')});
 let searches=0;
 const reservations=createReservationsHandler({reader:{search:async term=>{assert.equal(term,'FIXTURE');searches++;return {items:[]};}}});
 const invoke=async(handler,cookie,method='GET')=>{
  const res={headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(body){this.body=body;return this;}};
  await handler({method,headers:cookie?{cookie}:{},query:{q:'FIXTURE'}},res);
  return res;
 };
 const first=await invoke(auth,oldCookie);
 assert.deepEqual(first.body,{ok:true});
 assert.match(first.headers['Set-Cookie'],/; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=34560000$/);
 assert.match(first.headers['Cache-Control'],/no-store/);
 const renewed=first.headers['Set-Cookie'].split(';')[0];
 assert.equal(+renewed.split('=')[1].split('.')[0],now+400*day);
 now+=399*day;
 const second=await invoke(reservations,renewed);
 assert.equal(second.code,200);assert.equal(searches,1);
 assert.equal(+second.headers['Set-Cookie'].split('=')[1].split('.')[0],now+400*day);
 now+=2*day;
 assert.equal((await invoke(reservations,renewed)).code,401);
 for(const cookie of [null,oldCookie+'.extra',oldCookie]){
  const blocked=await invoke(auth,cookie);
  assert.deepEqual(blocked.body,{ok:false});assert.equal(blocked.headers['Set-Cookie'],undefined);
 }
 assert.equal(searches,1);
 assert.match((await invoke(auth,renewed,'DELETE')).headers['Set-Cookie'],/Max-Age=0$/);
});
test('Wallet login verifies existing Falconi password, fails closed and issues scoped HttpOnly cookie',async()=>{
 const old=process.env.HILLSIDE_WALLET_SESSION_SECRET;process.env.HILLSIDE_WALLET_SESSION_SECRET='test-session-only';
 try{for(const outcome of ['accepted','wrong','offline','bad-response']){
  let calls=0;const h=createAuthHandler({fetcher:async(url,options)=>{calls++;assert.equal(url,'https://falconi-messenger.vercel.app/api/auth');assert.equal(JSON.parse(options.body).password,'test-only');if(outcome==='offline')throw Error('offline');return {ok:outcome!=='wrong',json:async()=>({ok:outcome==='accepted'})};}});
  const res={headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(b){this.body=b;return this;}};
  await h({method:'POST',body:{password:'test-only'}},res);assert.equal(calls,1);
  if(outcome==='accepted'){assert.equal(res.code,200);assert.match(res.headers['Set-Cookie'],/HttpOnly; Secure; SameSite=Strict/);assert.ok(isAuthorized({headers:{cookie:res.headers['Set-Cookie'].split(';')[0]}}));}
  else{assert.ok([401,503].includes(res.code));assert.equal(res.headers['Set-Cookie'],undefined);}
 }}finally{if(old===undefined)delete process.env.HILLSIDE_WALLET_SESSION_SECRET;else process.env.HILLSIDE_WALLET_SESSION_SECRET=old;}
});
