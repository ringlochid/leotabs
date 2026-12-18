import test from 'node:test';
import assert from 'node:assert/strict';
import {updateIdentity,invalidateIdentity,resetIdentityState} from '../extension/lib/identity.js';
import {colorHex} from '../extension/lib/colors.js';

test('toolbar identity restores invalidated colours, isolates windows and retries failed writes', async t => {
  const original=globalThis.OffscreenCanvas;
  const originalPath=globalThis.Path2D;
  globalThis.Path2D=class {constructor(path){this.path=path;}};
  globalThis.OffscreenCanvas=class {
    getContext() {
      return {clearRect(){},save(){},restore(){},scale(){},translate(){},stroke(){},fill(){this.ink=this.fillStyle;},getImageData(){return {ink:this.ink};}};
    }
  };
  t.after(()=>{globalThis.OffscreenCanvas=original;globalThis.Path2D=originalPath;});
  const icons=new Map(),titles=new Map();
  let writes=0,fail=false,duringWrite;
  const browser={
    tabs:{query:async()=>[{id:901,windowId:1},{id:902,windowId:2}]},
    action:{
      setIcon:async options=>{writes++;if(fail){fail=false;throw Error('tab temporarily unavailable');}icons.set(options.tabId,options);duringWrite?.(options.tabId);},
      setTitle:async ({tabId,title})=>titles.set(tabId,title),
    },
  };
  const library={collections:[{id:'green',name:'Research',color:'mint'},{id:'pink',name:'Writing',color:'rose'}]};
  const active={1:{collectionId:'green'},2:{collectionId:'pink'}};
  await updateIdentity(browser,library,active);
  assert.equal(icons.get(901).imageData[16].ink,colorHex('mint'));
  assert.equal(icons.get(902).imageData[16].ink,colorHex('rose'));
  const previous=writes;
  await updateIdentity(browser,library,active);
  assert.equal(writes,previous,'unchanged tabs should avoid redundant icon writes');
  icons.delete(901);titles.delete(901); // Browser navigation resets per-tab state.
  invalidateIdentity(901);
  await updateIdentity(browser,library,active);
  assert.equal(icons.get(901).imageData[32].ink,colorHex('mint'));
  assert.match(titles.get(901),/Research/);
  assert.equal(writes,previous+1,'navigation must not recolour unrelated windows');

  invalidateIdentity(901);fail=true;
  await updateIdentity(browser,library,active);
  const failed=writes;
  await updateIdentity(browser,library,active);
  assert.equal(writes,failed+1,'a failed browser call must remain retryable');

  invalidateIdentity(901);
  duringWrite=id=>invalidateIdentity(id);
  await updateIdentity(browser,library,active);
  duringWrite=undefined;
  const invalidated=writes;
  await updateIdentity(browser,library,active);
  assert.equal(writes,invalidated+1,'in-flight invalidation must not become a valid cached write');

  delete active[1];
  await updateIdentity(browser,library,active);
  assert.equal(icons.get(901).path[16],'icons/16.png');
  assert.equal(icons.get(902).imageData[16].ink,colorHex('rose'));
});

test('unassigned tabs skip default writes, color imageData is cached, and worker restart still resets previously tinted tabs', async t => {
  resetIdentityState();
  const original=globalThis.OffscreenCanvas;
  const originalPath=globalThis.Path2D;
  let canvasCreates=0;
  globalThis.Path2D=class {constructor(path){this.path=path;}};
  globalThis.OffscreenCanvas=class {
    constructor(){canvasCreates++;}
    getContext() {
      return {clearRect(){},save(){},restore(){},scale(){},translate(){},stroke(){},fill(){this.ink=this.fillStyle;},getImageData(){return {ink:this.ink};}};
    }
  };
  t.after(()=>{resetIdentityState();globalThis.OffscreenCanvas=original;globalThis.Path2D=originalPath;});
  const session={}, icons=new Map(), titles=new Map();
  let writes=0;
  const tabList=[{id:1,windowId:1},{id:2,windowId:1},{id:3,windowId:2}];
  const browser={
    storage:{session:{get:async k=>({[k]:structuredClone(session[k])}),set:async v=>Object.assign(session,structuredClone(v))}},
    tabs:{query:async()=>tabList},
    action:{
      setIcon:async options=>{writes++;icons.set(options.tabId,options);},
      setTitle:async ({tabId,title})=>titles.set(tabId,title),
    },
  };
  const library={collections:[{id:'green',name:'Research',color:'mint'}]};
  // 1. Cold start with no active collections: 0 icon writes.
  await updateIdentity(browser,library,{});
  assert.equal(writes,0,'untouched unassigned tabs must not trigger setIcon');
  assert.equal(canvasCreates,0);

  // 2. Tint window 1 (2 tabs, same color): only 4 canvases created total (cached by color).
  await updateIdentity(browser,library,{1:{collectionId:'green'}});
  assert.equal(writes,2);
  assert.equal(canvasCreates,4,'imageData must be cached per normalized color');
  assert.equal(icons.get(1).imageData[16].ink,colorHex('mint'));
  assert.equal(icons.get(2).imageData[16].ink,colorHex('mint'));
  assert.equal(icons.has(3),false,'untinted window 2 must still be skipped');

  // 3. Simulate MV3 service worker restart after closing the collection in window 1.
  resetIdentityState();
  icons.clear();
  await updateIdentity(browser,library,{});
  assert.equal(icons.get(1).path[16],'icons/16.png','previously tinted tab 1 must reset after worker restart');
  assert.equal(icons.get(2).path[16],'icons/16.png','previously tinted tab 2 must reset after worker restart');
  assert.equal(icons.has(3),false,'never-tinted tab 3 must remain untouched');
});
