'use strict';
// Eugens Schach Arena v72 — accounts + friendships stored in Supabase.
// Requires Node.js 18+, SUPABASE_URL and SUPABASE_SECRET_KEY in Render Environment.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const BASE = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SECRET = String(process.env.SUPABASE_SECRET_KEY || '');
if (!/^https:\/\/[^/]+$/.test(BASE) || !SECRET) {
  console.error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY. Keep both in Render Environment, not in source code.');
  process.exit(1);
}
const tokenSecret = crypto.createHmac('sha256', SECRET).update('eugens-schach-arena/v72/session').digest();
const key = s => String(s || '').trim().toLocaleLowerCase('de');
const allowedName = s => typeof s === 'string' && /^[\p{L}\p{N}_ .-]{3,28}$/u.test(s.trim());
const passwordOk = s => typeof s === 'string' && s.length >= 8 && s.length <= 128;
const hash = (pwd, salt) => crypto.scryptSync(pwd, Buffer.from(salt, 'hex'), 64).toString('hex');
const pub = a => ({ code: a.code, name: a.name, avatar: '♟️' });
const reply = (res, status, body) => {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(body));
};
function tokenFor(a) {
  const payload = Buffer.from(JSON.stringify({id:a.id,exp:Date.now()+30*86400000})).toString('base64url');
  const sig = crypto.createHmac('sha256',tokenSecret).update(payload).digest('base64url');
  return payload+'.'+sig;
}
function authId(req) {
  const token = (req.headers.authorization || '').match(/^Bearer (\S+)$/)?.[1];
  if (!token) return null;
  const [payload,sig,extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256',tokenSecret).update(payload).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));
    return Number.isSafeInteger(p.exp) && p.exp > Date.now() && /^[0-9a-f-]{36}$/i.test(p.id) ? p.id : null;
  } catch { return null; }
}
class DatabaseError extends Error {
  constructor(message, status, details) { super(message); this.status = status; this.details = details; }
}
async function db(table, method='GET', params={}, body) {
  const url = new URL(BASE+'/rest/v1/'+table);
  for (const [k,v] of Object.entries(params)) url.searchParams.set(k,String(v));
  const headers = {'apikey':SECRET,'Content-Type':'application/json','Accept':'application/json'};
  // New sb_secret_* keys are opaque, not JWTs: never put them into Bearer.
  if (!SECRET.startsWith('sb_secret_')) headers.Authorization = 'Bearer '+SECRET;
  if (method !== 'GET') headers.Prefer = 'return=representation';
  if (method==='POST' && params.on_conflict) headers.Prefer = 'resolution=merge-duplicates,return=representation';
  let resp;
  try { resp = await fetch(url,{method,headers,body:body === undefined ? undefined : JSON.stringify(body),signal:AbortSignal.timeout(12000)}); }
  catch (e) { throw new DatabaseError('Supabase nicht erreichbar.',503,e.message); }
  let data; try { data = await resp.json(); } catch { data = null; }
  if (!resp.ok) throw new DatabaseError('Datenbankabfrage fehlgeschlagen.',resp.status,data);
  return data || [];
}
const accounts = (params, method='GET', body) => db('arena_accounts',method,params,body);
const relationships = (params, method='GET', body) => db('arena_friendships',method,params,body);
const invitations = (params, method='GET', body) => db('arena_invites',method,params,body);
async function findName(name) { return (await accounts({nick_key:'eq.'+key(name),select:'*',limit:1}))[0] || null; }
async function findCode(code) { return (await accounts({code:'eq.'+String(code || '').trim().toUpperCase(),select:'*',limit:1}))[0] || null; }
async function findId(id) { return (await accounts({id:'eq.'+id,select:'*',limit:1}))[0] || null; }
async function pair(a,b) {return a < b ? [a,b] : [b,a];}
async function relation(a,b) {
  const [player1_id,player2_id] = await pair(a,b);
  return (await relationships({player1_id:'eq.'+player1_id,player2_id:'eq.'+player2_id,select:'*',limit:1}))[0] || null;
}
async function lists(a) {
  const rels = await relationships({or:'(player1_id.eq.'+a.id+',player2_id.eq.'+a.id+')',select:'*',limit:300});
  const ids = [...new Set(rels.map(r=>r.player1_id===a.id?r.player2_id:r.player1_id))];
  const others = ids.length ? await accounts({id:'in.('+ids.join(',')+')',select:'id,code,name'}) : [];
  const byId = new Map(others.map(x=>[x.id,x]));
  const friends=[], incoming=[], outgoing=[];
  for(const r of rels) {
    const target = byId.get(r.player1_id===a.id?r.player2_id:r.player1_id);
    if (!target) continue;
    if(r.status==='accepted') friends.push(pub(target));
    else if(r.status==='pending') {
      if(r.requested_by===a.id) outgoing.push({id:r.id,to:pub(target)});
      else incoming.push({id:r.id,from:pub(target)});
    }
  }
  return {profile:pub(a),friends,incoming,outgoing};
}
// Public matchmaking for Chess and Dame. Rooms are intentionally transient:
// PeerJS carries the moves; Supabase remains the durable account/friend store.
const matchQueues = {chess:new Map(),dame:new Map()};
const MATCH_TTL=45000;
const clientValid = v => typeof v==='string' && /^[cd][a-f0-9]{32}$/.test(v);
const roomValid = v => typeof v==='string' && /^[a-z][a-f0-9]{28}$/.test(v);
async function matchAction(req,res,url) {
  if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
  const dame=url.pathname.startsWith('/api/dame-match/');
  const kind=dame?'dame':'chess';
  const action=url.pathname.slice(dame?'/api/dame-match/'.length:'/api/match/'.length);
  if(!['join','heartbeat','leave'].includes(action))return reply(res,404,{error:'Unknown matchmaking action'});
  let raw='';
  try {for await(const chunk of req){raw+=chunk;if(raw.length>2048)return reply(res,413,{error:'Too large'});}}
  catch{return reply(res,400,{error:'Invalid request'});}
  let data;
  try{data=JSON.parse(raw||'{}')}catch{return reply(res,400,{error:'Invalid JSON'});}
  if(!data || typeof data!=='object' || !clientValid(data.clientId) || (kind==='chess'&&!data.clientId.startsWith('c')) || (kind==='dame'&&!data.clientId.startsWith('d')))
    return reply(res,400,{error:'Invalid client ID'});
  const queue=matchQueues[kind], now=Date.now();
  for(const [room,item] of queue)if(now-item.updated>MATCH_TTL)queue.delete(room);
  if(action==='join') {
    // Prevent duplicate rooms after double taps; do not allow one client to match itself.
    for(const [room,item] of queue)if(item.host===data.clientId || item.guest===data.clientId)
      return reply(res,200,{room,role:item.host===data.clientId?'host':'guest',hostColor:item.hostColor});
    const time=kind==='chess'?Number(data.time)||0:0;
    const preference=['w','b','random'].includes(data.color)?data.color:'random';
    const waiting=[...queue.entries()].find(([room,item])=>item.ready&&!item.guest && (kind==='dame'||item.time===time) && (preference==='random'||preference!==item.hostColor));
    if(waiting) {
      const [room,item]=waiting;item.guest=data.clientId;item.updated=now;
      return reply(res,200,{room,role:'guest',hostColor:item.hostColor});
    }
    let room;
    do {room=(dame?'d':'c')+crypto.randomBytes(14).toString('hex')}while(queue.has(room));
    const hostColor=preference==='random'?(crypto.randomInt(2)?'w':'b'):preference;
    queue.set(room,{host:data.clientId,guest:null,ready:false,time,hostColor,updated:now});
    return reply(res,200,{room,role:'host',hostColor});
  }
  if(!roomValid(data.room))return reply(res,400,{error:'Invalid room'});
  const item=queue.get(data.room);
  if(!item || (item.host!==data.clientId && item.guest!==data.clientId))return reply(res,404,{error:'Room expired or not yours'});
  if(action==='leave') {
    queue.delete(data.room);
    return reply(res,200,{ok:true});
  }
  item.updated=now;
  if(item.host===data.clientId && data.ready===true)item.ready=true;
  return reply(res,200,{ok:true,room:data.room,ready:item.ready,matched:!!item.guest});
}

// Server-authoritative chess clocks (v122). Kept per live Render instance.
const liveClocks=new Map();
const clockRoomValid=s=>typeof s==='string' && (/^EUGEN-[A-F0-9]{14}$/.test(s)||/^[cd][a-f0-9]{28}$/.test(s));
function clockSnapshot(item){
 const now=Date.now(),r={...item.remaining};
 if(item.running && !item.finished && item.minutes>0)r[item.turn]=Math.max(0,r[item.turn]-(now-item.at));
 const timedOut=item.minutes>0 && item.running && r[item.turn]<=0;
 if(timedOut){item.remaining=r;item.at=now;item.running=false;item.finished=true;item.timeout=item.turn}
 return {remaining:r,turn:item.turn,moveNo:item.moveNo,running:item.running,finished:item.finished,timeout:item.timeout||null,minutes:item.minutes,serverAt:now};
}
async function clockEndpointMemory(req,res,url){
 if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
 let raw='';try{for await(const chunk of req){raw+=chunk;if(raw.length>1024)return reply(res,413,{error:'Too large'})}}catch{return reply(res,400,{error:'Invalid request'})}
 let d;try{d=JSON.parse(raw)}catch{return reply(res,400,{error:'Invalid JSON'})}
 if(!d||!clockRoomValid(d.room))return reply(res,400,{error:'Invalid room'});
 const now=Date.now();for(const [k,v] of liveClocks)if(now-v.updated>7200000)liveClocks.delete(k);
 const action=url.pathname.slice('/api/live-clock/'.length);
 if(action==='start'){
  if(!Number.isInteger(d.minutes)||d.minutes<0||d.minutes>180||typeof d.key!=='string'||!/^[-_a-zA-Z0-9]{30,100}$/.test(d.key))return reply(res,400,{error:'Invalid clock settings'});
  const current=liveClocks.get(d.room);
  if(current && current.key!==d.key)return reply(res,409,{error:'Clock already owned by another host'});
  if(current && current.key===d.key && !d.reset){current.updated=now;return reply(res,200,{...clockSnapshot(current),ok:true})}
  const ms=d.minutes*60000,item={key:d.key,minutes:d.minutes,remaining:{w:ms,b:ms},turn:'w',moveNo:0,running:true,finished:false,at:now,updated:now,timeout:null};
  liveClocks.set(d.room,item);return reply(res,200,{...clockSnapshot(item),ok:true});
 }
 const item=liveClocks.get(d.room);if(!item)return reply(res,404,{error:'Clock not found'});
 item.updated=now;
 if(action==='state')return reply(res,200,{...clockSnapshot(item),ok:true});
 if(d.key!==item.key)return reply(res,403,{error:'Host required'});
 if(action==='move'){
  if(!Number.isSafeInteger(d.moveNo)||d.moveNo!==item.moveNo+1 || !['w','b'].includes(d.turn)||d.turn===item.turn)return reply(res,409,{error:'Clock move out of order',...clockSnapshot(item)});
  const before=clockSnapshot(item);if(item.finished)return reply(res,409,{error:'Time has expired',...before});
  item.remaining=before.remaining;item.moveNo=d.moveNo;item.turn=d.turn;item.at=now;return reply(res,200,{...clockSnapshot(item),ok:true});
 }
 if(action==='finish'){clockSnapshot(item);item.running=false;item.finished=true;return reply(res,200,{...clockSnapshot(item),ok:true})}
 return reply(res,404,{error:'Not found'});
}


// v141: Persist live clock state in Supabase so a Render restart cannot reset it.
// Each state transition uses compare-and-swap on a monotonically increasing revision.
const clockRows = (params, method='GET', body) => db('arena_live_clocks', method, params, body);
async function durableClockEndpoint(req,res,url){
 if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
 let raw='';try{for await(const chunk of req){raw+=chunk;if(raw.length>1024)return reply(res,413,{error:'Too large'})}}catch{return reply(res,400,{error:'Invalid request'})}
 let d;try{d=JSON.parse(raw||'{}')}catch{return reply(res,400,{error:'Invalid JSON'})}
 if(!d||!clockRoomValid(d.room))return reply(res,400,{error:'Invalid room'});
 const action=url.pathname.slice('/api/live-clock/'.length);
 if(!['start','state','move','finish'].includes(action))return reply(res,404,{error:'Not found'});
 if(action==='start'&&(!Number.isInteger(d.minutes)||d.minutes<0||d.minutes>180||typeof d.key!=='string'||!/^[-_a-zA-Z0-9]{30,100}$/.test(d.key)))return reply(res,400,{error:'Invalid clock settings'});
 for(let attempt=0;attempt<6;attempt++){
  const rows=await clockRows({room:'eq.'+d.room,select:'room,host_key,state,revision',limit:1});
  const row=rows[0]||null;
  if(!row){
   if(action!=='start')return reply(res,404,{error:'Clock not found'});
   const now=Date.now(),ms=d.minutes*60000;
   const item={minutes:d.minutes,remaining:{w:ms,b:ms},turn:'w',moveNo:0,running:true,finished:false,at:now,updated:now,timeout:null};
   try{
    await clockRows({},'POST',{room:d.room,host_key:d.key,state:item,revision:0});
    return reply(res,200,{...clockSnapshot(item),ok:true});
   }catch(e){if(e.status===409)continue;throw e}
  }
  const item=row.state;
  if(!item||!item.remaining||typeof item.at!=='number')return reply(res,503,{error:'Clock data invalid'});
  if(action==='start'&&row.host_key!==d.key)return reply(res,409,{error:'Clock already owned by another host'});
  if((action==='move'||action==='finish')&&row.host_key!==d.key)return reply(res,403,{error:'Host required'});
  const beforeFinished=!!item.finished;
  const snap=clockSnapshot(item); // checks elapsed server time, including time spent disconnected
  let mutate=!beforeFinished&&item.finished;
  if(action==='start'&&d.reset){
   const now=Date.now(),ms=d.minutes*60000;
   Object.assign(item,{minutes:d.minutes,remaining:{w:ms,b:ms},turn:'w',moveNo:0,running:true,finished:false,at:now,updated:now,timeout:null});
   mutate=true;
  }else if(action==='move'){
   if(!Number.isSafeInteger(d.moveNo)||d.moveNo!==item.moveNo+1||!['w','b'].includes(d.turn)||d.turn===item.turn)
    return reply(res,409,{error:'Clock move out of order',...snap});
   if(item.finished)return reply(res,409,{error:'Time has expired',...snap});
   item.remaining=snap.remaining;item.moveNo=d.moveNo;item.turn=d.turn;item.at=Date.now();mutate=true;
  }else if(action==='finish'){
   item.running=false;item.finished=true;mutate=true;
  }
  if(mutate){
   item.updated=Date.now();
   const written=await clockRows({room:'eq.'+d.room,revision:'eq.'+row.revision,select:'revision'},'PATCH',{state:item,revision:row.revision+1});
   if(!written.length)continue; // concurrent transition: reread and retry
  }
  return reply(res,200,{...clockSnapshot(item),ok:true});
 }
 return reply(res,409,{error:'Clock was updated concurrently; bitte erneut versuchen'});
}
// Until the v141 SQL is installed, the pre-existing in-memory clock stays
// available to avoid breaking active games during deployment.
async function clockEndpoint(req,res,url){
 if(!globalThis.__v141ClockReady){
  try{await clockRows({select:'room',limit:1});globalThis.__v141ClockReady=true}
  catch(e){
   if(e.status===404 && (e.details?.code==='42P01'||e.details?.code==='PGRST205'||e.details?.code==='PGRST116')){
    return clockEndpointMemory(req,res,url);
   }
   throw e;
  }
 }
 return durableClockEndpoint(req,res,url);
}


// v127: Confirmed, cross-device friend results. Both authenticated players must
// independently report the same match before it contributes to their balance.
// Rebuild ratings from matching reports in confirmation order. No schema migration.
let ratingCache=null, ratingExpires=0;
function calculateRatings(rows){
 const reports=new Map(),seen=new Set(),players=new Map();
 function record(id,score,change,date){
  const p=players.get(id)||{rating:1200,wins:0,losses:0,draws:0,points:[]};
  p.rating+=change;
  p[score===1?'wins':score===0?'losses':'draws']++;
  p.points.push({date,rating:p.rating});
  if(p.points.length>2000)p.points.shift();
  players.set(id,p);
 }
 for(const r of rows){
  if(r.game!=='chess'||r.player_id===r.opponent_id||seen.has(r.match_id))continue;
  const other=reports.get(r.match_id+'|'+r.opponent_id);
  reports.set(r.match_id+'|'+r.player_id,r);
  if(!other||other.opponent_id!==r.player_id||other.side===r.side||other.winner!==r.winner)continue;
  seen.add(r.match_id);
  const a=players.get(r.player_id)?.rating??1200,b=players.get(r.opponent_id)?.rating??1200;
  const score=r.winner==='draw'?0.5:r.winner===r.side?1:0;
  const change=Math.round(32*(score-1/(1+10**((b-a)/400))));
  record(r.player_id,score,change,r.created_at);
  record(r.opponent_id,1-score,-change,r.created_at);
 }
 return players;
}
async function chessRatings(){
 if(!ratingCache||Date.now()>=ratingExpires){
  ratingExpires=Date.now()+30000;
  ratingCache=(async()=>{
   const all=[];
   for(;;){
    const rows=await db('arena_match_reports','GET',{game:'eq.chess',select:'match_id,player_id,opponent_id,game,side,winner,created_at',order:'created_at.asc,match_id.asc,player_id.asc',limit:500,offset:all.length});
    all.push(...rows);
    if(rows.length<500)return calculateRatings(all);
   }
  })().catch(err=>{ratingCache=null;throw err});
 }
 return ratingCache;
}
// A signed invitation defines the event. Only mutually reported games score.
function cupTable(players,rows){
 const table=players.map(p=>({name:p.name,points:0,games:0,wins:0}));
 const ids=new Map(players.map((p,i)=>[p.id,i])),seen=new Map(),pairs=new Map();
 for(const r of rows){
  const i=ids.get(r.player_id),j=ids.get(r.opponent_id);
  if(i==null||j==null||i===j||r.game!=='chess'||!['w','b','draw'].includes(r.winner))continue;
  const key=Math.min(i,j)+'-'+Math.max(i,j);
  if(pairs.has(key))continue;
  const prev=seen.get(r.match_id);
  if(!prev){seen.set(r.match_id,r);continue}
  if(prev.player_id!==r.opponent_id||prev.opponent_id!==r.player_id||prev.side===r.side||prev.winner!==r.winner)continue;
  const win=r.winner==='draw'?null:r.winner===r.side?i:j;
  for(const k of [i,j]){table[k].games++;table[k].points+=win===null ? 0.5:Number(win===k);if(win===k)table[k].wins++}
  pairs.set(key,win);
 }
 const fixtures=[];
 players.forEach((p,i)=>players.slice(i+1).forEach((q,k)=>{
  const w=pairs.get(i+'-'+(i+k+1));
  fixtures.push([p.name,q.name,w===undefined?'offen':w===null?'½ : ½':w===i?'1 : 0':'0 : 1']);
 }));
 return {table:table.sort((a,b)=>b.points-a.points||b.wins-a.wins||a.name.localeCompare(b.name)),fixtures};
}
async function cupEndpoint(a,v,res){
 const sign=s=>crypto.createHmac('sha256',tokenSecret).update('cup/v1/'+s).digest('base64url');
 const bad=()=>reply(res,400,{error:'Ungültiger Turniercode.'});
 if(v?.mode==='friends')return reply(res,200,{friends:(await lists(a)).friends});
 let code=v?.code,roster,start;
 if(v?.mode==='create'){
  const friends=(await lists(a)).friends;
  if(!Array.isArray(v.players)||!v.players.length||v.players.length>7||new Set(v.players).size!==v.players.length||!v.players.every(c=>friends.some(p=>p.code===c)))return reply(res,400,{error:'Wähle 1 bis 7 Freunde.'});
  start=Date.now();roster=[a.code,...v.players];
  const body=Buffer.from(JSON.stringify([start,roster])).toString('base64url');
  code=body+'.'+sign(body);
 }else{
  if(typeof code!=='string')return bad();
  const parts=code.split('.');
  if(parts.length!==2||sign(parts[0])!==parts[1])return bad();
  [start,roster]=JSON.parse(Buffer.from(parts[0],'base64url').toString());
  if(!roster.includes(a.code))return reply(res,403,{error:'Du bist für dieses Turnier nicht eingetragen.'});
 }
 const people=await accounts({code:'in.('+roster.join(',')+')',select:'id,name,code'});
 const players=roster.map(c=>people.find(p=>p.code===c));
 if(players.some(p=>!p))return reply(res,404,{error:'Teilnehmer nicht verfügbar.'});
 const ids='in.('+players.map(p=>p.id).join(',')+')',rows=[];
 for(;;){
  const batch=await db('arena_match_reports','GET',{game:'eq.chess',created_at:'gte.'+new Date(start).toISOString(),player_id:ids,opponent_id:ids,select:'match_id,player_id,opponent_id,game,side,winner,created_at',order:'created_at.asc,match_id.asc,player_id.asc',limit:500,offset:rows.length});
  rows.push(...batch);if(batch.length<500)break;
 }
 return reply(res,200,{code,start,...cupTable(players,rows)});
}
async function bilanzEndpoint(req,res,url){
 if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
 let raw='';try{for await(const c of req){raw+=c;if(raw.length>2048)return reply(res,413,{error:'Too large'})}}catch{return reply(res,400,{error:'Invalid body'})}
 let v={};try{v=JSON.parse(raw||'{}')}catch{return reply(res,400,{error:'Invalid JSON'})}
 const id=authId(req),a=id?await findId(id):null;
 if(!a)return reply(res,401,{error:'Bitte unter Profil anmelden.'});
 const action=url.pathname.slice('/api/bilanz/'.length);
 if(action==='cup')return await cupEndpoint(a,v,res);
 if(action==='rating'){
  const ratings=await chessRatings();
  return reply(res,200,{personal:ratings.get(a.id)||null});
 }
 if(action==='report'){
  if(!/^live-[a-z0-9-]{10,75}$/.test(v.matchId||'')||!['chess','dame'].includes(v.game)||!['w','b'].includes(v.side)||!['w','b','draw'].includes(v.winner)||typeof v.opponent!=='string')return reply(res,400,{error:'Ungültige Partie'});
  const b=await findName(v.opponent);
  if(!b||a.id===b.id||!(await relation(a.id,b.id))|| (await relation(a.id,b.id)).status!=='accepted')return reply(res,403,{error:'Bestätigter Freund nicht gefunden.'});
  const row={match_id:v.matchId,player_id:a.id,opponent_id:b.id,game:v.game,side:v.side,winner:v.winner};
  // Supabase unique (match_id, player_id) prevents repeated counting.
  const existing=(await db('arena_match_reports','GET',{match_id:'eq.'+v.matchId,player_id:'eq.'+a.id,select:'match_id,player_id,opponent_id,game,side,winner',limit:1}))[0];
  if(existing){
   if(existing.opponent_id!==row.opponent_id||existing.game!==row.game||existing.side!==row.side||existing.winner!==row.winner)return reply(res,409,{error:'Widersprüchliches Spielergebnis'});
  }else {await db('arena_match_reports','POST',{},row);ratingCache=null;}
  return reply(res,200,{ok:true,confirmed:false});
 }
 if(action==='history'){
  const rows=await db('arena_match_reports','GET',{or:'(player_id.eq.'+a.id+',opponent_id.eq.'+a.id+')',select:'match_id,player_id,opponent_id,game,side,winner,created_at',order:'created_at.desc',limit:1500});
  const map=new Map(rows.map(x=>[x.match_id+'|'+x.player_id,x]));
  const confirmed=rows.filter(x=>x.player_id===a.id).filter(x=>{
   const other=map.get(x.match_id+'|'+x.opponent_id);
   return other&&other.player_id===x.opponent_id&&other.opponent_id===a.id&&other.game===x.game&&other.side!==x.side&&other.winner===x.winner;
  }).slice(0,500);
  const ids=[...new Set(confirmed.map(x=>x.opponent_id))];
  const players=ids.length?await accounts({id:'in.('+ids.join(',')+')',select:'id,name'}):[];
  const names=new Map(players.map(x=>[x.id,x.name]));
  return reply(res,200,{items:confirmed.map(x=>({matchId:x.match_id,game:x.game,opponent:names.get(x.opponent_id)||'Spieler',date:x.created_at,result:x.winner==='draw'?'draw':x.winner===x.side?'win':'loss'}))});
 }
 if(action==='list'){
  const rows=await db('arena_match_reports','GET',{or:'(player_id.eq.'+a.id+',opponent_id.eq.'+a.id+')',select:'match_id,player_id,opponent_id,game,side,winner',limit:3000});
  const own=rows.filter(x=>x.player_id===a.id);
  const byPair=new Map(rows.map(x=>[x.match_id+'|'+x.player_id,x]));
  const agg=new Map();
  for(const r of own){
   const other=byPair.get(r.match_id+'|'+r.opponent_id);
   if(!other||other.player_id!==r.opponent_id||other.opponent_id!==a.id||other.game!==r.game||other.side===r.side||other.winner!==r.winner)continue;
   const k=r.opponent_id+'|'+r.game;
   const v=agg.get(k)||{id:r.opponent_id,game:r.game,wins:0,losses:0,draws:0};
   if(r.winner==='draw')v.draws++;
   else if(r.winner===r.side)v.wins++;else v.losses++;
   agg.set(k,v);
  }
  const items=[...agg.values()];
  const ids=[...new Set(items.map(x=>x.id))];
  const players=ids.length?await accounts({id:'in.('+ids.join(',')+')',select:'id,name,code'}):[];
  const names=new Map(players.map(x=>[x.id,x]));
  return reply(res,200,{items:items.map(x=>({...x,name:names.get(x.id)?.name||'Spieler',code:names.get(x.id)?.code||''}))});
 }
 return reply(res,404,{error:'Not found'});
}


// v138: authenticated per-player unfinished match recovery via Supabase.
// Match data is never written for a different account.
async function resumeEndpoint(req,res,url){
 if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
 let raw='';try{for await(const part of req){raw+=part;if(raw.length>60000)return reply(res,413,{error:'Saved game too large'})}}catch{return reply(res,400,{error:'Invalid request'})}
 let v;try{v=JSON.parse(raw||'{}')}catch{return reply(res,400,{error:'Invalid JSON'})}
 const id=authId(req);if(!id)return reply(res,401,{error:'Bitte zuerst anmelden'});
 const action=url.pathname.slice('/api/resume/'.length);
 if(action==='get'){
  const rows=await db('arena_saved_matches','GET',{player_id:'eq.'+id,select:'payload,updated_at',limit:1});
  return reply(res,200,{saved:rows[0]?.payload||null,updated_at:rows[0]?.updated_at||null});
 }
 if(action==='clear'){
  const p=v?.finished;
  if(p && typeof p.room==='string' && clockRoomValid(p.room) &&
     typeof p.recordId==='string' && /^live-[a-z0-9-]{5,90}$/i.test(p.recordId)){
   // Tombstone blocks any delayed autosave for this completed match.
   const previous=(await db('arena_saved_matches','GET',{player_id:'eq.'+id,select:'payload',limit:1}))[0]?.payload;
   if(!previous || previous.room===p.room){
    await db('arena_saved_matches','POST',{on_conflict:'player_id'},
     {player_id:id,payload:{v:2,done:true,room:p.room,recordId:p.recordId,at:Date.now()}});
   }
  }else{
   await db('arena_saved_matches','DELETE',{player_id:'eq.'+id});
  }
  return reply(res,200,{ok:true});
 }
 if(action!=='save')return reply(res,404,{error:'Not found'});
 const p=v?.saved;
 if(!p||p.v!==1||!/^EUGEN-[A-F0-9]{14}$|^[cd][a-f0-9]{28}$/.test(p.room||'')||
    !['w','b'].includes(p.side)||typeof p.host!=='boolean'||!p.state||typeof p.state!=='object'||
    !Array.isArray(p.state.recordMoves)||!Array.isArray(p.state.recordFrames)||
    p.state.recordFrames.length!==p.state.recordMoves.length+1||p.state.recordMoves.length>800||
    p.state.outcome||!Number.isFinite(p.at)||Date.now()-p.at>86400000)
    return reply(res,400,{error:'Ungültiger Spielstand'});
 // Do not resurrect a game that was already marked finished.
 const stored=(await db('arena_saved_matches','GET',{player_id:'eq.'+id,select:'payload',limit:1}))[0]?.payload;
 if(stored?.done && stored.room===p.room)return reply(res,409,{error:'Partie bereits beendet'});
 // No client may submit another player's account ID.
 await db('arena_saved_matches','POST',{on_conflict:'player_id'},
    {player_id:id,payload:{v:1,at:p.at,room:p.room,host:p.host,side:p.side,state:p.state,clockKey:p.clockKey||null}});
 return reply(res,200,{ok:true});
}


// v144: separate Dame match recovery per account; chess recovery is unaffected.
async function dameResumeEndpoint(req,res,url){
 if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
 let raw='';try{for await(const x of req){raw+=x;if(raw.length>10000)return reply(res,413,{error:'Too large'})}}catch{return reply(res,400,{error:'Invalid body'})}
 let v={};try{v=JSON.parse(raw||'{}')}catch{return reply(res,400,{error:'Invalid JSON'})}
 const id=authId(req);if(!id)return reply(res,401,{error:'Bitte anmelden'});
 const action=url.pathname.slice('/api/dame-resume/'.length);
 const table='arena_saved_dame';
 const prior=(await db(table,'GET',{player_id:'eq.'+id,select:'payload',limit:1}))[0]?.payload||null;
 if(action==='get')return reply(res,200,{saved:prior?.done||!Number.isFinite(prior?.at)||Date.now()-prior.at>86400000?null:prior});
 if(action==='clear'){
  const room=v?.room;
  if(typeof room!=='string'||!/^(DAME-[A-Z0-9]{8}-[A-Z0-9]{4}|d[a-f0-9]{28})$/.test(room))return reply(res,400,{error:'Invalid room'});
  if(prior?.room===room){
   await db(table,'POST',{on_conflict:'player_id'},{player_id:id,payload:{v:2,done:true,room,at:Date.now()}});
  }
  return reply(res,200,{ok:true});
 }
 if(action!=='save')return reply(res,404,{error:'Not found'});
 const p=v?.saved;
 if(!p||p.v!==1||typeof p.room!=='string'||!/^(DAME-[A-Z0-9]{8}-[A-Z0-9]{4}|d[a-f0-9]{28})$/.test(p.room)||
 !['w','b'].includes(p.side)||typeof p.host!=='boolean'||!p.state||
 !Array.isArray(p.state.board)||p.state.board.length!==64||
 !p.state.board.every(x=>x===null||['w','W','b','B'].includes(x))||
 !['w','b'].includes(p.state.turn)||p.state.gameOver||
 !Number.isSafeInteger(p.state.seq)||typeof p.state.matchId!=='string'||p.state.matchId.length>100||
 !Number.isFinite(p.at)||Date.now()-p.at>86400000||p.at>Date.now()+10000)
 return reply(res,400,{error:'Invalid Dame save'});
 // Tombstone prevents delayed network autosaves from resurrecting a finished match.
 if(prior?.done&&prior.room===p.room)return reply(res,409,{error:'Partie bereits beendet'});
 if(prior&&!prior.done&&prior.room===p.room&&Number(prior.at)>p.at)
  return reply(res,409,{error:'Old save'});
 await db(table,'POST',{on_conflict:'player_id'},{player_id:id,payload:p});
 return reply(res,200,{ok:true});
}


// v161: server-tracked disconnect grace. Both sides must register their own
// authenticated account. A 120-second abandonment is adjudicated only when
// exactly one participant remained present; nobody loses if both disappear.
async function presenceEndpoint(req,res,url){
 if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
 let raw='';try{for await(const c of req){raw+=c;if(raw.length>2048)return reply(res,413,{error:'Too large'})}}catch{return reply(res,400,{error:'Invalid body'})}
 let v;try{v=JSON.parse(raw||'{}')}catch{return reply(res,400,{error:'Invalid JSON'})}
 const id=authId(req);if(!id)return reply(res,401,{error:'Bitte anmelden'});
 if(!['chess','dame'].includes(v?.game)||typeof v.room!=='string'||!(/^(EUGEN-[A-F0-9]{14}|[cd][a-f0-9]{28}|DAME-[A-Z0-9]{8}-[A-Z0-9]{4})$/.test(v.room))||
 !['host','guest'].includes(v.role)||!['w','b'].includes(v.side)||typeof v.matchId!=='string'||
 !/^(live-[a-z0-9-]{10,75}|dame-[a-z0-9-]{10,75})$/.test(v.matchId))
 return reply(res,400,{error:'Invalid game presence'});
 const action=url.pathname.slice('/api/presence/'.length);
 if(!['ping','status','finish'].includes(action))return reply(res,404,{error:'Not found'});
 const game=v.game,match_id=v.matchId, now=Date.now();
 const params={game:'eq.'+game,match_id:'eq.'+match_id,select:'*',limit:1};
 for(let i=0;i<5;i++){
  const row=(await db('arena_game_presence','GET',params))[0];
  if(!row){
   if(action==='status')return reply(res,404,{error:'Match not registered'});
   const state={room:v.room,host:null,guest:null,started:false,done:false,reason:null,winner:null,created_at_ms:now};
   state[v.role]={id,side:v.side,seen:now};
   try{await db('arena_game_presence','POST',{}, {game,match_id,state,revision:0});return reply(res,200,{ok:true,started:false,finished:false});}
   catch(e){if(e.status===409)continue;throw e}
  }
  const p=row.state;
  if(!p||p.room!==v.room||typeof p!=='object')return reply(res,409,{error:'Conflicting match'});
  const self=p[v.role],otherRole=v.role==='host'?'guest':'host',other=p[otherRole];
  if(self&&(self.id!==id||self.side!==v.side))return reply(res,403,{error:'Account/side does not match match participant'});
  if(other?.id===id)return reply(res,403,{error:'Same account cannot play both sides'});
  if(other&&other.side===v.side)return reply(res,409,{error:'Colors conflict'});
  if(!p.done && p.started && p.host && p.guest){
   const hAge=now-p.host.seen,gAge=now-p.guest.seen;
   const hostLost=hAge>120000,guestLost=gAge>120000;
   if(hostLost||guestLost){
    p.done=true;p.reason=hostLost&&guestLost?'both_offline':'disconnect';
    p.winner=hostLost&&guestLost?null:hostLost?p.guest.side:p.host.side;
    p.loserId=hostLost&&!guestLost?p.host.id:guestLost&&!hostLost?p.guest.id:null;
   }
  }
  if(action==='finish'&&!p.done){
   // Only close the presence tracker after both independently authenticated
   // players have posted their matching final result to the result ledger.
   const canonical=match_id.startsWith('live-')?match_id:'live-'+match_id;
   const reports=await db('arena_match_reports','GET',{match_id:'eq.'+canonical,select:'player_id,opponent_id,winner'});
   if(p.host&&p.guest&&reports.some(x=>x.player_id===p.host.id&&x.opponent_id===p.guest.id)&&reports.some(x=>x.player_id===p.guest.id&&x.opponent_id===p.host.id)){
    p.done=true;p.reason='completed';p.winner=reports[0].winner;
   }
  }
  if(action==='ping'&&!p.done){
   if(!self)p[v.role]={id,side:v.side,seen:now};
   else self.seen=now;
   if(p.host&&p.guest&&!p.started){
    p.started=true;p.started_at_ms=now;
    p.host.seen=now;p.guest.seen=now;
   }
  }
  const modified=action==='ping'||action==='finish'||p.done;
  if(modified){
   const changes=await db('arena_game_presence','PATCH',{game:'eq.'+game,match_id:'eq.'+match_id,revision:'eq.'+row.revision,select:'revision'},{state:p,revision:row.revision+1});
   if(!changes.length)continue;
  }
  // Report by the server for BOTH players, so a disconnected player need not
  // submit an acknowledgement to preserve a confirmed result.
  if(p.done&&p.reason==='disconnect'&&p.host&&p.guest){
   const friendship=await relation(p.host.id,p.guest.id);
   if(friendship?.status==='accepted'){
    const canonical=match_id.startsWith('live-')?match_id:'live-'+match_id;
    for(const participant of [p.host,p.guest]){
     const opponent=participant.id===p.host.id?p.guest:p.host;
     const prior=(await db('arena_match_reports','GET',{match_id:'eq.'+canonical,player_id:'eq.'+participant.id,select:'winner',limit:1}))[0];
     if(!prior)await db('arena_match_reports','POST',{},{
       match_id:canonical,player_id:participant.id,opponent_id:opponent.id,game,side:participant.side,winner:p.winner
     });
    }
   }
  }
  return reply(res,200,{ok:true,started:!!p.started,finished:!!p.done,reason:p.reason||null,winner:p.winner||null,remaining_seconds:p.done?0:Math.max(0,Math.ceil((120000-(now-(p[otherRole]?.seen||now)))/1000))});
 }
 return reply(res,409,{error:'Concurrent match updates; retry'});
}


const AVATAR_BUCKET='arena-avatars';
const avatarKey=id=>id+'/profile.jpg';
const avatarFallback='<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="#233951"/><text x="128" y="166" text-anchor="middle" font-size="132">♟</text></svg>';
async function avatarStorage(method,id,bytes){
 const url=BASE+'/storage/v1/object/'+AVATAR_BUCKET+'/'+avatarKey(id);
 const headers={'apikey':SECRET};
 if(!SECRET.startsWith('sb_secret_'))headers.Authorization='Bearer '+SECRET;
 if(method==='POST'){headers['Content-Type']='image/jpeg';headers['x-upsert']='true';}
 let r;
 try{r=await fetch(url,{method,headers,body:bytes,signal:AbortSignal.timeout(12000)});}
 catch{throw new DatabaseError('Bildspeicher nicht erreichbar.',503);}
 return r;
}
async function avatarEndpoint(req,res,url){
 if(req.method==='GET' && url.pathname.startsWith('/api/avatar/image/')){
   const code=decodeURIComponent(url.pathname.slice('/api/avatar/image/'.length));
   if(!/^EF-[A-F0-9]{18}$/.test(code))return reply(res,404,{error:'Unbekannter Spieler'});
   const person=await findCode(code);if(!person)return reply(res,404,{error:'Unbekannter Spieler'});
   const r=await avatarStorage('GET',person.id);
   if(r.status===404||!r.ok){res.writeHead(200,{'Content-Type':'image/svg+xml','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});return res.end(avatarFallback);}
   const data=Buffer.from(await r.arrayBuffer());
   if(data.length>2000000)return reply(res,502,{error:'Bild zu groß'});
   res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'public, max-age=120','X-Content-Type-Options':'nosniff'});
   return res.end(data);
 }
 if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
 const id=authId(req),person=id?await findId(id):null;
 if(!person)return reply(res,401,{error:'Bitte anmelden'});
 const action=url.pathname.slice('/api/avatar/'.length);
 if(action==='profile')return reply(res,200,{profile:pub(person)});
 if(action==='delete'){
   const r=await avatarStorage('DELETE',id);
   if(!r.ok&&r.status!==404)return reply(res,503,{error:'Bild konnte nicht gelöscht werden. Storage-Bucket prüfen.'});
   return reply(res,200,{ok:true});
 }
 if(action!=='save')return reply(res,404,{error:'Nicht gefunden'});
 let raw='';try{for await(const chunk of req){raw+=chunk;if(raw.length>550000)return reply(res,413,{error:'Bild zu groß'});}}
 catch{return reply(res,400,{error:'Ungültige Anfrage'});}
 let v;try{v=JSON.parse(raw)}catch{return reply(res,400,{error:'Ungültiges JSON'});}
 if(typeof v?.image!=='string'||!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v.image))
 return reply(res,400,{error:'Ungültiges Bildformat'});
 const bytes=Buffer.from(v.image.split(',')[1],'base64');
 if(bytes.length<100||bytes.length>350000||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255)
 return reply(res,400,{error:'Foto muss JPEG sein (maximal 350 KB)'});
 const stored=await avatarStorage('POST',id,bytes);
 if(!stored.ok){console.error('Avatar storage error',stored.status,(await stored.text()).slice(0,250));return reply(res,503,{error:'Profilbildspeicher nicht eingerichtet. Supabase Storage Bucket arena-avatars erstellen.'});}
 return reply(res,200,{ok:true});
}

// Readiness check: coalesce concurrent probes and never expose account data.
let readiness, nextCheck = 0;
function databaseReady() {
  if (!readiness || Date.now() >= nextCheck) {
    nextCheck = Date.now() + 60000;
    readiness = accounts({select:'id',limit:1}).then(rows => Array.isArray(rows), () => false);
  }
  return readiness;
}
function awardSummary(doc={},online={}){
 const games=Object.values(doc.games||{}).sort((a,b)=>a.t-b.t);
 let wins=online.wins||0,xp=wins*80+(online.draws||0)*35+(online.losses||0)*10,streak=0,peak=0,cpu=0;
 const ids=new Set(),add=k=>ids.add(k);
 if(wins)add('friend');
 for(const g of games){
  if(g.c){
   xp+=g.r===1?20+(g.c===9?1:g.c)*6:g.r===0?15:5;
   if(g.r===1){wins++;cpu++;if(g.c<=8)add('cpu'+g.c)}
   streak=g.r<0?0:streak+1;peak=Math.max(peak,streak);
  }
  for(const f of g.f||[])add(f);
 }
 const count=[1,2,3,4,5,6,7,8].filter(n=>ids.has('cpu'+n)).length;
 if(count===8)add('cup');
 if(peak>=10)add('streak');
 for(const n of [10,25,50,100,250,500,1000])if(wins>=n)add('wins'+n);
 const level=Math.min(100,1+Math.floor(xp/150));
 const title=[[100,'Legende'],[50,'Großmeister'],[40,'Meister'],[30,'Stratege'],[20,'Ritter'],[10,'Taktiker'],[5,'Schachschüler'],[1,'Anfänger']].find(x=>level>=x[0])[1];
 const earned=[...ids],favorites=[...new Set(doc.fav||[])].filter(x=>ids.has(x)).slice(0,3);
 return {wins,cpu,xp,level,title,earned,count,peak,favorites:doc.fav?favorites:earned.slice(-3),rating:online.rating||null,online:online.wins||0};
}

// Private per-account game ledger. Only aggregate awards leave the server.
const prizeBucket='arena-medals-v1',prizeLocks=new Map();
let prizeInit,prizeRanking;
async function prizeStore(route,method='GET',data){
 const headers={apikey:SECRET,'Content-Type':'application/json'};
 if(!SECRET.startsWith('sb_secret_'))headers.Authorization='Bearer '+SECRET;
 if(method==='POST'&&route.startsWith('object/'))headers['x-upsert']='true';
 const r=await fetch(BASE+'/storage/v1/'+route,{method,headers,body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(10000)});
 const body=await r.json().catch(()=>null);
 if(!r.ok){
  if(method==='GET'&&(r.status===404||String(body?.statusCode)==='404'||body?.error==='not_found'||/^(Bucket|Object) not found$/i.test(body?.message||'')))return null;
  if(route==='bucket'&&(r.status===409||body?.error==='Duplicate'))return {};
  throw Error('Medaillenspeicher nicht erreichbar');
 }
 if(!body)throw Error('Ungültige Speicherantwort');
 return body;
}
async function prizeReady(){
 if(!prizeInit)prizeInit=(async()=>{
  const existing=await prizeStore('bucket/'+prizeBucket);
  if(existing?.public)throw Error('Privater Speicher erforderlich');
  if(!existing)await prizeStore('bucket','POST',{id:prizeBucket,name:prizeBucket,public:false});
 })().catch(e=>{prizeInit=null;throw e});
 return prizeInit;
}
async function prizeDoc(id){
 await prizeReady();
 const data=await prizeStore('object/'+prizeBucket+'/'+id+'.json');
 if(data&&!data.games)throw Error('Ungültige Sammlung');
 return data||{games:{}};
}
async function prizeUpdate(id,v){
 const prior=prizeLocks.get(id)||Promise.resolve();
 const task=prior.catch(()=>{}).then(async()=>{
  const doc=await prizeDoc(id);
  if(Array.isArray(v.fav))doc.fav=[...new Set(v.fav.filter(x=>typeof x==='string'&&/^[a-z0-9]{1,16}$/.test(x)))].slice(0,3);
  for(const [k,g] of Object.entries(v.games||{}).slice(0,60)){
   if(!/^(eugen|live)-[a-z0-9-]{5,90}$/.test(k))continue;
   if(g===null){delete doc.games[k];continue}
   if(!g||k.startsWith('live-')!==(g.c===0)||![1,0,-1].includes(g.r)||!Number.isInteger(g.c)||g.c<0||g.c>9||!Number.isSafeInteger(g.t)||!Array.isArray(g.f))continue;
   const f=[...new Set(g.f.filter(x=>['fast','queen','knight','pawn','fort','perfect','back','tactic','secret'].includes(x)))];
   doc.games[k]={c:g.c,r:g.r,t:g.t,f};
  }
  if(JSON.stringify(doc).length>3000000)throw Error('Sammlung voll');
  await prizeStore('object/'+prizeBucket+'/'+id+'.json','POST',doc);
  prizeRanking=null;
  return doc;
 });
 prizeLocks.set(id,task);
 try{return await task}finally{if(prizeLocks.get(id)===task)prizeLocks.delete(id)}
}
async function prizePublic(person,ratings,doc){
 const summary=awardSummary(doc||await prizeDoc(person.id),ratings.get(person.id));
 return {name:person.name,code:person.code,...summary};
}
async function prizeBoard(ratings){
 if(prizeRanking&&prizeRanking.until>Date.now())return prizeRanking.data;
 const data=(async()=>{
  const list=[];
  for(let offset=0;;offset+=100){
   const people=await accounts({select:'id,name,code',order:'id.asc',limit:100,offset});
   for(let j=0;j<people.length;j+=5){
    const group=await Promise.all(people.slice(j,j+5).map(p=>prizePublic(p,ratings)));
    list.push(...group.filter(x=>x.xp||x.earned.length));
   }
   if(people.length<100)break;
  }
  return list;
 })().catch(e=>{prizeRanking=null;throw e});
 prizeRanking={data,until:Date.now()+60000};
 return data;
}
async function prizeEndpoint(req,res,url){
 const id=authId(req);
 if(!id)return reply(res,401,{error:'Bitte anmelden'});
 const me=await findId(id);
 if(!me)return reply(res,401,{error:'Bitte anmelden'});
 const action=url.pathname.split('/').pop();
 try{
  const ratings=await chessRatings();
  if(req.method==='GET'&&action==='board')return reply(res,200,{players:await prizeBoard(ratings)});
  if(req.method==='GET'&&action==='profile'){
   const code=url.searchParams.get('code');
   if(code&&!/^EF-[a-f0-9]{18}$/i.test(code))return reply(res,400,{error:'Spielercode ungültig'});
   const person=code?await findCode(code):me;
   if(!person)return reply(res,404,{error:'Spieler unbekannt'});
   return reply(res,200,await prizePublic(person,ratings));
  }
  if(req.method==='POST'&&action==='sync'){
   let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>24000)return reply(res,413,{error:'Zu groß'})}
   const v=JSON.parse(raw);
   if(v.code!==me.code)return reply(res,403,{error:'Profil gewechselt'});
   return reply(res,200,await prizePublic(me,ratings,await prizeUpdate(id,v)));
  }
  return reply(res,404,{error:'Unbekannt'});
 }catch{return reply(res,503,{error:'Medaillen momentan nicht synchronisiert'})}
}

// Keep JSON clients and the native mobile form on the same account and friendship rules.
async function friendAuth(action,v,respond) {
    if (action==='register') {
      if (!allowedName(v.name)||!passwordOk(v.password)) return respond(400,{error:'Name: 3–28 Zeichen. Passwort: 8–128 Zeichen.'});
      if (await findName(v.name)) return respond(409,{error:'Spielername schon vergeben.'});
      const salt=crypto.randomBytes(16).toString('hex');
      const item={name:v.name.trim(),nick_key:key(v.name),code:'EF-'+crypto.randomBytes(9).toString('hex').toUpperCase(),password_salt:salt,password_hash:hash(v.password,salt)};
      let result;
      try { result=await accounts({select:'*'},'POST',item); }
      catch(e) { if(e.status===409)return respond(409,{error:'Spielername schon vergeben.'});throw e; }
      const a=result[0];return respond(200,{token:tokenFor(a),...await lists(a)});
    }
    if (action==='login') {
      const a=await findName(v.name);
      if(!a||typeof v.password!=='string'||v.password.length>128) return respond(401,{error:'Spielername oder Passwort falsch.'});
      const actual=Buffer.from(hash(v.password,a.password_salt),'hex');
      const stored=Buffer.from(a.password_hash||'','hex');
      if(stored.length!==actual.length||!crypto.timingSafeEqual(actual,stored)) return respond(401,{error:'Spielername oder Passwort falsch.'});
      return respond(200,{token:tokenFor(a),...await lists(a)});
    }
}
async function friendRequest(a,v,respond) {
      const b=await findCode(v.code);
      if(!b||b.id===a.id)return respond(404,{error:'Spieler nicht gefunden.'});
      const r=await relation(a.id,b.id);
      if(r) {
        if(r.status==='accepted')return respond(200,{...await lists(a),message:'Ihr seid bereits Freunde.'});
        if(r.requested_by===a.id)return respond(200,{...await lists(a),message:'Anfrage wurde bereits gesendet.'});
        return respond(409,{error:'Du hast bereits eine Anfrage von diesem Spieler. Bitte annehmen.'});
      }
      const current=await lists(a);
      const target=await lists(b);
      if(current.friends.length>=100||target.friends.length>=100)return respond(400,{error:'Freundesliste voll.'});
      const [player1_id,player2_id]=await pair(a.id,b.id);
      try {await relationships({},'POST',{player1_id,player2_id,requested_by:a.id,status:'pending'});}
      catch(e){if(e.status===409)return respond(409,{error:'Anfrage bereits vorhanden. Liste aktualisieren.'});throw e;}
      return respond(200,{...await lists(a),message:'Freundschaftsanfrage gesendet.'});
}
const invitePaths=['/freund','/freunde-einladen','/freunde-einladen.html'];
const inviteFile=path.join(__dirname,'freunde-einladen.html');
const inviteHeaders={'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"};
// Short-lived same-browser transfer from native form to the JS game.
// Only a random reference goes into the cookie. Never put tokens in URLs.
const pendingLogins=new Map();
const transferCookie='__Host-arenaTransfer';
function transferId(req){
 return (req.headers.cookie||'').split(/;\s*/).find(x=>x.startsWith(transferCookie+'='))?.slice(transferCookie.length+1);
}
function setTransfer(res,id){
 res.setHeader('Set-Cookie',transferCookie+'='+id+'; Path=/; Max-Age='+(id?600:0)+'; Secure; HttpOnly; SameSite=Strict');
}
function beginTransfer(req,res,body){
 const now=Date.now();
 for(const [id,p] of pendingLogins)if(p.until<=now)pendingLogins.delete(id);
 pendingLogins.delete(transferId(req));
 if(pendingLogins.size>=1000)pendingLogins.delete(pendingLogins.keys().next().value);
 const id=crypto.randomUUID();
 pendingLogins.set(id,{until:now+600000,token:body.token,profile:body.profile});
 setTimeout(()=>pendingLogins.delete(id),600000).unref();
 setTransfer(res,id);
}
function continueLogin(){
 var note=document.getElementById('continueStatus');
 function fail(){note.textContent='Anmeldung nicht gespeichert. Bitte Cookies und Websitedaten erlauben und mit dem vorhandenen Konto anmelden.'}
 try{
  localStorage.setItem('arena.login.check','1');localStorage.removeItem('arena.login.check');
  fetch('/freund/session',{method:'POST',headers:{'X-Arena-Transfer':'1'},credentials:'same-origin',cache:'no-store'}).then(function(r){
   if(!r.ok)throw Error('expired');
   return r.json();
  }).then(function(data){
   localStorage.setItem('arena71_token',data.token);
   localStorage.setItem('eugens_arena_profil_v1',JSON.stringify(data.profile));
   location.replace('/');
  }).catch(fail);
 }catch(e){fail()}
}
function resumePage(req,res){
 const transfer=pendingLogins.get(transferId(req));
 const ok=transfer&&transfer.until>Date.now();
 res.writeHead(200,inviteHeaders);
 res.end('<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Schach Arena</title><style>body{background:#0c1426;color:white;font:18px/1.5 system-ui;margin:10vh auto;max-width:430px;padding:22px}h1,a{color:#ffdc95}a{display:block;padding:14px 0}</style><main><h1>♟ Schach Arena</h1>'+
 (ok?'<p id="continueStatus">Die Arena wird geöffnet …</p><noscript>Zum Spielen JavaScript aktivieren. In Chrome unter ⋮ → Einstellungen → Website-Einstellungen → JavaScript zulassen. Dann diese Seite neu laden.</noscript><script src="/freund/weiter.js"></script>':'<p>Bitte mit deinem bestehenden Konto anmelden. Keine erneute Registrierung nötig.</p>')+
 '<a href="/freund?login=1">Anmelden</a></main></html>');
}
async function inviteForm(req,res,url){
 let registered=false;
 const rawCode=(url.searchParams.get('code')||'').trim().toUpperCase();
 const code=/^EF-[A-F0-9]{18}$/.test(rawCode)?rawCode:'';
 function page(message){
  const back='/freund'+(code?'?code='+code:'');
  const safe=message.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  res.writeHead(200,inviteHeaders);
  res.end('<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Schach Arena</title><style>body{background:#0c1426;color:white;font:18px/1.5 system-ui;margin:10vh auto;max-width:430px;padding:22px}h1,a{color:#ffdc95}a{display:block;padding:14px 0}</style><main><h1>♟ Schach Arena</h1><p role="status">'+safe+'</p>'+(registered?'<p>Zum Spielen JavaScript aktivieren. In Chrome unter ⋮ → Einstellungen → Website-Einstellungen → JavaScript zulassen. Dann innerhalb von 10 Minuten auf „Zur Arena“ tippen.</p><a href="/freund/weiter">Zur Arena →</a>':'')+'<a href="'+back+'">Zurück zur Anmeldung</a></main></html>');
 }
 const origin=req.headers.origin;
 if((origin&&origin!=='https://'+req.headers.host&&origin!=='http://'+req.headers.host)||
    (!origin&&req.headers['sec-fetch-site']!=='same-origin')||
    !(req.headers['content-type']||'').startsWith('application/x-www-form-urlencoded'))return page('Bitte öffne die Einladung erneut.');
 let raw='';
 for await(const part of req){raw+=part;if(raw.length>5000)return page('Eingabe zu lang.')}
 const form=new URLSearchParams(raw),action=form.get('action');
 if(!['register','login'].includes(action))return page('Wähle Anmelden oder Neues Konto erstellen.');
 const result=(status,body)=>({status,body});
 try{
  const auth=await friendAuth(action,{name:form.get('name'),password:form.get('password')},result);
  if(auth.status!==200)return page(auth.status===409?'Name bereits vergeben. Hast du schon ein Konto? Wähle Anmelden.':auth.body.error);
  registered=true;
  beginTransfer(req,res,auth.body);
  const note=action==='register'?'Konto erstellt. ':'Anmeldung erfolgreich. ';
  if(!code)return page(note+(url.searchParams.has('code')?'Ungültiger Einladungscode. Bitte um einen neuen Link.':''));
  if(code===auth.body.profile.code)return page(note+'Das ist dein eigener Link.');
  const a=await findCode(auth.body.profile.code);
  const r=await friendRequest(a,{code},result);
  return page(note+(r.body.message||r.body.error));
 }catch(e){return page(registered?'Dein Konto besteht. Bitte versuche die Freundschaftsanfrage später erneut.':'Server nicht erreichbar. Bitte versuche später die Anmeldung.')}
}
async function handle(req,res) {
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/freund/weiter'&&req.method==='GET')return resumePage(req,res);
  if(url.pathname==='/freund/weiter.js'&&req.method==='GET'){
   res.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
   return res.end('('+continueLogin.toString()+')();');
  }
  if(url.pathname==='/freund/session'){
   if(req.method!=='POST'||req.headers['x-arena-transfer']!=='1'||(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin'))return reply(res,403,{error:'Ungültige Anfrage.'});
   const id=transferId(req),entry=pendingLogins.get(id);
   pendingLogins.delete(id);setTransfer(res,'');
   if(!entry||entry.until<=Date.now())return reply(res,401,{error:'Bitte erneut anmelden.'});
   return reply(res,200,{token:entry.token,profile:entry.profile});
  }
  if(url.pathname.startsWith('/api/medals/'))return prizeEndpoint(req,res,url);
  if(url.pathname.startsWith('/api/avatar/'))return avatarEndpoint(req,res,url);
  if(url.pathname==='/profilbild'||url.pathname==='/profilbild.html'){
    if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405);return res.end();}
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    if(req.method==='HEAD')return res.end();
    return fs.createReadStream(path.join(__dirname,'profilbild.html')).pipe(res);
  }
  if(url.pathname.startsWith('/api/presence/'))return presenceEndpoint(req,res,url);
  if(url.pathname.startsWith('/api/dame-resume/'))return dameResumeEndpoint(req,res,url);
  if(url.pathname.startsWith('/api/resume/'))return resumeEndpoint(req,res,url);
  if(url.pathname.startsWith('/api/bilanz/'))return bilanzEndpoint(req,res,url);
  if(url.pathname.startsWith('/api/live-clock/'))return clockEndpoint(req,res,url);
  if(url.pathname.startsWith('/api/match/') || url.pathname.startsWith('/api/dame-match/'))return matchAction(req,res,url);
  if(url.pathname.startsWith('/api/invites/')){
    if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
    let raw='';try{for await(const chunk of req){raw+=chunk;if(raw.length>4096)return reply(res,413,{error:'Anfrage zu groß'});}}catch{return reply(res,400,{error:'Ungültige Anfrage'});}
    let v;try{v=JSON.parse(raw||'{}');if(!v||typeof v!=='object'||Array.isArray(v))throw Error();}catch{return reply(res,400,{error:'Ungültiges JSON'});}
    const id=authId(req),me=id?await findId(id):null;
    if(!me)return reply(res,401,{error:'Bitte zuerst anmelden.'});
    const action=url.pathname.slice('/api/invites/'.length);
    const fields='id,from_id,to_id,game,room,status,created_at,expires_at';
    if(action==='list'){
      const rows=await invitations({or:'(from_id.eq.'+me.id+',to_id.eq.'+me.id+')',select:fields,order:'created_at.desc',limit:60});
      const active=rows.filter(x=>new Date(x.expires_at).getTime()>Date.now());
      const ids=[...new Set(active.map(x=>x.from_id).concat(active.map(x=>x.to_id)))];
      const people=ids.length?await accounts({id:'in.('+ids.join(',')+')',select:'id,name,code'}):[];
      const names=Object.fromEntries(people.map(x=>[x.id,x.name]));
      return reply(res,200,{incoming:active.filter(x=>x.to_id===me.id&&x.status==='pending').map(x=>({...x,from_name:names[x.from_id]||'Spieler'})),outgoing:active.filter(x=>x.from_id===me.id&&x.status==='pending').map(x=>({...x,to_name:names[x.to_id]||'Spieler'})),accepted:active.filter(x=>x.from_id===me.id&&x.status==='accepted').map(x=>({...x,to_name:names[x.to_id]||'Spieler'}))});
    }
    if(action==='send'){
      if(!['chess','dame'].includes(v.game)||typeof v.room!=='string'||v.room.length>80||!(v.game==='chess'?/^EUGEN-[A-F0-9]{14}$/.test(v.room):/^DAME-[A-Z0-9]{8}-[A-Z0-9]{4}$/.test(v.room)))return reply(res,400,{error:'Ungültiger Spielraum.'});
      const other=await findCode(v.code);
      if(!other||other.id===me.id)return reply(res,404,{error:'Spieler nicht gefunden.'});
      const friend=await relation(me.id,other.id);
      if(!friend||friend.status!=='accepted')return reply(res,403,{error:'Einladungen sind nur für bestätigte Freunde möglich.'});
      const recent=await invitations({from_id:'eq.'+me.id,to_id:'eq.'+other.id,status:'eq.pending',select:'id,created_at',order:'created_at.desc',limit:10});
      if(recent.some(x=>Date.now()-new Date(x.created_at).getTime()<15000))return reply(res,429,{error:'Bitte 15 Sekunden vor der nächsten Einladung warten.'});
      const expires_at=new Date(Date.now()+30000).toISOString();
      const saved=await invitations({select:fields},'POST',{from_id:me.id,to_id:other.id,game:v.game,room:v.room,status:'pending',expires_at});
      return reply(res,200,{ok:true,id:saved[0]?.id,expires_at});
    }
    if(action==='respond'){
      if(typeof v.id!=='string'||!/^[0-9a-f-]{36}$/i.test(v.id)||typeof v.accept!=='boolean')return reply(res,400,{error:'Ungültige Antwort.'});
      const item=(await invitations({id:'eq.'+v.id,to_id:'eq.'+me.id,status:'eq.pending',select:fields,limit:1}))[0];
      if(!item||Date.now()>new Date(item.expires_at).getTime())return reply(res,404,{error:'Einladung abgelaufen oder bereits beantwortet.'});
      const sender=await findId(item.from_id);const friendship=sender?await relation(sender.id,me.id):null;
      if(!friendship||friendship.status!=='accepted')return reply(res,403,{error:'Die Freundschaft ist nicht mehr bestätigt.'});
      const updated=await invitations({id:'eq.'+v.id,to_id:'eq.'+me.id,status:'eq.pending',select:fields},'PATCH',{status:v.accept?'accepted':'declined'});
      if(!updated.length)return reply(res,409,{error:'Einladung wurde schon beantwortet.'});
      return reply(res,200,{ok:true,game:item.game,room:item.room,from_name:sender.name,accepted:v.accept});
    }
    if(action==='cancel'){
      if(typeof v.id!=='string'||!/^[0-9a-f-]{36}$/i.test(v.id))return reply(res,400,{error:'Ungültige Einladung.'});
      await invitations({id:'eq.'+v.id,from_id:'eq.'+me.id,status:'eq.pending'},'PATCH',{status:'cancelled'});
      return reply(res,200,{ok:true});
    }
    return reply(res,404,{error:'Nicht gefunden'});
  }

  if(url.pathname.startsWith('/api/friends/')) {
    if(req.method!=='POST')return reply(res,405,{error:'POST erforderlich'});
    let raw='';try {for await (const chunk of req) {raw+=chunk;if(raw.length>5000)throw Error('Too long');}}
    catch {return reply(res,413,{error:'Anfrage zu groß'});}
    let v={};try {v=JSON.parse(raw||'{}');if(!v||typeof v!=='object'||Array.isArray(v))throw Error('Invalid');}
    catch {return reply(res,400,{error:'Ungültiges JSON'});}
    const action=url.pathname.slice('/api/friends/'.length);
    if(action==='register'||action==='login')return friendAuth(action,v,(status,body)=>reply(res,status,body));
    const id=authId(req), a=id?await findId(id):null;
    if(!a) return reply(res,401,{error:'Bitte anmelden.'});
    if(action==='list')return reply(res,200,await lists(a));
    if(action==='request')return friendRequest(a,v,(status,body)=>reply(res,status,body));
    if(action==='respond') {
      if(typeof v.id!=='string'||!(/^[0-9a-f-]{36}$/i.test(v.id))||typeof v.accept!=='boolean') return reply(res,400,{error:'Ungültige Antwort.'});
      const r=(await relationships({id:'eq.'+v.id,status:'eq.pending',select:'*',limit:1}))[0];
      if(!r||r.requested_by===a.id||!([r.player1_id,r.player2_id].includes(a.id)))return reply(res,404,{error:'Anfrage nicht gefunden.'});
      if(v.accept) {
        const current=await lists(a);
        const other=await findId(r.requested_by);
        if(!other)return reply(res,404,{error:'Spieler nicht gefunden.'});
        if(current.friends.length>=100||(await lists(other)).friends.length>=100)return reply(res,400,{error:'Freundesliste voll.'});
        await relationships({id:'eq.'+r.id,status:'eq.pending'},'PATCH',{status:'accepted'});
      } else await relationships({id:'eq.'+r.id,status:'eq.pending'},'DELETE');
      return reply(res,200,{...await lists(a),message:v.accept?'Freundschaft bestätigt.':'Anfrage abgelehnt.'});
    }
    if(action==='remove') {
      const b=await findCode(v.code);
      if(!b)return reply(res,404,{error:'Spieler nicht gefunden.'});
      const [player1_id,player2_id]=await pair(a.id,b.id);
      await relationships({player1_id:'eq.'+player1_id,player2_id:'eq.'+player2_id},'DELETE');
      return reply(res,200,{...await lists(a),message:'Freund entfernt.'});
    }
    return reply(res,404,{error:'Nicht gefunden'});
  }
  if(req.method==='POST'&&invitePaths.includes(url.pathname))return inviteForm(req,res,url);
  if(req.method!=='GET'&&req.method!=='HEAD') {res.writeHead(405);return res.end();}
  const file=url.pathname==='/'?'/index.html':url.pathname;
  if(file==='/ready'){
    const ok=await databaseReady();
    return reply(res,ok?200:503,{status:ok?'ready':'unavailable'});
  }
  if(file==='/health')return reply(res,200,{status:'ok'});
  if(file==='/raum-schach.webp'||file==='/raum-dame.webp'){
    const art=path.join(__dirname,file.slice(1));
    if(!fs.existsSync(art)){res.writeHead(404);return res.end('Image missing');}
    res.writeHead(200,{'Content-Type':'image/webp','Cache-Control':'public, max-age=3600','X-Content-Type-Options':'nosniff'});
    if(req.method==='HEAD')return res.end();
    return fs.createReadStream(art).pipe(res);
  }
  if(invitePaths.includes(file)||file==='/freund.js'){
    let source=await fs.promises.readFile(inviteFile,'utf8');
    if(file!=='/freund.js'&&url.searchParams.get('login')==='1'&&!url.searchParams.has('code')){
      source=source.replace('<button id="signUp"','<button id="signUp" hidden').replace(/<p id="intro">[^<]*<\/p>/,'<p id="intro">Mit deinem vorhandenen Konto anmelden. Повторная регистрация не нужна.</p>').replace(/<small>Neues Konto:[^<]*<\/small>/,'');
    }
    const script=source.match(/<script>([\s\S]*?)<\/script>/);
    if(file==='/freund.js'){
      res.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      return res.end(req.method==='HEAD'?'':script?.[1]||'');
    }
    res.writeHead(200,inviteHeaders);
    return res.end(req.method==='HEAD'?'':source.replace(/<script>[\s\S]*?<\/script>/,'<script defer src="/freund.js"></script>'));
  }
  if(file!=='/index.html'){res.writeHead(404);return res.end('Not found');}
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});
  if(req.method==='HEAD')return res.end();
  fs.createReadStream(path.join(__dirname,'index.html')).on('error',()=>res.end('index.html missing')).pipe(res);
}
http.createServer((req,res)=>handle(req,res).catch(e=>{
  console.error('Request failed',e.status||'',e.message,e.details||'');
  if(!res.headersSent)reply(res,500,{error:'Serverfehler. Datenbankverbindung und Tabellen prüfen.'});else res.end();
})).listen(PORT,'0.0.0.0',()=>console.log('Arena v80 / Supabase + Matchmaking + Einladungen on port '+PORT));
