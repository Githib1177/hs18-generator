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
   const stay=await reader.smsRecipient(b.reservation);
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
