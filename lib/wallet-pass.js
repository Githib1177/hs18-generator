export function alfredDetails(input){
 let code=String(input||'').trim();
 if(code.startsWith('https://')){const u=new URL(code);if(u.origin!=='https://alfred.previo.app'||u.search||u.hash||u.username||u.password)throw new Error('Neplatný Alfréd kód.');code=/^\/login\/([A-Za-z0-9]{6,32})\/?$/.exec(u.pathname)?.[1]||'';}
 if(!/^[A-Za-z0-9]{6,32}$/.test(code))throw new Error('Neplatný Alfréd kód.');return {code,url:'https://alfred.previo.app/login/'+code};
}
export function walletStateAt(stay,body,now){
 if(now>=stay.expiresAt)return 'expired';
 const ready=body.testCode!=='TEST'&&now>=stay.releaseAt&&body.checkinComplete===true&&
  body.paymentComplete===true&&body.accessConfirmed===true&&/^\d{4}$/.test(body.doorCode||'');
 return ready?'ready':'pending';
}
export function buildWalletObject(stay,body,config,now=Date.now()){
 const alf=alfredDetails(body.alfred),lang=['cs','en','de'].includes(body.lang)?body.lang:'cs';
 if(!/^[1-4]$/.test(body.apartment)||!Number.isFinite(stay.expiresAt)||!Number.isFinite(stay.releaseAt)||stay.releaseAt>=stay.expiresAt)throw new Error('Neplatný apartmán nebo platnost pobytu.');
 const state=walletStateAt(stay,body,now);
 const expired=state==='expired',ready=state==='ready';
 const t={cs:['ALFRÉD • CHECK-IN','KÓD HLAVNÍCH DVEŘÍ','Apartmán','Online check-in a správa pobytu','Pokyny','Dokončete check-in a platbu. Kód dveří doplní recepce po ověření podmínek.','Zadejte kód na klávesnici hlavních dveří.','Moje rezervace v Alfrédovi','Podpora na místě','POBYT UKONČEN'],en:['ALFRED • CHECK-IN','MAIN DOOR CODE','Apartment','Online check-in and stay management','Instructions','Complete check-in and payment. Reception will add the door code after verifying the requirements.','Enter this code on the main entrance keypad.','My reservation in Alfred','On-site support','STAY ENDED'],de:['ALFRED • CHECK-IN','HAUSTÜRCODE','Apartment','Online-Check-in und Buchungsverwaltung','Hinweise','Bitte Check-in und Zahlung abschließen. Die Rezeption ergänzt den Türcode nach Prüfung der Voraussetzungen.','Geben Sie diesen Code an der Tastatur der Haustür ein.','Meine Buchung in Alfred','Betreuung vor Ort','AUFENTHALT BEENDET']}[lang];
 const loc=value=>({defaultValue:{language:lang,value}});
 const object={id:config.issuerId+'.'+stay.passId,classId:config.issuerId+'.'+config.classSuffix,genericType:'GENERIC_RESERVATIONS',state:expired?'EXPIRED':'ACTIVE',cardTitle:loc('Hillside 18'),logo:{sourceUri:{uri:'https://hillside18-guest-portal.vercel.app/assets/hillside-logo.png'},contentDescription:loc('Hillside 18')},hexBackgroundColor:'#183D32',subheader:loc(expired?t[9]:ready?t[2]+' '+body.apartment+' · '+t[1]:t[2]),header:loc(ready?body.doorCode:body.apartment),textModulesData:[{id:'apartment',header:t[2],body:body.apartment},{id:'support',header:t[8],body:'+420 731 990 087'},...(ready?[{id:'door',header:t[1],body:body.doorCode}]:[]),{id:'alfred',header:t[3],body:alf.url},...(!expired?[{id:'instructions',header:t[4],body:ready?t[6]:t[5]}]:[])],linksModuleData:{uris:[{id:'support',uri:'tel:+420731990087',description:t[8]+' · +420 731 990 087'},{id:'contact',uri:'https://hs18-generator.vercel.app/hillside-support.vcf',description:{cs:'Uložit kontakt podpory',en:'Save support contact',de:'Kontakt der Betreuung speichern'}[lang]},{id:'whatsapp',uri:'https://wa.me/420731990087',description:'WhatsApp'},{id:'alfred',uri:alf.url,description:t[3]}]},validTimeInterval:{end:{date:new Date(stay.expiresAt).toISOString()}}};
 if(stay.startsAt!==undefined){
  if(!Number.isFinite(stay.startsAt)||stay.startsAt>=stay.expiresAt)throw new Error('Neplatný začátek pobytu.');
  object.validTimeInterval.start={date:new Date(stay.startsAt).toISOString()};
  const dates=new Intl.DateTimeFormat(lang,{timeZone:'Europe/Prague',dateStyle:'short',timeStyle:'short'});
  object.textModulesData.push({id:'stay',header:{cs:'Platnost pobytu',en:'Stay validity',de:'Aufenthaltszeitraum'}[lang],body:dates.format(new Date(stay.startsAt))+' – '+dates.format(new Date(stay.expiresAt))+' (Europe/Prague)'});
 }
 if(body.testCode==='TEST'){object.cardTitle=loc('Hillside 18 — TEST');object.textModulesData.push({id:'test-only',header:'NEFUNKČNÍ TEST — BEZ PŘÍSTUPU',body:'Kód - TEST'});}
 return {object,state};
}

