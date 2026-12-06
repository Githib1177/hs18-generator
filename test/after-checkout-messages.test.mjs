import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createOwnerPlainSms} from '../lib/owner-plain-sms.js';
import {createPrevioReader} from '../lib/previo-reservations.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
const reservation={id:'11',resId:'123',voucher:'fixture-stay',apt:'1',arrival:'2026-12-04',departure:'2026-12-06'};
const phone='+420700000001';
const link='https://alfred.previo.app/login/TESTCODE';
const note='Thank you for staying with us. The fireplace fee is unpaid: '+link;
const common={reservation,recipientHash:hash(phone),contentHash:hash(note),text:note,
 ownerCaptureHash:hash('owner'),historyReadHash:hash('history'),noticeId:hash('notice'),fireplaceDays:['2026-12-05']};

function fixture({statusId=9,unpaid=true,consistingOfFireplace=true,ota=false}={}){
 const storeData=new Map();
 let submitted=0,folioReads=0;
 const reader=createPrevioReader({env:{PREVIO_API_KEY:'synthetic'},fetcher:async(url,request)=>{
  if(url.endsWith('/get')) return new Response('<hotel><hotId>763519</hotId><isTest>false</isTest></hotel>');
  if(url.includes('/account?')) {
   folioReads++;
   return Response.json({resId:123,groupAccount:{curId:1,items:[
    {comId:11,price:500,count:2,paid:unpaid?500:1000,owner:ota?{type:'ota'}:null,
     name:consistingOfFireplace?'Nutzung des Kamins':'Another service'}
   ]}});
  }
  assert.equal(new URL(url).pathname,'/x1/hotel/searchReservations');
  if(statusId===9&&!request.body.includes('<cosId>9</cosId>')) return new Response('<reservations/>');
  return new Response('<reservations><reservation><comId>11</comId><resId>123</resId><voucher>fixture-stay</voucher>'+
   '<object><name>Apt 1</name></object><term><from>2026-12-04 16:00:00</from><to>2026-12-06 10:11:43</to></term>'+
   '<status><statusId>'+statusId+'</statusId></status><contactPerson><name>Test Guest</name><phone>'+phone+'</phone></contactPerson>'+
   '<alfredCodeList><alfredCode><type>room</type><code>TESTCODE</code></alfredCode></alfredCodeList>'+
   '</reservation></reservations>');
 }});
 const store=async([action,key,value,mode,...more])=>{
  if(action==='GET')return storeData.get(key)||null;
  if(action==='SET'){
   if(mode==='NX'&&storeData.has(key))return null;
   storeData.set(key,value);
   return 'OK';
  }
  if(action==='EVAL'){
   const [body]=[mode,...more].slice(value);
   const keys=[mode,...more].slice(0,value);
   if(key.includes('EXISTS')&&keys.some(k=>storeData.has(k)))return 0;
   for(const k of keys)storeData.set(k,body);
   return 1;
  }
  throw Error('Unexpected test storage operation');
 };
 const endpoint=createOwnerPlainSms({store,reader,prepareText:text=>text.trim(),
  smsLength:text=>text.length,contextFromMessage:async()=>null,contextOf:()=>({stay:'fixture'}),
  send:async()=>{submitted++;return {code:200,body:{results:[{number:phone,ok:true,err:0,sms_id:'simulated'}]}};},
  env:{VERCEL_ENV:'production'}});
 async function call(body){
  const res={status(n){this.code=n;return this;},json(out){return {...out,code:this.code};}};
  return endpoint({body:{...common,...body}},res);
 }
 return {call,reader,get submitted(){return submitted;},get folioReads(){return folioReads;}};
}

test('completed fireplace debt sends once through the signed outbound handler contract',async()=>{
 const t=fixture();
 const body={action:'fireplace-sms',fireplaceReminderAfterCheckout:true};
 assert.equal((await t.call(body)).status,'accepted');
 assert.equal((await t.call(body)).status,'accepted');
 assert.equal(t.submitted,1);
});

test('completed paid, OTA-only or non-fireplace debt cannot send a fireplace reminder',async()=>{
 for(const t of [fixture({unpaid:false}),fixture({ota:true}),fixture({consistingOfFireplace:false})]){
  const body={action:'fireplace-sms',fireplaceReminderAfterCheckout:true};
  assert.equal((await t.call(body)).code,503);
  assert.equal(t.submitted,0);
  assert.equal(t.folioReads,1);
 }
});

test('owner-approved ordinary SMS permits status 9 even with paid account',async()=>{
 const t=fixture({unpaid:false});
 assert.equal((await t.call({action:'owner-plain-sms'})).status,'accepted');
 assert.equal(t.folioReads,0);
 assert.equal(t.submitted,1);
});

test('a conventional debt reminder uses actual guest-only folio balance, not paid-per-unit',async()=>{
 const unpaid=fixture(),paid=fixture({unpaid:false}),ota=fixture({ota:true});
 const request={action:'owner-plain-sms',guestDebtReminder:true};
 assert.equal((await unpaid.call(request)).status,'accepted');
 for(const t of [paid,ota]){
  assert.equal((await t.call(request)).code,503);
  assert.equal(t.submitted,0);
 }
});

test('cancelled stay remains excluded from the recipient lookup for both message types',async()=>{
 const t=fixture({statusId:7});
 assert.equal((await t.call({action:'owner-plain-sms'})).code,503);
 assert.equal((await t.call({action:'fireplace-sms',fireplaceReminderAfterCheckout:true})).code,503);
 assert.equal(t.submitted,0);
 assert.equal(t.folioReads,0);
});

test('read-only message history accepts status 9 and leaves the guest link lookup contract alone',async()=>{
 const t=fixture();
 const read=await t.reader.messageHistoryDetail(reservation);
 assert.equal(read.statusId,'9');
 assert.equal(read.voucher,reservation.voucher);
 await assert.rejects(t.reader.historyDetail(reservation));
 assert.equal(t.submitted,0);
});
