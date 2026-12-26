const crypto = require('node:crypto');
const {LEGACY_GUEST_PORTAL_ORIGIN,GUEST_PORTAL_ORIGIN}=require('./guest-domains.cjs');
const EVENTS='hs18:registry:v1:events';
const HISTORY='hs18:message-history:v1';
const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
function normalizeAlf(value){
  let v=String(value||'').trim();
  if(/^https?:/i.test(v)){
    const u=new URL(v);
    if(u.protocol!=='https:'||u.hostname!=='alfred.previo.app')throw new Error('Neplatný odkaz Alfréda.');
    v=u.pathname.match(/^\/login\/([A-Za-z0-9_-]+)\/?$/)?.[1]||'';
  }
  if(!/^[A-Za-z0-9_-]{4,80}$/.test(v))throw new Error('Chybí jednoznačná reference Alfréda.');
  return v;
}
function contextOf(body){
  const c=body?.context;
  if(!c)return null;
  if(!['none','paid','unpaid','done'].includes(c.state)||!['1','2','3'].includes(String(c.apt)))throw new Error('Zkontrolujte stav a apartmán (1–3).');
  const stay=hash(normalizeAlf(c.alf));
  const stage=c.state==='done'?'PIN_RELEASE':`PORTAL_${c.state.toUpperCase()}`;
  return {stay,stage,state:c.state,apt:String(c.apt),key:`hs18:registry:v1:claim:${hash(stay+'|'+stage)}`};
}
function contextFromText(text){
  const urls=String(text||'').match(/https:\/\/(?:hillside18-guest-portal\.vercel\.app|guest\.hillside18\.cz)\/[^\s]*/g)||[];
  if(urls.length!==1)return null;
  const u=new URL(urls[0]);
  const flags=['paid','unpaid','done'].filter(k=>u.searchParams.get(k)==='1');
  if(flags.length>1)throw new Error('Odkaz obsahuje neslučitelné stavy. Vytvořte jej znovu.');
  const state=flags[0]||'none';
  if(state!=='done'&&u.searchParams.has('door'))throw new Error('PIN nesmí být v odkazu před dokončením.');
  return contextOf({context:{alf:u.searchParams.get('alf'),apt:u.searchParams.get('apt'),state}});
}
function authorized(req){
  const expected=String(process.env.HISTORY_ACCESS_KEY||'');const supplied=String(req.headers?.['x-history-key']||'');
  const a=Buffer.from(expected),b=Buffer.from(supplied);
  return !!expected&&a.length===b.length&&crypto.timingSafeEqual(a,b);
}
async function contextFromMessage(text){
  const short=String(text||'').match(/https:\/\/(?:hs18-generator\.vercel\.app|messenger\.hillside18\.cz)\/s\/[^\s]+/g)||[];
  if(!short.length)return contextFromText(text);
  if(short.length!==1||contextFromText(text))throw new Error('SMS musí obsahovat jeden odkaz na pobyt.');
  const url=new URL(short[0]),match=/^\/s\/([A-Za-z0-9_-]{22})(?:\/(en|de))?$/.exec(url.pathname);
  if(!match||url.search||url.hash)throw new Error('Neplatný krátký odkaz. Vytvořte jej znovu.');
  const raw=await redis(['GET','hs18:guest-link:'+match[1]]);
  if(!raw)throw new Error('Krátký odkaz již není dostupný. Vytvořte jej znovu.');
  const target=JSON.parse(raw)[match[2]||'cs'];
  if(typeof target!=='string'||![LEGACY_GUEST_PORTAL_ORIGIN,GUEST_PORTAL_ORIGIN].includes(new URL(target).origin))throw new Error('Neplatný cíl odkazu.');
  const context=contextFromText(target);
  if(!context)throw new Error('Odkaz neobsahuje platný pobyt.');
  return {...context,shortPath:url.pathname,shortOrigin:url.origin};
}
async function redis(command){
  const url=process.env.UPSTASH_REDIS_REST_URL||process.env.KV_REST_API_URL||process.env.UPSTASH_REDIS_REST_KV_REST_API_URL;
  const token=process.env.UPSTASH_REDIS_REST_TOKEN||process.env.KV_REST_API_TOKEN||process.env.UPSTASH_REDIS_REST_KV_REST_API_TOKEN;
  if(!url||!token)throw new Error('Registry storage unavailable');
  const response=await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(command),signal:AbortSignal.timeout(10000)});
  const data=await response.json();
  if(!response.ok||data.error)throw new Error('Registry storage failed');
  return data.result;
}
async function bootstrap(){
  const raw=await redis(['GET',HISTORY]);
  if(!raw)return;
  const rows=JSON.parse(raw);
  if(!Array.isArray(rows))throw new Error('Invalid history');
  for(const row of rows){
    if(!row.id)continue;
    try{
      const c=contextOf({context:{alf:row.alf,apt:String(row.apt),state:row.state||'none'}});
      // No PIN, guest login link, name, phone or message text in the ledger.
      const event={id:'legacy:'+row.id,stay:c.stay,stage:c.stage,state:c.state,apt:c.apt,at:row.ts,status:'reported_success',source:'generator-history',channel:'sms'};
      await redis(['HSETNX',EVENTS,event.id,JSON.stringify(event)]);
    }catch(error){
      // Keep invalid legacy rows intact. A storage failure must not be swallowed.
      if(error.message.startsWith('Registry'))throw error;
    }
  }
}
async function checkContext(context){
  await bootstrap();
  const rows=await redis(['HVALS',EVENTS]);
  const duplicate=(rows||[]).map(x=>JSON.parse(x)).some(x=>x.stay===context.stay&&x.stage===context.stage&&['reported_success','accepted','unknown','pending','rejected'].includes(x.status));
  const claimed=await redis(['GET',context.key]);
  return {duplicate:duplicate||!!claimed,stage:context.stage,automaticSendEnabled:true,automaticSendRequires:"authenticated-manager-dispatch-and-business-authorization",reason:duplicate||claimed?'Stejný pobyt a stav již mají odeslání nebo nevyřešený pokus. Opakování je zablokováno.':'V registru nebyla nalezena stejná událost. Odeslání vyžaduje ověřené podklady; automatickou větev provádí přihlášený manažer.'};
}
async function claim(context,storage=redis){
  const id=crypto.randomUUID();
  const event={id,stay:context.stay,stage:context.stage,state:context.state,apt:context.apt,at:Date.now(),status:'pending',source:'generator',channel:'sms',manualResend:!!context.manualResend,repeatOf:context.repeatOf||null,...(context.managerAttempt?{managerAttempt:context.managerAttempt,authorizationHash:context.authorizationHash}:{})};
  if(context.shortPath){event.shortPath=context.shortPath;event.shortOrigin=context.shortOrigin;}
  // Atomic intent+ledger: cancellation cannot miss a claim between SET and HSET.
  const result=await storage(['EVAL',"if redis.call('EXISTS',KEYS[2])==1 then return false end if not redis.call('SET',KEYS[1],ARGV[1],'NX') then return false end redis.call('HSET',KEYS[3],ARGV[2],ARGV[3]); return 'OK'",3,context.key,'hs18:cancellation:v1:'+context.stay,EVENTS,JSON.stringify({id,status:'pending',at:event.at}),id,JSON.stringify(event)]);
  if(result!=='OK')return null;
  return event;
}
async function finish(context,event,results,storage=redis){
  const status=results.some(r=>r.ok)?'accepted':results.some(r=>r.err===null)?'unknown':'rejected';
  // Per-recipient outcome, without storing raw phone numbers or SMS contents.
  const next={...event,status,results:results.map(r=>({recipient:hash(r.number),...(event.shortPath&&r.ok?{last3:String(r.number).slice(-3)}:{}),ok:r.ok,err:r.err,sms_id:r.sms_id||null})),finishedAt:Date.now()};
  await storage(['HSET',EVENTS,event.id,JSON.stringify(next)]);
  await storage(['SET',context.key,JSON.stringify({id:event.id,status,at:next.finishedAt})]);
}

module.exports={EVENTS,HISTORY,hash,normalizeAlf,contextOf,contextFromText,contextFromMessage,authorized,redis,bootstrap,checkContext,claim,finish};

