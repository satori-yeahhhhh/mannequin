/* Page-scoped SE player. No BGM. Page and track identity are immutable keys. */
(function(){
'use strict';
const S=window.MannequinSEStorage;
const log=(type,data={})=>window.MannequinDiagnostics?.record(type,data);
const CANCELLED=Symbol('cancelled-start');
const safeNum=(n,base=.8)=>{const v=Number(n);return Number.isFinite(v)?Math.max(0,Math.min(1,v)):base;};
class SEEngine{
 constructor(project,{audioFactory,storage,urlAPI}={}){
  this.project=project;
  this.storage=storage||new S.SEStorage(project);
  this.audioFactory=audioFactory||(()=>new Audio());
  this.urlAPI=urlAPI||URL;
  this.settings=S.legacySettings(project);
  this.masterVolume=safeNum(project.audio?.masterVolume??1,1);
  this.active=new Map();this.trackTokens=new Map();this.generation=0;
  this.pageId=null;this.storageError=null;this.failures=new Map();
  this.cachedUploads=new Map();this.pageAudit=null;
  this.saveQueue=Promise.resolve();this.ready=this.init();
 }
 async init(){
  try{
   this.settings=await this.storage.loadSettings();
   // Preloading blobs avoids an asynchronous IndexedDB lookup between a user click and play().
   const ids=new Set(Object.values(this.settings.pages).flat().filter(t=>t.source==='upload').map(t=>t.sourceId));
   for(const id of ids){try{const entry=await this.storage.upload(id);if(entry?.blob)this.cachedUploads.set(id,entry);}catch(e){log('SE_UPLOAD_PREPARE_ERROR',{id,message:String(e)});}}
   this.storageError=null;
   log('SE_STORAGE_READY',{pagesWithSE:Object.values(this.settings.pages).filter(x=>x.length).length,preparedUploads:this.cachedUploads.size});
  }catch(e){this.storageError=String(e);log('SE_STORAGE_ERROR',{message:String(e)});}
  return this.settings;
 }
 list(pageId){return (this.settings.pages[pageId]||[]).map(t=>({...t}));}
 registerUpload(id,entry){if(entry?.blob)this.cachedUploads.set(id,entry);}
 forgetUpload(id){this.cachedUploads.delete(id);}
 source(track){
  if(track.source==='asset'){
   const meta=this.project.assets?.[track.sourceId];
   if(!meta||meta.kind!=='audio'||!meta.path)throw new Error('登録音源の参照情報がありません: '+track.sourceId);
   return {url:meta.path,label:meta.originalName||meta.filename||track.sourceId,objectURL:false};
  }
  if(track.source!=='upload')throw new Error('不明な音源種別: '+track.source);
  const toURL=entry=>{
   if(!entry?.blob)throw new Error('取り込んだ音声が見つかりません: '+track.sourceId);
   return {url:this.urlAPI.createObjectURL(entry.blob),label:entry.name,objectURL:true};
  };
  if(this.cachedUploads.has(track.sourceId))return toURL(this.cachedUploads.get(track.sourceId));
  return this.storage.upload(track.sourceId).then(entry=>{if(entry?.blob)this.cachedUploads.set(track.sourceId,entry);return toURL(entry);});
 }
 mark(id,state,extra={},gen=this.generation){
  const a=this.pageAudit;
  if(!a||a.generation!==gen||!a.tracks.has(id))return;
  const previous=a.tracks.get(id);
  a.tracks.set(id,{...previous,state,...extra});
  log('SE_TRACK_STATUS',{pageId:a.pageId,generation:gen,trackId:id,state,...extra});
 }
 stopEntry(id,reason){
  const entry=this.active.get(id);if(!entry)return false;
  this.active.delete(id);
  entry.cancelStart?.(); // unblock an audition pending on play()
  const a=entry.audio;
  a.onended=null;a.onerror=null;a.onplaying=null;a.onloadedmetadata=null;
  let pausedConfirmed=false,cleaned=true,details='';
  try{a.pause();pausedConfirmed=!!a.paused;}catch(e){cleaned=false;details=String(e);}
  try{a.currentTime=0;}catch(_){}
  try{a.removeAttribute('src');a.load();}catch(e){cleaned=false;details+=(details?' | ':'')+String(e);}
  if(entry.objectURL){try{this.urlAPI.revokeObjectURL(entry.url);}catch(e){cleaned=false;details+=(details?' | ':'')+String(e);}}
  if(reason==='ended')this.mark(id,'ended',{played:true},entry.generation);
  else if(reason==='play-rejected'||reason==='media-error')this.mark(id,'failed',{error:this.failures.get(id)||reason},entry.generation);
  else this.mark(id,'stopped',{stopReason:reason},entry.generation);
  log('SE_STOP_CONFIRMED',{pageId:entry.pageId,trackId:id,reason,pausedConfirmed,cleaned,remaining:this.active.size,detail:details});
  return pausedConfirmed&&cleaned;
 }
 stopPage(reason='page-leave'){
  ++this.generation;
  this.trackTokens.clear();
  const stopped=[...this.active.keys()].map(id=>({id,confirmed:this.stopEntry(id,reason)}));
  this.pageId=null;
  this.pageAudit=null;
  log('SE_STOP_PAGE',{reason,generation:this.generation,active:this.active.size,stopped});
 }
 stopAll(){this.stopPage('stop-all');}
 async enterPage(page,{autoplay=true,waitForStart=false}={}){
  this.stopPage('page-change');
  const gen=this.generation,pageId=page?.id||null;
  this.pageId=pageId;
  await this.ready;
  if(gen!==this.generation)return {assigned:0,succeeded:0,failed:0,cancelled:true};
  const tracks=this.list(pageId);
  this.pageAudit={pageId,generation:gen,autoplay,tracks:new Map(tracks.map(t=>[t.id,{id:t.id,source:t.sourceId,state:'not-requested',played:false,error:null}]))};
  log('SE_PAGE_ENTER',{pageId,generation:gen,trackCount:tracks.length,autoplay});
  if(!autoplay)return {assigned:tracks.length,succeeded:0,failed:0,autoplay:false};
  const jobs=tracks.map(t=>this.startTrack(t,pageId,gen));
  if(!waitForStart){jobs.forEach(job=>job.catch(e=>log('SE_UNEXPECTED_THROW',{pageId,message:String(e)})));return {assigned:tracks.length,requested:tracks.length,waiting:false};}
  const settled=await Promise.all(jobs.map(job=>job.catch(()=>false)));
  return {assigned:tracks.length,succeeded:settled.filter(Boolean).length,failed:settled.filter(x=>!x).length,
   failures:tracks.filter((_,i)=>!settled[i]).map(t=>({id:t.id,source:t.sourceId,reason:this.failures.get(t.id)||'再生失敗・キャンセル'}))};
 }
 async startTrack(track,pageId=this.pageId,gen=this.generation){
  const id=track.id;
  if(!id||!pageId||gen!==this.generation||pageId!==this.pageId)return false;
  this.failures.delete(id);
  const ticket=(this.trackTokens.get(id)||0)+1;this.trackTokens.set(id,ticket);
  this.mark(id,'requested',{error:null},gen);
  let src;
  try{
   const maybe=this.source(track);
   // A synchronous local source avoids losing transient user activation before play().
   src=maybe&&typeof maybe.then==='function'?await maybe:maybe;
  }catch(e){
   if(gen!==this.generation||ticket!==this.trackTokens.get(id))return false;
   const reason=String(e);this.failures.set(id,reason);this.mark(id,'failed',{error:reason},gen);
   log('SE_SOURCE_ERROR',{pageId,trackId:id,message:reason});return false;
  }
  if(gen!==this.generation||pageId!==this.pageId||ticket!==this.trackTokens.get(id)){
   if(src.objectURL)this.urlAPI.revokeObjectURL(src.url);
   log('SE_STALE_START_CANCELLED',{pageId,trackId:id});return false;
  }
  if(this.active.has(id))this.stopEntry(id,'replace-existing');
  let a;
  try{
   a=this.audioFactory();a.preload='auto';a.loop=!!track.loop;
   a.volume=safeNum(track.volume)*this.masterVolume;a.src=src.url;
  }catch(e){
   const reason=String(e);this.failures.set(id,reason);this.mark(id,'failed',{error:reason},gen);
   if(src.objectURL)this.urlAPI.revokeObjectURL(src.url);
   log('SE_ELEMENT_ERROR',{pageId,trackId:id,message:reason});return false;
  }
  const entry={audio:a,url:src.url,objectURL:src.objectURL,track:{...track},pageId,generation:gen,label:src.label,state:'requested'};
  this.active.set(id,entry);
  a.onloadedmetadata=()=>{
   if(this.active.get(id)?.audio!==a)return;
   log('SE_SOURCE_READABLE',{pageId,trackId:id,readyState:a.readyState});
  };
  a.onended=()=>{if(this.active.get(id)?.audio===a)this.stopEntry(id,'ended');};
  a.onerror=()=>{
   if(this.active.get(id)?.audio!==a)return;
   const code=a.error?.code||null;
   const reason=`MediaError code=${code??'不明'}（ファイル不在・形式非対応・破損等の可能性）`;
   this.failures.set(id,reason);
   this.mark(id,'failed',{error:reason},gen);
   log('SE_MEDIA_ERROR',{pageId,trackId:id,errorCode:code,source:track.sourceId});
   this.stopEntry(id,'media-error');
  };
  a.onplaying=()=>{
   const current=gen===this.generation&&this.active.get(id)?.audio===a;
   log(current?'SE_PLAYING':'SE_UNEXPECTED_PLAYING',{pageId,trackId:id,playingCurrentPage:current});
   if(current){entry.state='playing';this.mark(id,'playing',{played:true},gen);}
   else{try{a.pause();}catch(_){}}
  };
  log('SE_PLAY_REQUEST',{pageId,trackId:id,source:track.sourceId,loop:a.loop,volume:a.volume,managedCount:this.active.size});
  let playTimer=null;
  let cancelStart;
  const stopped=new Promise(resolve=>{cancelStart=()=>resolve(CANCELLED);});
  entry.cancelStart=cancelStart;
  try{
   const requested=a.play();
   if(!requested||typeof requested.then!=='function')throw new Error('play()から再生結果を取得できません');
   const timed=new Promise((_,reject)=>{playTimer=setTimeout(()=>{const e=new Error('音声の再生開始を10秒以内に確認できませんでした');e.name='TimeoutError';reject(e);},10000);});
   const outcome=await Promise.race([requested,stopped,timed]);
   if(outcome===CANCELLED){log('SE_PLAY_CANCELLED',{pageId,trackId:id});return false;}
   if(gen!==this.generation||this.active.get(id)?.audio!==a){
    try{a.pause();}catch(_){}
    log('SE_LATE_RESOLVE_CANCELLED',{pageId,trackId:id});return false;
   }
   entry.state='playing';
   this.mark(id,'playing',{played:true},gen);
   log('SE_PLAY_RESOLVED',{pageId,trackId:id});
   return true;
  }catch(e){
   if(this.failures.has(id))return false; // onerror already recorded a real media failure
   if(gen!==this.generation||this.active.get(id)?.audio!==a){
    log('SE_PLAY_ABORTED_ON_NAV',{pageId,trackId:id});return false;
   }
   const reason=`${e?.name||'Error'}: ${e?.message||String(e)}`;
   this.failures.set(id,reason);this.mark(id,'failed',{error:reason},gen);
   log('SE_PLAY_REJECTED',{pageId,trackId:id,name:e?.name||'',message:String(e)});
   this.stopEntry(id,'play-rejected');return false;
  }finally{if(playTimer!==null)clearTimeout(playTimer);}
 }
 async audition(page){return this.enterPage(page,{autoplay:true,waitForStart:true});}
 applyMaster(v){this.masterVolume=safeNum(v,1);for(const e of this.active.values())e.audio.volume=safeNum(e.track.volume)*this.masterVolume;log('SE_MASTER_VOLUME',{volume:this.masterVolume});}
 updatePlayingTrack(track){const e=this.active.get(track.id);if(!e)return;e.track={...track};e.audio.volume=safeNum(track.volume)*this.masterVolume;e.audio.loop=!!track.loop;log('SE_LIVE_UPDATE',{trackId:track.id,loop:e.audio.loop,volume:e.audio.volume});}
 onTrackRemoved(id){this.trackTokens.set(id,(this.trackTokens.get(id)||0)+1);this.stopEntry(id,'track-removed');}
 async mutateTracks(pageId,mutator){
  // Serialize edits and derive each edit from the last *committed* state.
  const job=this.saveQueue.catch(()=>{}).then(async()=>{
   if(this.storageError)throw new Error('保存領域を使用できません: '+this.storageError);
   const current=this.list(pageId);
   const nextPage=mutator(current);
   if(!Array.isArray(nextPage))throw new Error('SE設定更新の戻り値が不正です');
   const next=S.cleanSettings({schemaVersion:1,pages:{...this.settings.pages,[pageId]:nextPage}},this.project);
   await this.storage.saveSettings(next);
   this.settings=next;
   log('SE_SETTINGS_SAVED',{pageId,count:next.pages[pageId]?.length||0});
   return this.list(pageId);
  });
  this.saveQueue=job;
  return job;
 }
 async setTracks(pageId,tracks){return this.mutateTracks(pageId,()=>tracks);}
 async save(){
  const snapshot=JSON.parse(JSON.stringify(this.settings));
  const job=this.saveQueue.catch(()=>{}).then(async()=>{await this.storage.saveSettings(snapshot);log('SE_SETTINGS_SAVED',{count:Object.values(snapshot.pages).reduce((n,x)=>n+x.length,0)});});
  this.saveQueue=job;return job;
 }
 snapshot(){
  const audit=this.pageAudit;
  const auditTracks=audit?[...audit.tracks.values()].map(t=>({...t})):[];
  const entries=[...this.active.entries()].map(([id,e])=>({id,pageId:e.pageId,source:e.track.sourceId,label:e.label,state:e.state,paused:!!e.audio.paused,loop:e.audio.loop,volume:e.audio.volume,positionSeconds:Number.isFinite(e.audio.currentTime)?Number(e.audio.currentTime.toFixed(2)):null,readyState:e.audio.readyState,errorCode:e.audio.error?.code||null}));
  return {pageId:this.pageId,generation:this.generation,activeCount:entries.length,playingCount:entries.filter(e=>!e.paused).length,
   storageError:this.storageError,recentFailures:[...this.failures.entries()].map(([id,reason])=>({id,reason})),
   assignedTracks:this.list(this.pageId),audit:{pageId:audit?.pageId||null,generation:audit?.generation??null,autoplay:audit?.autoplay??null,tracks:auditTracks},tracks:entries};
 }
}
window.MannequinSEEngine=SEEngine;
})();
