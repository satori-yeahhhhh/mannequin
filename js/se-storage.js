/* SE workspace storage. Does not modify the submission project data. */
(function(){
'use strict';
const DB_NAME='MANNEQUIN_v4_SE_WORKSPACE',DB_VERSION=1;
const KEY='active';
const MAGIC='MSEBACK1';
function req(r){return new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error||new Error('IndexedDB request failed'));});}
function txnDone(t){return new Promise((resolve,reject)=>{t.oncomplete=()=>resolve();t.onerror=()=>reject(t.error||new Error('IndexedDB transaction failed'));t.onabort=()=>reject(t.error||new Error('IndexedDB transaction aborted'));});}
function copyJson(v){return JSON.parse(JSON.stringify(v));}
function cleanTrack(t){
 if(!t||typeof t!=='object')return null;
 const source=t.source==='asset'?'asset':t.source==='upload'?'upload':null;
 const sourceId=typeof t.sourceId==='string'?t.sourceId:'';
 if(!source||!sourceId||typeof t.id!=='string'||!t.id)return null;
 const volume=Number(t.volume);
 return {id:t.id,source,sourceId,volume:Number.isFinite(volume)?Math.max(0,Math.min(1,volume)):0.8,loop:!!t.loop};
}
function cleanSettings(raw,project){
 const out={schemaVersion:1,pages:{}};
 const valid=new Set((project.pages||[]).map(p=>p.id));
 const entries=raw&&typeof raw.pages==='object'&&raw.pages?Object.entries(raw.pages):[];
 for(const [pageId,tracks] of entries){
  if(!valid.has(pageId)||!Array.isArray(tracks))continue;
  const known=new Set();
  const clean=[];
  for(const track of tracks){const t=cleanTrack(track);if(!t||known.has(t.id))continue;known.add(t.id);clean.push(t);}
  out.pages[pageId]=clean;
 }
 return out;
}
function legacySettings(project){
 const result={schemaVersion:1,pages:{}};
 for(const page of project.pages||[]){
  if(page.se?.ref&&project.assets?.[page.se.ref])result.pages[page.id]=[{id:`legacy-${page.id}`,source:'asset',sourceId:page.se.ref,volume:page.se.volume??0.8,loop:!!page.se.loop}];
 }
 return cleanSettings(result,project);
}
function uid(){return 'se-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,11);}
class SEStorage{
 constructor(project){this.project=project;this.db=null;}
 async open(){
  if(this.db)return this.db;
  if(!window.indexedDB)throw new Error('このブラウザではIndexedDBが利用できません');
  const r=indexedDB.open(DB_NAME,DB_VERSION);
  r.onupgradeneeded=()=>{
   const db=r.result;
   if(!db.objectStoreNames.contains('settings'))db.createObjectStore('settings');
   if(!db.objectStoreNames.contains('uploads'))db.createObjectStore('uploads',{keyPath:'id'});
  };
  this.db=await req(r);
  this.db.onversionchange=()=>{this.db.close();this.db=null;};
  return this.db;
 }
 async loadSettings(){if(window.MANNEQUIN_EXPORTED_SE)return cleanSettings(window.MANNEQUIN_EXPORTED_SE,this.project);const db=await this.open(),tx=db.transaction('settings','readonly');const raw=await req(tx.objectStore('settings').get(KEY));return raw?cleanSettings(raw,this.project):legacySettings(this.project);}
 async saveSettings(value){
  const db=await this.open(),tx=db.transaction('settings','readwrite'),done=txnDone(tx);
  tx.objectStore('settings').put(cleanSettings(value,this.project),KEY);
  await done;
 }
 async storeUpload(file){
  const db=await this.open();
  if(!(file instanceof Blob)||!file.size)throw new Error('空の音声ファイルは追加できません');
  const id=uid(),entry={id,name:file.name||'sound',mime:file.type||'application/octet-stream',size:file.size,blob:file,createdAt:new Date().toISOString()};
  const tx=db.transaction('uploads','readwrite'),done=txnDone(tx);tx.objectStore('uploads').put(entry);await done;
  return {id,name:entry.name,size:entry.size,mime:entry.mime};
 }
 async upload(id){const db=await this.open(),tx=db.transaction('uploads','readonly');return req(tx.objectStore('uploads').get(id));}
 async deleteUpload(id){const db=await this.open(),tx=db.transaction('uploads','readwrite'),done=txnDone(tx);tx.objectStore('uploads').delete(id);await done;}

 async uploads(){const db=await this.open(),tx=db.transaction('uploads','readonly');return req(tx.objectStore('uploads').getAll());}
 async backup(){
  const settings=await this.loadSettings(),uploads=await this.uploads();
  const missing=new Set(Object.values(settings.pages).flat().filter(t=>t.source==='upload').map(t=>t.sourceId));
  for(const u of uploads)missing.delete(u.id);
  if(missing.size)throw new Error('バックアップに含められない取込音源があります: '+[...missing].join(', '));
  let offset=0;
  const files=uploads.map(({id,name,mime,size})=>{const o={id,name,mime,size,offset};offset+=size;return o;});
  const header=JSON.stringify({type:'MANNEQUIN_SE_BACKUP',version:1,createdAt:new Date().toISOString(),settings,files});
  const bytes=new TextEncoder().encode(header);if(bytes.length>10485760)throw new Error('バックアップの設定情報が大きすぎます');
  const prefix=new Uint8Array(12);for(let i=0;i<8;i++)prefix[i]=MAGIC.charCodeAt(i);
  new DataView(prefix.buffer).setUint32(8,bytes.length,true);
  return new Blob([prefix,bytes,...uploads.map(u=>u.blob)],{type:'application/octet-stream'});
 }
 async restore(file){
  if(!file||file.size<12)throw new Error('バックアップ形式が不正です');
  const prefix=new Uint8Array(await file.slice(0,12).arrayBuffer());
  if(String.fromCharCode(...prefix.slice(0,8))!==MAGIC)throw new Error('マネキンSEバックアップではありません');
  const len=new DataView(prefix.buffer).getUint32(8,true);
  if(len>10485760||len+12>file.size)throw new Error('バックアップのヘッダーが不正です');
  const meta=JSON.parse(await file.slice(12,12+len).text());
  if(meta.type!=='MANNEQUIN_SE_BACKUP'||meta.version!==1||!Array.isArray(meta.files))throw new Error('対応していないバックアップ形式です');
  const settings=cleanSettings(meta.settings,this.project);
  const names=new Set();
  for(const f of meta.files){
   if(!f||typeof f.id!=='string'||!f.id||names.has(f.id)||typeof f.name!=='string'||!Number.isSafeInteger(f.offset)||!Number.isSafeInteger(f.size)||f.offset<0||f.size<=0||f.offset+f.size>file.size-12-len)throw new Error('バックアップ内の音声情報が不正です');
   names.add(f.id);
  }
  const fileList=[...meta.files].sort((a,b)=>a.offset-b.offset);
  let end=0;
  for(const f of fileList){if(f.offset<end)throw new Error('バックアップの音声データ範囲が重複しています');end=f.offset+f.size;}
  const requested=new Set(Object.values(settings.pages).flat().filter(t=>t.source==='upload').map(t=>t.sourceId));
  for(const id of requested)if(!names.has(id))throw new Error('バックアップ内の取込音源が不足しています: '+id);
  // Transaction makes restoration of settings and imported files atomic.
  const db=await this.open(),tx=db.transaction(['settings','uploads'],'readwrite'),done=txnDone(tx);
  for(const f of meta.files){const blob=file.slice(12+len+f.offset,12+len+f.offset+f.size,f.mime||'application/octet-stream');tx.objectStore('uploads').put({id:f.id,name:f.name,mime:f.mime||'',size:f.size,blob,createdAt:new Date().toISOString()});}
  tx.objectStore('settings').put(settings,KEY);
  await done;
  return {settings,files:meta.files.length};
 }
}
window.MannequinSEStorage={SEStorage,cleanSettings,legacySettings,uid};
})();
