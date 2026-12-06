import {createHash} from 'node:crypto';

// Use the existing signed HALL3000 dispatcher. The caller supplies the currently
// verified reservation and the hash of its original SMS history read.
const sha=value=>createHash('sha256').update(value).digest('hex');
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const normalize=value=>String(value||'').replace(/[\s().-]/g,'').replace(/^00/,'+');
const prefix='hs18:owner-plain-sms:v1:';

export function createOwnerPlainSms({store,reader,send,prepareText,smsLength,contextFromMessage,contextOf,env=process.env}) {
 return async(req,res)=>{
  const b=req.body;
  if(b.action==='fireplace-sms'||b.action==='fireplace-sms-status')
   return fireplaceSms(req,res,{store,reader,send,prepareText,smsLength,env});
  if(env.VERCEL_ENV!=='production'&&b.action!=='owner-plain-sms-status')
   return res.status(403).json({ok:false,reason:'production_required'});
  if(!b.reservation||!hex(b.contentHash)||!hex(b.recipientHash))
   return res.status(400).json({ok:false,reason:'bound_stay_content_and_recipient_required'});
  const id=sha(JSON.stringify([b.reservation.id,b.reservation.resId,b.reservation.voucher,b.reservation.apt,b.reservation.arrival,b.reservation.departure,b.recipientHash,b.contentHash]));
  const key=prefix+id;
  function reply(record) {
   return res.status(200).json({ok:true,id,status:record?.status||'absent',historySaved:!!record,sms_id:record?.sms_id||null,providerHttp:record?.providerHttp||null});
  }
  try {
   if(b.action==='owner-plain-sms-status'){
    const raw=await store(['GET',key]);
    return reply(raw?JSON.parse(raw):null);
   }
   if(!hex(b.ownerCaptureHash)||!hex(b.historyReadHash)||typeof b.text!=='string'||!b.text
       ||sha(b.text)!==b.contentHash||prepareText(b.text)!==b.text||!(smsLength(b.text)<=459))
    return res.status(400).json({ok:false,reason:'approved_sms_wire_text_and_history_required'});
   const stay=await reader.smsRecipient(b.reservation,b.guestDebtReminder===true?'guest_debt':'owner');
   const phone=normalize(stay.phone);
   if(!/^\+?\d{8,15}$/.test(phone)||sha(phone)!==b.recipientHash)
    return res.status(409).json({ok:false,reason:'current_reservation_phone_mismatch'});
   const context=await contextFromMessage(b.text);
   const exact=stay.alf?contextOf({context:{alf:stay.alf,apt:String(stay.apt),state:'none'}}):null;
   if(context&&context.stay!==exact?.stay)
    return res.status(409).json({ok:false,reason:'link_not_from_exact_reservation'});
   const pending={status:'pending',at:Date.now()};
   if(await store(['SET',key,JSON.stringify(pending),'NX'])!=='OK'){
    const prior=await store(['GET',key]);
    return reply(prior?JSON.parse(prior):pending);
   }
   const sent=await send(req,{to:phone,text:b.text});
   const results=sent.body?.results;
   const result=results?.length===1&&normalize(results[0]?.number)===phone?results[0]:null;
   const accepted=result?.ok===true&&!!result.sms_id;
   const record={status:accepted?'accepted':Number.isInteger(result?.err)&&result.err>0?'rejected':'unknown',
                 sms_id:accepted?result.sms_id:null,providerHttp:sent.code,at:Date.now()};
   if(await store(['SET',key,JSON.stringify(record)])!=='OK')
    return res.status(503).json({ok:false,reason:'provider_outcome_pending_read_only'});
   return reply(record);
  }catch{
   return res.status(503).json({ok:false,reason:'read_original_sms_history_before_retry'});
  }
 };
}

const reserveDays="for _,k in ipairs(KEYS) do if redis.call('EXISTS',k)==1 then return 0 end end for _,k in ipairs(KEYS) do redis.call('SET',k,ARGV[1]) end return 1";
const recordDays="for _,k in ipairs(KEYS) do redis.call('SET',k,ARGV[1]) end return 1";

async function fireplaceSms(req,res,{store,reader,send,prepareText,smsLength,env}){
 const b=req.body,r=b.reservation,days=b.fireplaceDays;
 if(env.VERCEL_ENV!=='production')return res.status(403).json({ok:false,reason:'production_required'});
 if(!r||!Array.isArray(days)||days.length<1||days.length>90||new Set(days).size!==days.length||
    days.some(d=>typeof d!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(d)||d<r.arrival||d>r.departure)||
    !hex(b.contentHash)||!hex(b.recipientHash)||!hex(b.noticeId))
  return res.status(400).json({ok:false,reason:'exact_fireplace_stay_days_required'});
 const keys=days.map(day=>'hs18:fireplace-sms:v1:'+sha(JSON.stringify([r.id,r.resId,r.voucher,r.apt,r.arrival,r.departure,day])));
 const pending={status:'pending',at:Date.now()};
 const reply=record=>res.status(200).json({ok:true,status:record?.status||'absent',
  historySaved:!!record,sms_id:record?.sms_id||null,providerHttp:record?.providerHttp||null});
 const prior=async()=>{for(const k of keys){const found=await store(['GET',k]);if(found)return JSON.parse(found)}return null;};
 try{
  if(b.action==='fireplace-sms-status')return reply(await prior());
  if(!hex(b.historyReadHash)||typeof b.text!=='string'||sha(b.text)!==b.contentHash)
   return res.status(400).json({ok:false,reason:'fireplace_text_and_history_required'});
  const stay=await reader.smsRecipient(r,b.fireplaceReminderAfterCheckout===true?'checkout_fireplace':'active'),phone=normalize(stay.phone);
  const link=typeof stay.alf==='string'&&/^[A-Za-z0-9_-]{6,32}$/.test(stay.alf)?'https://alfred.previo.app/login/'+stay.alf:null;
  const links=b.text.match(/https?:\/\/[^\s]+/g)||[];
  const wire=prepareText(b.text);
  if(!link||links.length!==1||links[0]!==link||!/(?:krbu|kaminnutzung|fireplace use|fireplace fee)/iu.test(b.text)||
     !/^\+?\d{8,15}$/.test(phone)||sha(phone)!==b.recipientHash||!wire||!(smsLength(wire)<=459))
   return res.status(409).json({ok:false,reason:'current_fireplace_stay_link_or_recipient_mismatch'});
  if(await store(['EVAL',reserveDays,keys.length,...keys,JSON.stringify(pending)])!==1)
   return reply(await prior()||pending);
  const sent=await send(req,{to:phone,text:wire});
  const results=sent.body?.results;
  const result=results?.length===1&&normalize(results[0]?.number)===phone?results[0]:null;
  const accepted=result?.ok===true&&!!result.sms_id;
  const record={status:accepted?'accepted':Number.isInteger(result?.err)&&result.err>0?'rejected':'unknown',
   sms_id:accepted?result.sms_id:null,providerHttp:sent.code,at:Date.now()};
  if(await store(['EVAL',recordDays,keys.length,...keys,JSON.stringify(record)])!==1)
   return res.status(503).json({ok:false,reason:'provider_outcome_pending_read_only'});
  return reply(record);
 }catch{
  return res.status(503).json({ok:false,reason:'read_original_fireplace_sms_history_before_retry'});
 }
}
