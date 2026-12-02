
/** Kaohsiung Rail Map — TDX live arrival proxy (Cloudflare Workers).
 * Deploy to Cloudflare Workers; set Secrets TDX_CLIENT_ID and TDX_CLIENT_SECRET.
 * No API credentials should ever be copied into the GitHub Pages index.html.
 * Endpoints: /health, /arrivals?mode=mrt|lrt|tra&station=R8|C8|T-LZ, /train-stops, /departures, /bus-shape
 * Supports KRTC MRT, KLRT and TRA departures; verifies TRA stop sequence.
 */
const ORIGIN = 'https://taiwanmrt.github.io';
const TOKEN_URL = 'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
const API_ROOT = 'https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/LiveBoard/';
let tokenCache = null;
function headers(origin) {
  return {
    'Access-Control-Allow-Origin': origin === ORIGIN ? ORIGIN : ORIGIN,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=30',
    'Vary': 'Origin'
  };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {status, headers: headers()});
}
async function accessToken(env) {
  if (tokenCache && Date.now() < tokenCache.expiresAt) return tokenCache.value;
  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.TDX_CLIENT_ID,
      client_secret: env.TDX_CLIENT_SECRET
    }).toString()
  });
  if (!resp.ok) throw new Error('TDX authentication failed: HTTP ' + resp.status);
  const body = await resp.json();
  if (!body.access_token) throw new Error('TDX did not provide an access token');
  tokenCache = {
    value: body.access_token,
    expiresAt: Date.now() + Math.max(30, (Number(body.expires_in) || 300) - 90) * 1000
  };
  return tokenCache.value;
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
async function scheduledDepartures(env,u){
 const station=(u.searchParams.get('station')||'').toUpperCase();
 if(!Object.hasOwn(TRA_STATIONS,station))return json({error:'Invalid TRA station'},400);
 const code=TRA_STATIONS[station];
 const api=new URL(TRA_STATION_TIMETABLE+code);
 api.searchParams.set('$format','JSON');
 try{
  const response=await fetch(api.toString(),{headers:{Authorization:'Bearer '+await accessToken(env),Accept:'application/json'},cf:{cacheTtl:300,cacheEverything:true}});
  if(!response.ok)return json({station,source:'TDX TRA daily station timetable',date:todayTaipei(),departures:[],available:false,reason:'TDX timetable HTTP '+response.status});
  const body=await response.json();
  return json({station,source:'TDX TRA daily station timetable',date:todayTaipei(),departures:trainScheduleRows(body,code).slice(0,24),available:true});
 }catch{return json({station,source:'TDX TRA daily station timetable',date:todayTaipei(),departures:[],available:false,reason:'Timetable temporarily unavailable'});}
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
async function selectedBusShape(env,u){
 const uid=String(u.searchParams.get('uid')||'').trim();
 const sub=String(u.searchParams.get('sub')||'').trim();
 const name=String(u.searchParams.get('name')||'').trim();
 const direction=String(u.searchParams.get('direction')??'').trim();
 if(!/^[A-Za-z0-9_-]{3,36}$/.test(uid)||sub.length>40||name.length>65||!/^(?:0|1|2|)$/.test(direction))return json({error:'Invalid bus route identifiers'},400);
 if(!name)return json({available:false,reason:'Bus route name unavailable',lines:[]});
 try{
  const api=new URL(BUS_SHAPE_ROOT+'/'+encodeURIComponent(name));
  api.searchParams.set('$format','JSON');
  const resp=await fetch(api.toString(),{headers:{Authorization:'Bearer '+await accessToken(env),Accept:'application/json'},cf:{cacheTtl:3600,cacheEverything:true}});
  if(!resp.ok)return json({available:false,reason:'TDX bus shape HTTP '+resp.status,lines:[]});
  const data=await resp.json();
  const rows=Array.isArray(data)?data:Array.isArray(data?.Shapes)?data.Shapes:[];
  const matches=rows.filter(r=>{
   const rowUID=String(r.RouteUID||'');const subUID=String(r.SubRouteUID||'');
   const d=String(r.Direction??'');
   return rowUID===uid && (!sub||!subUID||subUID===sub) && (!direction||!d||d===direction);
  });
  // Never claim a shape for a different direction as the selected one.
  const exact=matches.filter(r=>!sub||String(r.SubRouteUID||'')===sub);
  const selected=exact.length?exact:matches;
  const lines=[];
  for(const item of selected.slice(0,4)){
   const wkt=item.Geometry||item.ShapeGeometry||item.GeometryWKT||'';
   lines.push(...parseTDXGeometry(wkt));
  }
  return json({available:!!lines.length,source:'TDX Bus Shape City Kaohsiung',routeUID:uid,subRouteUID:sub,direction,lines,reason:lines.length?'':'No matching route geometry'});
 }catch(e){return json({available:false,reason:'TDX bus geometry temporarily unavailable',lines:[]})}
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: headers()});
    if (request.method !== 'GET') return json({error:'Method not allowed'},405);
    const u = new URL(request.url);
    if (u.pathname === '/health') return json({ok:true, service:'Kaohsiung arrival proxy', credentialsConfigured:!!(env.TDX_CLIENT_ID && env.TDX_CLIENT_SECRET)});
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
    if (u.pathname !== '/arrivals') return json({error:'Unknown path; use /health, /arrivals, /train-stops or /departures or /bus-shape'},404);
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
      return json({error:'Arrival data temporarily unavailable'},503);
    }
  }
};
LIENT_SECRET) return json({error:'TDX credentials are not configured'},503);
      return verifyStops(env,u);
    }
    if (u.pathname !== '/arrivals') return json({error:'Unknown path; use /health, /arrivals, /train-stops or /departures'},404);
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
        .filter(a => a.minutes !== null && (mode !== 'tra' || (a.minutes <= 120 && a.minutes >= 0))
