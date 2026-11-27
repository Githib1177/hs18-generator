import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createOwnerPlainSms} from '../lib/owner-plain-sms.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const phone = '+420700000001';
const text = 'Isolated test';
const request = {action:'owner-plain-sms', reservation:{id:'1',resId:'2',voucher:'test-stay',apt:'1',arrival:'2026-11-27',departure:'2026-11-29'},
 contentHash:hash(text),recipientHash:hash(phone),text,ownerCaptureHash:hash('owner'),historyReadHash:hash('history')};
function fixture(options={}) {
 const data = new Map();
 let submissions=0;
 const handler=createOwnerPlainSms({
  store:async([action,key,value,mode])=>{
   if(action==='GET')return data.get(key);
   if(mode==='NX'&&data.has(key))return null;
   data.set(key,value);
   return 'OK';
  },
  reader:{smsRecipient:async()=>({phone,alf:'TEST',apt:'1'})},
  send:async()=>{
   submissions++;
   if(options.timeout)throw Error('simulated timeout');
   return {code:200,body:{results:[{number:phone,ok:true,err:0,sms_id:'test-provider-id'}]}};
  },
  prepareText:value=>value.trim(),
  smsLength:value=>value.length,
  contextFromMessage:async()=>options.foreign ? {stay:'other'} : null,
  contextOf:()=>({stay:'exact'}),
  env:{VERCEL_ENV:options.preview?'preview':'production'}
 });
 return {submissions:()=>submissions, async run(body=request){
  const res={statusCode:200,status(code){this.statusCode=code;return this;},json(result){return {...result,http:this.statusCode};}};
  return handler({body},res);
 }};
}

test('same exact approved SMS invokes provider once under concurrency and readback',async()=>{
 const f=fixture();
 await Promise.all([f.run(),f.run()]);
 assert.equal(f.submissions(),1);
 const readback=await f.run({...request,action:'owner-plain-sms-status',text:undefined});
 assert.equal(readback.status,'accepted');
 assert.equal(readback.sms_id,'test-provider-id');
});

test('unknown after a claimed attempt is never resubmitted',async()=>{
 const f=fixture({timeout:true});
 assert.equal((await f.run()).http,503);
 assert.equal((await f.run()).status,'pending');
 assert.equal(f.submissions(),1);
});

test('changed content, recipient, or unrelated link and preview never send',async()=>{
 const f=fixture({foreign:true});
 assert.equal((await f.run({...request,text:'Changed'})).http,400);
 assert.equal((await f.run({...request,recipientHash:hash('different phone')})).http,409);
 assert.equal((await f.run()).reason,'link_not_from_exact_reservation');
 assert.equal(f.submissions(),0);
 const preview=fixture({preview:true});
 assert.equal((await preview.run()).http,403);
 assert.equal(preview.submissions(),0);
});
