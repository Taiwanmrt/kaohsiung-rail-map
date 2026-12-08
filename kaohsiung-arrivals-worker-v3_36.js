
/** Kaohsiung Rail Map — TDX live arrival proxy (Cloudflare Workers).
 * Deploy to Cloudflare Workers; set Secrets TDX_CLIENT_ID and TDX_CLIENT_SECRET.
 * No API credentials should ever be copied into the GitHub Pages index.html.
 * Endpoints: /health, /arrivals?mode=mrt|lrt|tra&station=R8|C8|T-LZ, /train-stops, /departures, /bus-shape
 * Worker v3.39 — shared durable TDX token manager; safe diagnostics.
 * Supports KRTC MRT, KLRT and TRA departures; verifies TRA stop sequence.
 */
const ORIGIN = 'https://taiwanmrt.github.io';
const TOKEN_URL = 'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
const API_ROOT = 'https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/LiveBoard/';

function headers(origin) {
  return {
    'Access-Control-Allow-Origin': origin === ORIGIN ? ORIGIN : ORIGIN,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'Retry-After',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=30',
    'Vary': 'Origin'
  };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {status, headers: headers()});
}
// Only the private Durable Object can request a TDX token.
// Persist token and cooldown across eviction; one in-flight refresh per object.
function authError(status, retryAfter = 0) {
  const e = new Error('TDX authentication failed: HTTP ' + status);
  e.retryAfter = retryAfter;
  return e;
}
function retrySeconds(value) {
  if (value && /^\d+$/.test(value)) return Math.max(1, Number(value));
  const date = value ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(1, Math.ceil((date-Date.now())/1000)) : 60;
}
export class TdxTokenManager {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.pending = null;
  }
  async getToken() {
    if (!this.pending) {
      this.pending = this.loadOrRefresh().finally(() => { this.pending = null; });
    }
    return this.pending;
  }
  async loadOrRefresh() {
    const storage = this.ctx.storage;
    const cached = await storage.get('token');
    if (cached?.value && Date.now() < cached.expiresAt) return cached.value;
    const cooldown = await storage.get('cooldown');
    if (cooldown?.until > Date.now()) throw authError(cooldown.status, Math.ceil((cooldown.until-Date.now())/1000));
    // Reserve a short cooldown before the outbound call, even if the object restarts.
    await storage.put('cooldown', {status:503, until:Date.now()+60000});
    let resp;
    try {
      resp = await fetch(TOKEN_URL, {
        method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({grant_type:'client_credentials',client_id:this.env.TDX_CLIENT_ID,client_secret:this.env.TDX_CLIENT_SECRET}).toString(),
        signal:AbortSignal.timeout(15000)
      });
    } catch { throw authError(503,60); }
    if (!resp.ok) {
      const delay = resp.status === 429 ? Math.max(60,retrySeconds(resp.headers.get('Retry-After'))) : 60;
      await storage.put('cooldown',{status:resp.status,until:Date.now()+delay*1000});
      throw authError(resp.status,delay);
    }
    const body = await resp.json();
    const ttl = Number(body.expires_in);
    if (typeof body.access_token !== 'string' || !body.access_token || !Number.isFinite(ttl) || ttl <= 0) throw authError(503,60);
    const expiresAt = Date.now()+Math.max(0,ttl-Math.min(90,ttl/4))*1000;
    await storage.put('token',{value:body.access_token,expiresAt});
    await storage.delete('cooldown');
    return body.access_token;
  }
  async fetch(request) {
    // Private binding only; the public Worker does not forward arbitrary paths.
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/token') return new Response(null,{status:404});
    try {
      return Response.json({token:await this.getToken()},{headers:{'Cache-Control':'no-store'}});
    } catch(e) {
      const status = timetableAuthStatus(e) || 503;
      return Response.json({status,retryAfter:Math.max(1,Number(e?.retryAfter)||60)},{status:status>=400&&status<=599?status:503,headers:{'Cache-Control':'no-store'}});
    }
  }
}
async function accessToken(env) {
  if (!env.TDX_TOKEN_MANAGER) throw authError(503,60);
  const stub = env.TDX_TOKEN_MANAGER.get(env.TDX_TOKEN_MANAGER.idFromName('tdx-shared-v1'));
  const resp = await stub.fetch('https://tdx-token.internal/token',{method:'POST'});
  const body = await resp.json();
  if (!resp.ok) throw authError(Number(body.status)||resp.status,Number(body.retryAfter)||60);
  if (typeof body.token !== 'string' || !body.token) throw authError(503,60);
  return body.token;
}

// TRA: station LiveBoard provides scheduled arrival/departure plus delay, not
// a live countdown. Convert safely in Asia/Taipei and label it an estimate.
const TRA_STATIONS={"T-DH": "4290", "T-LZ": "4300", "T-GANG": "4310", "T-QT": "4320", "T-NZ": "4330", "T-XZY": "4340", "T-ZY": "4350", "T-NW": "4360", "T-MF": "4370", "T-GS": "4380", "T-SK": "4390", "T-KH": "4400", "T-MZ": "4410", "T-ST": "4420", "T-ZYI": "4430", "T-FS": "4440", "T-HZ": "4450", "T-JQT": "4460"};
function taipeiTimeMinutes(value){
 if(!/^\d{1,2}:\d{2}(?::\d{2})?$/.test(String(value||'')))return null;
 const [h,m]=value.split(':').map(Number);
 if(h>23||m>59)return null;
 const nowParts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date());
 const get=(k)=>Number(nowParts.find(p=>p.type===k)?.value||0);
 const now=get('hour')*60+get('minute');
 let minutes=h*60+m-now;
 if(minutes < -720)minutes+=1440; // midnight crossing
 return minutes;
}
function normalizeTRA(row){
 const time=row.ScheduledDepartureTime||row.ScheduledArrivalTime;
 const delayRaw=Number(row.DelayTime);
 const delay=Number.isFinite(delayRaw)?Math.max(0,delayRaw):null;
 const scheduledMinutes=taipeiTimeMinutes(time);
 const min=scheduledMinutes===null?null:scheduledMinutes+(delay||0);
 const dest=row.EndingStationName||row.DestinationStationName||{};
 const trainType=row.TrainTypeName||{};
 return {
   sourceType:'live', station:row.StationID, trainNo:String(row.TrainNo||''),
   destination:dest.En||dest.Zh_tw||row.EndingStationID||null,
   destinationZh:dest.Zh_tw||null,
   direction:row.Direction??null,
   scheduled:String(time||'').slice(0,5),
   delayMinutes:delay,
   platform:row.Platform||null,
   trainType:trainType.En||trainType.Zh_tw||null,
   minutes:min===null?null:Math.ceil(min),
   updated:row.UpdateTime||row.SrcUpdateTime||null
 };
}

// Verify the stop order of a specific TRA service, not merely its destination.
// TDX daily timetable must include both the boarding and transfer/arrival stop.
// When the timetable is unavailable or ambiguous, report unverified (never guess).
const TRA_TIMETABLE_ROOT='https://tdx.transportdata.tw/api/basic/v3/Rail/TRA/DailyTrainTimetable/';
function todayTaipei(){
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
 const get=t=>parts.find(p=>p.type===t)?.value||'';
 return get('year')+'-'+get('month')+'-'+get('day');
}
async function verifyStops(env,u){
 const trainNo=u.searchParams.get('trainNo')||'';
 const origin=u.searchParams.get('origin')||'';
 const target=u.searchParams.get('target')||'';
 if(!/^\d{1,6}$/.test(trainNo)||!Object.hasOwn(TRA_STATIONS,origin)||!Object.hasOwn(TRA_STATIONS,target)||origin===target)
  return json({error:'Invalid train or station identifiers'},400);
 const today=todayTaipei();
 // Date is explicit in the response; live boards refer to today's services.
 const api=new URL(TRA_TIMETABLE_ROOT+'Today/TrainNo/'+trainNo);
 api.searchParams.set('$format','JSON');
 try{
  const resp=await fetch(api.toString(),{headers:{Authorization:'Bearer '+await accessToken(env),Accept:'application/json'},cf:{cacheTtl:600,cacheEverything:true}});
  if(!resp.ok)return json({status:'unverified',reason:'TDX timetable unavailable',trainNo,date:today});
  const data=await resp.json();
  const list=Array.isArray(data)?data:Array.isArray(data?.TrainTimetables)?data.TrainTimetables:[];
  const original=TRA_STATIONS[origin],destination=TRA_STATIONS[target];
  const outcomes=[];
  for(const entry of list){
   const no=String(entry.TrainInfo?.TrainNo||entry.TrainNo||'');if(no!==trainNo)continue;
   const stops=entry.StopTimes||entry.TrainTimetable?.StopTimes||[];
   if(!Array.isArray(stops)||!stops.length)continue;
   const ids=stops.map(x=>String(x.StationID||''));
   const i=ids.indexOf(original),j=ids.indexOf(destination);
   if(i>=0)outcomes.push(j>i?'confirmed':'not_stopping');
  }
  const status=outcomes.length&&outcomes.every(x=>x==='confirmed')?'confirmed':outcomes.length&&outcomes.every(x=>x==='not_stopping')?'not_stopping':'unverified';
  return json({status,trainNo,date:today,origin,target,source:'TDX TRA daily train timetable'});
 }catch{return json({status:'unverified',reason:'TDX timetable request failed',trainNo,date:today})}
}


// Optional on-demand scheduled TRA departures. Never label these as live.
// Endpoint is queried only when the user expands "See more trains".
const TRA_STATION_TIMETABLE='https://tdx.transportdata.tw/api/basic/v3/Rail/TRA/DailyStationTimetable/Today/Station/';
function namedField(value){return typeof value==='string'?value:(value?.En||value?.Zh_tw||'')}
function trainScheduleRows(data,stationId){
  // TDX v3 can wrap a station timetable in an array or a named collection.
  const roots=Array.isArray(data)?data:Array.isArray(data?.StationTimetables)?data.StationTimetables:Array.isArray(data?.DailyStationTimetables)?data.DailyStationTimetables:Array.isArray(data?.TrainTimetables)?[{StationID:stationId,TrainTimetables:data.TrainTimetables}]:[];
  const out=[];
  for(const root of roots){
    if(root.StationID&&String(root.StationID)!==stationId)continue;
    const rows=root.TrainTimetables||root.Timetables||root.TimeTables||root.DailyStationTimetables||[];
    if(!Array.isArray(rows))continue;
    for(const entry of rows){
      const info=entry.TrainInfo||entry.TrainTimetable?.TrainInfo||entry;
      const stop=entry.StopTime||entry.StationStopTime||entry;
      const trainNo=String(info.TrainNo||entry.TrainNo||'');
      const scheduled=String(stop.DepartureTime||stop.ArrivalTime||entry.DepartureTime||entry.ArrivalTime||'').slice(0,5);
      const minutes=taipeiTimeMinutes(scheduled);
      if(!/^\d{1,6}$/.test(trainNo)||minutes===null||minutes<0||minutes>720)continue;
      const dest=info.EndingStationName||info.DestinationStationName||entry.EndingStationName||{};
      out.push({station:stationId,trainNo,destination:namedField(dest)||null,destinationZh:dest?.Zh_tw||null,
        direction:info.Direction??entry.Direction??null,scheduled,delayMinutes:null,platform:stop.Platform||null,
        trainType:namedField(info.TrainTypeName)||null,minutes,sourceType:'schedule',updated:null});
    }
  }
  return out.sort((a,b)=>a.minutes-b.minutes);
}
// TIME-001: diagnostic metadata only; never expose tokens, headers or raw errors.
function timetableFailure(u, data, status, diagnostic){
 const retry = diagnostic.retryAfter;
 const payload = u.searchParams.get('debug')==='1' ? {...data,diagnostic} : data;
 return new Response(JSON.stringify(payload),{status,headers:{...headers(),'Cache-Control':'no-store',...(retry?{'Retry-After':String(retry)}:{})}});
}
function timetableErrorKind(err){
 const name=err?.name;
 return ['TypeError','SyntaxError','RangeError','AbortError','TimeoutError','Error'].includes(name)?name:'UnknownError';
}
function timetableAuthStatus(err){
 const match=/^TDX authentication failed: HTTP (\d{3})$/.exec(String(err?.message||''));
 return match?Number(match[1]):null;
}
function timetableMeta(response){
 const type=(response.headers.get('content-type')||'').toLowerCase();
 return {upstreamStatus:response.status,contentType:type.includes('json')?'json':type.includes('html')?'html':type.includes('text/plain')?'text':'other'};
}
async function fetchTimetable(env,api,diagnostic){
 diagnostic.stage='authentication';
 const token=await accessToken(env);
 diagnostic.stage='upstream_fetch';
 const response=await fetch(api.toString(),{headers:{Authorization:'Bearer '+token,Accept:'application/json'},cf:{cacheTtl:300,cacheEverything:true}});
 Object.assign(diagnostic,timetableMeta(response));
 diagnostic.stage='upstream_http';
 return response;
}
function timetableCatch(u,data,status,diagnostic,err){
 diagnostic.errorKind=timetableErrorKind(err);
 if(diagnostic.stage==='authentication'){
  diagnostic.authStatus=timetableAuthStatus(err);
  if(diagnostic.authStatus===429){status=429;diagnostic.retryAfter=Number(err.retryAfter)||60;data={...data,reason:'TDX authentication rate limited',retryAfter:diagnostic.retryAfter};}
 }
 return timetableFailure(u,data,status,diagnostic);
}

async function scheduledDepartures(env,u){
 const station=(u.searchParams.get('station')||'').toUpperCase();
 if(!Object.hasOwn(TRA_STATIONS,station))return json({error:'Invalid TRA station'},400);
 const code=TRA_STATIONS[station];
 const api=new URL(TRA_STATION_TIMETABLE+code);
 api.searchParams.set('$format','JSON');
 const diagnostic={endpoint:'DailyStationTimetable',stage:'initial'};
 try{
  const response=await fetchTimetable(env,api,diagnostic);
  if(!response.ok)return timetableFailure(u,{station,source:'TDX TRA daily station timetable',date:todayTaipei(),departures:[],available:false,reason:'TDX timetable HTTP '+response.status},200,diagnostic);
  diagnostic.stage='response_json';
  const body=await response.json();
  diagnostic.stage='normalize_schedule';
  return json({station,source:'TDX TRA daily station timetable',date:todayTaipei(),departures:trainScheduleRows(body,code).slice(0,24),available:true});
 }catch(err){return timetableCatch(u,{station,source:'TDX TRA daily station timetable',date:todayTaipei(),departures:[],available:false,reason:'Timetable temporarily unavailable'},200,diagnostic,err);}
}


// v3.41.0: Official TDX geometry for one selected Kaohsiung bus direction.
// Bus stop coordinates must never be represented as road-accurate geometry.
const BUS_SHAPE_ROOT='https://tdx.transportdata.tw/api/basic/v2/Bus/Shape/City/Kaohsiung';
function parseTDXGeometry(wkt){
 const text=String(wkt||'').trim();
 if(!/^\s*(?:MULTI)?LINESTRING\s*(?:Z|M|ZM)?\s*\(/i.test(text))return [];
 const raw=text.slice(text.indexOf('('));
 // The TDX Shape format uses WKT longitude,latitude coordinates.
 const chunks=/^\s*MULTILINESTRING/i.test(text)?raw.replace(/^\s*\(+|\)+\s*$/g,'').split(/\)\s*,\s*\(/):[raw.replace(/^\s*\(+|\)+\s*$/g,'')];
 const lines=[];
 for(const chunk of chunks){
  const pts=[];
  for(const item of chunk.split(',')){
   const val=item.trim().split(/\s+/);const lon=Number(val[0]),lat=Number(val[1]);
   if(Number.isFinite(lon)&&Number.isFinite(lat)&&lon>119.4&&lon<121.5&&lat>21.7&&lat<23.8){
    const previous=pts.at(-1);if(!previous||previous[0]!==lat||previous[1]!==lon)pts.push([lat,lon]);
   }
  }
  if(pts.length>=2){
   // Keep curves usable while bounding the response and client memory.
   const stride=Math.max(1,Math.ceil(pts.length/2400));
   const down=pts.filter((_,i)=>i%stride===0);if(down.at(-1)!==pts.at(-1))down.push(pts.at(-1));
   lines.push(down);
  }
 }
 return lines;
}
// Additional official geographic view of TDX's Kaohsiung bus-route polylines.
// This is not an inferred street-snapping service: only exact route/direction
// matches from the published transport layer may be displayed as road geometry.
const BUS_ARCGIS_LAYER='https://gist-arcgis.transportdata.tw/server/rest/services/Hosted/BusRouteLayer/FeatureServer/15/query';
async function officialBusShapeFallback(uid,direction){
 const api=new URL(BUS_ARCGIS_LAYER);
 api.searchParams.set('where',"routeuid='"+uid+"' AND direction="+Number(direction));
 api.searchParams.set('outFields','routeuid,direction,routenamezh_tw');
 api.searchParams.set('returnGeometry','true');
 api.searchParams.set('outSR','4326');
 api.searchParams.set('f','json');
 const resp=await fetch(api.toString(),{cf:{cacheTtl:3600,cacheEverything:true}});
 if(!resp.ok)return {available:false,reason:'Official GIS HTTP '+resp.status,lines:[]};
 const body=await resp.json();
 if(body.error)return {available:false,reason:'Official GIS returned error '+(body.error.code||''),lines:[]};
 const matches=(Array.isArray(body.features)?body.features:[]).filter(f=>
  String(f.attributes?.routeuid||'')===uid && Number(f.attributes?.direction)===Number(direction));
 const lines=[];
 for(const feature of matches.slice(0,5)){
  const paths=feature.geometry?.paths||[];
  for(const path of paths){
   if(!Array.isArray(path))continue;
   const pts=[];
   for(const xy of path){
    const lon=Number(xy?.[0]),lat=Number(xy?.[1]);
    if(Number.isFinite(lon)&&Number.isFinite(lat)&&lon>119.4&&lon<121.5&&lat>21.7&&lat<23.8)pts.push([lat,lon]);
   }
   if(pts.length>=2){
    const stride=Math.max(1,Math.ceil(pts.length/2400));
    const reduced=pts.filter((_,i)=>i%stride===0);
    if(reduced.at(-1)!==pts.at(-1))reduced.push(pts.at(-1));
    lines.push(reduced);
   }
  }
 }
 return {available:lines.length>0,source:'TDX Official ArcGIS BusRouteLayer',lines,
  reason:lines.length?'':'No exact route and direction match in official GIS'};
}
async function selectedBusShape(env,u){
 const uid=String(u.searchParams.get('uid')||'').trim();
 const sub=String(u.searchParams.get('sub')||'').trim();
 const name=String(u.searchParams.get('name')||'').trim();
 const direction=String(u.searchParams.get('direction')??'').trim();
 if(!/^[A-Za-z0-9_-]{3,36}$/.test(uid)||sub.length>40||name.length>65||!/^(?:0|1|2|)$/.test(direction))return json({error:'Invalid bus route identifiers'},400);
 if(!name)return json({available:false,reason:'Bus route name unavailable',lines:[]});
 let reason='';
 try{
  const api=new URL(BUS_SHAPE_ROOT+'/'+encodeURIComponent(name));
  api.searchParams.set('$format','JSON');
  const resp=await fetch(api.toString(),{headers:{Authorization:'Bearer '+await accessToken(env),Accept:'application/json'},cf:{cacheTtl:3600,cacheEverything:true}});
  if(resp.ok){
   const data=await resp.json();
   const rows=Array.isArray(data)?data:Array.isArray(data?.Shapes)?data.Shapes:[];
   const matches=rows.filter(r=>{
    const rowUID=String(r.RouteUID||'');const subUID=String(r.SubRouteUID||'');
    const d=String(r.Direction??'');
    return rowUID===uid && (!sub||!subUID||subUID===sub) && (!direction||!d||d===direction);
   });
   const exact=matches.filter(r=>!sub||String(r.SubRouteUID||'')===sub);
   const selected=exact.length?exact:matches;
   const lines=[];
   for(const item of selected.slice(0,4))lines.push(...parseTDXGeometry(item.Geometry||item.ShapeGeometry||item.GeometryWKT||''));
   if(lines.length)return json({available:true,source:'TDX Bus Shape City Kaohsiung',routeUID:uid,subRouteUID:sub,direction,lines});
   reason=rows.length?'TDX returned shapes without a matching route/direction':'TDX returned no shapes';
  }else reason='TDX bus shape HTTP '+resp.status;
 }catch(e){reason='TDX bus shape temporarily unavailable';}
 // Try the second *official* source, never a guessed connection via streets.
 try{
  const alternate=await officialBusShapeFallback(uid,direction);
  if(alternate.available)return json({available:true,source:alternate.source,routeUID:uid,subRouteUID:sub,direction,lines:alternate.lines});
  reason+=(reason?' / ':'')+alternate.reason;
 }catch(e){reason+=(reason?' / ':'')+'Official GIS unavailable';}
 return json({available:false,source:'TDX + official GIS',routeUID:uid,subRouteUID:sub,direction,lines:[],reason});
}

// TIME-001: dated origin-destination timetable; raw TDX response for validation.
async function traJourneys(env,u){
 const origin=(u.searchParams.get('origin')||'').toUpperCase();
 const target=(u.searchParams.get('target')||'').toUpperCase();
 const date=u.searchParams.get('date')||todayTaipei();
 if(!Object.hasOwn(TRA_STATIONS,origin)||!Object.hasOwn(TRA_STATIONS,target)||origin===target)
  return json({error:'Invalid TRA stations'},400);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)
  return json({error:'Invalid date'},400);
 const api=new URL(TRA_TIMETABLE_ROOT+'OD/'+TRA_STATIONS[origin]+'/to/'+TRA_STATIONS[target]+'/'+date);
 api.searchParams.set('$format','JSON');
 const diagnostic={endpoint:'DailyTrainTimetable/OD',stage:'initial'};
 try{
  const response=await fetchTimetable(env,api,diagnostic);
  if(!response.ok)return timetableFailure(u,{available:false,origin,target,date,reason:'TDX HTTP '+response.status},502,diagnostic);
  diagnostic.stage='response_json';
  const body=await response.json();
  diagnostic.stage='serialize_response';
  return json({available:true,origin,target,date,source:'TDX TRA OD timetable',data:body});
 }catch(err){return timetableCatch(u,{available:false,origin,target,date,reason:'TRA timetable unavailable'},503,diagnostic,err);}
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: headers()});
    if (request.method !== 'GET') return json({error:'Method not allowed'},405);
    const u = new URL(request.url);
    if (u.pathname === '/tra-journeys') {
      if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) return json({error:'TDX credentials are not configured'},503);
      return traJourneys(env,u);
    }
    if (u.pathname === '/health') return json({ok:true, version:'3.39', tokenManagerConfigured:!!env.TDX_TOKEN_MANAGER, service:'Kaohsiung arrival proxy', credentialsConfigured:!!(env.TDX_CLIENT_ID && env.TDX_CLIENT_SECRET)});
    if (u.pathname === '/bus-shape') {
      if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) return json({error:'TDX credentials are not configured'},503);
      return selectedBusShape(env,u);
    }
    if (u.pathname === '/departures') {
      if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) return json({error:'TDX credentials are not configured'},503);
      return scheduledDepartures(env,u);
    }
    if (u.pathname === '/train-stops') {
      if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) return json({error:'TDX credentials are not configured'},503);
      return verifyStops(env,u);
    }
    if (u.pathname !== '/arrivals') return json({error:'Unknown path; use /health, /arrivals, /train-stops or /departures or /bus-shape or /tra-journeys'},404);
    const mode = u.searchParams.get('mode');
    const station = (u.searchParams.get('station') || '').toUpperCase();
    if (!['mrt','lrt','tra'].includes(mode)) return json({error:'mode must be mrt, lrt or tra'},400);
    if (!(/^(R(?:K1|\d{1,2}A?)|O(?:T1|\d{1,2})|C(?:\d{1,2}A?))$/.test(station)||Object.hasOwn(TRA_STATIONS,station)))
      return json({error:'Invalid station code'},400);
    if ((mode === 'mrt' && !/^(R|O)/.test(station)) || (mode === 'lrt' && !station.startsWith('C')) || (mode === 'tra' && !Object.hasOwn(TRA_STATIONS,station)))
      return json({error:'Station does not match mode'},400);
    if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) return json({error:'TDX credentials are not configured'},503);
    try {
      const api = mode === 'tra'
        ? new URL('https://tdx.transportdata.tw/api/basic/v2/Rail/TRA/LiveBoard/Station/'+TRA_STATIONS[station])
        : new URL(API_ROOT + (mode === 'mrt' ? 'KRTC' : 'KLRT'));
      if(mode !== 'tra')api.searchParams.set('$filter', `StationID eq '${station}'`);
      api.searchParams.set('$format','JSON');
      const resp = await fetch(api.toString(), {
        headers: {Authorization:'Bearer '+await accessToken(env),Accept:'application/json'},
        cf: {cacheTtl:30, cacheEverything:true}
      });
      if (!resp.ok) return json({error:'TDX returned HTTP '+resp.status},502);
      const rows = await resp.json();
      if (!Array.isArray(rows)) return json({error:'Unexpected response format from TDX'},502);
      const arrivals = rows.filter(row => String(row.StationID || '').toUpperCase() === (mode === 'tra' ? TRA_STATIONS[station] : station))
        .map(row => mode === 'tra' ? normalizeTRA(row) : ({
          station: row.StationID,
          destination: row.DestinationStationName?.En || row.DestinationStationName?.Zh_tw || row.DestinationStationID || null,
          destinationZh: row.DestinationStationName?.Zh_tw || null,
          direction: row.Direction ?? null,
          minutes: Number.isFinite(Number(row.EstimateTime)) && Number(row.EstimateTime) >= 0 ? Number(row.EstimateTime) : null,
          updated: row.UpdateTime || row.SrcUpdateTime || null
        }))
        .filter(a => a.minutes !== null && (mode !== 'tra' || (a.minutes <= 120 && a.minutes >= 0)))
        .sort((a,b) => a.minutes-b.minutes)
        .slice(0, 8);
      return json({mode,station,source:'TDX',retrievedAt:new Date().toISOString(),arrivals});
    } catch (err) {
      if(timetableAuthStatus(err)===429){const retry=Number(err.retryAfter)||60;return new Response(JSON.stringify({error:'TDX authentication rate limited',retryAfter:retry}),{status:429,headers:{...headers(),'Cache-Control':'no-store','Retry-After':String(retry)}});}
      return json({error:'Arrival data temporarily unavailable'},503);
    }
  }
};
      
