import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createEndpoint} from '../api/manager-dispatch.js';
import {smsDelivery} from '../lib/sms-delivery.js';
import {generateKeyPairSync,sign} from 'node:crypto';

const sent={sms_id:'123456789',number:'+420700222111',ok:true};
const env={SMS_LOGIN:'fixture',SMS_PASSWORD:'fixture',VERCEL_ENV:'production'};
const response=(report)=>new Response(`<result><err>0</err><inbox><delivery_report>${report}</delivery_report></inbox></result>`);
const report=(status,id=sent.sms_id,number=sent.number)=>`<item><idsms>${id}</idsms><number>${number}</number><time>20261217T130805</time><status>${status}</status></item>`;

test('reads the delivery report for the exact submitted message, without deleting provider data',async()=>{
  const transport=async input=>{
    const url=new URL(input);
    assert.equal(url.origin,'https://api.smsbrana.cz');
    assert.equal(url.searchParams.get('action'),'inbox');
    assert.equal(url.searchParams.has('delete'),false);
    return response(report(1,'99')+report(1,sent.sms_id,'+420700333111')+report(1));
  };
  assert.deepEqual(await smsDelivery(sent,env,transport),
    {deliveryStatus:'delivered',deliveryTime:'20261217T130805'});
});

test('missing report or a negative carrier status is never confirmed delivery',async()=>{
  assert.deepEqual(await smsDelivery(sent,env,async()=>response('')),{deliveryStatus:'unconfirmed'});
  assert.equal((await smsDelivery(sent,env,async()=>response(report(3)))).deliveryStatus,'undelivered');
  assert.equal((await smsDelivery(sent,{...env,VERCEL_ENV:'preview'},async()=>assert.fail())).deliveryStatus,'unconfirmed');
});

test('signed dispatcher enriches the original SMS receipt with the provider status',async()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const at=Date.now();
  const payload=Buffer.from(JSON.stringify({action:'status',id:'fixture',readDelivery:true})).toString('base64url');
  const signature=sign(null,Buffer.from(`hs18-manager-dispatch-v1\n${at}\n${payload}`),privateKey).toString('base64url');
  const handler=createEndpoint({
    env:{...env,HILLSIDE_MANAGER_DISPATCH_PUBLIC_KEY:publicKey.export({format:'der',type:'spki'}).toString('base64url')},
    dispatch:async (req,res)=>{
      assert.equal(req.body.action,'status');
      res.status(200).json({ok:true,status:'accepted',result:{results:[sent]}});
    },
    delivery:async record=>{
      assert.equal(record.sms_id,sent.sms_id);
      return {deliveryStatus:'delivered'};
    },
  });
  const res={setHeader(){},status(code){this.code=code;return this;},json(body){this.body=body;}};
  await handler({method:'POST',body:{at,payload,signature}},res);
  assert.equal(res.code,200);
  assert.deepEqual(res.body,{ok:true,status:'accepted',result:{results:[sent]},deliveryStatus:'delivered'});
});
