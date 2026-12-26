import test from 'node:test';
import assert from 'node:assert/strict';
import registry from '../lib/registry.cjs';
import {createGuestLinkHandler} from '../api/guest-link.js';
import {createPinNoticeSender,pinNoticeContext,pinNoticeStage,readPinNotice,registerDeliveredLink} from '../lib/pin-release-sms.js';
import {guestReferenceKey} from '../lib/live-guest-link.js';
import domains from '../lib/guest-domains.cjs';

const reference={id:'501',resId:'701',voucher:'EXP-RELEASE-FIXTURE',apt:'3',arrival:'2026-12-28',departure:'2027-01-01'};
const releaseAt=Date.parse('2026-12-28T10:00:00Z');
const phone='+12025550123';
const code=String(23*401);
const alf='RELEASEFIXTURE';
const linkId='M'.repeat(22),link=domains.MESSENGER_ORIGIN+'/s/'+linkId+'/en';
const target=domains.LEGACY_GUEST_PORTAL_ORIGIN+'/?apt=3&alf='+alf;
const source={...reference,alf,guestAlf:alf,accessCode:code,accessConfirmed:true,checkinComplete:true,
 paymentComplete:true,releaseAt:new Date(releaseAt).toISOString(),expiresAt:'2027-01-01T09:00:00Z'};
const response=()=>({code:200,body:null,setHeader(){},status(code){this.code=code;return this;},
 json(body){this.body=body;return this;},end(){return this;}});

function setup({prior='SMS',cancelled=false,result='accepted'}={}){
 const hash=registry.hash(alf);
 const values=new Map([
  [guestReferenceKey(linkId),JSON.stringify({reservation:reference,roomAlf:alf})],
  ['hs18:guest-link:'+linkId,JSON.stringify({en:target})]
 ]);
 if(cancelled)values.set('hs18:cancellation:v1:'+hash,'{"status":"revoked"}');
 const receipt={stay:hash,channel:'sms',stage:'PORTAL_NONE',status:'accepted',at:releaseAt-3600000,finishedAt:releaseAt-3600000,
  shortPath:'/s/'+linkId+'/en',shortOrigin:domains.MESSENGER_ORIGIN,
  results:[{ok:true,sms_id:'37',recipient:registry.hash(phone)}]};
 const events=new Map(prior==='SMS'?[['previous',JSON.stringify(receipt)]]:[]),wire=[];
 const store=async ([cmd,key,...args])=>{
  if(cmd==='GET')return values.get(key)??null;
  if(cmd==='SET'){values.set(key,args[0]);return 'OK';}
  if(cmd==='HVALS')return [...events.values()];
  if(cmd==='HGET')return events.get(args[0])??null;
  if(cmd==='HSET'||cmd==='HSETNX'){if(cmd==='HSET'||!events.has(args[0]))events.set(args[0],args[1]);return 1;}
  assert.equal(cmd,'EVAL');
  if(key.includes('EXISTS')){
   const [,claim,barrier,ledger,pending,id,event]=args;
   assert.equal(ledger,registry.EVENTS);
   if(values.has(claim)||values.has(barrier))return null;
   values.set(claim,pending);events.set(id,event);return 'OK';
  }
  const [,ledger,id,expected,updated]=args;
  assert.equal(ledger,registry.EVENTS);
  if(events.get(id)!==expected)return 0;
  events.set(id,updated);return 1;
 };
 const sender=createPinNoticeSender({store,
  send:async(numbers,text)=>{
   wire.push({numbers,text});
   return [{number:numbers[0],ok:result==='accepted',err:result==='accepted'?0:null,sms_id:result==='accepted'?'38':null}];
  },
  delivery:async sent=>{
   assert.equal(sent.sms_id,'38');assert.equal(sent.number,phone);
   return {deliveryStatus:'delivered',deliveryTime:'20261228T110108'};
  }
 });
 const run=(at=releaseAt,more={})=>sender({reference,source,recipient:{phone,alf},at,...more});
 const page=async (at,actual=source,actualLink=link)=>{
  const path=new URL(actualLink).pathname;
  const res=response();
  const handler=createGuestLinkHandler({store,now:()=>at,env:{VERCEL_ENV:'production'},reader:{
   historyDetail:async()=>({...actual,statusId:cancelled?'7':'2'}),detail:async()=>actual
  }});
  await handler({method:'GET',headers:{origin:domains.GUEST_PORTAL_ORIGIN},query:{id:path.split('/')[2],lang:'en',view:'1'}},res);
  return res;
 };
 return {run,page,wire,store,events};
}

test('one notice to the current Previo contact when the original page publishes, with separate delivery proof',async()=>{
 const {run,page,wire,store}=setup();
 assert.equal(new URL((await page(releaseAt-1)).body.url).searchParams.has('door'),false);
 await run(releaseAt-1);
 assert.equal(wire.length,0);
 await Promise.all([run(),run()]);
 assert.equal(wire.length,1);
 assert.deepEqual(wire[0].numbers,[phone]);
 const text=wire[0].text;
 assert.match(text,/^Apartment 3 is ready/);
 assert.equal(text.match(/https:\/\/\S+/g)[0],link);
 assert.equal(text.includes(code),false);
 const pageAfter=await page(releaseAt,source,text.match(/https:\/\/\S+/g)[0]);
 assert.equal(new URL(pageAfter.body.url).searchParams.get('door'),code);
 await run(releaseAt+60000);
 const saved=await readPinNotice(store,pinNoticeContext(reference,alf));
 assert.equal(saved.stage,pinNoticeStage);
 assert.equal(saved.status,'accepted');
 assert.equal(saved.deliveryStatus,'delivered');
 assert.equal(saved.results[0].sms_id,'38');
 assert.equal(JSON.stringify(saved).includes(phone),false);
 assert.equal(wire.length,1);
});

test('a prepared link alone sends nothing, and a verified portal delivery can supply that same URL',async()=>{
 const {run,wire,store}=setup({prior:null});
 await run();
 assert.equal(wire.length,0);
 const proof={reservation:reference,url:link,evidenceId:'status:'+'f'.repeat(64),observedAt:'2026-12-26T10:00:00Z'};
 assert.equal(await registerDeliveredLink(store,{...proof,reservation:{...reference,voucher:'different'}}),false);
 assert.equal(await registerDeliveredLink(store,proof),true);
 await run();
 assert.equal(wire.length,1);
 assert.ok(wire[0].text.endsWith(link));
});

test('a cancelled stay sends no notice even if cancellation lands before the existing registry claim',async()=>{
 const {run,wire,page}=setup({cancelled:true});
 await run();
 assert.equal(wire.length,0);
 assert.equal((await page(releaseAt)).code,410);
});

test('changing the confirmed arrival after acceptance and unknown gateway outcomes never resend',async()=>{
 for(const result of ['accepted','unknown']){
  const {run,wire}=setup({result});
  await run();
  const moved={...source,releaseAt:'2026-12-28T14:00:00Z'};
  await run(Date.parse(moved.releaseAt),{source:moved});
  assert.equal(wire.length,1);
 }
});

