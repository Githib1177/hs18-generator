(()=>{
 const q=id=>document.getElementById(id),panel=document.createElement('section');panel.className='card';panel.id='walletPanel';
 panel.innerHTML=`<h2>Karta pobytu v Google Wallet</h2><p>Na kartě je apartmán, kontakt podpory a přímý odkaz na online check-in a správu pobytu v Alfrédovi. Kód dveří se doplní až po dokončeném check-inu a zaplacení. Výběr rezervace z Previa kartu automaticky připraví a vyplní platnost. Při otevřeném Messengeru se vybraný pobyt průběžně ověřuje a stejná karta aktualizuje.</p><form id="walletLogin" method="post" action="/api/wallet-auth"><label for="walletPassword">Heslo k Messengeru</label><input id="walletPassword" name="password" type="password" autocomplete="current-password"><button id="walletLoginButton" type="submit" class="btn btn-dark">Přihlásit</button></form><div class="row"><div class="field"><label for="walletRelease">Přístup nejdříve</label><input id="walletRelease" type="datetime-local"></div><div class="field"><label for="walletExpires">Konec platnosti pobytu</label><input id="walletExpires" type="datetime-local"></div></div><p class="muted">Při výběru rezervace se časy načtou automaticky z Previa. Ruční zadání slouží pro samostatnou přípravu bez výběru rezervace. Telefon potřebuje internet pro aktualizaci.</p><label><input id="walletConfirm" type="checkbox"> Potvrzuji správný Alfréd kód, apartmán, stav check-inu a platby, platnost pobytu a při dokončeném pobytu správný připravený kód dveří.</label><p><button id="walletCreate" type="button" class="btn btn-primary">Vytvořit / opravit kartu</button> <a id="walletOpen" class="btn btn-ghost" target="_blank" rel="noopener noreferrer" hidden>Otevřít kartu</a></p><p id="walletStatus" role="status" aria-live="polite"></p>`;
 q('reservationStateCard').closest('.card').after(panel);
 const showLogin=()=>{q('walletLogin').hidden=false;};
 const requireLogin=()=>document.dispatchEvent(new Event('hillside:owner-session-required'));
 document.addEventListener('hillside:owner-session-required',showLogin);
 let card=null,busy=false,loadedStay=null,autoSequence=0,refreshTimer;
 let loginStarted=false;
 const fingerprint=()=>JSON.stringify(['alf','apt','door','checkinComplete','paymentComplete','guestName','lang','baseUrl','walletRelease','walletExpires'].map(id=>q(id)?.type==='checkbox'?q(id).checked:q(id)?.value));
 const clear=()=>{card=null;q('walletOpen').hidden=true;q('walletOpen').removeAttribute('href');q('walletConfirm').checked=false;for(const id of ['urlsCard','textsCard','doorInfoCard'])if(q(id))q(id).style.display='none';};
 document.addEventListener('input',event=>{if(['alf','door','checkinComplete','paymentComplete','guestName','lang','baseUrl','walletRelease','walletExpires'].includes(event.target.id))clear();});
 document.addEventListener('hillside:apartment-changed',clear);
 const localTime=iso=>{const d=new Date(iso);return Number.isFinite(d.getTime())?new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Prague',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(d).replace(' ','T'):'';};
 const sameStay=s=>loadedStay===s&&q('alf').value===s.alf&&q('apt').value===s.apt;
 async function syncLoaded(s){
  clearTimeout(refreshTimer);const sequence=autoSequence;
  if(!sameStay(s))return;
  if(busy){refreshTimer=setTimeout(()=>syncLoaded(s),1000);return;}
  busy=true;q('walletCreate').disabled=true;q('walletStatus').textContent='Načítám kartu a platnost z Previa…';
  try{
   const reservation=Object.fromEntries(['id','resId','voucher','apt','arrival','departure'].map(k=>[k,s[k]]));
   const response=await fetch('/api/wallet',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'from-reservation',reservation})}),data=await response.json();
   if(sequence!==autoSequence||!sameStay(s))return;
   if(response.status===401)requireLogin();
   if(!response.ok)throw Error(data.error||'Automatickou aktualizaci karty se nepodařilo ověřit.');
   if(!/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(data.guestToken||'')||!['pending','ready'].includes(data.state))throw Error('Google nepotvrdil kartu.');
   q('walletRelease').value=localTime(data.releaseAt);q('walletExpires').value=localTime(data.expiresAt);
   q('door').value=data.testCode==='TEST'?'TEST':data.state==='ready'?data.doorCode||'':'';
   for(const id of ['checkinComplete','paymentComplete']){q(id).checked=data[id]===true;q(id).indeterminate=false;q(id).dispatchEvent(new Event('change',{bubbles:true}));}
   card={token:data.guestToken,fingerprint:fingerprint()};q('walletOpen').href=location.origin+'/api/wallet-save?token='+encodeURIComponent(data.guestToken);q('walletOpen').hidden=false;
   q('walletStatus').textContent=(data.googleReadbackVerified?'Google ověřil platnost i obsah karty. ':'')+(data.testCode==='TEST'?'Na kartě je Kód - TEST, označený NEFUNKČNÍ TEST — BEZ PŘÍSTUPU.':data.accessPending?'Karta je připravená s platností z Previa. Check-in a platba jsou hotové; zveřejnění kódu čeká na ověřené přístupy.':data.state==='ready'?'Karta je aktuální a obsahuje ověřený kód dveří.':'Karta je připravená s platností z Previa. Kód se doplní po splnění podmínek přístupů.');
   refreshTimer=setTimeout(()=>syncLoaded(s),60000);
  }catch(e){if(sequence===autoSequence&&sameStay(s)){clear();for(const id of ['checkinComplete','paymentComplete'])q(id).indeterminate=true;q('walletStatus').textContent=e.message;}}
  finally{busy=false;q('walletCreate').disabled=false;}
 }
 document.addEventListener('hillside:stay-loaded',event=>{
  ++autoSequence;clearTimeout(refreshTimer);clear();q('walletRelease').value=localTime(event.detail?.releaseAt);q('walletExpires').value=localTime(event.detail?.expiresAt);loadedStay=event.detail||null;
  if(loadedStay?.alf){const stay=loadedStay;setTimeout(()=>syncLoaded(stay),0);}
 });
 window.hillsideWalletLink=url=>{if(!card||card.fingerprint!==fingerprint())return url;const parsed=new URL(url);if(!['https://guest.hillside18.cz','https://hillside18-guest-portal.vercel.app'].includes(parsed.origin))return url;const hash=new URLSearchParams(parsed.hash.slice(1));hash.set('wallet',card.token);parsed.hash=hash.toString();return parsed.href;};
 q('walletLogin').addEventListener('submit',async event=>{
  event.preventDefault();
  const button=q('walletLoginButton');button.disabled=true;loginStarted=true;
  try{
   const response=await fetch('/api/wallet-auth',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:q('walletPassword').value})});
   const data=await response.json();if(!response.ok||data.ok!==true)throw new Error(data.error||'Přihlášení se nezdařilo.');
   q('walletPassword').value='';q('walletLogin').hidden=true;q('walletStatus').textContent='Messenger je přihlášený.';
   document.dispatchEvent(new Event('hillside:owner-session-ready'));document.dispatchEvent(new Event('hillside:links-changed'));
  }catch(e){q('walletStatus').textContent=e.message;}finally{button.disabled=false;}
 });
 fetch('/api/wallet-auth',{credentials:'same-origin',cache:'no-store'}).then(r=>r.json()).then(data=>{
  if(loginStarted)return;
  if(data.ok===true)q('walletLogin').hidden=true;
  else if(data.ok===false)requireLogin();
 }).catch(()=>{});
 window.hillsideWalletSync=async({existing=true}={})=>{
  if(window.hillsideReservationStatesReady&&!window.hillsideReservationStatesReady())throw new Error('Nejdříve ověřte stav check-inu a platby.');
  if(busy)throw new Error('Vyčkejte na dokončení aktualizace karty.');
  const submitted=fingerprint(),done=q('checkinComplete').checked,paid=q('paymentComplete').checked;
  const body={action:existing?'sync-existing':'create',alfred:q('alf').value,apartment:q('apt').value,doorCode:q('door').value.trim(),checkinComplete:done,paymentComplete:paid,accessConfirmed:done&&paid,operatorConfirmed:true,lang:q('lang').value};
  if(!existing){if(!q('walletConfirm').checked)throw new Error('Nejdříve potvrďte správnost údajů karty.');const start=new Date(q('walletRelease').value),end=new Date(q('walletExpires').value);if(!Number.isFinite(start.getTime())||!Number.isFinite(end.getTime()))throw new Error('Vyplňte začátek přístupu a konec pobytu.');body.releaseAt=start.toISOString();body.expiresAt=end.toISOString();}
  else if(done&&paid&&!confirm('Potvrzujete dokončený check-in, uhrazenou platbu a správný připravený kód dveří pro apartmán '+body.apartment+'? Kód bude zveřejněn v odkazu i na existující kartě Wallet.'))throw new Error('Vytvoření odkazu zrušeno.');
  clear();busy=true;q('walletCreate').disabled=true;q('walletStatus').textContent='Aktualizuji kartu…';
  try{
   const response=await fetch('/api/wallet',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),data=await response.json();
   if(response.status===401)requireLogin();
   if(!response.ok)throw new Error(data.error||'Kartu se nepodařilo aktualizovat.');
   if(fingerprint()!==submitted)throw new Error('Údaje pobytu se změnily. Zkontrolujte hosta a opakujte akci.');
   if(data.skipped===true&&data.reason==='no-card'){throw new Error('Karta ještě není založená. Vyplňte ověřenou platnost pobytu, potvrďte údaje a vytvořte kartu. Bez Wallet se nový odkaz ani SMS nevytvoří.');}
   if(!/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(data.guestToken||'')||!['pending','ready'].includes(data.state)||(done&&paid&&data.state!=='ready'))throw new Error('Google nepotvrdil správný stav karty.');
   card={token:data.guestToken,fingerprint:submitted};q('walletOpen').href=location.origin+'/api/wallet-save?token='+encodeURIComponent(data.guestToken);q('walletOpen').hidden=false;
   q('walletStatus').textContent=data.state==='ready'?'Google potvrdil aktualizaci: apartmán, podpora, odkaz do Alfréda a kód dveří.':'Google potvrdil aktualizaci: apartmán, podpora a odkaz do Alfréda. Kód dveří není zveřejněný.';
  }catch(e){q('walletStatus').textContent=e.message;throw e;}finally{busy=false;q('walletCreate').disabled=false;}
 };
 q('walletCreate').addEventListener('click',async()=>{try{await window.hillsideWalletSync({existing:false});await window.buildHillsideLinks({syncWallet:false});}catch(e){q('walletStatus').textContent=e.message;}});
})();
