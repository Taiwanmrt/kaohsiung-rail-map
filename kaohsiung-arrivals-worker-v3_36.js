
/** Kaohsiung Rail Map — TDX live arrival proxy (Cloudflare Workers).
 * Deploy to Cloudflare Workers; set Secrets TDX_CLIENT_ID and TDX_CLIENT_SECRET.
 * No API credentials should ever be copied into the GitHub Pages index.html.
 * Endpoints: /health, /arrivals?mode=mrt|lrt|tra&station=R8|C8|T-LZ, /train-stops, /departures, /bus-shape
 * Worker v3.45 — shared durable TDX token manager; safe diagnostics.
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
    const internal=new URL(request.url);
    if(internal.pathname==='/bus-vehicles')return sharedVehicles(this,internal.searchParams.get('uid'));
    if(internal.pathname==='/bus-eta')return sharedBus(this,internal.searchParams.get('uid'));
    if(request.method==='POST' && new URL(request.url).pathname==='/bus-test') return runBusTest(this);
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

// Fixed diagnostic snapshot. No public token, arbitrary queries or vehicle IDs.
const busSample = [["KHH35", "35", 0, ["KHH10003521351", "KHH100035116811", "KHH10003510711", "KHH100035142081", "KHH10003579291", "KHH100035142131", "KHH100035145531", "KHH10003510821", "KHH10003530761", "KHH10003522321", "KHH10003522421", "KHH10003522371", "KHH10003522381", "KHH10003522391", "KHH10003522401", "KHH10003522411", "KHH10003522431", "KHH10003522441", "KHH10003522451", "KHH10003522461", "KHH10003522471", "KHH10003532341", "KHH10003523081", "KHH10003522531", "KHH10003526141", "KHH10003522561", "KHH10003522571", "KHH10003522591", "KHH100035116271", "KHH10003531541"]], ["KHH35", "35", 1, ["KHH10003531542", "KHH100035191822", "KHH10003522592", "KHH100035174112", "KHH100035127592", "KHH100035173362", "KHH100035179732", "KHH10003523072", "KHH10003534622", "KHH10003522472", "KHH10003522462", "KHH10003522452", "KHH10003522932", "KHH10003522942", "KHH10003522972", "KHH10003522982", "KHH10003522992", "KHH10003523002", "KHH10003523012", "KHH10003523022", "KHH10003530342", "KHH10003510842", "KHH10003593122", "KHH100035145542", "KHH10003580302", "KHH10003560492", "KHH10003593132", "KHH100035116822", "KHH10003521512"]], ["KHH701", "70B", 0, ["KHH10070175951", "KHH10070124701", "KHH10070124091", "KHH10070124061", "KHH10070123991", "KHH10070121511", "KHH10070145301", "KHH10070112441", "KHH10070112471", "KHH10070112571", "KHH10070112621", "KHH10070112731", "KHH10070112761", "KHH10070112811", "KHH10070112821", "KHH1007017971", "KHH1007018011", "KHH1007018841", "KHH1007018871", "KHH1007018911", "KHH1007018951", "KHH1007011151", "KHH1007011221", "KHH1007011291", "KHH1007011301", "KHH100701178701", "KHH1007015541", "KHH1007015671", "KHH1007015801", "KHH1007016061", "KHH1007016291", "KHH1007016401", "KHH1007016941", "KHH10070124951", "KHH10070124981", "KHH10070179331", "KHH10070125001", "KHH10070125011", "KHH10070125061", "KHH10070129431", "KHH10070125131", "KHH10070125201", "KHH10070125821", "KHH10070125251", "KHH100701144671", "KHH10070125321"]], ["KHH701", "70B", 1, ["KHH10070125392", "KHH10070125422", "KHH100701144692", "KHH10070125552", "KHH10070125582", "KHH10070125672", "KHH10070129532", "KHH10070125722", "KHH10070125802", "KHH10070180262", "KHH100701172252", "KHH10070125892", "KHH100701202", "KHH100701472", "KHH100701692", "KHH100701872", "KHH1007011012", "KHH1007011202", "KHH1007015672", "KHH1007011562", "KHH100701178712", "KHH100701492", "KHH100701562", "KHH100701572", "KHH1007018442", "KHH1007018472", "KHH1007018502", "KHH1007018532", "KHH1007018562", "KHH1007017552", "KHH1007017582", "KHH10070113042", "KHH10070113052", "KHH10070113102", "KHH10070113112", "KHH10070113212", "KHH10070113222", "KHH10070113332", "KHH10070113352", "KHH10070121452", "KHH10070124712", "KHH10070124642", "KHH10070124662", "KHH10070124032", "KHH10070121242"]], ["KHH77", "77", 0, ["KHH10007735471", "KHH10007737431", "KHH10007738651", "KHH10007740211", "KHH10007736881", "KHH10007736901", "KHH10007740221", "KHH10007740251", "KHH10007740291", "KHH10007737671", "KHH10007744231", "KHH10007740321", "KHH10007740371", "KHH1000774651", "KHH1000774701", "KHH1000774711", "KHH10007739841", "KHH10007739901", "KHH10007739921", "KHH1000774921", "KHH10007736971", "KHH1000774331", "KHH10007727481", "KHH10007727641", "KHH10007727871", "KHH1000777001", "KHH1000777051", "KHH10007758781", "KHH100077251", "KHH1000771681", "KHH1000772951", "KHH1000774181", "KHH1000775631", "KHH1000777271", "KHH1000778241", "KHH1000779171", "KHH10007730841", "KHH10007730881", "KHH10007730891", "KHH10007739591", "KHH10007739631", "KHH1000772361"]], ["KHH77", "77", 1, ["KHH10007786182", "KHH10007786272", "KHH10007740622", "KHH10007740672", "KHH10007712912", "KHH10007712932", "KHH1000772342", "KHH10007725992", "KHH10007726212", "KHH10007726242", "KHH10007726362", "KHH10007726422", "KHH10007728702", "KHH10007729262", "KHH10007729712", "KHH10007730222", "KHH1000775992", "KHH1000776012", "KHH10007730312", "KHH10007730362", "KHH1000775002", "KHH10007736982", "KHH1000774422", "KHH10007740022", "KHH10007740042", "KHH10007740092", "KHH10007724342", "KHH10007724352", "KHH10007724422", "KHH10007740812", "KHH10007740862", "KHH10007744262", "KHH10007738372", "KHH10007740882", "KHH10007740912", "KHH10007740922", "KHH10007735592", "KHH10007735652", "KHH10007740942", "KHH10007740972", "KHH10007739512", "KHH10007738592", "KHH10007735302"]]];
const testHash = '114511cff99be96cb109214334613d3ef921ae540998cf3963e6795dd955ade5';
const testHeaders = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
function testText(text,status=200){
  const safe=text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  return new Response(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TDX · 3.41</title><style>body{background:#101f31;color:#eef4ff;font:16px/1.45 system-ui;margin:16px auto;padding:0 14px;max-width:680px}main{white-space:pre-wrap;overflow-wrap:anywhere}b{color:#cfbbff}</style><b>Автобусы · 3.41</b><main>${safe}</main></html>`,{status,headers:{...testHeaders,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"}});

}
async function busDiagnostic(request,env){
  if(request.method==='GET') return new Response(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kaohsiung · TDX</title>
  <style>body{background:#101f31;color:#f2f6ff;font:16px/1.5 system-ui;margin:10vh auto;padding:20px;max-width:420px}input,button{box-sizing:border-box;width:100%;padding:12px;border-radius:10px;border:none;margin:8px 0;font:inherit}button{background:#cfbbff;color:#231448;font-weight:700}</style>
  <h2>Автобусы · 35, 77, 70B · 3.41</h2><p>Первый запуск проверит расписание, прогнозы и GPS. До трёх запросов к TDX. Повторное открытие покажет сохранённый отчёт.</p>
  <form method="post"><label>Код проверки<input required type="password" name="code" autocomplete="off" maxlength="32"></label><button>Получить отчёт</button></form></html>`,{headers:{...testHeaders,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"}});
  if(request.method!=='POST'||!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')||Number(request.headers.get('content-length'))>200) return testText('Формат запроса',400);
  const code = new URLSearchParams(await request.text()).get('code')?.trim()||'';
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(code));
  if(Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')!==testHash) return testText('Неверный код',403);
  const ns=env.TDX_TOKEN_MANAGER;
  return ns.get(ns.idFromName('tdx-shared-v1')).fetch('https://tdx-token.internal/bus-test',{method:'POST'});
}
function summarizeBus(kind,rows){
  const lines=[];
  let used=0;
  for(const [uid,name,dir,stops] of busSample){
    const a=rows.filter(r=>r.RouteUID===uid && (!r.SubRouteUID||r.SubRouteUID===uid) && r.Direction===dir);
    used+=a.length;
    const matched=r=>stops.includes(r.StopUID) && (r.StopSequence==null||stops[r.StopSequence-1]===r.StopUID);
    const count=items=>new Set(items.filter(matched).map(r=>r.StopUID)).size;
    let info='нет записей';
    if(a.length && kind==='Schedule'){
      const trips=a.flatMap(r=>r.Timetables||[]);
      const times=trips.flatMap(t=>t.StopTimes||[]).filter(s=>s.ArrivalTime||s.DepartureTime);
      const freq=a.flatMap(r=>r.Frequencys||r.Frequencies||[]);
      const first=times.find(matched);
      info=trips.length+' рейсов, интервалов '+freq.length+', время для '+count(times)+'/'+stops.length+' ост., несовпадений '+times.filter(t=>!matched(t)).length;
      if(first) info+=' · №'+(stops.indexOf(first.StopUID)+1)+' '+(first.DepartureTime||first.ArrivalTime);
      if(freq.length) info+=' · '+freq[0].StartTime+'–'+freq[0].EndTime;
    }else if(a.length && kind==='EstimatedTimeOfArrival'){
      const eta=a.filter(r=>matched(r)&&r.StopStatus===0&&Number.isFinite(r.EstimateTime)&&r.EstimateTime>=0).sort((x,y)=>x.EstimateTime-y.EstimateTime);
      info='совпало '+count(a)+'/'+stops.length+' ост., прогноз '+count(eta)+', NextBusTime '+count(a.filter(r=>r.NextBusTime))+', ScheduledTime '+count(a.filter(r=>r.ScheduledTime));
      if(eta.length) info+=' · №'+(stops.indexOf(eta[0].StopUID)+1)+' через '+eta[0].EstimateTime+' с';
    }else if(a.length){
      const gps=a.filter(r=>r.BusPosition?.PositionLat>21&&r.BusPosition.PositionLat<24&&r.BusPosition.PositionLon>119&&r.BusPosition.PositionLon<122);
      info='координаты в регионе '+gps.length+'/'+a.length;
    }
    const stamp=a.map(r=>r.GPSTime||r.DataTime||r.SrcUpdateTime||r.UpdateTime).filter(Boolean).sort().pop();
    lines.push(name+' / '+dir+' · '+info+(stamp?' · '+stamp:''));
  }
  if(used!==rows.length) lines.push('Другие варианты или направления '+(rows.length-used));
  return lines.join('\n');
}
async function runBusTest(manager){
  const storage=manager.ctx.storage,key='bus-diag-341';
  const prior=await storage.get(key);
  if(prior?.report) return testText(prior.report);
  let token;
  try{token=await manager.getToken()}catch{return testText('Ошибка авторизации TDX. Повторите позже.',503)}
  const locked=await storage.transaction(async tx=>{
    const old=await tx.get(key);
    if(old) return old;
    await tx.put(key,{started:Date.now()});
    return null;
  });
  if(locked) return testText(locked.report||'Проверка уже запущена. Откройте отчёт позже.');
  const out=['Kaohsiung · '+new Date().toLocaleString('ru-RU',{timeZone:'Asia/Taipei'})+' (Тайвань) · направление 0/1'];
  let total=0,n=0,replies=0;
  for(const kind of ['EstimatedTimeOfArrival','RealTimeByFrequency','Schedule']){
    const url=new URL('https://tdx.transportdata.tw/api/basic/v2/Bus/'+kind+'/City/Kaohsiung');
    url.searchParams.set('$filter',"RouteUID eq 'KHH35' or RouteUID eq 'KHH77' or RouteUID eq 'KHH701'");
    url.searchParams.set('$format','JSON');
    n++;
    let stage="отправка";
    try{
      const response=await fetch(url.toString(),{headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(15000)});
      replies++;
      stage='чтение HTTP '+response.status;
      const bytes=await response.arrayBuffer();
      total+=bytes.byteLength;
      out.push('\n'+kind+' · HTTP '+response.status+' · '+bytes.byteLength+' B');
      if([401,403,429].includes(response.status)) break;
      if(!response.ok) continue;
      stage='разбор JSON';
      const rows=JSON.parse(new TextDecoder().decode(bytes));
      if(!Array.isArray(rows)) throw Error();
      stage='сверка остановок';
      out.push(summarizeBus(kind,rows));
    }catch(e){out.push(kind+' · '+stage+' · '+timetableErrorKind(e))}
  }
  out.push('\nПопыток '+n+' · ответов HTTP '+replies+' · объём после распаковки '+total+' B');
  const report=out.join('\n');
  await storage.put(key,{report});
  return testText(report);
}

// Only known route IDs. One shared snapshot for both directions, no vehicle identifiers.
const knownBusIds=new Set('KHH100 KHH1001 KHH11 KHH1111 KHH112 KHH1121 KHH1122 KHH1123 KHH1124 KHH114 KHH116 KHH12 KHH122 KHH123 KHH131 KHH132 KHH133 KHH15100 KHH15101 KHH15102 KHH15103 KHH15104 KHH15105 KHH15111 KHH15112 KHH15115 KHH15117 KHH15120 KHH15127 KHH15136 KHH15137 KHH15149 KHH15155 KHH15158 KHH15162 KHH15163 KHH15165 KHH15166 KHH15179 KHH15181 KHH15182 KHH15184 KHH15185 KHH15188 KHH15190 KHH15191 KHH15192 KHH15193 KHH15194 KHH15195 KHH15196 KHH15197 KHH15198 KHH15199 KHH15201 KHH15202 KHH15203 KHH15204 KHH15205 KHH15208 KHH15216 KHH15217 KHH15218 KHH15219 KHH15220 KHH15221 KHH15222 KHH15223 KHH15224 KHH15225 KHH15226 KHH15227 KHH15228 KHH15229 KHH15230 KHH15231 KHH15232 KHH15233 KHH15234 KHH15235 KHH15236 KHH15237 KHH15238 KHH15239 KHH15240 KHH15241 KHH15242 KHH15500 KHH15600 KHH15603 KHH16 KHH160 KHH1601 KHH161 KHH162 KHH179 KHH2061 KHH2062 KHH2071 KHH2072 KHH210 KHH2102 KHH211 KHH2111 KHH2112 KHH2113 KHH213 KHH214 KHH217 KHH2171 KHH2173 KHH2174 KHH218 KHH2181 KHH219 KHH2192 KHH221 KHH224 KHH23 KHH239 KHH24 KHH243 KHH245 KHH25 KHH253 KHH2533 KHH26 KHH260 KHH28 KHH291 KHH292 KHH3 KHH30 KHH301 KHH3011 KHH31 KHH33 KHH35 KHH36 KHH362 KHH3621 KHH3623 KHH3624 KHH38 KHH381 KHH382 KHH39 KHH411 KHH4134 KHH4135 KHH50 KHH503 KHH5031 KHH504 KHH509 KHH5091 KHH5092 KHH52 KHH521 KHH523 KHH532 KHH56 KHH561 KHH6 KHH60 KHH6001 KHH601 KHH602 KHH6021 KHH6022 KHH6023 KHH603 KHH604 KHH605 KHH609 KHH61 KHH631 KHH6311 KHH682 KHH69 KHH691 KHH692 KHH7 KHH70 KHH7002 KHH701 KHH7021 KHH703 KHH72 KHH73 KHH731 KHH732 KHH76 KHH77 KHH771 KHH8001 KHH8008 KHH8009 KHH801 KHH8010 KHH8012 KHH8015 KHH8017 KHH8020 KHH8021 KHH8023 KHH8025 KHH8026 KHH8028 KHH8029 KHH8032 KHH8033 KHH8035 KHH8036 KHH8041 KHH8042 KHH8043 KHH8046 KHH8048 KHH8049 KHH806 KHH8062 KHH8063 KHH8069 KHH807 KHH8071 KHH8072 KHH8073 KHH8074 KHH8075 KHH8077 KHH81 KHH810 KHH8100 KHH811 KHH812 KHH8121 KHH82 KHH8200 KHH821 KHH8211 KHH829 KHH83 KHH830 KHH831 KHH833 KHH836 KHH8361 KHH85 KHH8501 KHH8502 KHH8505 KHH8506 KHH852 KHH8531 KHH8532 KHH8533 KHH856 KHH8561 KHH857 KHH8571 KHH858 KHH8581 KHH8582 KHH86 KHH860 KHH8601 KHH8602 KHH861 KHH862 KHH8621 KHH865 KHH867 KHH8671 KHH868 KHH8681 KHH869 KHH87 KHH871 KHH8711 KHH8712 KHH8713 KHH8714 KHH872 KHH8733 KHH875 KHH876 KHH878 KHH879 KHH90 KHH901 KHH9011 KHH908 KHH911 KHH9111 KHH9112 KHH912 KHH9121 KHH9122 KHH916 KHH9161 KHH917 KHH918 KHH9181 KHH92 KHH9201 KHH9203 KHH9204 KHH9206 KHH9208 KHH96 KHH97 KHH9701 KHH9702 KHH9703 KHH98'.split(' '));
function busReply(body,status=200){
 const h={...headers(),'Cache-Control':'no-store'};
 if(body.retryAfter)h['Retry-After']=String(body.retryAfter);
 return Response.json(body,{status,headers:h});
}
function busTime(value){
 if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT/.test(value))return null;
 return Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(value)?value:value+'+08:00')||null;
}
function vehicleKey(value){
 const key=String(value??'').trim().toUpperCase();
 return !key||['-1','0','N/A','UNKNOWN','NULL','-'].includes(key)?null:key;
}
async function vehicleIds(uid,token){
 const enc=new TextEncoder(),day=Math.floor(Date.now()/86400000),ids=new Map();
 const secret=await crypto.subtle.importKey('raw',enc.encode(token),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 return plate=>{
  if(!ids.has(plate))ids.set(plate,crypto.subtle.sign('HMAC',secret,enc.encode([uid,day,plate].join('|'))).then(sig=>
   Array.from(new Uint8Array(sig,0,10),x=>x.toString(16).padStart(2,'0')).join('')));
  return ids.get(plate);
 };
}
function estimatedVehicle(r){
 const plate=vehicleKey(r.PlateNumb);
 const matches=(Array.isArray(r.Estimates)?r.Estimates:[]).filter(x=>x&&x.EstimateTime===r.EstimateTime);
 const candidates=new Set([plate,...matches.map(x=>vehicleKey(x.PlateNumb))].filter(Boolean));
 if(candidates.size!==1||matches.some(x=>x.VehicleStopStatus===0&&x.EstimateTime===0))return null;
 return [...candidates][0];
}
async function cleanBusRows(rows,uid,token){
 const identify=await vehicleIds(uid,token);

 const result=[];
 for(const r of rows){
  if(r.RouteUID!==uid||(r.SubRouteUID&&r.SubRouteUID!==uid)||![0,1].includes(r.Direction)||!r.StopUID)continue;
  const at=busTime(r.DataTime)||busTime(r.SrcUpdateTime)||busTime(r.UpdateTime);
  if(!at)continue;
  const eta=r.StopStatus===0&&String(r.PlateNumb)!=='-1'&&Number.isFinite(r.EstimateTime)&&r.EstimateTime>=0?at+1000*r.EstimateTime:null;
  const plate=eta!=null?estimatedVehicle(r):null;
  result.push({vehicle:plate?await identify(plate):null,dir:r.Direction,id:r.StopUID,seq:r.StopSequence??null,status:r.StopStatus,at,eta,next:busTime(r.NextBusTime)});
 }
 return result;
}
async function busSnapshot(manager,uid){
 const store=manager.ctx.storage,key='bus-v2:'+uid;
 const old=await store.get(key);
 if(old&&Date.now()-old.fetched<60000)return old;
 const waitSeconds=await store.transaction(async tx=>{
  const now=Date.now(),recent=(await tx.get('bus-quota')||[]).filter(t=>now-t<60000);
  const available=Math.max((await tx.get('bus-pause'))||0,recent.length>=2?Math.min(...recent)+60000:0);
  if(available>now)return Math.ceil((available-now)/1000);
  await tx.put('bus-quota',[...recent,now]);return 0;
 });
 if(waitSeconds)return {error:429,retryAfter:waitSeconds};
 const token=await manager.getToken();
 const url=new URL('https://tdx.transportdata.tw/api/basic/v2/Bus/EstimatedTimeOfArrival/City/Kaohsiung');
 url.searchParams.set('$filter',"RouteUID eq '"+uid+"'");
 url.searchParams.set('$format','JSON');
 const res=await fetch(url.toString(),{headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(10000)});
 if(res.status===429){
  const retryAfter=retrySeconds(res.headers.get('Retry-After'));
  await store.put('bus-pause',Date.now()+1000*retryAfter);
  return {error:429,retryAfter};
 }
 if(!res.ok)return {error:503};
 const rows=await res.json();
 if(!Array.isArray(rows))return {error:502};
 const data={uid,fetched:Date.now(),rows:await cleanBusRows(rows,uid,token)};
 await store.put(key,data);
 return data;
}
async function sharedBus(manager,uid){
 if(!knownBusIds.has(uid))return busReply({error:400},400);
 manager.busPending??=new Map();
 if(!manager.busPending.has(uid)){
  manager.busPending.set(uid,busSnapshot(manager,uid).catch(()=>({error:503})).finally(()=>manager.busPending.delete(uid)));
 }
 const data=await manager.busPending.get(uid);
 if(data.error)return busReply(data,data.error);
 return busReply({...data,refreshMs:Math.max(0,60000-(Date.now()-data.fetched))});
}

// Only route-scoped, anonymous, time-limited positions leave the proxy.
async function cleanVehicles(rows,uid,token){
 const now=Date.now(),seen=new Map();
 for(const r of rows){
  if(r.RouteUID!==uid||(r.SubRouteUID&&r.SubRouteUID!==uid)||![0,1].includes(r.Direction))continue;
  if(r.DutyStatus===2||[1,2,4,5,91,98,99,101].includes(r.BusStatus))continue;
  const lat=r.BusPosition?.PositionLat,lon=r.BusPosition?.PositionLon,at=busTime(r.GPSTime);
  if(!Number.isFinite(lat)||!Number.isFinite(lon)||lat<21.8||lat>23.6||lon<119.9||lon>121.3||!at||at<now-120000||at>now+15000)continue;
  const key=vehicleKey(r.PlateNumb);
  if(!key||key==='-1'||(seen.get(key)?.at||0)>=at)continue;
  const angle=r.Azimuth;
  seen.set(key,{lat,lon,at,dir:r.Direction,heading:Number.isFinite(angle)&&angle>=0&&angle<360?angle:null});
 }
 const identify=await vehicleIds(uid,token);
 return Promise.all(Array.from(seen,async ([plate,v])=>({...v,id:await identify(plate)})));
}
async function vehicleSnapshot(manager,uid){
 const store=manager.ctx.storage,key='gps-v2:'+uid;
 const old=await store.get(key);
 if(old&&Date.now()-old.fetched<60000)return old;
 const wait=await store.transaction(async tx=>{
  const now=Date.now(),until=Math.max((await tx.get('gps-until'))||0,(await tx.get('bus-pause'))||0);
  if(until>now)return Math.ceil((until-now)/1000);
  await tx.put('gps-until',now+60000);return 0;
 });
 if(wait)return {error:429,retryAfter:wait};
 const token=await manager.getToken();
 const url=new URL('https://tdx.transportdata.tw/api/basic/v2/Bus/RealTimeByFrequency/City/Kaohsiung');
 url.searchParams.set('$filter',"RouteUID eq '"+uid+"'");
 url.searchParams.set('$format','JSON');
 const res=await fetch(url.toString(),{headers:{Authorization:'Bearer '+token,Accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(10000)});
 if(res.status===429){
  const retryAfter=retrySeconds(res.headers.get('Retry-After'));
  await store.put('gps-until',Date.now()+1000*Math.max(60,retryAfter));
  return {error:429,retryAfter:Math.max(60,retryAfter)};
 }
 if(!res.ok)return {error:503};
 const rows=await res.json();
 if(!Array.isArray(rows))return {error:502};
 const data={uid,fetched:Date.now(),vehicles:await cleanVehicles(rows,uid,token)};
 await store.put(key,data);return data;
}
async function sharedVehicles(manager,uid){
 if(!knownBusIds.has(uid))return busReply({error:400},400);
 manager.gpsPending??=new Map();
 if(!manager.gpsPending.has(uid)){
  manager.gpsPending.set(uid,vehicleSnapshot(manager,uid).catch(()=>({error:503})).finally(()=>manager.gpsPending.delete(uid)));
 }
 const data=await manager.gpsPending.get(uid);
 if(data.error)return busReply(data,data.error);
 const now=Date.now();
 return busReply({...data,vehicles:data.vehicles.filter(v=>now-v.at<120000),refreshMs:Math.max(1000,60000-(now-data.fetched))});
}

export default {
  async fetch(request, env) {
    if(new URL(request.url).pathname==='/bus-test') return busDiagnostic(request,env);
    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: headers()});
    if (request.method !== 'GET') return json({error:'Method not allowed'},405);
    const u = new URL(request.url);
    if(u.pathname==='/bus-eta'||u.pathname==='/bus-vehicles'){
      const uid=u.searchParams.get('uid');
      if(!knownBusIds.has(uid))return busReply({error:400},400);
      const ns=env.TDX_TOKEN_MANAGER;
      try{return await ns.get(ns.idFromName('tdx-shared-v1')).fetch('https://tdx-token.internal'+u.pathname+'?uid='+uid)}
      catch{return busReply({error:503},503)}
    }
    if (u.pathname === '/tra-journeys') {
      if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) return json({error:'TDX credentials are not configured'},503);
      return traJourneys(env,u);
    }
    if (u.pathname === '/health') return json({ok:true, version:'3.45', tokenManagerConfigured:!!env.TDX_TOKEN_MANAGER, service:'Kaohsiung arrival proxy', credentialsConfigured:!!(env.TDX_CLIENT_ID && env.TDX_CLIENT_SECRET)});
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
      
